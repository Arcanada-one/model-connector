import { spawn } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { mkdtemp, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  CircuitBreakerResetEntry,
  ConnectorCapabilities,
  ConnectorRequest,
  ConnectorResponse,
  ConnectorStatus,
  IConnector,
  classifyErrorAction,
  retryAfterFields,
} from './interfaces/connector.interface';
import { resolveAttemptBudget } from './attempt-budget';
import { getConfig } from '../config/env.schema';
import { CircuitOpenError } from '../core/resilience/circuit-breaker';
import { CircuitBreakerManager } from '../core/resilience/circuit-breaker-manager';
import { normalizeReasoningSubset } from './normalize-reasoning-usage';
import { buildProviderCliEnv } from './provider-cli-env';

export class QueueTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`Queue wait timeout after ${timeoutMs}ms`);
    this.name = 'QueueTimeoutError';
  }
}

/**
 * A2-210 — the CLI half of "a timeout is reported as something else".
 *
 * `spawnProcess` handed `timeout` to `child_process.spawn` and then rejected
 * with `Process timeout after Nms` from the `error` handler, on
 * `err.code === 'ETIMEDOUT'`. Node does not do that. Measured on v24.20.0:
 *
 *   spawn('sleep', ['30'], { timeout: 300 })
 *     -> no 'error' event; 'close' with code=null, signal='SIGTERM'
 *
 * So the timeout RESOLVED as an ordinary failed run (`exitCode: 1`, empty
 * stderr), `classifyError('')` called it `execution_error`, and the catch block
 * in `execute` — including #139's rule about whose budget expired — was never
 * entered at all. The kill is performed here instead, where the reason for it
 * is known, and reported as itself.
 */
export class ProcessTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`Process timeout after ${timeoutMs}ms`);
    this.name = 'ProcessTimeoutError';
  }
}

export class Semaphore {
  private current = 0;
  private queue: Array<() => void> = [];
  constructor(private readonly max: number) {}

  async acquire(timeoutMs?: number): Promise<void> {
    if (this.current < this.max) {
      this.current++;
      return;
    }

    if (timeoutMs === undefined) {
      return new Promise<void>((resolve) => this.queue.push(resolve));
    }

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new QueueTimeoutError(timeoutMs));
      }, timeoutMs);

      const entry = () => {
        clearTimeout(timer);
        resolve();
      };
      this.queue.push(entry);
    });
  }

  release(): void {
    this.current--;
    const next = this.queue.shift();
    if (next) {
      this.current++;
      next();
    }
  }

  get pending(): number {
    return this.queue.length;
  }

  get active(): number {
    return this.current;
  }
}

export interface ParsedCliOutput {
  text: string;
  structured?: unknown;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /**
   * Cost as the PROVIDER reported it, or 0 when it reports none. See the same
   * field on {@link ParsedApiOutput}: 0 means "unreported", not "free", and
   * `ConnectorsService.meterCost()` (ARAS-0058) does the pricing.
   */
  costUsd: number;
  /**
   * Cache and reasoning counts, when the CLI reports them (CONN-0272).
   *
   * These were previously parsed and discarded: this interface had nowhere to
   * put them, so codex buried them in `structured` and claude-code declared
   * them in its usage type and never read them. Both are subsets of the
   * corresponding total.
   */
  cachedInputTokens?: number;
  reasoningOutputTokens?: number;
  /**
   * AUP-CACHE-003 / DEC-AUP-0028 R3 (A3 extends it to the CLI lane) — the
   * same honest passthrough {@link ParsedApiOutput} carries: cache WRITE
   * tokens separately from reads, the TTL breakdown, the provider's `usage`
   * object verbatim, and `usageMissing` when the CLI reported no usage at
   * all (never zeros standing in for "not reported").
   */
  cacheCreationInputTokens?: number;
  cacheCreation?: { ephemeral5mInputTokens?: number; ephemeral1hInputTokens?: number };
  providerUsage?: Record<string, unknown>;
  usageMissing?: true;
  isError: boolean;
  errorType?: string;
  errorMessage?: string;
}

export interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export abstract class BaseCliConnector implements IConnector {
  readonly type = 'cli' as const;
  abstract readonly name: string;

  protected activeJobs = 0;
  private _semaphore?: Semaphore;
  private _cbManager?: CircuitBreakerManager;

  protected get semaphore(): Semaphore {
    if (!this._semaphore) {
      try {
        const config = getConfig();
        const envKey =
          `${this.name.toUpperCase().replace(/-/g, '_')}_MAX_CONCURRENCY` as keyof typeof config;
        const limit = (config[envKey] as number | undefined) ?? config.CONNECTOR_MAX_CONCURRENCY;
        this._semaphore = new Semaphore(limit);
      } catch {
        this._semaphore = new Semaphore(4);
      }
    }
    return this._semaphore;
  }

  protected getQueueTimeout(): number {
    try {
      return getConfig().CONNECTOR_QUEUE_TIMEOUT_MS;
    } catch {
      return 60_000;
    }
  }

  /** A2-207 — the per-attempt budget. See BaseApiConnector.getTimeout(). */
  protected getTimeout(): number {
    const envKey = `${this.name.toUpperCase().replace(/-/g, '_')}_TIMEOUT_MS`;
    const perConnector = Number(process.env[envKey]);
    if (Number.isFinite(perConnector) && perConnector > 0) return perConnector;
    try {
      return getConfig().CONNECTOR_TIMEOUT_MS;
    } catch {
      return 120_000;
    }
  }

  /** A2-210 — see BaseApiConnector.advertisedMaxTimeout(). */
  protected advertisedMaxTimeout(): number | undefined {
    try {
      return this.getCapabilities().maxTimeout;
    } catch {
      return undefined;
    }
  }

  protected get cbManager(): CircuitBreakerManager {
    if (!this._cbManager) {
      try {
        const config = getConfig();
        this._cbManager = new CircuitBreakerManager(
          this.name,
          config.CIRCUIT_BREAKER_THRESHOLD,
          config.CIRCUIT_BREAKER_COOLDOWN_MS,
        );
      } catch {
        this._cbManager = new CircuitBreakerManager(this.name, 5, 30_000);
      }
    }
    return this._cbManager;
  }

  /** @internal For testing only — override the concurrency limit */
  setSemaphore(max: number): void {
    this._semaphore = new Semaphore(max);
  }

  protected abstract getBinaryPath(): string;
  protected abstract buildArgs(request: ConnectorRequest): string[];
  protected abstract parseOutput(
    stdout: string,
    stderr: string,
    request: ConnectorRequest,
  ): ParsedCliOutput;
  abstract getCapabilities(): ConnectorCapabilities;

  // ARCA-0011 — connectors opt into multimodal `ContentBlock[]` prompts.
  // CLI connectors keep the default `false` and reject at runtime; only
  // openrouter overrides to `true` in Phase 1.
  protected get supportsContentBlocks(): boolean {
    return false;
  }

  async execute(request: ConnectorRequest): Promise<ConnectorResponse> {
    const id = randomUUID();

    if (Array.isArray(request.prompt) && !this.supportsContentBlocks) {
      const action = classifyErrorAction('unsupported_modality');
      return {
        id,
        connector: this.name,
        model: request.model || 'unknown',
        result: '',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
        latencyMs: 0,
        queueWaitMs: 0,
        status: 'error',
        error: {
          type: 'unsupported_modality',
          message: `Connector '${this.name}' does not accept ContentBlock[] prompts`,
          ...action,
        },
      };
    }

    // Circuit breaker check (per-model)
    const modelCb = this.cbManager.getCircuitBreaker(request.model ?? '');
    try {
      modelCb.check();
    } catch (err) {
      if (err instanceof CircuitOpenError) {
        const action = classifyErrorAction('circuit_open');
        return {
          id,
          connector: this.name,
          model: request.model || 'unknown',
          result: '',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
          latencyMs: 0,
          queueWaitMs: 0,
          status: 'error',
          error: {
            type: 'circuit_open',
            message: err.message,
            ...retryAfterFields(err.nextRetryAt - Date.now()),
            ...action,
          },
        };
      }
      throw err;
    }

    const queueStart = Date.now();

    try {
      await this.semaphore.acquire(this.getQueueTimeout());
    } catch (err) {
      if (err instanceof QueueTimeoutError) {
        const action = classifyErrorAction('queue_timeout');
        return {
          id,
          connector: this.name,
          model: request.model || 'unknown',
          result: '',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
          latencyMs: Date.now() - queueStart,
          queueWaitMs: Date.now() - queueStart,
          status: 'error',
          error: {
            type: 'queue_timeout',
            message: err.message,
            ...action,
          },
        };
      }
      throw err;
    }

    const queueWaitMs = Date.now() - queueStart;
    // A2-207 — same knob, same precedence as BaseApiConnector.getTimeout():
    // request.timeout > CONNECTOR_TIMEOUT_MS > 120 000. The literal that stood
    // here read no configuration at all.
    // A2-210 — and the advertised `maxTimeout` ceiling over both, shared with
    // the API lane so the two cannot drift. See resolveAttemptBudget.
    const { timeoutMs: timeout, callerBudgetIsShorter } = resolveAttemptBudget(
      request.timeout,
      this.getTimeout(),
      this.advertisedMaxTimeout(),
    );
    const start = Date.now();

    // CWD isolation: spawn from temp dir to prevent CLI workspace scanning
    const cwdPath = await mkdtemp(join(tmpdir(), `${this.name}_`));

    this.activeJobs++;
    try {
      const { stdout, stderr, exitCode } = await this.spawnProcess(
        this.getBinaryPath(),
        this.buildArgs(request),
        timeout,
        this.getEnv(request),
        cwdPath,
      );

      const latencyMs = Date.now() - start;
      const parsed = this.parseOutput(stdout, stderr, request);
      // #105 — belt-and-suspenders: enforce subset even if a connector forgets.
      const reasoningNorm = normalizeReasoningSubset({
        outputTokens: parsed.outputTokens,
        reasoningOutputTokens: parsed.reasoningOutputTokens,
      });

      const base: ConnectorResponse = {
        id,
        connector: this.name,
        model: parsed.model || request.model || 'unknown',
        result: parsed.text,
        structured: parsed.structured,
        usage: {
          inputTokens: parsed.inputTokens,
          outputTokens: reasoningNorm.outputTokens,
          totalTokens: parsed.inputTokens + reasoningNorm.outputTokens,
          costUsd: parsed.costUsd,
          // CONN-0272 — forwarded only when the provider reported them.
          // `undefined` (provider is silent) and `0` (provider reported a miss)
          // are different facts and are kept different all the way to the row.
          cachedInputTokens: parsed.cachedInputTokens,
          reasoningOutputTokens: reasoningNorm.reasoningOutputTokens,
          // DEC-AUP-0028 R3/A3 — forwarded only when the CLI reported them;
          // same shape and same rule as BaseApiConnector.
          ...(parsed.cacheCreationInputTokens !== undefined
            ? { cacheCreationInputTokens: parsed.cacheCreationInputTokens }
            : {}),
          ...(parsed.cacheCreation !== undefined ? { cacheCreation: parsed.cacheCreation } : {}),
          ...(parsed.providerUsage !== undefined ? { providerUsage: parsed.providerUsage } : {}),
          ...(parsed.usageMissing ? { usageMissing: true as const } : {}),
        },
        latencyMs,
        queueWaitMs,
        status: 'success',
      };

      if (parsed.isError || (exitCode !== 0 && !parsed.text)) {
        const errorType = parsed.errorType
          ? parsed.errorType
          : this.classifyError(parsed.errorMessage || stderr, exitCode);
        const action = classifyErrorAction(errorType);
        base.status = errorType === 'rate_limited' ? 'rate_limited' : 'error';
        base.error = {
          type: errorType,
          message: parsed.errorMessage || stderr.slice(0, 500),
          ...action,
        };
        modelCb.recordFailure(errorType);
      } else {
        modelCb.recordSuccess();
      }

      return base;
    } catch (err) {
      const latencyMs = Date.now() - start;
      const message = err instanceof Error ? err.message : String(err);
      // A2-210 — a typed error, not a substring of a message we do not own.
      // The substring test is kept as a fallback for connectors that override
      // `spawnProcess` and reject with their own worded timeout.
      const isTimeout = err instanceof ProcessTimeoutError || message.includes('timeout');
      const errorType = isTimeout ? 'timeout' : 'spawn_error';
      const action = classifyErrorAction(errorType);
      // A2-207 — a caller whose own, shorter budget expired is not evidence
      // about this CLI's health; see BaseApiConnector.execute for the rule and
      // why it is drawn this narrowly.
      if (!(errorType === 'timeout' && callerBudgetIsShorter)) {
        modelCb.recordFailure(errorType);
      }
      return {
        id,
        connector: this.name,
        model: request.model || 'unknown',
        result: '',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
        latencyMs,
        queueWaitMs,
        status: isTimeout ? 'timeout' : 'error',
        error: { type: errorType, message, ...action },
      };
    } finally {
      this.activeJobs--;
      this.semaphore.release();
      rm(cwdPath, { recursive: true, force: true }).catch(() => {});
    }
  }

  async getStatus(): Promise<ConnectorStatus> {
    const { aggregate, perModel } = this.cbManager.getStates();
    return {
      name: this.name,
      healthy: aggregate.state !== 'open',
      activeJobs: this.activeJobs,
      queuedJobs: this.semaphore.pending,
      rateLimitStatus: 'ok',
      circuitBreaker: aggregate,
      circuitBreakers: perModel,
    };
  }

  resetCircuitBreaker(model?: string): CircuitBreakerResetEntry[] {
    const results = model
      ? [this.cbManager.resetModel(model)].filter(Boolean)
      : this.cbManager.resetAll();
    return results.map((r) => ({
      connector: this.name,
      model: r!.model,
      previousState: r!.previousState,
    }));
  }

  protected getEnv(_request: ConnectorRequest): Record<string, string> {
    return {};
  }

  protected spawnProcess(
    binary: string,
    args: string[],
    timeout: number,
    env: Record<string, string>,
    cwd?: string,
  ): Promise<SpawnResult> {
    return new Promise((resolve, reject) => {
      // A2-210 — the deadline is enforced here rather than by spawn's `timeout`
      // option, so that the kill is DISTINGUISHABLE from any other death of the
      // child. Both kill the same way (SIGTERM, spawn's own default), but
      // spawn's option leaves behind a plain `close` that is indistinguishable
      // from a crash — see {@link ProcessTimeoutError}.
      const proc = spawn(binary, args, {
        env: buildProviderCliEnv(this.name, process.env, env),
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(cwd && { cwd }),
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const deadline = setTimeout(() => {
        timedOut = true;
        proc.kill('SIGTERM');
      }, timeout);

      proc.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      proc.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      proc.on('close', (code) => {
        clearTimeout(deadline);
        if (timedOut) {
          reject(new ProcessTimeoutError(timeout));
          return;
        }
        resolve({ stdout, stderr, exitCode: code ?? 1 });
      });

      proc.on('error', (err) => {
        clearTimeout(deadline);
        if ((err as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
          reject(new ProcessTimeoutError(timeout));
        } else {
          reject(err);
        }
      });
    });
  }

  protected classifyError(message: string, exitCode: number): string {
    const lower = message.toLowerCase();
    if (lower.includes('rate limit') || lower.includes('overloaded') || lower.includes('429')) {
      return 'rate_limited';
    }
    if (lower.includes('unauthorized') || lower.includes('not logged in')) {
      return 'auth_error';
    }
    if (lower.includes('timeout') || lower.includes('timed out')) {
      return 'timeout';
    }
    if (exitCode === 127) {
      return 'binary_not_found';
    }
    return 'execution_error';
  }

  protected buildPromptWithJsonMode(request: ConnectorRequest): string {
    const jsonInstruction =
      'You must respond with valid JSON only. No markdown, no code fences, no explanation — output raw JSON.';

    // CLI connectors reject ContentBlock[] earlier with `unsupported_modality`
    // (per-CLI runtime guard); this helper is only invoked on string prompts.
    if (typeof request.prompt !== 'string') {
      throw new Error('buildPromptWithJsonMode requires string prompt');
    }

    if (request.responseFormat?.type === 'json_object') {
      return `${jsonInstruction}\n\n${request.prompt}`;
    }
    return request.prompt;
  }

  protected buildSystemPromptWithJsonMode(request: ConnectorRequest): string | undefined {
    const jsonInstruction =
      'You must respond with valid JSON only. No markdown, no code fences, no explanation — output raw JSON.';

    const needsJsonMode = request.responseFormat?.type === 'json_object' && !request.jsonSchema;

    if (needsJsonMode && request.systemPrompt) {
      return `${jsonInstruction}\n\n${request.systemPrompt}`;
    }
    if (needsJsonMode) {
      return jsonInstruction;
    }
    return request.systemPrompt;
  }

  static hashPrompt(prompt: string): string {
    return createHash('sha256').update(prompt).digest('hex');
  }

  // ARCA-0011 — accept string | ContentBlock[] for hashing/logging. For block
  // arrays, hash the JSON serialization and report total text length across
  // all text blocks + image-block markers. Raw image bytes never enter logs.
  static promptDigest(prompt: ConnectorRequest['prompt']): {
    promptHash: string;
    promptLength: number;
  } {
    if (typeof prompt === 'string') {
      return {
        promptHash: BaseCliConnector.hashPrompt(prompt),
        promptLength: prompt.length,
      };
    }
    const serialized = JSON.stringify(prompt);
    let length = 0;
    for (const block of prompt) {
      if (block.type === 'text') {
        length += block.text.length;
      } else {
        length += `[image:${block.image_url.detail ?? 'auto'}]`.length;
      }
    }
    return {
      promptHash: createHash('sha256').update(serialized).digest('hex'),
      promptLength: length,
    };
  }
}
