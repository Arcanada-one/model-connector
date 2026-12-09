// ARCA-0011 — multi-modal prompt block. Aligned with Anthropic / OpenRouter
// canonical content-block shape. CLI connectors accept the union at DTO level
// but reject `ContentBlock[]` at runtime with `unsupported_modality` until
// per-CLI binary support lands (CONN-0209).
export type ContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'image_url';
      image_url: { url: string; detail?: 'auto' | 'low' | 'high' };
    };

export interface ConnectorRequest {
  prompt: string | ContentBlock[];
  model?: string;
  systemPrompt?: string;
  tools?: string[];
  maxTurns?: number;
  maxBudgetUsd?: number;
  effort?: 'low' | 'medium' | 'high';
  jsonSchema?: Record<string, unknown>;
  responseFormat?: { type: 'json_object' | 'text' };
  timeout?: number;
  // CONN-0243 — per-request override of the service-level retry budget. When set,
  // ConnectorsService.execute honors it over CONNECTOR_MAX_RETRIES. The failover
  // gateway passes 0 so the inner loop makes exactly one attempt and all retry/
  // advance logic lives in the outer free-first failover chain (no compounded backoff).
  maxRetries?: number;
  extra?: Record<string, unknown>;
}

export type ErrorAction = 'retry' | 'abort' | 'wait' | 'reauth';

export interface ConnectorError {
  type: string;
  message: string;
  /**
   * A2-207 — MILLISECONDS. This is what the field has always carried (the
   * breaker paths compute `nextRetryAt - Date.now()`, and perplexity converts
   * its `Retry-After` header seconds with `* 1_000`), and what README's error
   * table promises. It was NOT what two of our own clients read: both SDK
   * READMEs and the ARAS renderer printed it as seconds, so a 30 s cooldown
   * came out as "retry after 15681s".
   *
   * The unit of a published field is not changed under its readers, so the
   * figure stays in ms and {@link retryAfterSeconds} is the field a
   * seconds-shaped client should read.
   */
  retryAfter?: number;
  /**
   * A2-207 — the same delay in SECONDS, rounded up, emitted whenever
   * `retryAfter` is. A client that sleeps for this many seconds always waits
   * at least as long as the server asked, never less.
   */
  retryAfterSeconds?: number;
  retryable: boolean;
  recommendation: ErrorAction;
  details?: unknown;
}

/**
 * A2-207 — the only place a retry delay becomes wire fields. Producers hold the
 * delay in ms (the unit every internal computation uses) and call this, so the
 * two fields cannot drift apart or be emitted one without the other.
 */
export function retryAfterFields(delayMs: number): {
  retryAfter: number;
  retryAfterSeconds: number;
} {
  const ms = Math.max(0, Math.round(delayMs));
  return { retryAfter: ms, retryAfterSeconds: Math.ceil(ms / 1000) };
}

export interface ConnectorToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ConnectorResponse {
  id: string;
  connector: string;
  /**
   * The model the request was actually SERVED by, as the provider echoed it
   * back — not necessarily the id the caller asked for. See
   * {@link modelSubstituted}.
   */
  model: string;
  /**
   * A2-209 — the provider served this request under a different model id than
   * the caller requested, and said so itself.
   *
   * Providers keep retired ids alive as aliases. DeepSeek is the measured case
   * (2026-09-23, live API): `GET /models` lists exactly `deepseek-flash` and
   * `deepseek-v4-pro`, yet `deepseek-chat`, `deepseek-reasoner` and
   * `deepseek-v4-flash` all still return 200 with `"model": "deepseek-flash"`.
   * Requests did not fail, so nothing anywhere reported that a substitution had
   * happened — `model` simply carried the served id and the requested one was
   * lost. A caller pinning an id for reproducibility could not tell it had
   * stopped getting that model.
   *
   * This is a MEASUREMENT, not a prediction: it is emitted only when the
   * provider's own echoed `model` differs from `request.model`, never from a
   * local alias table that could drift from the provider's. A provider that
   * echoes no model at all yields no claim either way (field absent) rather
   * than a guessed one.
   *
   * Absent when the caller named no model, when the served id matches the
   * requested one, or when the provider echoed nothing — so responses that
   * involved no substitution keep their previous shape byte-for-byte.
   */
  modelSubstituted?: { requested: string; served: string };
  /**
   * #6664 — processing tier the provider reported for this attempt
   * (`standard` / `flex` / `batch` / `fast` / raw provider token). Normalized
   * with {@link import('../processing-tier').normalizeProcessingTier} before
   * it is written next to `model` on the request log row.
   */
  processingTier?: string;
  result: string;
  structured?: unknown;
  /**
   * C276/C303 — normalized OpenAI-compatible tool calls decoded from the
   * provider response (`choices[0].message.tool_calls`). Absent when the
   * provider returned no tool calls so legacy responses stay byte-identical.
   */
  tool_calls?: ConnectorToolCall[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    costUsd: number;
    /**
     * Input tokens the provider served from its cache (CONN-0272).
     *
     * A SUBSET of `inputTokens`, never an addition to it — that is how every
     * provider reports it, and treating it as separate would double-count the
     * prompt. Undefined means the provider did not report caching; 0 means it
     * reported a miss. The difference matters: the first cannot tell you
     * whether caching works, the second says it did not fire.
     */
    cachedInputTokens?: number;
    /**
     * Output tokens spent on reasoning rather than the visible answer
     * (CONN-0272). Billed at the output rate but absent from the reply the
     * customer reads, so a request can cost many times what its visible output
     * suggests. Included in `outputTokens` (a SUBSET, never an addition).
     * Connectors that receive an additive provider report MUST fold via
     * `normalizeReasoningSubset` (#105) before this field is persisted, so
     * `reasoningOutputTokens <= outputTokens` always holds and
     * `measureCostUsd` counts those tokens exactly once.
     */
    reasoningOutputTokens?: number;
    /**
     * AUP-CACHE-003 / DEC-AUP-0028 — prompt-cache WRITE tokens, when the
     * provider reports them (Anthropic `cache_creation_input_tokens`). NOT a
     * subset of `cachedInputTokens`: a cache write is billed at 1.25× / 2× the
     * base input rate, a cache read at 0.1× (0.025× on Fable/Mythos 5.1), so
     * folding writes into reads would misprice both. Included in `inputTokens`
     * (full input = uncached tail + writes + reads). Undefined = not reported.
     */
    cacheCreationInputTokens?: number;
    /** TTL breakdown of `cacheCreationInputTokens` when the provider reports it. */
    cacheCreation?: { ephemeral5mInputTokens?: number; ephemeral1hInputTokens?: number };
    /**
     * The provider's `usage` object copied VERBATIM (AUP-CACHE-003: "CONN never
     * fills a missing field"). The typed fields above are a derived view; this
     * is the record. Present only for connectors that opt in (anthropic).
     */
    providerUsage?: Record<string, unknown>;
    /**
     * The third verdict: the provider returned no `usage` at all. Set to true
     * (never to false, never with zeros standing in for the missing counts) so a
     * reader can distinguish "measured 0" from "not measured".
     */
    usageMissing?: true;
    /**
     * A2-295 — the token counts above are OURS, estimated from the prompt we
     * sent, because the attempt was aborted before the provider answered and no
     * `usage` object exists to read.
     *
     * The sibling of {@link usageMissing} and the opposite decision. Where the
     * provider answered but said nothing about usage, Model Connector reports
     * the silence. Where the provider never answered at all, the tokens are
     * nonetheless spent — it read the whole prompt — and reporting zero is a
     * false measurement rather than a missing one. So this path reports a
     * number and labels it as ours.
     *
     * Set to `true` only, never to `false`: a response without the key is one
     * whose counts came from the provider.
     *
     * Input only. Output tokens the provider may have generated before the
     * socket was cut are reported as 0 — an under-statement we can defend,
     * against an over-statement we could not.
     */
    estimated?: true;
    /**
     * `costUsd` split by what was billed for. Null when the split is unknown —
     * a provider invoice is a single number, and a fabricated split would be
     * indistinguishable from a measured one.
     */
    inputCostUsd?: number | null;
    outputCostUsd?: number | null;
    /**
     * A2-223 — WHERE `costUsd` came from, in the response and not only in the
     * usage log.
     *
     * `costUsd: 0` is ambiguous four ways — a free model, a request that
     * consumed nothing, a model whose price we never knew, and a lane where no
     * cash changes hands — and a client had no way to tell them apart. The
     * column `Request.costSource` has carried the distinction since ARAS-0058
     * (`connectors.service.ts`, `persistAndSettle`), but it was written to the
     * database and dropped from the reply, so a caller building a budget
     * receipt on `usage.costUsd` read a hard `0` and could only guess at it
     * from `inputCostUsd === null`. Measured 2026-09-23: 41 deepseek-flash
     * rows on one host settled at `$0.000000 / 'unpriced'` and every receipt
     * built on them said the calls were free; they were not ($0.501443 at
     * DeepSeek's published peak list price).
     *
     * ADDITIVE. Every existing field keeps its value and its meaning; a client
     * that does not read this key sees the response it saw before.
     *
     * @see import('../../billing/measured-cost').CostSource for the values.
     */
    costSource?: import('../../billing/measured-cost').CostSource;
    /**
     * A2-223 — present only when `costSource === 'subscription'`: what the
     * lane's tokens would have cost at API list price, for a lane where that
     * is not a bill anybody received. Null there means the CLI reported no
     * figure at all. See {@link import('../../billing/measured-cost').CostSource}.
     */
    notionalCostUsd?: number | null;
  };
  latencyMs: number;
  queueWaitMs?: number;
  attempt?: number;
  maxAttempts?: number;
  status: 'success' | 'error' | 'timeout' | 'rate_limited';
  error?: ConnectorError;
  // CONN-0089 — populated only when the request supplied `output_format`.
  // Null/undefined preserves byte-identity for legacy callers (V-AC-3).
  repair_report?: import('../output-guard/types').OutputGuardReport;
  firstDispatchObservation?: import('../first-dispatch-observation').FirstDispatchObservationV0;
  // AUP-CACHE-006 — the prompt-cache policy decision for a cache-claiming
  // request (observe: marked findings ride along; enforce: only a decision
  // that let the request through gets here — a refusal is `error.details`).
  // Absent for requests that claim no caching, so legacy responses keep their
  // byte-identical shape.
  promptCachePolicy?: import('../../prompt-cache/prompt-cache-policy').PromptCachePolicyDecision;
}

const ERROR_ACTION_MAP: Record<string, { retryable: boolean; recommendation: ErrorAction }> = {
  rate_limited: { retryable: true, recommendation: 'wait' },
  // A2-299 (split out of A2-295) — an aborted upstream attempt is NOT a free re-roll.
  //
  // It used to read `{ retryable: true, recommendation: 'retry' }`, and every
  // layer of the stack believed it: Model Connector retried the attempt itself
  // (`RETRYABLE_ERRORS` in `connectors.service.ts`, removed by the same change)
  // and the agent clients retried on top. Measured on a local test double
  // (A2-295): ONE `/execute` handed a 98 750-byte prompt to the provider TWICE,
  // and every one of those attempts was reported with `usage: 0`.
  //
  // The second attempt is the same prompt, to the same model, under the same
  // per-attempt budget the caller themselves sent — a bet that has already
  // lost once, and one the provider charges for whether it wins or not. What a
  // caller can usefully do instead (raise `timeout`, pick a faster model, or
  // stream) is not one of the four `ErrorAction` values, so the recommendation
  // is `abort` and `error.message` carries the actionable part.
  //
  // Narrow: `queue_timeout` — the request never left Model Connector's own
  // queue, so nothing was sent and nothing was consumed — is deliberately
  // unchanged and still `retryable`.
  timeout: { retryable: false, recommendation: 'abort' },
  server_error: { retryable: true, recommendation: 'retry' },
  json_parse_error: { retryable: true, recommendation: 'retry' },
  execution_error: { retryable: true, recommendation: 'retry' },
  queue_timeout: { retryable: true, recommendation: 'wait' },
  network_error: { retryable: true, recommendation: 'retry' },
  spawn_error: { retryable: true, recommendation: 'retry' },
  circuit_open: { retryable: false, recommendation: 'wait' },
  auth_error: { retryable: false, recommendation: 'reauth' },
  binary_not_found: { retryable: false, recommendation: 'abort' },
  validation_error: { retryable: false, recommendation: 'abort' },
  billing_error: { retryable: false, recommendation: 'abort' },
  credit_depleted: { retryable: false, recommendation: 'abort' },
  budget_exceeded: { retryable: false, recommendation: 'abort' },
  max_turns_exceeded: { retryable: false, recommendation: 'abort' },
  max_output_tokens: { retryable: false, recommendation: 'abort' },
  structured_output_error: { retryable: true, recommendation: 'retry' },
  parse_error: { retryable: true, recommendation: 'retry' },
  http_error: { retryable: true, recommendation: 'retry' },
  model_not_found: { retryable: false, recommendation: 'abort' },
  api_error: { retryable: true, recommendation: 'retry' },
  unsupported_modality: { retryable: false, recommendation: 'abort' },
  // Provider credential / policy configuration gap (e.g. OPENROUTER_API_KEY
  // unset). Not retryable: repeating the same request cannot create the key.
  config_error: { retryable: false, recommendation: 'abort' },
  policy_violation: { retryable: false, recommendation: 'abort' },
  // ARAS-0058 — idempotency outcomes.
  //
  // `idempotency_conflict` is the one entry here that is retryable: the first
  // request under this key is still running, so the answer genuinely may exist
  // shortly. Everything else is a caller-side fault that repeating cannot fix,
  // and a cascade must not hammer a depleted account or a mismatched key.
  idempotency_conflict: { retryable: true, recommendation: 'wait' },
  idempotency_key_reused: { retryable: false, recommendation: 'abort' },
  idempotency_replay_unavailable: { retryable: false, recommendation: 'abort' },
  dispatch_uncertain: { retryable: false, recommendation: 'abort' },
  request_cost_limit_exceeded: { retryable: false, recommendation: 'abort' },
};

export function classifyErrorAction(errorType: string): {
  retryable: boolean;
  recommendation: ErrorAction;
} {
  return ERROR_ACTION_MAP[errorType] ?? { retryable: false, recommendation: 'abort' };
}

export interface CircuitBreakerState {
  state: 'closed' | 'open' | 'half_open';
  consecutiveFailures: number;
  nextRetryAt?: number;
  lastErrorType: string | null;
}

export interface ConnectorStatus {
  name: string;
  healthy: boolean;
  version?: string;
  activeJobs: number;
  queuedJobs: number;
  rateLimitStatus: 'ok' | 'approaching' | 'limited';
  rateLimitResetsAt?: string;
  circuitBreaker?: CircuitBreakerState;
  circuitBreakers?: Record<string, CircuitBreakerState>;
}

// CONN-0238 — per-model metadata carried alongside the flat `models` id list.
// Lets one connector span multiple modalities (groq: chat + STT + TTS + moderation;
// grok: chat + image + video) and surface real pricing/context from the live
// `/models` API. Every field is optional: a connector that only knows ids emits
// `{ id }`; the catalog falls back to the connector-wide modality and null
// pricing/context. The catalog derives `models` from these metas, so the two never
// drift (consilium HIGH — single source of truth).
export interface ProviderModelMeta {
  id: string;
  /** Per-model modality; the catalog falls back to the connector default when omitted. */
  modality?: import('../dto/catalog.dto').ModelModality;
  /** Per-model free-tier flag (e.g. openrouter ':free'); overrides the connector free set. */
  free?: boolean;
  /** Normalised pricing from the provider's live /models API. Null = no machine price. */
  pricing?: import('../dto/catalog.dto').ModelPricing | null;
  /** Provider-published context window (tokens). */
  contextWindow?: number | null;
  /** Provider-published max output/completion tokens. */
  maxOutputTokens?: number | null;
}

export interface ConnectorCapabilities {
  name: string;
  // Transport — HOW we reach the provider. NOT the model modality (CONN-0232).
  type: 'cli' | 'api';
  models: string[];
  supportsStreaming: boolean;
  supportsJsonSchema: boolean;
  supportsTools: boolean;
  /**
   * C276/C303 — true ONLY for connectors with a proven, tested structured
   * `extra.messages` encoder and response decoder on `/connectors/:name/execute`.
   * Omitted or false fails closed in ConnectorsService before auth/egress.
   */
  supportsStructuredMessages?: boolean;
  maxTimeout: number;
  // CONN-0223 — optional field for connectors that expose a free tier.
  freeModels?: string[];
  // CONN-0232 — model modality (a.k.a `type` in the catalog DTO). Distinct from
  // transport `type` above. Defaults to 'chat' in the catalog when omitted; the
  // embedding connector sets 'embedding'. A string here (not the DTO enum) keeps
  // this interface free of a dto import; the catalog validates against the enum.
  modality?: import('../dto/catalog.dto').ModelModality;
  // CONN-0238 — per-model metadata (modality / free / pricing / context). When
  // present the catalog uses it per-model; when absent it falls back to the flat
  // `models` list + connector-wide `modality`. Derived from the same source as
  // `models` (see ProviderModelMeta) so they cannot drift.
  modelMeta?: ProviderModelMeta[];
}

export interface CircuitBreakerResetEntry {
  connector: string;
  model: string;
  previousState: 'closed' | 'open' | 'half_open';
}

// CONN-1646 — explicit, controlled evidence for one dynamic model-list
// observation. Failure reasons are deliberately finite so raw provider
// payloads, URLs, credentials, and database details cannot cross boundaries.
export type CatalogRefreshResult =
  | {
      status: 'success';
      source: 'provider-api';
      observedAt: Date;
    }
  | {
      status: 'failed';
      source: 'provider-api';
      checkedAt: Date;
      reason: 'http' | 'network' | 'parse' | 'empty' | 'unexpected' | 'auth';
    };

export interface IConnector {
  readonly name: string;
  readonly type: 'cli' | 'api';
  /**
   * A2-223 — how this connector is paid for; see
   * {@link import('../../billing/measured-cost').BillingLane}.
   *
   * Optional, and an absent value means `'api'` — the assumption every
   * connector was already metered under. Declared explicitly (rather than
   * derived from `type === 'cli'`) because the two are not the same question:
   * a CLI could front a metered API key, and an HTTP connector could front a
   * seat. `price-coverage.spec.ts` requires every `type: 'cli'` connector to
   * answer the question one way or the other, so a new CLI lane cannot inherit
   * the default by omission.
   */
  readonly billingLane?: import('../../billing/measured-cost').BillingLane;

  execute(request: ConnectorRequest): Promise<ConnectorResponse>;
  getStatus(): Promise<ConnectorStatus>;
  getCapabilities(): ConnectorCapabilities;
  resetCircuitBreaker(model?: string): CircuitBreakerResetEntry[];
  refreshCatalogModels?(): Promise<CatalogRefreshResult>;
}
