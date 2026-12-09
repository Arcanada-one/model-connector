// C301 Control D — Default-OFF pre-first-delta SSE failover guard unit tests.

import { describe, it, expect, beforeEach } from 'vitest';
import {
  PreDeltaSseFailoverService,
  PRE_DELTA_SSE_FAILOVER_ENV_VAR,
} from './pre-delta-sse-failover.service';

const ENABLED_ENV: NodeJS.ProcessEnv = { [PRE_DELTA_SSE_FAILOVER_ENV_VAR]: 'true' };

describe('PreDeltaSseFailoverService (C301 Control D)', () => {
  let service: PreDeltaSseFailoverService;

  beforeEach(() => {
    service = new PreDeltaSseFailoverService();
  });

  it('defaults to OFF and forbids pre-delta failover unless MC_PRE_DELTA_SSE_FAILOVER_ENABLED === "true"', () => {
    expect(service.isEnabled({})).toBe(false);
    expect(service.isEnabled({ [PRE_DELTA_SSE_FAILOVER_ENV_VAR]: 'false' })).toBe(false);
    expect(service.isEnabled(ENABLED_ENV)).toBe(true);

    const guard = service.createStreamGuard({ env: {} });
    const decision = guard.evaluateError('NETWORK_ERROR');
    expect(decision.allow_failover).toBe(false);
    expect(decision.partial).toBe(false);
    expect(decision.code).toBe('LANE_DISABLED');
    expect(decision.first_semantic_delta_committed).toBe(false);
  });

  it('never relaxes strict-chat pinned single-send even when the env flag is enabled', () => {
    const strictGuard = service.createStreamGuard({ env: ENABLED_ENV, mode: 'strict_chat' });
    const decision = strictGuard.evaluateError('TIMEOUT');
    expect(decision.allow_failover).toBe(false);
    expect(decision.partial).toBe(false);
    expect(decision.code).toBe('STRICT_CHAT_PINNED');
  });

  it('allows failover on retryable transport/provider errors before first semantic delta is committed', () => {
    const guard = service.createStreamGuard({ env: ENABLED_ENV, mode: 'generic_pure_chat' });
    expect(guard.isFirstSemanticDeltaCommitted()).toBe(false);

    for (const errClass of ['NETWORK_ERROR', 'TIMEOUT', 'RATE_LIMIT', 'UPSTREAM_5XX'] as const) {
      const decision = guard.evaluateError(errClass);
      expect(decision.allow_failover).toBe(true);
      expect(decision.partial).toBe(false);
      expect(decision.code).toBe('ALLOW_FAILOVER');
      expect(decision.first_semantic_delta_committed).toBe(false);
    }
  });

  it('forbids pre-delta failover on terminal POLICY_REFUSAL (403)', () => {
    const guard = service.createStreamGuard({ env: ENABLED_ENV });
    const decision = guard.evaluateError('POLICY_REFUSAL');
    expect(decision.allow_failover).toBe(false);
    expect(decision.partial).toBe(false);
    expect(decision.code).toBe('POLICY_REFUSAL');
    expect(decision.http_status).toBe(403);
    expect(decision.first_semantic_delta_committed).toBe(false);
  });

  it('forbids failover after commitFirstDelta() on stream errors and returns explicit in-band terminal error with partial: true', () => {
    const guard = service.createStreamGuard({ env: ENABLED_ENV });
    guard.commitFirstDelta();
    expect(guard.isFirstSemanticDeltaCommitted()).toBe(true);

    const decision = guard.evaluateError('RATE_LIMIT');
    expect(decision.allow_failover).toBe(false);
    expect(decision.partial).toBe(true);
    expect(decision.code).toBe('NETWORK_ERROR');
    expect(decision.first_semantic_delta_committed).toBe(true);
    expect(decision.terminal_event).toMatchObject({
      code: 'NETWORK_ERROR',
      partial: true,
      allow_failover: false,
    });
  });

  it('forbids failover after commitFirstDelta() on thrown exceptions caught in a catch branch (zero spliced outputs)', async () => {
    const guard = service.createStreamGuard({ env: ENABLED_ENV });

    const outcome = await guard.runAttempt(
      async (commitFirstDelta) => {
        commitFirstDelta();
        throw new Error('ECONNRESET mid-stream socket drop');
      },
      () => 'TIMEOUT',
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.decision.code).toBe('NETWORK_ERROR');
      expect(outcome.decision.partial).toBe(true);
      expect(outcome.decision.allow_failover).toBe(false);
      expect(outcome.decision.first_semantic_delta_committed).toBe(true);
      expect(outcome.decision.terminal_event).toMatchObject({
        code: 'NETWORK_ERROR',
        partial: true,
        allow_failover: false,
      });
    }
  });

  it('allows failover on thrown pre-delta exception in runAttempt when error is retryable', async () => {
    const guard = service.createStreamGuard({ env: ENABLED_ENV });

    const outcome = await guard.runAttempt(
      async () => {
        throw new Error('connect ETIMEDOUT before headers');
      },
      () => 'TIMEOUT',
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.decision.allow_failover).toBe(true);
      expect(outcome.decision.partial).toBe(false);
      expect(outcome.decision.code).toBe('ALLOW_FAILOVER');
      expect(outcome.decision.first_semantic_delta_committed).toBe(false);
    }
  });
});
