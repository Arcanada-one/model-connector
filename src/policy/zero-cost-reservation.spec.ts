// C287 Control B + C292 physical-attempt accounting + C293 Redis Lua atomic
// dual-phase reservation & epoch-fenced circuit breaker unit tests.

import { describe, it, expect, beforeEach } from 'vitest';
import {
  ZeroCostReservationService,
  ZERO_COST_RESERVATION_ENV_VAR,
  MAX_RESERVATION_TTL_MS,
  RESERVE_LUA,
  RECONCILE_LUA,
  CIRCUIT_TRANSITION_LUA,
  buildReservationKeys,
  type ReservationStoreClient,
  type ZeroCostReserveRequest,
} from './zero-cost-reservation.service';

const ENABLED_ENV: NodeJS.ProcessEnv = { [ZERO_COST_RESERVATION_ENV_VAR]: 'true' };

const BASE_SCOPE = {
  provider: 'google',
  account_id: 'acct-free-01',
  model_id: 'gemini-2.5-flash:free',
};

/**
 * Deterministic in-memory Lua-semantic Redis double for unit testing without a
 * live Redis server. Mirrors `RESERVE_LUA`, `RECONCILE_LUA`, and
 * `CIRCUIT_TRANSITION_LUA` semantics using an internal Redis server clock.
 */
class InMemoryReservationRedis implements ReservationStoreClient {
  private readonly hashes = new Map<string, Map<string, string>>();
  private readonly expiresAt = new Map<string, number>();
  public redisTimeMs: number;
  public evalCalls = 0;

  constructor(initialTimeMs = 1_700_000_000_000) {
    this.redisTimeMs = initialTimeMs;
  }

  advanceTimeMs(deltaMs: number): void {
    this.redisTimeMs += deltaMs;
  }

  getHash(key: string): Record<string, string> | null {
    this.purgeIfExpired(key);
    const h = this.hashes.get(key);
    if (!h) return null;
    return Object.fromEntries(h.entries());
  }

  private purgeIfExpired(key: string): void {
    const exp = this.expiresAt.get(key);
    if (exp !== undefined && this.redisTimeMs >= exp) {
      this.hashes.delete(key);
      this.expiresAt.delete(key);
    }
  }

  private hget(key: string, field: string): string | undefined {
    this.purgeIfExpired(key);
    return this.hashes.get(key)?.get(field);
  }

  private hset(key: string, entries: Record<string, string>): void {
    this.purgeIfExpired(key);
    let h = this.hashes.get(key);
    if (!h) {
      h = new Map();
      this.hashes.set(key, h);
    }
    for (const [k, v] of Object.entries(entries)) {
      h.set(k, v);
    }
  }

  private exists(key: string): boolean {
    this.purgeIfExpired(key);
    return this.hashes.has(key);
  }

  private pexpire(key: string, ttlMs: number): void {
    this.expiresAt.set(key, this.redisTimeMs + ttlMs);
  }

  async eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown> {
    this.evalCalls += 1;
    const keys = args.slice(0, numkeys).map(String);
    const argv = args.slice(numkeys).map(String);
    const nowMs = this.redisTimeMs;

    if (script === RESERVE_LUA) {
      const [circuitKey, quotaKey, reservationKey] = keys;
      const rpmLimit = Number(argv[0]);
      const tpmLimit = Number(argv[1]);
      const rpdLimit = Number(argv[2]);
      const estimatedTokens = Number(argv[3]);
      const reservationId = argv[4];
      const logicalRequestId = argv[5];
      const routeIntentKey = argv[6];
      const physicalAttemptId = argv[7];
      const reservationTtlMs = Number(argv[8]);
      const expectedEpochRaw = argv[9];

      const circuitState = this.hget(circuitKey, 'state') ?? 'CLOSED';
      const circuitEpoch = Number(this.hget(circuitKey, 'epoch') ?? '0');
      const cooldownUntilMs = Number(this.hget(circuitKey, 'cooldown_until_ms') ?? '0');
      let halfOpenProbe = this.hget(circuitKey, 'half_open_probe_id') ?? '';
      const halfOpenProbeExpiresAtMs = Number(
        this.hget(circuitKey, 'half_open_probe_expires_at_ms') ?? '0',
      );

      if (circuitState === 'OPEN') {
        return [
          'DENY',
          'CIRCUIT_OPEN',
          String(circuitEpoch),
          String(nowMs),
          String(cooldownUntilMs),
        ];
      }
      if (circuitState === 'HALF_OPEN') {
        if (expectedEpochRaw !== '' && Number(expectedEpochRaw) !== circuitEpoch) {
          return ['DENY', 'CIRCUIT_EPOCH_MISMATCH', String(circuitEpoch), String(nowMs)];
        }
        if (halfOpenProbe !== '' && nowMs >= halfOpenProbeExpiresAtMs) {
          this.hset(circuitKey, {
            half_open_probe_id: '',
            half_open_probe_expires_at_ms: '0',
          });
          halfOpenProbe = '';
        }
        if (halfOpenProbe !== '') {
          return ['DENY', 'CIRCUIT_HALF_OPEN_BUSY', String(circuitEpoch), String(nowMs)];
        }
      }
      if (this.exists(reservationKey)) {
        return ['DENY', 'DUPLICATE_RESERVATION', String(circuitEpoch), String(nowMs)];
      }

      const minWin = Math.floor(nowMs / 60_000);
      const dayWin = Math.floor(nowMs / 86_400_000);

      const storedMinWin = Number(this.hget(quotaKey, 'min_window') ?? '-1');
      let rpmUsed = 0;
      let tpmUsed = 0;
      if (storedMinWin === minWin) {
        rpmUsed = Number(this.hget(quotaKey, 'rpm_used') ?? '0');
        tpmUsed = Number(this.hget(quotaKey, 'tpm_used') ?? '0');
      }

      const storedDayWin = Number(this.hget(quotaKey, 'day_window') ?? '-1');
      let rpdUsed = 0;
      if (storedDayWin === dayWin) {
        rpdUsed = Number(this.hget(quotaKey, 'rpd_used') ?? '0');
      }

      if (rpmUsed + 1 > rpmLimit) {
        return ['DENY', 'QUOTA_EXCEEDED', 'RPM', String(rpmUsed), String(rpmLimit), String(nowMs)];
      }
      if (tpmUsed + estimatedTokens > tpmLimit) {
        return ['DENY', 'QUOTA_EXCEEDED', 'TPM', String(tpmUsed), String(tpmLimit), String(nowMs)];
      }
      if (rpdLimit > 0 && rpdUsed + 1 > rpdLimit) {
        return ['DENY', 'QUOTA_EXCEEDED', 'RPD', String(rpdUsed), String(rpdLimit), String(nowMs)];
      }

      const nextRpm = rpmUsed + 1;
      const nextTpm = tpmUsed + estimatedTokens;
      const nextRpd = rpdLimit > 0 ? rpdUsed + 1 : rpdUsed;

      this.hset(quotaKey, {
        min_window: String(minWin),
        rpm_used: String(nextRpm),
        tpm_used: String(nextTpm),
        day_window: String(dayWin),
        rpd_used: String(nextRpd),
      });
      this.pexpire(quotaKey, 172_800_000);

      if (circuitState === 'HALF_OPEN') {
        const probeExpiresAt = nowMs + reservationTtlMs;
        this.hset(circuitKey, {
          half_open_probe_id: reservationId,
          half_open_probe_expires_at_ms: String(probeExpiresAt),
        });
      }

      this.hset(reservationKey, {
        status: 'RESERVED',
        reservation_id: reservationId,
        logical_request_id: logicalRequestId,
        route_intent_key: routeIntentKey,
        physical_attempt_id: physicalAttemptId,
        estimated_tokens: String(estimatedTokens),
        min_window: String(minWin),
        circuit_epoch: String(circuitEpoch),
        reserved_at_ms: String(nowMs),
      });
      this.pexpire(reservationKey, reservationTtlMs);

      return [
        'OK',
        reservationId,
        String(circuitEpoch),
        String(nowMs),
        String(nextRpm),
        String(nextTpm),
        String(nextRpd),
      ];
    }

    if (script === RECONCILE_LUA) {
      const [circuitKey, quotaKey, reservationKey] = keys;
      const actualTokens = Number(argv[0]);
      const reservationId = argv[1];

      const status = this.hget(reservationKey, 'status');
      if (!status) {
        return ['NOT_FOUND', '0', '0', String(nowMs)];
      }
      if (status === 'SETTLED') {
        const prevDelta = this.hget(reservationKey, 'reconciled_delta') ?? '0';
        const prevActual = this.hget(reservationKey, 'actual_tokens') ?? '0';
        return ['ALREADY_SETTLED', prevDelta, prevActual, String(nowMs)];
      }

      const estimatedTokens = Number(this.hget(reservationKey, 'estimated_tokens') ?? '0');
      const resMinWin = Number(this.hget(reservationKey, 'min_window') ?? '-1');
      const delta = actualTokens - estimatedTokens;

      const storedMinWin = Number(this.hget(quotaKey, 'min_window') ?? '-1');
      if (storedMinWin === resMinWin) {
        const curTpm = Number(this.hget(quotaKey, 'tpm_used') ?? '0');
        const nextTpm = Math.max(0, curTpm + delta);
        this.hset(quotaKey, { tpm_used: String(nextTpm) });
      }

      const activeProbe = this.hget(circuitKey, 'half_open_probe_id') ?? '';
      if (activeProbe === reservationId) {
        this.hset(circuitKey, {
          half_open_probe_id: '',
          half_open_probe_expires_at_ms: '0',
        });
      }

      this.hset(reservationKey, {
        status: 'SETTLED',
        actual_tokens: String(actualTokens),
        reconciled_delta: String(delta),
        settled_at_ms: String(nowMs),
      });

      return ['SETTLED', String(delta), String(actualTokens), String(nowMs)];
    }

    if (script === CIRCUIT_TRANSITION_LUA) {
      const [circuitKey] = keys;
      const expectedEpoch = Number(argv[0]);
      const targetState = argv[1];
      const cooldownMs = Number(argv[2]) || 0;
      const reason = argv[3] ?? '';
      const forceFlag = argv[4] === '1';

      const currentEpoch = Number(this.hget(circuitKey, 'epoch') ?? '0');
      const currentState = this.hget(circuitKey, 'state') ?? 'CLOSED';
      const currentCooldownUntil = Number(this.hget(circuitKey, 'cooldown_until_ms') ?? '0');

      if (expectedEpoch !== currentEpoch) {
        return ['REJECTED', 'STALE_EPOCH', String(currentEpoch), currentState, String(nowMs)];
      }

      if (
        currentState === 'OPEN' &&
        targetState === 'HALF_OPEN' &&
        !forceFlag &&
        nowMs < currentCooldownUntil
      ) {
        return [
          'REJECTED',
          'COOLDOWN_ACTIVE',
          String(currentEpoch),
          currentState,
          String(nowMs),
          String(currentCooldownUntil),
        ];
      }

      const nextEpoch = currentEpoch + 1;
      const cooldownUntil = targetState === 'OPEN' && cooldownMs > 0 ? nowMs + cooldownMs : 0;

      this.hset(circuitKey, {
        state: targetState,
        epoch: String(nextEpoch),
        updated_at_ms: String(nowMs),
        cooldown_until_ms: String(cooldownUntil),
        reason,
        half_open_probe_id: '',
        half_open_probe_expires_at_ms: '0',
      });

      return [
        'OK',
        targetState,
        String(nextEpoch),
        currentState,
        String(nowMs),
        String(cooldownUntil),
      ];
    }

    throw new Error('Unknown Lua script');
  }
}

function baseReserveRequest(
  overrides: Partial<ZeroCostReserveRequest> = {},
): ZeroCostReserveRequest {
  return {
    ...BASE_SCOPE,
    logical_request_id: 'req-logical-100',
    route_intent_key: 'route:free-flash:v1',
    physical_attempt_id: 'attempt-1',
    estimated_tokens: 1_000,
    rpm_limit: 2,
    tpm_limit: 2_500,
    rpd_limit: 10,
    ...overrides,
  };
}

describe('ZeroCostReservationService (C287 Control B + C292 + C293)', () => {
  let redis: InMemoryReservationRedis;
  let service: ZeroCostReservationService;

  beforeEach(() => {
    redis = new InMemoryReservationRedis(1_700_000_000_000);
    service = new ZeroCostReservationService(redis);
  });

  describe('default-off lane gating and Lua invariants', () => {
    it('isLaneEnabled() defaults to false and blocks reserve/reconcile/transitionCircuit without touching Redis', async () => {
      expect(service.isLaneEnabled({})).toBe(false);
      expect(service.isLaneEnabled({ [ZERO_COST_RESERVATION_ENV_VAR]: 'false' })).toBe(false);
      expect(service.isLaneEnabled(ENABLED_ENV)).toBe(true);

      const res = await service.reserve(baseReserveRequest(), { env: {} });
      expect(res.reserved).toBe(false);
      expect(res.code).toBe('LANE_DISABLED');

      const rec = await service.reconcile(
        { ...BASE_SCOPE, reservation_id: 'res:attempt-1', actual_tokens: 500 },
        { env: {} },
      );
      expect(rec.settled).toBe(false);
      expect(rec.code).toBe('LANE_DISABLED');

      const tr = await service.transitionCircuit(
        { ...BASE_SCOPE, expected_epoch: 0, target_state: 'OPEN' },
        { env: {} },
      );
      expect(tr.transitioned).toBe(false);
      expect(tr.code).toBe('LANE_DISABLED');

      expect(redis.evalCalls).toBe(0);
    });

    it('uses redis.call(TIME) in all Lua scripts and colocates keys with {provider:account} cluster hash tags', () => {
      expect(RESERVE_LUA).toContain("redis.call('TIME')");
      expect(RECONCILE_LUA).toContain("redis.call('TIME')");
      expect(CIRCUIT_TRANSITION_LUA).toContain("redis.call('TIME')");

      const keys = buildReservationKeys(BASE_SCOPE, 'res:attempt-1');
      expect(keys).not.toBeNull();
      expect(keys!.hashTag).toBe('{google:acct-free-01}');
      expect(keys!.circuitKey).toContain('{google:acct-free-01}');
      expect(keys!.quotaKey).toContain('{google:acct-free-01}');
      expect(keys!.reservationKey).toContain('{google:acct-free-01}');
    });
  });

  describe('atomic RPM/TPM/RPD reservation and over-budget refusal', () => {
    it('reserves RPM and estimated TPM atomically and refuses over-budget requests with QUOTA_EXCEEDED', async () => {
      const r1 = await service.reserve(
        baseReserveRequest({ physical_attempt_id: 'att-1', estimated_tokens: 1_500 }),
        { env: ENABLED_ENV },
      );
      expect(r1.reserved).toBe(true);
      expect(r1.code).toBe('RESERVED');
      expect(r1.rpm_used).toBe(1);
      expect(r1.tpm_used).toBe(1_500);
      expect(r1.rpd_used).toBe(1);
      expect(r1.redis_time_ms).toBe(1_700_000_000_000);

      // Exceeds TPM (1500 + 1200 > 2500)
      const tpmDenied = await service.reserve(
        baseReserveRequest({ physical_attempt_id: 'att-2', estimated_tokens: 1_200 }),
        { env: ENABLED_ENV },
      );
      expect(tpmDenied.reserved).toBe(false);
      expect(tpmDenied.code).toBe('QUOTA_EXCEEDED');
      expect(tpmDenied.exceeded_dimension).toBe('TPM');

      // Fits within TPM (1500 + 800 = 2300 <= 2500) and RPM (2 <= 2)
      const r2 = await service.reserve(
        baseReserveRequest({ physical_attempt_id: 'att-3', estimated_tokens: 800 }),
        { env: ENABLED_ENV },
      );
      expect(r2.reserved).toBe(true);
      expect(r2.rpm_used).toBe(2);
      expect(r2.tpm_used).toBe(2_300);

      // Exceeds RPM (3 > 2)
      const rpmDenied = await service.reserve(
        baseReserveRequest({ physical_attempt_id: 'att-4', estimated_tokens: 100 }),
        { env: ENABLED_ENV },
      );
      expect(rpmDenied.reserved).toBe(false);
      expect(rpmDenied.code).toBe('QUOTA_EXCEEDED');
      expect(rpmDenied.exceeded_dimension).toBe('RPM');
    });

    it('enforces optional RPD cap across minute rollovers driven by Redis TIME', async () => {
      const r1 = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'day-1',
          rpm_limit: 5,
          tpm_limit: 5_000,
          rpd_limit: 2,
        }),
        { env: ENABLED_ENV },
      );
      expect(r1.reserved).toBe(true);
      expect(r1.rpd_used).toBe(1);

      // Advance Redis clock by 61 seconds (new minute window, same day window)
      redis.advanceTimeMs(61_000);

      const r2 = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'day-2',
          rpm_limit: 5,
          tpm_limit: 5_000,
          rpd_limit: 2,
        }),
        { env: ENABLED_ENV },
      );
      expect(r2.reserved).toBe(true);
      expect(r2.rpm_used).toBe(1); // rolled over
      expect(r2.rpd_used).toBe(2); // persisted across minute boundary

      const r3 = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'day-3',
          rpm_limit: 5,
          tpm_limit: 5_000,
          rpd_limit: 2,
        }),
        { env: ENABLED_ENV },
      );
      expect(r3.reserved).toBe(false);
      expect(r3.code).toBe('QUOTA_EXCEEDED');
      expect(r3.exceeded_dimension).toBe('RPD');
    });
  });

  describe('Phase 2 reconcile and idempotent lost-ACK replay', () => {
    it('refunds unused tokens (actual < estimated) and converges idempotently on lost-ACK replay', async () => {
      const res = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'att-refund',
          estimated_tokens: 2_000,
          rpm_limit: 5,
          tpm_limit: 2_500,
        }),
        { env: ENABLED_ENV },
      );
      expect(res.reserved).toBe(true);

      // Before reconcile, 600 tokens cannot fit (2000 + 600 > 2500)
      const blockedBefore = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'att-check-before',
          estimated_tokens: 600,
          rpm_limit: 5,
          tpm_limit: 2_500,
        }),
        { env: ENABLED_ENV },
      );
      expect(blockedBefore.reserved).toBe(false);
      expect(blockedBefore.code).toBe('QUOTA_EXCEEDED');

      // Reconcile actual = 500 -> delta = -1500 (TPM drops from 2000 to 500)
      const firstSettle = await service.reconcile(
        { ...BASE_SCOPE, reservation_id: res.reservation_id!, actual_tokens: 500 },
        { env: ENABLED_ENV },
      );
      expect(firstSettle.settled).toBe(true);
      expect(firstSettle.already_settled).toBe(false);
      expect(firstSettle.code).toBe('SETTLED');
      expect(firstSettle.delta_tokens).toBe(-1_500);
      expect(firstSettle.actual_tokens).toBe(500);

      // Lost-ACK replay: MUST converge without double-refunding!
      const replaySettle = await service.reconcile(
        { ...BASE_SCOPE, reservation_id: res.reservation_id!, actual_tokens: 500 },
        { env: ENABLED_ENV },
      );
      expect(replaySettle.settled).toBe(true);
      expect(replaySettle.already_settled).toBe(true);
      expect(replaySettle.code).toBe('ALREADY_SETTLED');
      expect(replaySettle.delta_tokens).toBe(-1_500);

      // Verify exact remaining TPM is 2000 (2500 - 500), NOT 2500 (which would indicate double-refund)
      const afterReplay = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'att-after-replay',
          estimated_tokens: 2_000,
          rpm_limit: 5,
          tpm_limit: 2_500,
        }),
        { env: ENABLED_ENV },
      );
      expect(afterReplay.reserved).toBe(true);
      expect(afterReplay.tpm_used).toBe(2_500);
    });

    it('debits overage when actual_tokens > estimated_tokens and does not double-debit on replay', async () => {
      const res = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'att-overage',
          estimated_tokens: 1_000,
          rpm_limit: 5,
          tpm_limit: 3_000,
        }),
        { env: ENABLED_ENV },
      );
      expect(res.reserved).toBe(true);

      // Overage: actual = 1800 -> delta = +800 (TPM goes 1000 -> 1800)
      const settled = await service.reconcile(
        { ...BASE_SCOPE, reservation_id: res.reservation_id!, actual_tokens: 1_800 },
        { env: ENABLED_ENV },
      );
      expect(settled.code).toBe('SETTLED');
      expect(settled.delta_tokens).toBe(800);

      // Replay must NOT add +800 a second time
      const replay = await service.reconcile(
        { ...BASE_SCOPE, reservation_id: res.reservation_id!, actual_tokens: 1_800 },
        { env: ENABLED_ENV },
      );
      expect(replay.code).toBe('ALREADY_SETTLED');
      expect(replay.delta_tokens).toBe(800);

      // Remaining headroom must be 1200 (3000 - 1800)
      const next = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'att-after-overage',
          estimated_tokens: 1_200,
          rpm_limit: 5,
          tpm_limit: 3_000,
        }),
        { env: ENABLED_ENV },
      );
      expect(next.reserved).toBe(true);
      expect(next.tpm_used).toBe(3_000);
    });
  });

  describe('epoch-fenced circuit breaker', () => {
    it('blocks dispatch when OPEN, rejects stale epoch transitions, and fences single HALF_OPEN probe', async () => {
      // Transition CLOSED (epoch 0) -> OPEN (epoch 1)
      const opened = await service.transitionCircuit(
        {
          ...BASE_SCOPE,
          expected_epoch: 0,
          target_state: 'OPEN',
          cooldown_ms: 30_000,
          reason: '429-burst',
        },
        { env: ENABLED_ENV },
      );
      expect(opened.transitioned).toBe(true);
      expect(opened.code).toBe('TRANSITIONED');
      expect(opened.state).toBe('OPEN');
      expect(opened.epoch).toBe(1);

      // Stale transition with expected_epoch 0 is rejected atomically
      const stale = await service.transitionCircuit(
        { ...BASE_SCOPE, expected_epoch: 0, target_state: 'CLOSED', reason: 'stale-worker' },
        { env: ENABLED_ENV },
      );
      expect(stale.transitioned).toBe(false);
      expect(stale.code).toBe('STALE_EPOCH');
      expect(stale.epoch).toBe(1);
      expect(stale.state).toBe('OPEN');

      // Reserve while OPEN is refused with CIRCUIT_OPEN and includes cooldown_until_ms
      const blocked = await service.reserve(
        baseReserveRequest({ physical_attempt_id: 'att-while-open' }),
        { env: ENABLED_ENV },
      );
      expect(blocked.reserved).toBe(false);
      expect(blocked.code).toBe('CIRCUIT_OPEN');
      expect(blocked.circuit_epoch).toBe(1);
      expect(blocked.cooldown_until_ms).toBe(1_700_000_030_000);

      // Advance Redis clock past cooldown_ms (30_000) before OPEN (epoch 1) -> HALF_OPEN (epoch 2)
      redis.advanceTimeMs(30_000);
      const halfOpen = await service.transitionCircuit(
        { ...BASE_SCOPE, expected_epoch: 1, target_state: 'HALF_OPEN', reason: 'cooldown-elapsed' },
        { env: ENABLED_ENV },
      );
      expect(halfOpen.transitioned).toBe(true);
      expect(halfOpen.epoch).toBe(2);

      // Stale epoch probe attempt is refused
      const wrongEpochProbe = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'att-stale-probe',
          expected_circuit_epoch: 1,
        }),
        { env: ENABLED_ENV },
      );
      expect(wrongEpochProbe.reserved).toBe(false);
      expect(wrongEpochProbe.code).toBe('CIRCUIT_EPOCH_MISMATCH');

      // Matching epoch single probe succeeds
      const probe = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'att-probe-1',
          expected_circuit_epoch: 2,
        }),
        { env: ENABLED_ENV },
      );
      expect(probe.reserved).toBe(true);
      expect(probe.circuit_epoch).toBe(2);

      // Second concurrent probe while first is in-flight is refused
      const concurrentProbe = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'att-probe-2',
          expected_circuit_epoch: 2,
        }),
        { env: ENABLED_ENV },
      );
      expect(concurrentProbe.reserved).toBe(false);
      expect(concurrentProbe.code).toBe('CIRCUIT_HALF_OPEN_BUSY');

      // Reconciling the probe releases the probe slot; transitioning HALF_OPEN (2) -> CLOSED (3) restores normal traffic
      const settledProbe = await service.reconcile(
        { ...BASE_SCOPE, reservation_id: probe.reservation_id!, actual_tokens: 900 },
        { env: ENABLED_ENV },
      );
      expect(settledProbe.code).toBe('SETTLED');

      const closed = await service.transitionCircuit(
        { ...BASE_SCOPE, expected_epoch: 2, target_state: 'CLOSED', reason: 'probe-succeeded' },
        { env: ENABLED_ENV },
      );
      expect(closed.transitioned).toBe(true);
      expect(closed.epoch).toBe(3);
      expect(closed.state).toBe('CLOSED');
    });
  });

  describe('strict fail-closed on Redis outage or error', () => {
    it('returns RESERVATION_STORE_UNAVAILABLE when Redis client is absent (null)', async () => {
      const noRedisService = new ZeroCostReservationService(null);

      const res = await noRedisService.reserve(baseReserveRequest(), { env: ENABLED_ENV });
      expect(res.reserved).toBe(false);
      expect(res.code).toBe('RESERVATION_STORE_UNAVAILABLE');

      const rec = await noRedisService.reconcile(
        { ...BASE_SCOPE, reservation_id: 'res:att-1', actual_tokens: 100 },
        { env: ENABLED_ENV },
      );
      expect(rec.settled).toBe(false);
      expect(rec.code).toBe('RESERVATION_STORE_UNAVAILABLE');

      const tr = await noRedisService.transitionCircuit(
        { ...BASE_SCOPE, expected_epoch: 0, target_state: 'OPEN' },
        { env: ENABLED_ENV },
      );
      expect(tr.transitioned).toBe(false);
      expect(tr.code).toBe('RESERVATION_STORE_UNAVAILABLE');
    });

    it('returns RESERVATION_STORE_UNAVAILABLE when Redis throws/times out (NEVER fails open)', async () => {
      const failingClient: ReservationStoreClient = {
        eval: async () => {
          throw new Error('ECONNREFUSED redis timeout');
        },
      };
      const failingService = new ZeroCostReservationService(failingClient);

      const res = await failingService.reserve(baseReserveRequest(), { env: ENABLED_ENV });
      expect(res.reserved).toBe(false);
      expect(res.code).toBe('RESERVATION_STORE_UNAVAILABLE');

      const rec = await failingService.reconcile(
        { ...BASE_SCOPE, reservation_id: 'res:att-1', actual_tokens: 100 },
        { env: ENABLED_ENV },
      );
      expect(rec.settled).toBe(false);
      expect(rec.code).toBe('RESERVATION_STORE_UNAVAILABLE');

      const tr = await failingService.transitionCircuit(
        { ...BASE_SCOPE, expected_epoch: 0, target_state: 'OPEN' },
        { env: ENABLED_ENV },
      );
      expect(tr.transitioned).toBe(false);
      expect(tr.code).toBe('RESERVATION_STORE_UNAVAILABLE');
    });
  });

  describe('C292 physical-attempt accounting', () => {
    it('creates separate physical_attempt_id reservations for an eligible same-key timeout retry under one logical_request_id', async () => {
      const attempt1 = await service.reserve(
        baseReserveRequest({
          logical_request_id: 'logical-req-42',
          route_intent_key: 'route:gemini-free:primary',
          physical_attempt_id: 'logical-req-42:attempt-1',
          estimated_tokens: 600,
          rpm_limit: 5,
          tpm_limit: 5_000,
        }),
        { env: ENABLED_ENV },
      );
      expect(attempt1.reserved).toBe(true);
      expect(attempt1.reservation_id).toBe('res:logical-req-42:attempt-1');
      expect(attempt1.rpm_used).toBe(1);
      expect(attempt1.tpm_used).toBe(600);

      // Eligible timeout retry on the same logical_request_id + route_intent_key with a new physical_attempt_id
      const attempt2 = await service.reserve(
        baseReserveRequest({
          logical_request_id: 'logical-req-42',
          route_intent_key: 'route:gemini-free:primary',
          physical_attempt_id: 'logical-req-42:attempt-2',
          estimated_tokens: 600,
          rpm_limit: 5,
          tpm_limit: 5_000,
        }),
        { env: ENABLED_ENV },
      );
      expect(attempt2.reserved).toBe(true);
      expect(attempt2.reservation_id).toBe('res:logical-req-42:attempt-2');
      expect(attempt2.reservation_id).not.toBe(attempt1.reservation_id);
      expect(attempt2.rpm_used).toBe(2);
      expect(attempt2.tpm_used).toBe(1_200);

      // Duplicate submission of the exact same physical_attempt_id is refused (no double-debit)
      const duplicate = await service.reserve(
        baseReserveRequest({
          logical_request_id: 'logical-req-42',
          route_intent_key: 'route:gemini-free:primary',
          physical_attempt_id: 'logical-req-42:attempt-2',
          estimated_tokens: 600,
          rpm_limit: 5,
          tpm_limit: 5_000,
        }),
        { env: ENABLED_ENV },
      );
      expect(duplicate.reserved).toBe(false);
      expect(duplicate.code).toBe('DUPLICATE_RESERVATION');

      // Both physical attempt records exist independently in Redis with their logical/route/attempt lineage
      const keys1 = buildReservationKeys(BASE_SCOPE, attempt1.reservation_id!)!;
      const keys2 = buildReservationKeys(BASE_SCOPE, attempt2.reservation_id!)!;
      expect(redis.getHash(keys1.reservationKey)).toMatchObject({
        logical_request_id: 'logical-req-42',
        route_intent_key: 'route:gemini-free:primary',
        physical_attempt_id: 'logical-req-42:attempt-1',
      });
      expect(redis.getHash(keys2.reservationKey)).toMatchObject({
        logical_request_id: 'logical-req-42',
        route_intent_key: 'route:gemini-free:primary',
        physical_attempt_id: 'logical-req-42:attempt-2',
      });
    });
  });

  describe('C301 Control B fixes', () => {
    it('(a) auto-clears orphaned HALF_OPEN probe once half_open_probe_expires_at_ms elapses', async () => {
      // Transition CLOSED (0) -> HALF_OPEN (1)
      const halfOpen = await service.transitionCircuit(
        { ...BASE_SCOPE, expected_epoch: 0, target_state: 'HALF_OPEN', reason: 'probe-start' },
        { env: ENABLED_ENV },
      );
      expect(halfOpen.transitioned).toBe(true);
      expect(halfOpen.epoch).toBe(1);

      // First probe reserves with 5_000ms TTL and crashes before reconcile()
      const probe1 = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'orphan-probe-1',
          expected_circuit_epoch: 1,
          reservation_ttl_ms: 5_000,
          rpm_limit: 5,
          tpm_limit: 10_000,
        }),
        { env: ENABLED_ENV },
      );
      expect(probe1.reserved).toBe(true);

      // Verify half_open_probe_expires_at_ms stored on circuitKey
      const keys = buildReservationKeys(BASE_SCOPE, probe1.reservation_id!)!;
      expect(redis.getHash(keys.circuitKey)).toMatchObject({
        half_open_probe_id: probe1.reservation_id,
        half_open_probe_expires_at_ms: String(1_700_000_000_000 + 5_000),
      });

      // Before expiry (4_999ms): second probe is still refused with CIRCUIT_HALF_OPEN_BUSY
      redis.advanceTimeMs(4_999);
      const stillBusy = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'orphan-probe-2-early',
          expected_circuit_epoch: 1,
          reservation_ttl_ms: 5_000,
          rpm_limit: 5,
          tpm_limit: 10_000,
        }),
        { env: ENABLED_ENV },
      );
      expect(stillBusy.reserved).toBe(false);
      expect(stillBusy.code).toBe('CIRCUIT_HALF_OPEN_BUSY');

      // At expiry (+1ms -> now_ms == half_open_probe_expires_at_ms): stale probe auto-clears and new probe succeeds
      redis.advanceTimeMs(1);
      const recoveredProbe = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'orphan-probe-2-recovered',
          expected_circuit_epoch: 1,
          reservation_ttl_ms: 5_000,
          rpm_limit: 5,
          tpm_limit: 10_000,
        }),
        { env: ENABLED_ENV },
      );
      expect(recoveredProbe.reserved).toBe(true);
      expect(recoveredProbe.reservation_id).toBe('res:orphan-probe-2-recovered');
      expect(redis.getHash(keys.circuitKey)).toMatchObject({
        half_open_probe_id: 'res:orphan-probe-2-recovered',
        half_open_probe_expires_at_ms: String(1_700_000_005_000 + 5_000),
      });
    });

    it('(b) rejects premature OPEN -> HALF_OPEN with COOLDOWN_ACTIVE unless force: true, and exposes cooldown_until_ms on CIRCUIT_OPEN', async () => {
      const opened = await service.transitionCircuit(
        {
          ...BASE_SCOPE,
          expected_epoch: 0,
          target_state: 'OPEN',
          cooldown_ms: 60_000,
          reason: 'upstream-429',
        },
        { env: ENABLED_ENV },
      );
      expect(opened.transitioned).toBe(true);
      expect(opened.epoch).toBe(1);
      expect(opened.cooldown_until_ms).toBe(1_700_000_060_000);

      // Reserve while OPEN includes cooldown_until_ms
      const denied = await service.reserve(
        baseReserveRequest({ physical_attempt_id: 'att-cooldown-check' }),
        { env: ENABLED_ENV },
      );
      expect(denied.reserved).toBe(false);
      expect(denied.code).toBe('CIRCUIT_OPEN');
      expect(denied.cooldown_until_ms).toBe(1_700_000_060_000);

      // Premature OPEN -> HALF_OPEN at +20_000ms (< 60_000ms) is rejected with COOLDOWN_ACTIVE
      redis.advanceTimeMs(20_000);
      const premature = await service.transitionCircuit(
        {
          ...BASE_SCOPE,
          expected_epoch: 1,
          target_state: 'HALF_OPEN',
          reason: 'too-early',
        },
        { env: ENABLED_ENV },
      );
      expect(premature.transitioned).toBe(false);
      expect(premature.code).toBe('COOLDOWN_ACTIVE');
      expect(premature.epoch).toBe(1);
      expect(premature.state).toBe('OPEN');
      expect(premature.cooldown_until_ms).toBe(1_700_000_060_000);

      // Explicit force: true overrides cooldown_until_ms
      const forced = await service.transitionCircuit(
        {
          ...BASE_SCOPE,
          expected_epoch: 1,
          target_state: 'HALF_OPEN',
          reason: 'operator-override',
          force: true,
        },
        { env: ENABLED_ENV },
      );
      expect(forced.transitioned).toBe(true);
      expect(forced.code).toBe('TRANSITIONED');
      expect(forced.state).toBe('HALF_OPEN');
      expect(forced.epoch).toBe(2);
    });

    it('(c) enforces MAX_RESERVATION_TTL_MS (3_600_000) cap and Number.isSafeInteger on all numeric inputs', async () => {
      // TTL > 1 hour refused without touching Redis
      const ttlTooLarge = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'att-ttl-huge',
          reservation_ttl_ms: MAX_RESERVATION_TTL_MS + 1,
        }),
        { env: ENABLED_ENV },
      );
      expect(ttlTooLarge.reserved).toBe(false);
      expect(ttlTooLarge.code).toBe('INVALID_REQUEST');

      // TTL <= 0 refused
      const ttlZero = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'att-ttl-zero',
          reservation_ttl_ms: 0,
        }),
        { env: ENABLED_ENV },
      );
      expect(ttlZero.reserved).toBe(false);
      expect(ttlZero.code).toBe('INVALID_REQUEST');

      // Non-safe-integer inputs on reserve (float, unsafe integer, NaN, Infinity)
      const nonSafeCases: Array<Partial<ZeroCostReserveRequest>> = [
        { estimated_tokens: 12.5 },
        { estimated_tokens: Number.MAX_SAFE_INTEGER + 1 },
        { rpm_limit: 2.5 },
        { tpm_limit: Number.POSITIVE_INFINITY },
        { rpd_limit: 10.2 },
        { reservation_ttl_ms: 1000.5 },
        { expected_circuit_epoch: 1.5 },
      ];
      for (let i = 0; i < nonSafeCases.length; i += 1) {
        const res = await service.reserve(
          baseReserveRequest({
            physical_attempt_id: `att-nonsafe-${i}`,
            ...nonSafeCases[i],
          }),
          { env: ENABLED_ENV },
        );
        expect(res.reserved).toBe(false);
        expect(res.code).toBe('INVALID_REQUEST');
      }

      // Non-safe-integer actual_tokens on reconcile
      const badReconcile = await service.reconcile(
        {
          ...BASE_SCOPE,
          reservation_id: 'res:att-1',
          actual_tokens: 100.5,
        },
        { env: ENABLED_ENV },
      );
      expect(badReconcile.settled).toBe(false);
      expect(badReconcile.code).toBe('INVALID_REQUEST');

      // Non-safe-integer expected_epoch and cooldown_ms on transitionCircuit
      const badEpoch = await service.transitionCircuit(
        {
          ...BASE_SCOPE,
          expected_epoch: Number.MAX_SAFE_INTEGER + 1,
          target_state: 'OPEN',
        },
        { env: ENABLED_ENV },
      );
      expect(badEpoch.transitioned).toBe(false);
      expect(badEpoch.code).toBe('INVALID_REQUEST');

      const badCooldown = await service.transitionCircuit(
        {
          ...BASE_SCOPE,
          expected_epoch: 0,
          target_state: 'OPEN',
          cooldown_ms: 30_000.5,
        },
        { env: ENABLED_ENV },
      );
      expect(badCooldown.transitioned).toBe(false);
      expect(badCooldown.code).toBe('INVALID_REQUEST');

      // None of the invalid inputs should have touched Redis
      expect(redis.evalCalls).toBe(0);

      // Exact boundary reservation_ttl_ms === MAX_RESERVATION_TTL_MS (3_600_000) succeeds
      const ttlExact = await service.reserve(
        baseReserveRequest({
          physical_attempt_id: 'att-ttl-exact',
          reservation_ttl_ms: MAX_RESERVATION_TTL_MS,
        }),
        { env: ENABLED_ENV },
      );
      expect(ttlExact.reserved).toBe(true);
      expect(ttlExact.code).toBe('RESERVED');
    });
  });
});
