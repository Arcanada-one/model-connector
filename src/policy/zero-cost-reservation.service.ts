// C287 Control B + C292 physical-attempt accounting + C293 Redis Lua atomic
// dual-phase token bucket & epoch-fenced circuit breaker.
//
// Default OFF (`MC_ZERO_COST_RESERVATION_ENABLED` must be explicitly `'true'`).
// Strictly FAIL-CLOSED on Redis outage/timeout/error: NEVER fails open on the
// zero-paid-spend lane. Purely additive: zero impact on legacy paid paths.

import { Inject, Injectable, Optional } from '@nestjs/common';

export const ZERO_COST_RESERVATION_ENV_VAR = 'MC_ZERO_COST_RESERVATION_ENABLED';

export const ZERO_COST_RESERVATION_REDIS_CLIENT = Symbol('ZERO_COST_RESERVATION_REDIS_CLIENT');

export const DEFAULT_RESERVATION_TTL_MS = 300_000; // 5 minutes
export const MAX_RESERVATION_TTL_MS = 3_600_000; // 1 hour max (C301 PEXPIRE cap)
export const DEFAULT_KEY_PREFIX = 'mc:';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export type QuotaDimension = 'RPM' | 'TPM' | 'RPD';

export type ZeroCostReserveCode =
  | 'RESERVED'
  | 'LANE_DISABLED'
  | 'INVALID_REQUEST'
  | 'RESERVATION_STORE_UNAVAILABLE'
  | 'QUOTA_EXCEEDED'
  | 'CIRCUIT_OPEN'
  | 'CIRCUIT_HALF_OPEN_BUSY'
  | 'CIRCUIT_EPOCH_MISMATCH'
  | 'DUPLICATE_RESERVATION';

export type ZeroCostReconcileCode =
  | 'SETTLED'
  | 'ALREADY_SETTLED'
  | 'NOT_FOUND'
  | 'LANE_DISABLED'
  | 'INVALID_REQUEST'
  | 'RESERVATION_STORE_UNAVAILABLE';

export type ZeroCostCircuitTransitionCode =
  | 'TRANSITIONED'
  | 'STALE_EPOCH'
  | 'COOLDOWN_ACTIVE'
  | 'LANE_DISABLED'
  | 'INVALID_REQUEST'
  | 'RESERVATION_STORE_UNAVAILABLE';

/**
 * Minimal Redis eval interface satisfied directly by `ioredis` and by
 * deterministic in-memory Lua-semantic test doubles.
 */
export interface ReservationStoreClient {
  eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export interface ZeroCostScope {
  provider: string;
  account_id: string;
  /** Optional model qualifier; cluster hash tag remains `{provider:account_id}`. */
  model_id?: string;
}

export interface ZeroCostReserveRequest extends ZeroCostScope {
  logical_request_id: string;
  route_intent_key: string;
  physical_attempt_id: string;
  /** Optional explicit reservation ID; defaults to `res:${physical_attempt_id}`. */
  reservation_id?: string;
  estimated_tokens: number;
  rpm_limit: number;
  tpm_limit: number;
  /** Optional requests-per-day cap; omit or <= 0 to disable RPD check. */
  rpd_limit?: number;
  /** Optional reservation record TTL in ms (defaults to 300_000). */
  reservation_ttl_ms?: number;
  /** Optional circuit epoch fence (enforced when circuit is HALF_OPEN). */
  expected_circuit_epoch?: number;
}

export interface ZeroCostReserveResult {
  reserved: boolean;
  code: ZeroCostReserveCode;
  reason: string;
  reservation_id?: string;
  logical_request_id?: string;
  route_intent_key?: string;
  physical_attempt_id?: string;
  circuit_epoch?: number;
  cooldown_until_ms?: number;
  redis_time_ms?: number;
  rpm_used?: number;
  tpm_used?: number;
  rpd_used?: number;
  exceeded_dimension?: QuotaDimension;
}

export interface ZeroCostReconcileRequest extends ZeroCostScope {
  reservation_id: string;
  actual_tokens: number;
}

export interface ZeroCostReconcileResult {
  settled: boolean;
  already_settled: boolean;
  code: ZeroCostReconcileCode;
  reason: string;
  reservation_id: string;
  delta_tokens?: number;
  actual_tokens?: number;
  redis_time_ms?: number;
}

export interface ZeroCostCircuitTransitionRequest extends ZeroCostScope {
  expected_epoch: number;
  target_state: CircuitState;
  cooldown_ms?: number;
  reason?: string;
  /** Explicit override to allow OPEN -> HALF_OPEN before cooldown_until_ms elapses. */
  force?: boolean;
}

export interface ZeroCostCircuitTransitionResult {
  transitioned: boolean;
  code: ZeroCostCircuitTransitionCode;
  reason: string;
  state?: CircuitState;
  previous_state?: CircuitState;
  epoch?: number;
  cooldown_until_ms?: number;
  redis_time_ms?: number;
}

export interface ZeroCostReservationOptions {
  env?: NodeJS.ProcessEnv;
  keyPrefix?: string;
}

export interface ZeroCostReservationKeys {
  hashTag: string;
  circuitKey: string;
  quotaKey: string;
  reservationKey: string;
}

/**
 * Phase 1 atomic Lua script:
 * - Reads authoritative clock via `redis.call('TIME')` (never app-server clocks).
 * - Checks circuit-breaker state (`CLOSED`, or single-probe epoch-fenced `HALF_OPEN`).
 * - Atomically checks and increments RPM (1 per physical attempt), estimated TPM,
 *   and optional RPD in minute/day windows derived from `redis.call('TIME')`.
 * - Persists a reservation hash tied to `(logical_request_id, route_intent_key, physical_attempt_id)`.
 *
 * KEYS[1] = circuitKey       (`{provider:account}:circuit`)
 * KEYS[2] = quotaKey         (`{provider:account}:quota[:model]`)
 * KEYS[3] = reservationKey   (`{provider:account}:res:<reservation_id>`)
 *
 * ARGV[1] = rpm_limit
 * ARGV[2] = tpm_limit
 * ARGV[3] = rpd_limit (<= 0 disables RPD check)
 * ARGV[4] = estimated_tokens
 * ARGV[5] = reservation_id
 * ARGV[6] = logical_request_id
 * ARGV[7] = route_intent_key
 * ARGV[8] = physical_attempt_id
 * ARGV[9] = reservation_ttl_ms
 * ARGV[10] = expected_circuit_epoch ('' if unspecified)
 */
export const RESERVE_LUA = `
local t = redis.call('TIME')
local now_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local rpm_limit = tonumber(ARGV[1])
local tpm_limit = tonumber(ARGV[2])
local rpd_limit = tonumber(ARGV[3])
local estimated_tokens = tonumber(ARGV[4])
local reservation_id = ARGV[5]
local logical_request_id = ARGV[6]
local route_intent_key = ARGV[7]
local physical_attempt_id = ARGV[8]
local reservation_ttl_ms = tonumber(ARGV[9])
local expected_epoch_raw = ARGV[10]

local circuit_state = redis.call('HGET', KEYS[1], 'state') or 'CLOSED'
local circuit_epoch = tonumber(redis.call('HGET', KEYS[1], 'epoch') or '0')
local cooldown_until_ms = tonumber(redis.call('HGET', KEYS[1], 'cooldown_until_ms') or '0')
local half_open_probe = redis.call('HGET', KEYS[1], 'half_open_probe_id') or ''
local half_open_probe_expires_at_ms = tonumber(redis.call('HGET', KEYS[1], 'half_open_probe_expires_at_ms') or '0')

if circuit_state == 'OPEN' then
  return {'DENY', 'CIRCUIT_OPEN', tostring(circuit_epoch), tostring(now_ms), tostring(cooldown_until_ms)}
end

if circuit_state == 'HALF_OPEN' then
  if expected_epoch_raw ~= '' and tonumber(expected_epoch_raw) ~= circuit_epoch then
    return {'DENY', 'CIRCUIT_EPOCH_MISMATCH', tostring(circuit_epoch), tostring(now_ms)}
  end
  if half_open_probe ~= '' and now_ms >= half_open_probe_expires_at_ms then
    redis.call('HSET', KEYS[1], 'half_open_probe_id', '', 'half_open_probe_expires_at_ms', '0')
    half_open_probe = ''
  end
  if half_open_probe ~= '' then
    return {'DENY', 'CIRCUIT_HALF_OPEN_BUSY', tostring(circuit_epoch), tostring(now_ms)}
  end
end

if redis.call('EXISTS', KEYS[3]) == 1 then
  return {'DENY', 'DUPLICATE_RESERVATION', tostring(circuit_epoch), tostring(now_ms)}
end

local min_win = math.floor(now_ms / 60000)
local day_win = math.floor(now_ms / 86400000)

local stored_min_win = tonumber(redis.call('HGET', KEYS[2], 'min_window') or '-1')
local rpm_used = 0
local tpm_used = 0
if stored_min_win == min_win then
  rpm_used = tonumber(redis.call('HGET', KEYS[2], 'rpm_used') or '0')
  tpm_used = tonumber(redis.call('HGET', KEYS[2], 'tpm_used') or '0')
end

local stored_day_win = tonumber(redis.call('HGET', KEYS[2], 'day_window') or '-1')
local rpd_used = 0
if stored_day_win == day_win then
  rpd_used = tonumber(redis.call('HGET', KEYS[2], 'rpd_used') or '0')
end

if (rpm_used + 1) > rpm_limit then
  return {'DENY', 'QUOTA_EXCEEDED', 'RPM', tostring(rpm_used), tostring(rpm_limit), tostring(now_ms)}
end

if (tpm_used + estimated_tokens) > tpm_limit then
  return {'DENY', 'QUOTA_EXCEEDED', 'TPM', tostring(tpm_used), tostring(tpm_limit), tostring(now_ms)}
end

if rpd_limit > 0 and (rpd_used + 1) > rpd_limit then
  return {'DENY', 'QUOTA_EXCEEDED', 'RPD', tostring(rpd_used), tostring(rpd_limit), tostring(now_ms)}
end

local next_rpm = rpm_used + 1
local next_tpm = tpm_used + estimated_tokens
local next_rpd = rpd_used
if rpd_limit > 0 then
  next_rpd = rpd_used + 1
end

redis.call('HSET', KEYS[2],
  'min_window', tostring(min_win),
  'rpm_used', tostring(next_rpm),
  'tpm_used', tostring(next_tpm),
  'day_window', tostring(day_win),
  'rpd_used', tostring(next_rpd)
)
redis.call('PEXPIRE', KEYS[2], 172800000)

if circuit_state == 'HALF_OPEN' then
  local probe_expires_at = now_ms + reservation_ttl_ms
  redis.call('HSET', KEYS[1],
    'half_open_probe_id', reservation_id,
    'half_open_probe_expires_at_ms', tostring(probe_expires_at)
  )
end

redis.call('HSET', KEYS[3],
  'status', 'RESERVED',
  'reservation_id', reservation_id,
  'logical_request_id', logical_request_id,
  'route_intent_key', route_intent_key,
  'physical_attempt_id', physical_attempt_id,
  'estimated_tokens', tostring(estimated_tokens),
  'min_window', tostring(min_win),
  'circuit_epoch', tostring(circuit_epoch),
  'reserved_at_ms', tostring(now_ms)
)
redis.call('PEXPIRE', KEYS[3], reservation_ttl_ms)

return {'OK', reservation_id, tostring(circuit_epoch), tostring(now_ms), tostring(next_rpm), tostring(next_tpm), tostring(next_rpd)}
`.trim();

/**
 * Phase 2 atomic Lua script:
 * - Reads authoritative clock via `redis.call('TIME')`.
 * - Idempotently settles a reservation by adjusting TPM usage by `actual_tokens - estimated_tokens`
 *   (refunding unused tokens or debiting overage) if still in the same minute window.
 * - Lost-ACK replays converge cleanly: already-settled reservations return `ALREADY_SETTLED`
 *   with the original delta and do NOT double-refund or double-debit.
 * - Releases the `HALF_OPEN` probe slot if this reservation held it.
 *
 * KEYS[1] = circuitKey
 * KEYS[2] = quotaKey
 * KEYS[3] = reservationKey
 *
 * ARGV[1] = actual_tokens
 * ARGV[2] = reservation_id
 */
export const RECONCILE_LUA = `
local t = redis.call('TIME')
local now_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local actual_tokens = tonumber(ARGV[1])
local reservation_id = ARGV[2]

local status = redis.call('HGET', KEYS[3], 'status')
if not status then
  return {'NOT_FOUND', '0', '0', tostring(now_ms)}
end

if status == 'SETTLED' then
  local prev_delta = redis.call('HGET', KEYS[3], 'reconciled_delta') or '0'
  local prev_actual = redis.call('HGET', KEYS[3], 'actual_tokens') or '0'
  return {'ALREADY_SETTLED', prev_delta, prev_actual, tostring(now_ms)}
end

local estimated_tokens = tonumber(redis.call('HGET', KEYS[3], 'estimated_tokens') or '0')
local res_min_win = tonumber(redis.call('HGET', KEYS[3], 'min_window') or '-1')
local delta = actual_tokens - estimated_tokens

local stored_min_win = tonumber(redis.call('HGET', KEYS[2], 'min_window') or '-1')
if stored_min_win == res_min_win then
  local cur_tpm = tonumber(redis.call('HGET', KEYS[2], 'tpm_used') or '0')
  local next_tpm = cur_tpm + delta
  if next_tpm < 0 then
    next_tpm = 0
  end
  redis.call('HSET', KEYS[2], 'tpm_used', tostring(next_tpm))
end

local active_probe = redis.call('HGET', KEYS[1], 'half_open_probe_id') or ''
if active_probe == reservation_id then
  redis.call('HSET', KEYS[1],
    'half_open_probe_id', '',
    'half_open_probe_expires_at_ms', '0'
  )
end

redis.call('HSET', KEYS[3],
  'status', 'SETTLED',
  'actual_tokens', tostring(actual_tokens),
  'reconciled_delta', tostring(delta),
  'settled_at_ms', tostring(now_ms)
)

return {'SETTLED', tostring(delta), tostring(actual_tokens), tostring(now_ms)}
`.trim();

/**
 * Epoch-fenced circuit-breaker transition script:
 * - Reads authoritative clock via `redis.call('TIME')`.
 * - Monotonically increments `epoch` ONLY when `expected_epoch == current_epoch`.
 * - Rejects stale/mismatched epoch transitions atomically (`STALE_EPOCH`).
 *
 * KEYS[1] = circuitKey
 *
 * ARGV[1] = expected_epoch
 * ARGV[2] = target_state ('CLOSED' | 'OPEN' | 'HALF_OPEN')
 * ARGV[3] = cooldown_ms
 * ARGV[4] = reason
 * ARGV[5] = force ('1' | '0')
 */
export const CIRCUIT_TRANSITION_LUA = `
local t = redis.call('TIME')
local now_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local expected_epoch = tonumber(ARGV[1])
local target_state = ARGV[2]
local cooldown_ms = tonumber(ARGV[3]) or 0
local reason = ARGV[4] or ''
local force_flag = ARGV[5] == '1'

local current_epoch = tonumber(redis.call('HGET', KEYS[1], 'epoch') or '0')
local current_state = redis.call('HGET', KEYS[1], 'state') or 'CLOSED'
local current_cooldown_until = tonumber(redis.call('HGET', KEYS[1], 'cooldown_until_ms') or '0')

if expected_epoch ~= current_epoch then
  return {'REJECTED', 'STALE_EPOCH', tostring(current_epoch), current_state, tostring(now_ms)}
end

if current_state == 'OPEN' and target_state == 'HALF_OPEN' and not force_flag and now_ms < current_cooldown_until then
  return {'REJECTED', 'COOLDOWN_ACTIVE', tostring(current_epoch), current_state, tostring(now_ms), tostring(current_cooldown_until)}
end

local next_epoch = current_epoch + 1
local cooldown_until = 0
if target_state == 'OPEN' and cooldown_ms > 0 then
  cooldown_until = now_ms + cooldown_ms
end

redis.call('HSET', KEYS[1],
  'state', target_state,
  'epoch', tostring(next_epoch),
  'updated_at_ms', tostring(now_ms),
  'cooldown_until_ms', tostring(cooldown_until),
  'reason', reason,
  'half_open_probe_id', '',
  'half_open_probe_expires_at_ms', '0'
)

return {'OK', target_state, tostring(next_epoch), current_state, tostring(now_ms), tostring(cooldown_until)}
`.trim();

const VALID_CIRCUIT_STATES: ReadonlySet<CircuitState> = new Set(['CLOSED', 'OPEN', 'HALF_OPEN']);

function normalizeToken(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed;
}

function normalizeHashTagComponent(value: unknown): string | null {
  const trimmed = normalizeToken(value);
  if (!trimmed || trimmed.includes('{') || trimmed.includes('}')) {
    return null;
  }
  return trimmed;
}

/**
 * Builds Redis Cluster slot-colocated keys using `{provider:account_id}` hash tags.
 */
export function buildReservationKeys(
  scope: ZeroCostScope,
  reservationId: string,
  keyPrefix: string = DEFAULT_KEY_PREFIX,
): ZeroCostReservationKeys | null {
  const provider = normalizeHashTagComponent(scope.provider);
  const accountId = normalizeHashTagComponent(scope.account_id);
  const resId = normalizeToken(reservationId);
  if (!provider || !accountId || !resId) {
    return null;
  }
  const modelId = scope.model_id !== undefined ? normalizeToken(scope.model_id) : null;
  const hashTag = `{${provider}:${accountId}}`;
  const quotaSuffix = modelId ? `quota:${modelId}` : 'quota';
  return {
    hashTag,
    circuitKey: `${keyPrefix}zc:${hashTag}:circuit`,
    quotaKey: `${keyPrefix}zc:${hashTag}:${quotaSuffix}`,
    reservationKey: `${keyPrefix}zc:${hashTag}:res:${resId}`,
  };
}

@Injectable()
export class ZeroCostReservationService {
  constructor(
    @Optional()
    @Inject(ZERO_COST_RESERVATION_REDIS_CLIENT)
    private readonly redis: ReservationStoreClient | null = null,
  ) {}

  /**
   * Default-off lane gate. Returns `true` ONLY when
   * `MC_ZERO_COST_RESERVATION_ENABLED === 'true'`.
   */
  isLaneEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return env[ZERO_COST_RESERVATION_ENV_VAR] === 'true';
  }

  /**
   * Phase 1: Atomically verify circuit-breaker state and reserve RPM (1 per physical attempt),
   * estimated TPM, and optional RPD in Redis using `redis.call('TIME')`.
   * Strictly FAIL-CLOSED when Redis is unavailable or errors.
   */
  async reserve(
    request: ZeroCostReserveRequest,
    options: ZeroCostReservationOptions = {},
  ): Promise<ZeroCostReserveResult> {
    const env = options.env ?? process.env;
    if (!this.isLaneEnabled(env)) {
      return {
        reserved: false,
        code: 'LANE_DISABLED',
        reason: 'Zero-cost reservation lane is disabled by default.',
      };
    }

    const logicalRequestId = normalizeToken(request.logical_request_id);
    const routeIntentKey = normalizeToken(request.route_intent_key);
    const physicalAttemptId = normalizeToken(request.physical_attempt_id);
    const reservationId =
      request.reservation_id !== undefined
        ? normalizeToken(request.reservation_id)
        : physicalAttemptId
          ? `res:${physicalAttemptId}`
          : null;

    if (
      !logicalRequestId ||
      !routeIntentKey ||
      !physicalAttemptId ||
      !reservationId ||
      !Number.isSafeInteger(request.estimated_tokens) ||
      request.estimated_tokens < 0 ||
      !Number.isSafeInteger(request.rpm_limit) ||
      request.rpm_limit <= 0 ||
      !Number.isSafeInteger(request.tpm_limit) ||
      request.tpm_limit <= 0
    ) {
      return {
        reserved: false,
        code: 'INVALID_REQUEST',
        reason:
          'Invalid reservation request: provider, account_id, logical_request_id, route_intent_key, physical_attempt_id, and safe-integer positive quota limits are required.',
      };
    }

    if (request.rpd_limit !== undefined && !Number.isSafeInteger(request.rpd_limit)) {
      return {
        reserved: false,
        code: 'INVALID_REQUEST',
        reason: 'Invalid rpd_limit: must be a safe integer.',
      };
    }

    if (
      request.reservation_ttl_ms !== undefined &&
      (!Number.isSafeInteger(request.reservation_ttl_ms) ||
        request.reservation_ttl_ms <= 0 ||
        request.reservation_ttl_ms > MAX_RESERVATION_TTL_MS)
    ) {
      return {
        reserved: false,
        code: 'INVALID_REQUEST',
        reason: `Invalid reservation_ttl_ms: must be a positive safe integer <= ${MAX_RESERVATION_TTL_MS}.`,
      };
    }

    if (
      request.expected_circuit_epoch !== undefined &&
      (!Number.isSafeInteger(request.expected_circuit_epoch) || request.expected_circuit_epoch < 0)
    ) {
      return {
        reserved: false,
        code: 'INVALID_REQUEST',
        reason: 'Invalid expected_circuit_epoch: must be a non-negative safe integer.',
      };
    }

    const keys = buildReservationKeys(request, reservationId, options.keyPrefix);
    if (!keys) {
      return {
        reserved: false,
        code: 'INVALID_REQUEST',
        reason:
          'Invalid scope (provider/account_id must be non-empty and must not contain braces).',
      };
    }

    if (!this.redis) {
      return {
        reserved: false,
        code: 'RESERVATION_STORE_UNAVAILABLE',
        reason: 'Redis reservation store is not configured (fail-closed on zero-cost lane).',
      };
    }

    const rpdLimit =
      request.rpd_limit !== undefined && request.rpd_limit > 0 ? request.rpd_limit : 0;
    const ttlMs =
      request.reservation_ttl_ms !== undefined
        ? request.reservation_ttl_ms
        : DEFAULT_RESERVATION_TTL_MS;
    const expectedEpochArg =
      request.expected_circuit_epoch !== undefined ? String(request.expected_circuit_epoch) : '';

    let raw: unknown;
    try {
      raw = await this.redis.eval(
        RESERVE_LUA,
        3,
        keys.circuitKey,
        keys.quotaKey,
        keys.reservationKey,
        request.rpm_limit,
        request.tpm_limit,
        rpdLimit,
        request.estimated_tokens,
        reservationId,
        logicalRequestId,
        routeIntentKey,
        physicalAttemptId,
        ttlMs,
        expectedEpochArg,
      );
    } catch {
      return {
        reserved: false,
        code: 'RESERVATION_STORE_UNAVAILABLE',
        reason: 'Redis reservation store failed during atomic reserve (fail-closed).',
      };
    }

    if (!Array.isArray(raw) || raw.length < 2) {
      return {
        reserved: false,
        code: 'RESERVATION_STORE_UNAVAILABLE',
        reason: 'Malformed response from Redis reservation store (fail-closed).',
      };
    }

    const status = String(raw[0]);
    if (status === 'OK') {
      return {
        reserved: true,
        code: 'RESERVED',
        reason: 'Quota reserved atomically for physical attempt.',
        reservation_id: String(raw[1]),
        logical_request_id: logicalRequestId,
        route_intent_key: routeIntentKey,
        physical_attempt_id: physicalAttemptId,
        circuit_epoch: Number(raw[2]),
        redis_time_ms: Number(raw[3]),
        rpm_used: Number(raw[4]),
        tpm_used: Number(raw[5]),
        rpd_used: Number(raw[6]),
      };
    }

    if (status === 'DENY') {
      const denyCode = String(raw[1]);
      if (denyCode === 'QUOTA_EXCEEDED') {
        const dim = String(raw[2]) as QuotaDimension;
        return {
          reserved: false,
          code: 'QUOTA_EXCEEDED',
          reason: `Zero-cost ${dim} quota exceeded (${raw[3]}/${raw[4]}).`,
          exceeded_dimension: dim,
          redis_time_ms: Number(raw[5]),
        };
      }
      if (
        denyCode === 'CIRCUIT_OPEN' ||
        denyCode === 'CIRCUIT_HALF_OPEN_BUSY' ||
        denyCode === 'CIRCUIT_EPOCH_MISMATCH' ||
        denyCode === 'DUPLICATE_RESERVATION'
      ) {
        return {
          reserved: false,
          code: denyCode,
          reason: `Reservation refused by atomic guard: ${denyCode}.`,
          circuit_epoch: Number(raw[2]),
          redis_time_ms: Number(raw[3]),
          ...(denyCode === 'CIRCUIT_OPEN' && raw.length >= 5
            ? { cooldown_until_ms: Number(raw[4]) }
            : {}),
        };
      }
    }

    return {
      reserved: false,
      code: 'RESERVATION_STORE_UNAVAILABLE',
      reason: 'Unexpected reply from Redis reservation store (fail-closed).',
    };
  }

  /**
   * Phase 2: Atomically reconcile `actual_tokens - estimated_tokens` and mark the
   * reservation settled idempotently (lost-ACK replays converge without double-refund/debit).
   */
  async reconcile(
    request: ZeroCostReconcileRequest,
    options: ZeroCostReservationOptions = {},
  ): Promise<ZeroCostReconcileResult> {
    const env = options.env ?? process.env;
    const reservationId = normalizeToken(request.reservation_id) ?? '';

    if (!this.isLaneEnabled(env)) {
      return {
        settled: false,
        already_settled: false,
        code: 'LANE_DISABLED',
        reason: 'Zero-cost reservation lane is disabled by default.',
        reservation_id: reservationId,
      };
    }

    if (
      !reservationId ||
      !Number.isSafeInteger(request.actual_tokens) ||
      request.actual_tokens < 0
    ) {
      return {
        settled: false,
        already_settled: false,
        code: 'INVALID_REQUEST',
        reason:
          'Reconcile requires a non-empty reservation_id and non-negative safe-integer actual_tokens.',
        reservation_id: reservationId,
      };
    }

    const keys = buildReservationKeys(request, reservationId, options.keyPrefix);
    if (!keys) {
      return {
        settled: false,
        already_settled: false,
        code: 'INVALID_REQUEST',
        reason:
          'Invalid scope (provider/account_id must be non-empty and must not contain braces).',
        reservation_id: reservationId,
      };
    }

    if (!this.redis) {
      return {
        settled: false,
        already_settled: false,
        code: 'RESERVATION_STORE_UNAVAILABLE',
        reason: 'Redis reservation store is not configured (fail-closed).',
        reservation_id: reservationId,
      };
    }

    let raw: unknown;
    try {
      raw = await this.redis.eval(
        RECONCILE_LUA,
        3,
        keys.circuitKey,
        keys.quotaKey,
        keys.reservationKey,
        request.actual_tokens,
        reservationId,
      );
    } catch {
      return {
        settled: false,
        already_settled: false,
        code: 'RESERVATION_STORE_UNAVAILABLE',
        reason: 'Redis reservation store failed during atomic reconcile (fail-closed).',
        reservation_id: reservationId,
      };
    }

    if (!Array.isArray(raw) || raw.length < 4) {
      return {
        settled: false,
        already_settled: false,
        code: 'RESERVATION_STORE_UNAVAILABLE',
        reason: 'Malformed response from Redis reservation store during reconcile.',
        reservation_id: reservationId,
      };
    }

    const status = String(raw[0]);
    if (status === 'SETTLED') {
      return {
        settled: true,
        already_settled: false,
        code: 'SETTLED',
        reason: 'Reservation reconciled and marked settled.',
        reservation_id: reservationId,
        delta_tokens: Number(raw[1]),
        actual_tokens: Number(raw[2]),
        redis_time_ms: Number(raw[3]),
      };
    }
    if (status === 'ALREADY_SETTLED') {
      return {
        settled: true,
        already_settled: true,
        code: 'ALREADY_SETTLED',
        reason: 'Reservation was already settled (idempotent lost-ACK replay converged).',
        reservation_id: reservationId,
        delta_tokens: Number(raw[1]),
        actual_tokens: Number(raw[2]),
        redis_time_ms: Number(raw[3]),
      };
    }
    if (status === 'NOT_FOUND') {
      return {
        settled: false,
        already_settled: false,
        code: 'NOT_FOUND',
        reason: 'Reservation record not found or expired.',
        reservation_id: reservationId,
        redis_time_ms: Number(raw[3]),
      };
    }

    return {
      settled: false,
      already_settled: false,
      code: 'RESERVATION_STORE_UNAVAILABLE',
      reason: 'Unexpected reply from Redis reservation store during reconcile.',
      reservation_id: reservationId,
    };
  }

  /**
   * Epoch-fenced circuit-breaker transition. Refuses stale/mismatched epoch transitions atomically.
   */
  async transitionCircuit(
    request: ZeroCostCircuitTransitionRequest,
    options: ZeroCostReservationOptions = {},
  ): Promise<ZeroCostCircuitTransitionResult> {
    const env = options.env ?? process.env;
    if (!this.isLaneEnabled(env)) {
      return {
        transitioned: false,
        code: 'LANE_DISABLED',
        reason: 'Zero-cost reservation lane is disabled by default.',
      };
    }

    if (
      !Number.isSafeInteger(request.expected_epoch) ||
      request.expected_epoch < 0 ||
      !VALID_CIRCUIT_STATES.has(request.target_state)
    ) {
      return {
        transitioned: false,
        code: 'INVALID_REQUEST',
        reason:
          'Circuit transition requires a non-negative safe-integer expected_epoch and valid target_state.',
      };
    }

    if (
      request.cooldown_ms !== undefined &&
      (!Number.isSafeInteger(request.cooldown_ms) || request.cooldown_ms < 0)
    ) {
      return {
        transitioned: false,
        code: 'INVALID_REQUEST',
        reason: 'Invalid cooldown_ms: must be a non-negative safe integer.',
      };
    }

    const keys = buildReservationKeys(request, 'circuit-op', options.keyPrefix);
    if (!keys) {
      return {
        transitioned: false,
        code: 'INVALID_REQUEST',
        reason:
          'Invalid scope (provider/account_id must be non-empty and must not contain braces).',
      };
    }

    if (!this.redis) {
      return {
        transitioned: false,
        code: 'RESERVATION_STORE_UNAVAILABLE',
        reason: 'Redis reservation store is not configured (fail-closed).',
      };
    }

    const cooldownMs = request.cooldown_ms !== undefined ? request.cooldown_ms : 0;
    const reason = typeof request.reason === 'string' ? request.reason.trim() : '';
    const forceArg = request.force === true ? '1' : '0';

    let raw: unknown;
    try {
      raw = await this.redis.eval(
        CIRCUIT_TRANSITION_LUA,
        1,
        keys.circuitKey,
        request.expected_epoch,
        request.target_state,
        cooldownMs,
        reason,
        forceArg,
      );
    } catch {
      return {
        transitioned: false,
        code: 'RESERVATION_STORE_UNAVAILABLE',
        reason: 'Redis reservation store failed during circuit transition (fail-closed).',
      };
    }

    if (!Array.isArray(raw) || raw.length < 5) {
      return {
        transitioned: false,
        code: 'RESERVATION_STORE_UNAVAILABLE',
        reason: 'Malformed response from Redis reservation store during circuit transition.',
      };
    }

    const status = String(raw[0]);
    if (status === 'OK') {
      return {
        transitioned: true,
        code: 'TRANSITIONED',
        reason: `Circuit transitioned to ${String(raw[1])} at epoch ${String(raw[2])}.`,
        state: String(raw[1]) as CircuitState,
        epoch: Number(raw[2]),
        previous_state: String(raw[3]) as CircuitState,
        redis_time_ms: Number(raw[4]),
        ...(raw.length >= 6 ? { cooldown_until_ms: Number(raw[5]) } : {}),
      };
    }

    if (status === 'REJECTED' && String(raw[1]) === 'STALE_EPOCH') {
      return {
        transitioned: false,
        code: 'STALE_EPOCH',
        reason: `Circuit transition rejected: expected_epoch=${request.expected_epoch} does not match current epoch=${String(raw[2])}.`,
        epoch: Number(raw[2]),
        state: String(raw[3]) as CircuitState,
        redis_time_ms: Number(raw[4]),
      };
    }

    if (status === 'REJECTED' && String(raw[1]) === 'COOLDOWN_ACTIVE') {
      return {
        transitioned: false,
        code: 'COOLDOWN_ACTIVE',
        reason: `Circuit transition OPEN -> HALF_OPEN rejected: cooldown active until ${String(raw[5])}.`,
        epoch: Number(raw[2]),
        state: String(raw[3]) as CircuitState,
        redis_time_ms: Number(raw[4]),
        cooldown_until_ms: Number(raw[5]),
      };
    }

    return {
      transitioned: false,
      code: 'RESERVATION_STORE_UNAVAILABLE',
      reason: 'Unexpected reply from Redis reservation store during circuit transition.',
    };
  }
}
