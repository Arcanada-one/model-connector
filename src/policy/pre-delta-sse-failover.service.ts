// C301 Control D — Default-OFF pre-first-delta SSE failover guard.
//
// Default OFF (`MC_PRE_DELTA_SSE_FAILOVER_ENABLED` must be explicitly `'true'`).
// Generic pure chat ONLY: NEVER relaxes strict-chat pinned single-send.
// Once `commitFirstDelta()` is called, ANY subsequent error (including thrown
// exceptions caught in a `catch` branch) MUST NOT fail over — emits/returns an
// explicit in-band terminal error `{ code: 'NETWORK_ERROR', partial: true, allow_failover: false }`
// so SSE outputs are never spliced across providers.

import { Injectable } from '@nestjs/common';

export const PRE_DELTA_SSE_FAILOVER_ENV_VAR = 'MC_PRE_DELTA_SSE_FAILOVER_ENABLED';

export type StreamLaneMode = 'generic_pure_chat' | 'strict_chat';

export type SseFailoverErrorClass =
  | 'POLICY_REFUSAL'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'RATE_LIMIT'
  | 'UPSTREAM_5XX'
  | 'STREAM_ABORTED'
  | 'QUOTA_EXCEEDED'
  | 'CIRCUIT_OPEN'
  | (string & {});

export interface PreDeltaSseFailoverOptions {
  env?: NodeJS.ProcessEnv;
  /**
   * Stream lane mode. Defaults to `'generic_pure_chat'`.
   * `'strict_chat'` NEVER permits SSE failover regardless of env flag.
   */
  mode?: StreamLaneMode;
}

export interface TerminalPartialSseError {
  code: 'NETWORK_ERROR';
  partial: true;
  allow_failover: false;
  reason: string;
}

export type SseFailoverDecisionCode =
  | 'ALLOW_FAILOVER'
  | 'NETWORK_ERROR'
  | 'POLICY_REFUSAL'
  | 'LANE_DISABLED'
  | 'STRICT_CHAT_PINNED'
  | 'NON_RETRYABLE_ERROR';

export interface SseFailoverDecision {
  allow_failover: boolean;
  partial: boolean;
  code: SseFailoverDecisionCode;
  http_status?: 403 | 502 | 503;
  reason: string;
  first_semantic_delta_committed: boolean;
  terminal_event?: TerminalPartialSseError;
}

export type GuardedAttemptOutcome<T> =
  | { ok: true; value: T; first_semantic_delta_committed: boolean }
  | { ok: false; decision: SseFailoverDecision; error: unknown };

const RETRYABLE_PRE_DELTA_ERRORS: ReadonlySet<string> = new Set([
  'NETWORK_ERROR',
  'TIMEOUT',
  'RATE_LIMIT',
  'UPSTREAM_5XX',
  'STREAM_ABORTED',
  'QUOTA_EXCEEDED',
  'CIRCUIT_OPEN',
  'SERVICE_UNAVAILABLE',
  'CONNECTION_RESET',
]);

function normalizeErrorClass(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  return value.trim().toUpperCase();
}

function buildPostDeltaTerminalDecision(): SseFailoverDecision {
  const terminal_event: TerminalPartialSseError = {
    code: 'NETWORK_ERROR',
    partial: true,
    allow_failover: false,
    reason:
      'Stream failed after first semantic delta was committed; failover forbidden to prevent spliced output.',
  };
  return {
    allow_failover: false,
    partial: true,
    code: 'NETWORK_ERROR',
    http_status: 502,
    reason: terminal_event.reason,
    first_semantic_delta_committed: true,
    terminal_event,
  };
}

/**
 * Per-stream guard tracking whether the first semantic delta has been committed.
 * Once `commitFirstDelta()` is invoked, failover is permanently forbidden for the
 * lifetime of the stream — including for exceptions caught in a `catch` branch.
 */
export class PreDeltaSseFailoverGuard {
  private firstSemanticDeltaCommitted = false;

  constructor(
    private readonly enabled: boolean,
    private readonly mode: StreamLaneMode = 'generic_pure_chat',
  ) {}

  isFirstSemanticDeltaCommitted(): boolean {
    return this.firstSemanticDeltaCommitted;
  }

  /**
   * Marks the first semantic SSE delta as committed to the client.
   * Monotonic: once committed, cannot be reverted.
   */
  commitFirstDelta(): void {
    this.firstSemanticDeltaCommitted = true;
  }

  /**
   * Evaluates a stream/provider error and returns whether failover is permitted.
   */
  evaluateError(errorClass: SseFailoverErrorClass): SseFailoverDecision {
    if (this.firstSemanticDeltaCommitted) {
      return buildPostDeltaTerminalDecision();
    }

    if (!this.enabled) {
      return {
        allow_failover: false,
        partial: false,
        code: 'LANE_DISABLED',
        reason: 'Pre-delta SSE failover is disabled by default.',
        first_semantic_delta_committed: false,
      };
    }

    if (this.mode === 'strict_chat') {
      return {
        allow_failover: false,
        partial: false,
        code: 'STRICT_CHAT_PINNED',
        reason: 'Strict-chat pinned single-send never permits SSE failover.',
        first_semantic_delta_committed: false,
      };
    }

    const normalized = normalizeErrorClass(errorClass);
    if (normalized === 'POLICY_REFUSAL') {
      return {
        allow_failover: false,
        partial: false,
        code: 'POLICY_REFUSAL',
        http_status: 403,
        reason: 'Terminal POLICY_REFUSAL (403) forbids pre-delta SSE failover.',
        first_semantic_delta_committed: false,
      };
    }

    if (RETRYABLE_PRE_DELTA_ERRORS.has(normalized)) {
      return {
        allow_failover: true,
        partial: false,
        code: 'ALLOW_FAILOVER',
        reason: `Pre-delta retryable error (${normalized}); failover to next eligible candidate permitted.`,
        first_semantic_delta_committed: false,
      };
    }

    return {
      allow_failover: false,
      partial: false,
      code: 'NON_RETRYABLE_ERROR',
      reason: `Error class '${normalized || 'UNKNOWN'}' is not eligible for pre-delta SSE failover.`,
      first_semantic_delta_committed: false,
    };
  }

  /**
   * Evaluates a thrown exception caught inside a `catch` branch.
   * After `commitFirstDelta()`, unconditionally returns
   * `{ code: 'NETWORK_ERROR', partial: true, allow_failover: false }`.
   */
  evaluateThrownError(
    _error: unknown,
    errorClass: SseFailoverErrorClass = 'NETWORK_ERROR',
  ): SseFailoverDecision {
    if (this.firstSemanticDeltaCommitted) {
      return buildPostDeltaTerminalDecision();
    }
    return this.evaluateError(errorClass);
  }

  /**
   * Executes a single streaming attempt under the guard. Any thrown exception
   * caught in the `catch` branch is evaluated against `firstSemanticDeltaCommitted`
   * so post-delta exceptions never trigger failover.
   */
  async runAttempt<T>(
    attemptFn: (commitFirstDelta: () => void) => Promise<T>,
    classifyError: (error: unknown) => SseFailoverErrorClass = () => 'NETWORK_ERROR',
  ): Promise<GuardedAttemptOutcome<T>> {
    try {
      const value = await attemptFn(() => this.commitFirstDelta());
      return {
        ok: true,
        value,
        first_semantic_delta_committed: this.firstSemanticDeltaCommitted,
      };
    } catch (error) {
      const decision = this.evaluateThrownError(error, classifyError(error));
      return {
        ok: false,
        decision,
        error,
      };
    }
  }
}

@Injectable()
export class PreDeltaSseFailoverService {
  /**
   * Default-off control gate. Returns `true` ONLY when
   * `MC_PRE_DELTA_SSE_FAILOVER_ENABLED === 'true'`.
   */
  isEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return env[PRE_DELTA_SSE_FAILOVER_ENV_VAR] === 'true';
  }

  /**
   * Creates an isolated per-stream failover guard.
   */
  createStreamGuard(options: PreDeltaSseFailoverOptions = {}): PreDeltaSseFailoverGuard {
    const env = options.env ?? process.env;
    const mode: StreamLaneMode = options.mode ?? 'generic_pure_chat';
    return new PreDeltaSseFailoverGuard(this.isEnabled(env), mode);
  }
}
