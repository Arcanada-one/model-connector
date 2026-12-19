import { Logger } from '@nestjs/common';
import { BaseApiConnector, ParsedApiOutput, ParsedHttpError } from '../base-api.connector';
import {
  CatalogRefreshResult,
  classifyErrorAction,
  ConnectorCapabilities,
  ConnectorRequest,
  ConnectorResponse,
  ConnectorToolCall,
  ProviderModelMeta,
} from '../interfaces/connector.interface';
import { normalizePerMTokPrice } from '../dto/catalog.dto';
import { normalizeReasoningSubset } from '../normalize-reasoning-usage';
import {
  decodeOpenAiToolCalls,
  encodeStructuredChatPayload,
  ToolCallProtocolError,
} from '../structured-chat';
// CONN-1665 — per-request provider-key override (set by ConnectorsService.execute).
import { getProviderKeyOverride } from '../../policy/provider-key.context';

function resolveOpenRouterApiKey(): string {
  return (getProviderKeyOverride('openrouter') ?? process.env.OPENROUTER_API_KEY ?? '').trim();
}

interface OpenRouterResponse {
  id: string;
  model: string;
  choices: Array<{
    index: number;
    message: { role: string; content: string | null; tool_calls?: unknown };
    finish_reason: string;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    total_cost?: number;
    // CONN-0274 — the OpenAI-compatible usage detail blocks, carried for the
    // same reason as orq (CONN-0273): both are SUBSETS of the totals above, and
    // dropping them leaves `Request.cachedInputTokens` / `reasoningOutputTokens`
    // NULL on every openrouter row.
    prompt_tokens_details?: {
      cached_tokens?: number | null;
    } | null;
    completion_tokens_details?: {
      reasoning_tokens?: number | null;
    } | null;
  };
}

// CONN-0233/0238 — OpenRouter /api/v1/models response shape (partial; fields we use).
interface OpenRouterModelEntry {
  id: string;
  pricing?: { prompt?: string; completion?: string } | null;
  context_length?: number | null;
  top_provider?: { context_length?: number | null; max_completion_tokens?: number | null } | null;
}

interface OpenRouterModelsApiResponse {
  data: OpenRouterModelEntry[];
}

const DEFAULT_MODEL = 'anthropic/claude-sonnet-4';

// Static paid models list (unchanged from pre-CONN-0233).
const STATIC_MODELS = [
  'anthropic/claude-sonnet-4',
  'anthropic/claude-haiku-4',
  'openai/gpt-4o',
  'openai/gpt-4o-mini',
  'google/gemini-2.5-flash',
  'meta-llama/llama-4-maverick',
];

export class OpenRouterConnector extends BaseApiConnector {
  readonly name = 'openrouter';

  private readonly logger = new Logger(OpenRouterConnector.name);

  // CONN-0233/0238 — cached model state populated by refreshFreeModels().
  // CONN-0238: the cache now holds ALL models (REPLACE), not just static+free.
  // A model is free when: pricing.prompt==="0" && pricing.completion==="0",
  // OR its id ends with ":free" (OpenRouter's self-documenting convention).
  // Offline floor = STATIC_MODELS (chat, paid, no machine pricing) until the live
  // fetch REPLACES it with all ~340 entries + per-model free/pricing/context.
  private _dynamicModelMeta: ProviderModelMeta[] = STATIC_MODELS.map((id) => ({
    id,
    modality: 'chat',
    free: false,
  }));
  private get _dynamicFreeModels(): string[] {
    return this._dynamicModelMeta.filter((m) => m.free).map((m) => m.id);
  }
  private get _dynamicModels(): string[] {
    return this._dynamicModelMeta.map((m) => m.id);
  }

  // ARCA-0011 — OpenRouter passes `messages[N].content` through as
  // `string | ContentBlock[]`; OpenAI-compat vision endpoints accept the
  // same shape natively.
  protected get supportsContentBlocks(): boolean {
    return true;
  }

  /**
   * CONN-0233 — Fetch OpenRouter /api/v1/models, compute the free set,
   * and update cached state. Called from OnModuleInit; tolerates failure
   * (leaves freeModels empty, logs a warning — never throws).
   */
  async refreshFreeModels(): Promise<CatalogRefreshResult> {
    const checkedAt = new Date();
    if (!resolveOpenRouterApiKey()) {
      this.logger.warn(
        'OpenRouter refresh skipped: OPENROUTER_API_KEY unset — keeping static paid floor',
      );
      return { status: 'failed', source: 'provider-api', checkedAt, reason: 'auth' };
    }
    let response: Response;
    try {
      const url = `${this.getBaseUrl()}/v1/models`;
      response = await fetch(url, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        this.logger.warn(
          `OpenRouter /v1/models returned ${response.status} — skipping free refresh`,
        );
        return { status: 'failed', source: 'provider-api', checkedAt, reason: 'http' };
      }
    } catch {
      this.logger.warn('OpenRouter refresh failed: reason=network — keeping static paid floor');
      return { status: 'failed', source: 'provider-api', checkedAt, reason: 'network' };
    }

    let json: OpenRouterModelsApiResponse;
    try {
      json = (await response.json()) as OpenRouterModelsApiResponse;
    } catch {
      this.logger.warn('OpenRouter refresh failed: reason=parse — keeping static paid floor');
      return { status: 'failed', source: 'provider-api', checkedAt, reason: 'parse' };
    }
    if (!Array.isArray(json?.data)) {
      this.logger.warn('OpenRouter /v1/models response has no data[] — skipping free refresh');
      return { status: 'failed', source: 'provider-api', checkedAt, reason: 'parse' };
    }

    // CONN-0238 — REPLACE the cache with EVERY model the API returns (all ~340),
    // not just the free subset. free=true flags the ~26 free; pricing/context come
    // from each live entry. The catalog surfaces all of them; the page defaults to
    // free-first via a filter, but completeness lives in the catalog.
    const metas: ProviderModelMeta[] = [];
    for (const entry of json.data) {
      if (typeof entry?.id !== 'string') continue;
      const isFreeById = entry.id.endsWith(':free');
      const isFreeByPricing =
        entry.pricing != null && entry.pricing.prompt === '0' && entry.pricing.completion === '0';
      const inputPerMTok = normalizePerMTokPrice(entry.pricing?.prompt);
      const outputPerMTok = normalizePerMTokPrice(entry.pricing?.completion);
      const pricing =
        inputPerMTok !== null || outputPerMTok !== null
          ? { inputPerMTok, outputPerMTok, unit: 'per_1m_tokens' }
          : null;
      const contextWindow = entry.top_provider?.context_length ?? entry.context_length ?? null;
      // CONN-JEV-05 — typesafe/* are System-One decision models, not chat.
      // Mislabeling them as chat polluted the chat catalog from live /models.
      const modality = entry.id.startsWith('typesafe/') ? 'decision' : 'chat';
      metas.push({
        id: entry.id,
        modality,
        free: isFreeById || isFreeByPricing,
        pricing,
        contextWindow: typeof contextWindow === 'number' ? contextWindow : null,
        maxOutputTokens:
          typeof entry.top_provider?.max_completion_tokens === 'number'
            ? entry.top_provider.max_completion_tokens
            : null,
      });
    }

    if (metas.length === 0) {
      this.logger.warn('OpenRouter /v1/models returned no usable ids — keeping static floor');
      return { status: 'failed', source: 'provider-api', checkedAt, reason: 'empty' };
    }
    this._dynamicModelMeta = metas;

    const observedAt = new Date();
    this.logger.log(
      `OpenRouter refresh: ${metas.length} models (${this._dynamicFreeModels.length} free) — REPLACED static floor`,
    );
    return { status: 'success', source: 'provider-api', observedAt };
  }

  override async refreshCatalogModels(): Promise<CatalogRefreshResult> {
    return this.refreshFreeModels();
  }

  /**
   * Defense in depth for 0a3f80e9: never send `Authorization: Bearer ` to
   * OpenRouter. ConnectorsService normally gates missing credentials earlier;
   * this refuses at the adapter if that gate is bypassed.
   */
  override async execute(request: ConnectorRequest): Promise<ConnectorResponse> {
    if (!resolveOpenRouterApiKey()) {
      const action = classifyErrorAction('config_error');
      return {
        id: '',
        connector: this.name,
        model: request.model || DEFAULT_MODEL,
        result: '',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
        latencyMs: 0,
        status: 'error',
        error: {
          type: 'config_error',
          message: 'OpenRouter API key is not configured on the server.',
          ...action,
        },
      };
    }
    return super.execute(request);
  }

  /**
   * 429 retry hint. Precedence: positive `Retry-After` (SECONDS, RFC 9110) first;
   * else `X-RateLimit-Remaining: 0` + `X-RateLimit-Reset` (OpenRouter: epoch
   * MILLISECONDS) → `reset - now`. Anything missing, non-finite or `<= 0` leaves
   * `retryAfter` unset — a rate limit never means "retry in 0 ms".
   * Value is ms; the base class renders both wire fields via `retryAfterFields`.
   */
  protected parseHttpError(status: number, text: string, headers: Headers): ParsedHttpError {
    const parsed = super.parseHttpError(status, text, headers);
    if (status !== 429) return parsed;
    const num = (name: string): number | undefined => {
      const raw = headers?.get?.(name);
      if (raw === null || raw === undefined || raw.trim() === '') return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    };
    const retrySeconds = num('retry-after');
    if (retrySeconds !== undefined && retrySeconds > 0) {
      return { ...parsed, retryAfter: retrySeconds * 1_000 };
    }
    const remaining = num('x-ratelimit-remaining');
    const resetMs = num('x-ratelimit-reset');
    if (remaining === 0 && resetMs !== undefined) {
      const delta = resetMs - Date.now();
      if (delta > 0) return { ...parsed, retryAfter: delta };
    }
    return parsed;
  }

  protected getBaseUrl(): string {
    return 'https://openrouter.ai/api';
  }

  protected getHeaders(): Record<string, string> {
    // CONN-1665 — per-key policy override: when the caller's key policy names
    // a dedicated env key for openrouter, ConnectorsService.execute wraps the
    // retry loop in the provider-key ALS context and this connector uses that
    // key instead of the shared OPENROUTER_API_KEY. The helper returns null
    // unless the active context is scoped to THIS provider, so a failover hop
    // to another connector inside the same context never sees the override.
    const apiKey = resolveOpenRouterApiKey();
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
  }

  protected buildRequestUrl(_request: ConnectorRequest): string {
    return `${this.getBaseUrl()}/v1/chat/completions`;
  }

  protected buildRequestBody(request: ConnectorRequest): unknown {
    const { messages, tools, tool_choice } = encodeStructuredChatPayload(request, {
      allowContentBlocks: true,
    });

    const body: Record<string, unknown> = {
      model: request.model || DEFAULT_MODEL,
      messages,
      ...(tools !== undefined ? { tools } : {}),
      ...(tool_choice !== undefined ? { tool_choice } : {}),
    };

    if (request.responseFormat?.type === 'json_object') {
      body.response_format = { type: 'json_object' };
    }

    if (request.extra?.max_tokens != null) {
      body.max_tokens = request.extra.max_tokens;
    }
    if (request.extra?.temperature != null) {
      body.temperature = request.extra.temperature;
    }
    if (request.extra?.top_p != null) {
      body.top_p = request.extra.top_p;
    }

    return body;
  }

  protected parseResponse(json: OpenRouterResponse, request: ConnectorRequest): ParsedApiOutput {
    const choice = json.choices?.[0];
    if (!choice) {
      return {
        text: '',
        model: json.model || request.model || DEFAULT_MODEL,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        isError: true,
        errorMessage: 'No choices in response',
      };
    }

    // #105 — fold additive reasoning into outputTokens so the subset invariant
    // holds and catalog metering bills reasoning exactly once.
    const usage = json.usage;
    const reasoningNorm = normalizeReasoningSubset({
      outputTokens: usage?.completion_tokens ?? 0,
      reasoningOutputTokens: usage?.completion_tokens_details?.reasoning_tokens ?? undefined,
    });
    const usageAndModelMeta = {
      model: json.model || request.model || DEFAULT_MODEL,
      inputTokens: usage?.prompt_tokens ?? 0,
      outputTokens: reasoningNorm.outputTokens,
      // CONN-0274 — `undefined` when the provider omits the block, which stays
      // distinct from a reported 0 all the way to the column. An absent block
      // therefore leaves the row exactly as it is today: this cannot regress.
      cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens ?? undefined,
      reasoningOutputTokens: reasoningNorm.reasoningOutputTokens,
      costUsd: usage?.total_cost ?? 0,
      ...(usage != null ? { providerUsage: { ...usage } } : {}),
      ...(usage == null ? { usageMissing: true as const } : {}),
    };

    let tool_calls: ConnectorToolCall[] | undefined;
    try {
      tool_calls = decodeOpenAiToolCalls(choice.message.tool_calls);
    } catch (err) {
      if (err instanceof ToolCallProtocolError) {
        return {
          text: '',
          ...usageAndModelMeta,
          isError: true,
          errorType: 'parse_error',
          errorMessage: err.message,
        };
      }
      throw err;
    }

    return {
      text: choice.message.content || '',
      ...(tool_calls !== undefined ? { tool_calls } : {}),
      ...usageAndModelMeta,
      isError: false,
    };
  }

  getCapabilities(): ConnectorCapabilities {
    return {
      name: 'openrouter',
      type: 'api',
      // CONN-0238: starts as the STATIC_MODELS floor; after refreshFreeModels() it is
      // REPLACED with all ~340 live models. modelMeta carries per-model free/pricing/
      // context (single source — `models` is derived from it).
      models: this._dynamicModels,
      modelMeta: this._dynamicModelMeta,
      freeModels: this._dynamicFreeModels,
      supportsStreaming: false,
      supportsJsonSchema: true,
      supportsTools: true,
      supportsStructuredMessages: true,
      maxTimeout: 300_000,
    };
  }
}
