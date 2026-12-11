import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import {
  executeRequestSchema,
  perConnectorExecuteSchema,
  type ExecuteRequestDto,
  type PerConnectorExecuteDto,
} from './dto/execute.dto';
import { ConnectorsService, GatewaySettlementUncertainError } from './connectors.service';
import type {
  IConnector,
  ConnectorRequest,
  ConnectorResponse,
} from './interfaces/connector.interface';
import type { PrismaService } from '../prisma/prisma.service';
import { OutputGuardMiddleware } from './output-guard/output-guard.middleware';
import type { CatalogRepositoryLike } from './catalog.repository';
import type { ModalityCatalogService } from './modality-catalog.service';
import { BillingService, type RequestIntentHandle } from '../billing/billing.service';
import { intentPayloadFingerprint } from '../billing/intent';

interface StoredIntent {
  id: string;
  apiKeyId: string;
  intentKey: string;
  clientSupplied: boolean;
  payloadFingerprint: string;
  holdUsd: Prisma.Decimal;
  state: 'held' | 'completed' | 'released' | 'expired';
  requestId: string | null;
  response: unknown;
  dispatchBoundaryCrossedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  expiresAt: Date;
}

interface StoredTombstone {
  apiKeyId: string;
  intentKey: string;
  intentId: string;
  payloadFingerprint: string;
  stage: string;
  connector: string;
  model: string;
  createdAt: Date;
}

/**
 * In-memory Prisma double that faithfully implements the `requestIntent` state
 * machine used by the real `BillingService` (`openIntent`, `resolveReplay`,
 * `reclaimIntent`, `settleIntentInTx`, `releaseIntent`) plus injectable failure
 * modes on the `persistAndSettle` transaction.
 */
function createInMemoryPrisma(options?: {
  onPersistTx?: (tx: unknown, fn: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
  failTombstoneUpsert?: () => boolean;
}) {
  const intentsByKey = new Map<string, StoredIntent>();
  const intentsById = new Map<string, StoredIntent>();
  const tombstonesByKey = new Map<string, StoredTombstone>();
  const heldByApiKey = new Map<string, Prisma.Decimal>();
  let nextIntentSeq = 1;
  let nextRequestSeq = 1;

  const keyOf = (apiKeyId: string, intentKey: string) => `${apiKeyId}::${intentKey}`;

  const txClient = {
    request: {
      create: vi.fn(async () => ({ id: `req-${nextRequestSeq++}` })),
    },
    creditsLedger: {
      create: vi.fn(async () => ({})),
    },
    creditsBalance: {
      upsert: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
      findUnique: vi.fn(async ({ where }: { where: { apiKeyId: string } }) => ({
        balanceUsd: new Prisma.Decimal(100),
        heldUsd: heldByApiKey.get(where.apiKeyId) ?? new Prisma.Decimal(0),
      })),
    },
    $queryRaw: vi.fn(async (strings?: TemplateStringsArray, ...values: unknown[]) => {
      const sql = Array.isArray(strings) ? strings.join('?') : String(strings ?? '');
      if (
        sql.includes('UPDATE request_intent') &&
        sql.includes('RETURNING dispatch_boundary_crossed_at')
      ) {
        const id = String(values[0]);
        const row = intentsById.get(id);
        if (!row || row.state !== 'held') return [];
        row.state = 'expired';
        row.completedAt = new Date();
        return [{ dispatch_boundary_crossed_at: row.dispatchBoundaryCrossedAt }];
      }
      return [{ balance_usd: new Prisma.Decimal(100) }];
    }),
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = Array.isArray(strings) ? strings.join('?') : String(strings);
      if (sql.includes('held_usd = held_usd +')) {
        const amount = new Prisma.Decimal(String(values[0]));
        const apiKeyId = String(values[1]);
        const cur = heldByApiKey.get(apiKeyId) ?? new Prisma.Decimal(0);
        heldByApiKey.set(apiKeyId, cur.plus(amount));
      } else if (sql.includes('GREATEST(held_usd -')) {
        const amount = new Prisma.Decimal(String(values[0]));
        const apiKeyId = String(values[1]);
        const cur = heldByApiKey.get(apiKeyId) ?? new Prisma.Decimal(0);
        const next = cur.minus(amount);
        heldByApiKey.set(apiKeyId, next.isNegative() ? new Prisma.Decimal(0) : next);
      }
      return 1;
    }),
    dispatchUncertainTombstone: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { apiKeyId_intentKey: { apiKeyId: string; intentKey: string } };
        }) => {
          const row = tombstonesByKey.get(
            keyOf(where.apiKeyId_intentKey.apiKeyId, where.apiKeyId_intentKey.intentKey),
          );
          return row ? { ...row } : null;
        },
      ),
      upsert: vi.fn(
        async ({
          where,
          create,
        }: {
          where: { apiKeyId_intentKey: { apiKeyId: string; intentKey: string } };
          create: Omit<StoredTombstone, 'createdAt'>;
          update: Record<string, never>;
        }) => {
          if (options?.failTombstoneUpsert?.()) {
            throw new Error('simulated tombstone upsert DB outage');
          }
          const k = keyOf(where.apiKeyId_intentKey.apiKeyId, where.apiKeyId_intentKey.intentKey);
          const existing = tombstonesByKey.get(k);
          if (existing) return { ...existing };
          const row: StoredTombstone = { ...create, createdAt: new Date() };
          tombstonesByKey.set(k, row);
          return { ...row };
        },
      ),
    },
    requestIntent: {
      create: vi.fn(
        async ({
          data,
        }: {
          data: Omit<
            StoredIntent,
            | 'id'
            | 'requestId'
            | 'response'
            | 'dispatchBoundaryCrossedAt'
            | 'completedAt'
            | 'createdAt'
          >;
        }) => {
          const k = keyOf(data.apiKeyId, data.intentKey);
          if (intentsByKey.has(k)) {
            throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
              code: 'P2002',
              clientVersion: 'test',
            });
          }
          const row: StoredIntent = {
            id: `intent-${nextIntentSeq++}`,
            apiKeyId: data.apiKeyId,
            intentKey: data.intentKey,
            clientSupplied: data.clientSupplied,
            payloadFingerprint: data.payloadFingerprint,
            holdUsd: new Prisma.Decimal(data.holdUsd),
            state: data.state,
            requestId: null,
            response: null,
            dispatchBoundaryCrossedAt: null,
            completedAt: null,
            createdAt: new Date(),
            expiresAt: data.expiresAt,
          };
          intentsByKey.set(k, row);
          intentsById.set(row.id, row);
          return { ...row };
        },
      ),
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { apiKeyId_intentKey: { apiKeyId: string; intentKey: string } };
        }) => {
          const row = intentsByKey.get(
            keyOf(where.apiKeyId_intentKey.apiKeyId, where.apiKeyId_intentKey.intentKey),
          );
          return row ? { ...row } : null;
        },
      ),
      findMany: vi.fn(
        async ({
          where,
          take,
        }: {
          where?: { state?: string; expiresAt?: { lt?: Date } };
          take?: number;
        }) => {
          const rows = Array.from(intentsById.values()).filter((row) => {
            if (where?.state && row.state !== where.state) return false;
            if (where?.expiresAt?.lt && !(row.expiresAt < where.expiresAt.lt)) return false;
            return true;
          });
          return rows.slice(0, take ?? rows.length).map((r) => ({ ...r }));
        },
      ),
      deleteMany: vi.fn(
        async ({ where }: { where?: { state?: { in?: string[] }; createdAt?: { lt?: Date } } }) => {
          let count = 0;
          for (const row of Array.from(intentsById.values())) {
            if (where?.state?.in && !where.state.in.includes(row.state)) continue;
            if (where?.createdAt?.lt && !(row.createdAt < where.createdAt.lt)) continue;
            intentsById.delete(row.id);
            intentsByKey.delete(keyOf(row.apiKeyId, row.intentKey));
            count += 1;
          }
          return { count };
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: {
            id: string;
            state: string | { in: string[] };
            dispatchBoundaryCrossedAt?: null;
          };
          data: Partial<StoredIntent>;
        }) => {
          const row = intentsById.get(where.id);
          if (!row) return { count: 0 };
          const allowedStates = typeof where.state === 'string' ? [where.state] : where.state.in;
          if (!allowedStates.includes(row.state)) return { count: 0 };
          if ('dispatchBoundaryCrossedAt' in where && where.dispatchBoundaryCrossedAt === null) {
            if (row.dispatchBoundaryCrossedAt !== null) return { count: 0 };
          }
          if (data.state !== undefined) row.state = data.state;
          if (data.holdUsd !== undefined) row.holdUsd = new Prisma.Decimal(data.holdUsd);
          if (data.expiresAt !== undefined) row.expiresAt = data.expiresAt;
          if (data.requestId !== undefined) row.requestId = data.requestId;
          if (data.response !== undefined) {
            row.response = data.response === Prisma.DbNull ? null : data.response;
          }
          if (data.dispatchBoundaryCrossedAt !== undefined) {
            row.dispatchBoundaryCrossedAt = data.dispatchBoundaryCrossedAt;
          }
          if (data.completedAt !== undefined) row.completedAt = data.completedAt;
          return { count: 1 };
        },
      ),
    },
    firstDispatchObservation: {
      create: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
      findUnique: vi.fn(async () => null),
    },
  };

  let failNextTx = false;
  const prisma = {
    ...txClient,
    $transaction: vi.fn(async (fn: (tx: typeof txClient) => Promise<unknown>) => {
      if (failNextTx && options?.onPersistTx) {
        failNextTx = false;
        return options.onPersistTx(txClient, fn as (tx: unknown) => Promise<unknown>);
      }
      return fn(txClient);
    }),
  };

  return {
    prisma: prisma as unknown as PrismaService,
    intentsByKey,
    intentsById,
    tombstonesByKey,
    heldByApiKey,
    setNextTxAsPersist(enabled: boolean) {
      failNextTx = enabled;
    },
  };
}

function makeSyntheticConnector(
  handler: (req: ConnectorRequest, callIndex: number) => Promise<ConnectorResponse>,
) {
  let physicalSendCount = 0;
  const receivedRequests: ConnectorRequest[] = [];
  const connector: IConnector = {
    name: 'synthetic-gw',
    type: 'api',
    execute: vi.fn(async (req: ConnectorRequest) => {
      physicalSendCount += 1;
      receivedRequests.push(req);
      return handler(req, physicalSendCount);
    }),
    getStatus: vi.fn().mockResolvedValue({
      name: 'synthetic-gw',
      healthy: true,
      activeJobs: 0,
      queuedJobs: 0,
      rateLimitStatus: 'ok',
    }),
    getCapabilities: vi.fn().mockReturnValue({
      name: 'synthetic-gw',
      type: 'api',
      models: ['synth-free'],
      supportsStreaming: false,
      supportsJsonSchema: false,
      supportsTools: false,
      maxTimeout: 60_000,
    }),
    resetCircuitBreaker: vi.fn().mockReturnValue([]),
  };

  return {
    connector,
    get physicalSendCount() {
      return physicalSendCount;
    },
    receivedRequests,
  };
}

function buildService(
  prisma: PrismaService,
  billing?: BillingService,
  guardMaxRetries = 3,
): ConnectorsService {
  const mockQueue = { add: vi.fn() } as unknown as Queue;
  const mockMetrics = {
    record: vi.fn(),
    getAll: vi.fn().mockReturnValue({}),
    incrementProcessingTierUnknown: vi.fn(),
  };
  const noopCatalogRepo: CatalogRepositoryLike = { findAll: vi.fn().mockResolvedValue([]) };
  const emptyModalityCatalog = {
    getEntries: () => [],
    getFilteredEntries: () => [],
  } as unknown as ModalityCatalogService;

  return new ConnectorsService(
    mockQueue,
    prisma,
    mockMetrics as never,
    new OutputGuardMiddleware({ enabled: true, maxRetries: guardMaxRetries, timeoutMs: 30_000 }),
    emptyModalityCatalog,
    noopCatalogRepo,
    null,
    undefined,
    undefined,
    billing,
  );
}

describe('C310 Gateway seam — public DTO parsing, single-attempt clamp, and durable settlement', () => {
  const originalSingleAttempt = process.env.MC_GATEWAY_SINGLE_ATTEMPT_LANE;
  const originalDurableSettlement = process.env.MC_GATEWAY_DURABLE_SETTLEMENT;
  const originalProviderAccess = process.env.PROVIDER_ACCESS;

  beforeEach(() => {
    delete process.env.MC_GATEWAY_SINGLE_ATTEMPT_LANE;
    delete process.env.MC_GATEWAY_DURABLE_SETTLEMENT;
    process.env.PROVIDER_ACCESS = '';
  });

  afterEach(() => {
    if (originalSingleAttempt === undefined) delete process.env.MC_GATEWAY_SINGLE_ATTEMPT_LANE;
    else process.env.MC_GATEWAY_SINGLE_ATTEMPT_LANE = originalSingleAttempt;

    if (originalDurableSettlement === undefined) delete process.env.MC_GATEWAY_DURABLE_SETTLEMENT;
    else process.env.MC_GATEWAY_DURABLE_SETTLEMENT = originalDurableSettlement;

    if (originalProviderAccess === undefined) delete process.env.PROVIDER_ACCESS;
    else process.env.PROVIDER_ACCESS = originalProviderAccess;
  });

  describe('1. Public HTTP DTO parser + server-owned single-attempt clamp', () => {
    it('preserves maxRetries: 0 through executeRequestSchema and dispatches exactly once on transient failure', async () => {
      const { prisma } = createInMemoryPrisma();
      const service = buildService(prisma);
      const synth = makeSyntheticConnector(async () => ({
        id: 'err-1',
        connector: 'synthetic-gw',
        model: 'synth-free',
        result: '',
        usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10, costUsd: 0 },
        latencyMs: 5,
        status: 'error',
        error: {
          type: 'server_error',
          message: 'transient 502',
          retryable: true,
          recommendation: 'retry',
        },
      }));
      service.register(synth.connector);

      const pipe = new ZodValidationPipe(executeRequestSchema);
      const parsed = pipe.transform({
        connector: 'synthetic-gw',
        prompt: 'hello',
        model: 'synth-free',
        maxRetries: 0,
      }) as ExecuteRequestDto;

      expect(parsed.maxRetries).toBe(0);

      const { connector, ...request } = parsed;
      const res = await service.execute(connector!, request, 'api-key-1');

      expect(res.status).toBe('error');
      expect(res.attempt).toBe(1);
      expect(res.maxAttempts).toBe(1);
      expect(synth.physicalSendCount).toBe(1);
    });

    it('clamps conflicting caller maxRetries through perConnectorExecuteSchema when gatewaySingleAttempt: true', async () => {
      const { prisma } = createInMemoryPrisma();
      const service = buildService(prisma);
      const synth = makeSyntheticConnector(async () => ({
        id: 'err-2',
        connector: 'synthetic-gw',
        model: 'synth-free',
        result: '',
        usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10, costUsd: 0 },
        latencyMs: 5,
        status: 'error',
        error: {
          type: 'rate_limited',
          message: '429',
          retryable: true,
          recommendation: 'retry',
        },
      }));
      service.register(synth.connector);

      const pipe = new ZodValidationPipe(perConnectorExecuteSchema);
      const parsed = pipe.transform({
        prompt: 'hello',
        model: 'synth-free',
        maxRetries: 5,
        gatewaySingleAttempt: true,
      }) as PerConnectorExecuteDto;

      expect(parsed.gatewaySingleAttempt).toBe(true);
      expect(parsed.maxRetries).toBe(5);

      const res = await service.execute('synthetic-gw', parsed, 'api-key-1');

      expect(res.status).toBe('error');
      expect(res.attempt).toBe(1);
      expect(res.maxAttempts).toBe(1);
      expect(synth.physicalSendCount).toBe(1);
      // Control flag must never leak into the provider payload
      expect('gatewaySingleAttempt' in synth.receivedRequests[0]).toBe(false);
    });

    it('enforces single-attempt clamp via MC_GATEWAY_SINGLE_ATTEMPT_LANE=true even when caller omits gatewaySingleAttempt', async () => {
      process.env.MC_GATEWAY_SINGLE_ATTEMPT_LANE = 'true';

      const { prisma } = createInMemoryPrisma();
      const service = buildService(prisma);
      const synth = makeSyntheticConnector(async () => ({
        id: 'err-env',
        connector: 'synthetic-gw',
        model: 'synth-free',
        result: '',
        usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10, costUsd: 0 },
        latencyMs: 5,
        status: 'error',
        error: {
          type: 'server_error',
          message: '503',
          retryable: true,
          recommendation: 'retry',
        },
      }));
      service.register(synth.connector);

      const parsed = executeRequestSchema.parse({
        connector: 'synthetic-gw',
        prompt: 'hello',
        model: 'synth-free',
        maxRetries: 4,
      });
      const { connector, ...request } = parsed;
      const res = await service.execute(connector!, request, 'api-key-1');

      expect(res.attempt).toBe(1);
      expect(res.maxAttempts).toBe(1);
      expect(synth.physicalSendCount).toBe(1);
    });

    it('clamps output-guard repair retries to 0 on Gateway lane (physicalSendCount === 1) while preserving legacy guard retries', async () => {
      // Gateway lane: output_format + invalid JSON => 1 physical send (0 guard retries)
      const { prisma: gwPrisma } = createInMemoryPrisma();
      const gwService = buildService(gwPrisma, undefined, 3);
      const gwSynth = makeSyntheticConnector(async () => ({
        id: 'guard-gw',
        connector: 'synthetic-gw',
        model: 'synth-free',
        result: 'definitely-not-valid-json{{{',
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20, costUsd: 0 },
        latencyMs: 5,
        status: 'success',
      }));
      gwService.register(gwSynth.connector);

      const gwParsed = executeRequestSchema.parse({
        connector: 'synthetic-gw',
        prompt: 'return json',
        model: 'synth-free',
        output_format: 'json',
        gatewaySingleAttempt: true,
      });
      const { connector: gwConn, ...gwReq } = gwParsed;
      const gwRes = await gwService.execute(gwConn!, gwReq, 'api-key-1');

      expect(gwRes.status).toBe('error');
      expect(gwRes.error?.type).toBe('guard_exhausted');
      expect(gwRes.repair_report?.retries).toBe(0);
      expect(gwSynth.physicalSendCount).toBe(1);

      // Legacy lane (default-OFF): same request without gatewaySingleAttempt runs 1 + 3 = 4 sends
      const { prisma: legacyPrisma } = createInMemoryPrisma();
      const legacyService = buildService(legacyPrisma, undefined, 3);
      const legacySynth = makeSyntheticConnector(async () => ({
        id: 'guard-legacy',
        connector: 'synthetic-gw',
        model: 'synth-free',
        result: 'definitely-not-valid-json{{{',
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20, costUsd: 0 },
        latencyMs: 5,
        status: 'success',
      }));
      legacyService.register(legacySynth.connector);

      const legacyParsed = executeRequestSchema.parse({
        connector: 'synthetic-gw',
        prompt: 'return json',
        model: 'synth-free',
        output_format: 'json',
      });
      const { connector: legConn, ...legReq } = legacyParsed;
      const legacyRes = await legacyService.execute(legConn!, legReq, 'api-key-1');

      expect(legacyRes.status).toBe('error');
      expect(legacyRes.error?.type).toBe('guard_exhausted');
      expect(legacyRes.repair_report?.retries).toBe(3);
      expect(legacySynth.physicalSendCount).toBe(4);
    });

    it('rejects out-of-range maxRetries at the public Zod boundary', () => {
      expect(() =>
        executeRequestSchema.parse({ connector: 'synthetic-gw', prompt: 'hi', maxRetries: -1 }),
      ).toThrow();
      expect(() =>
        executeRequestSchema.parse({ connector: 'synthetic-gw', prompt: 'hi', maxRetries: 6 }),
      ).toThrow();
      expect(() => perConnectorExecuteSchema.parse({ prompt: 'hi', maxRetries: 1.5 })).toThrow();
    });
  });

  describe('2. Durable settlement failure handling on the Gateway lane', () => {
    it('fails closed (SETTLEMENT_UNCERTAIN), does NOT release intent, and blocks same-key repeat from dispatching again on rollback', async () => {
      const store = createInMemoryPrisma({
        onPersistTx: async () => {
          throw new Error('simulated SQL settlement rollback');
        },
      });
      const billing = new BillingService(store.prisma);
      const releaseSpy = vi.spyOn(billing, 'releaseIntent');
      const service = buildService(store.prisma, billing);

      const synth = makeSyntheticConnector(async () => {
        // Flip the next $transaction (persistAndSettle) to fail after provider dispatch succeeds
        store.setNextTxAsPersist(true);
        return {
          id: 'ok-1',
          connector: 'synthetic-gw',
          model: 'synth-free',
          result: 'valuable provider output',
          usage: { inputTokens: 50, outputTokens: 25, totalTokens: 75, costUsd: 0.001 },
          latencyMs: 12,
          status: 'success',
        };
      });
      service.register(synth.connector);

      const parsed = executeRequestSchema.parse({
        connector: 'synthetic-gw',
        prompt: 'chargeable gateway prompt',
        model: 'synth-free',
        gatewaySingleAttempt: true,
      });
      const { connector, ...request } = parsed;

      // Attempt 1: provider succeeds, SQL settlement throws => must NOT return terminal success
      await expect(
        service.execute(
          connector!,
          { ...request, idempotencyKey: 'gw-route-key-rollback' },
          'api-key-gw',
        ),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(GatewaySettlementUncertainError);
        const e = err as GatewaySettlementUncertainError;
        expect(e.code).toBe('SETTLEMENT_UNCERTAIN');
        expect(e.getStatus()).toBe(503);
        expect(e.intentKey).toBe('gw-route-key-rollback');
        return true;
      });

      expect(synth.physicalSendCount).toBe(1);
      expect(releaseSpy).not.toHaveBeenCalled();
      const stored = store.intentsByKey.get('api-key-gw::gw-route-key-rollback');
      expect(stored?.state).toBe('held');

      // Attempt 2: same key & payload => must NOT re-open or trigger a second physical send
      store.setNextTxAsPersist(false);
      const repeat = await service.execute(
        connector!,
        { ...request, idempotencyKey: 'gw-route-key-rollback' },
        'api-key-gw',
      );
      expect(repeat.status).toBe('error');
      expect(repeat.error?.type).toBe('dispatch_uncertain');
      expect(repeat.error?.retryable).toBe(false);
      expect(repeat.error?.recommendation).toBe('abort');
      expect(store.tombstonesByKey.get('api-key-gw::gw-route-key-rollback')?.stage).toBe(
        'settlement_rollback',
      );
      expect(synth.physicalSendCount).toBe(1);
    });

    it('replays without second dispatch when settlement committed before throwing an ambiguous post-commit error (MC_GATEWAY_DURABLE_SETTLEMENT=true)', async () => {
      process.env.MC_GATEWAY_DURABLE_SETTLEMENT = 'true';

      const store = createInMemoryPrisma({
        onPersistTx: async (tx, fn) => {
          // Simulate commit succeeding on Postgres, then network drop before client receives COMMIT ACK
          await fn(tx);
          throw new Error('simulated post-commit connection reset');
        },
      });
      const billing = new BillingService(store.prisma);
      const releaseSpy = vi.spyOn(billing, 'releaseIntent');
      const service = buildService(store.prisma, billing);

      const synth = makeSyntheticConnector(async () => {
        store.setNextTxAsPersist(true);
        return {
          id: 'ok-ambiguous',
          connector: 'synthetic-gw',
          model: 'synth-free',
          result: 'committed answer',
          usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45, costUsd: 0.0005 },
          latencyMs: 9,
          status: 'success',
        };
      });
      service.register(synth.connector);

      const parsed = executeRequestSchema.parse({
        connector: 'synthetic-gw',
        prompt: 'ambiguous commit prompt',
        model: 'synth-free',
        maxRetries: 0,
      });
      const { connector, ...request } = parsed;

      await expect(
        service.execute(
          connector!,
          { ...request, idempotencyKey: 'gw-route-key-ambiguous' },
          'api-key-gw',
        ),
      ).rejects.toBeInstanceOf(GatewaySettlementUncertainError);

      expect(synth.physicalSendCount).toBe(1);
      expect(releaseSpy).not.toHaveBeenCalled();
      expect(store.intentsByKey.get('api-key-gw::gw-route-key-ambiguous')?.state).toBe('completed');

      // Same-key repeat reconciles to committed replay with ZERO new physical sends
      store.setNextTxAsPersist(false);
      const replayed = await service.execute(
        connector!,
        { ...request, idempotencyKey: 'gw-route-key-ambiguous' },
        'api-key-gw',
      );
      expect(replayed.status).toBe('success');
      expect(replayed.result).toBe('committed answer');
      expect(synth.physicalSendCount).toBe(1);
    });

    it('preserves legacy non-throwing settlement behavior when opt-in Gateway lane flags are OFF', async () => {
      const store = createInMemoryPrisma({
        onPersistTx: async () => {
          throw new Error('simulated SQL failure on legacy lane');
        },
      });
      const billing = new BillingService(store.prisma);
      const releaseSpy = vi.spyOn(billing, 'releaseIntent');
      const service = buildService(store.prisma, billing);

      const synth = makeSyntheticConnector(async () => {
        store.setNextTxAsPersist(true);
        return {
          id: 'ok-legacy',
          connector: 'synthetic-gw',
          model: 'synth-free',
          result: 'legacy result',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0 },
          latencyMs: 5,
          status: 'success',
        };
      });
      service.register(synth.connector);

      const res = await service.execute(
        'synthetic-gw',
        { prompt: 'legacy prompt', model: 'synth-free', idempotencyKey: 'legacy-key-1' },
        'api-key-legacy',
      );

      expect(res.status).toBe('success');
      expect(res.result).toBe('legacy result');
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(store.intentsByKey.get('api-key-legacy::legacy-key-1')?.state).toBe('released');
    });
  });

  describe('3. Already-completed intent control', () => {
    it('cannot downgrade a completed intent via releaseIntent', async () => {
      const store = createInMemoryPrisma();
      const billing = new BillingService(store.prisma);

      const opened = await billing.openIntent({
        apiKeyId: 'api-key-ctrl',
        intentKey: 'ctrl-key-1',
        clientSupplied: true,
        payloadFingerprint: 'fp-1',
        holdUsd: '0',
      });
      expect(opened.outcome).toBe('opened');
      if (opened.outcome !== 'opened') return;

      const intent: RequestIntentHandle = opened.intent;
      const settled = await billing.settleIntent({
        intent,
        amountUsd: '0',
        requestId: 'req-ctrl-1',
        response: { id: 'resp-ctrl', status: 'success', result: 'done' },
      });
      expect(settled).toBe(true);
      expect(store.intentsById.get(intent.id)?.state).toBe('completed');

      // Calling releaseIntent on an already-completed intent must be a no-op
      const released = await billing.releaseIntent(intent);
      expect(released).toBe(false);
      expect(store.intentsById.get(intent.id)?.state).toBe('completed');

      // Re-opening same key still replays the completed response
      const replay = await billing.openIntent({
        apiKeyId: 'api-key-ctrl',
        intentKey: 'ctrl-key-1',
        clientSupplied: true,
        payloadFingerprint: 'fp-1',
        holdUsd: '0',
      });
      expect(replay.outcome).toBe('replay');
    });
  });

  describe('4. C312 F2a/F2b durable dispatch-uncertain tombstone separated from hold release', () => {
    it('F2a: sweepExpiredIntents releases held credit after TTL while tombstone permanently fences repeat across purge & restart', async () => {
      const store = createInMemoryPrisma({
        onPersistTx: async () => {
          throw new Error('simulated SQL settlement rollback');
        },
      });
      const billing = new BillingService(store.prisma);
      const service = buildService(store.prisma, billing);

      const synth = makeSyntheticConnector(async () => {
        store.setNextTxAsPersist(true);
        return {
          id: 'ok-f2a-sweep',
          connector: 'synthetic-gw',
          model: 'synth-free',
          result: 'provider output',
          usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60, costUsd: 0.002 },
          latencyMs: 11,
          status: 'success',
        };
      });
      service.register(synth.connector);

      await expect(
        service.execute(
          'synthetic-gw',
          {
            prompt: 'f2a sweep prompt',
            model: 'synth-free',
            gatewaySingleAttempt: true,
            idempotencyKey: 'gw-f2a-sweep-key',
          },
          'api-key-f2a',
        ),
      ).rejects.toBeInstanceOf(GatewaySettlementUncertainError);

      expect(synth.physicalSendCount).toBe(1);
      const stored = store.intentsByKey.get('api-key-f2a::gw-f2a-sweep-key')!;
      expect(stored.state).toBe('held');
      expect(stored.dispatchBoundaryCrossedAt).not.toBeNull();
      expect(store.tombstonesByKey.get('api-key-f2a::gw-f2a-sweep-key')?.stage).toBe(
        'settlement_rollback',
      );

      // Simulate hold TTL expiry + maintenance sweep
      stored.expiresAt = new Date(Date.now() - 10_000);
      stored.holdUsd = new Prisma.Decimal('0.500000');
      store.heldByApiKey.set('api-key-f2a', new Prisma.Decimal('0.500000'));

      const sweep = await billing.sweepExpiredIntents();
      expect(sweep.swept).toBe(1);
      expect(sweep.releasedUsd).toBe('0.5');
      expect(store.heldByApiKey.get('api-key-f2a')?.toString()).toBe('0');
      expect(stored.state).toBe('expired');
      // Tombstone survives sweep unchanged
      expect(store.tombstonesByKey.get('api-key-f2a::gw-f2a-sweep-key')?.stage).toBe(
        'settlement_rollback',
      );

      // Same-key repeat after TTL expiry + sweep must remain fenced (ZERO second send)
      store.setNextTxAsPersist(false);
      const afterSweep = await service.execute(
        'synthetic-gw',
        {
          prompt: 'f2a sweep prompt',
          model: 'synth-free',
          gatewaySingleAttempt: true,
          idempotencyKey: 'gw-f2a-sweep-key',
        },
        'api-key-f2a',
      );
      expect(afterSweep.status).toBe('error');
      expect(afterSweep.error?.type).toBe('dispatch_uncertain');
      expect(synth.physicalSendCount).toBe(1);

      // Even after purgeSettledIntents deletes the expired request_intent row AND a fresh
      // BillingService/ConnectorsService instance simulates a process restart, key stays fenced
      stored.createdAt = new Date(Date.now() - 86_400_000 * 30);
      const purged = await billing.purgeSettledIntents(1000);
      expect(purged).toBe(1);
      expect(store.intentsByKey.has('api-key-f2a::gw-f2a-sweep-key')).toBe(false);

      const restartedBilling = new BillingService(store.prisma);
      const restartedService = buildService(store.prisma, restartedBilling);
      restartedService.register(synth.connector);
      const afterRestart = await restartedService.execute(
        'synthetic-gw',
        {
          prompt: 'f2a sweep prompt',
          model: 'synth-free',
          gatewaySingleAttempt: true,
          idempotencyKey: 'gw-f2a-sweep-key',
        },
        'api-key-f2a',
      );
      expect(afterRestart.status).toBe('error');
      expect(afterRestart.error?.type).toBe('dispatch_uncertain');
      expect(afterRestart.error?.retryable).toBe(false);
      expect(synth.physicalSendCount).toBe(1);
    });

    it('F2a crash/DB-outage fallback: sweepExpiredIntents materializes tombstone from dispatchBoundaryCrossedAt', async () => {
      let dbDownForTombstone = false;
      const store = createInMemoryPrisma({
        onPersistTx: async () => {
          dbDownForTombstone = true;
          throw new Error('simulated total Postgres disconnect during settle');
        },
        failTombstoneUpsert: () => dbDownForTombstone,
      });
      const billing = new BillingService(store.prisma);
      const service = buildService(store.prisma, billing);

      const synth = makeSyntheticConnector(async () => {
        store.setNextTxAsPersist(true);
        return {
          id: 'ok-crash',
          connector: 'synthetic-gw',
          model: 'synth-free',
          result: 'provider output',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: 0.001 },
          latencyMs: 5,
          status: 'success',
        };
      });
      service.register(synth.connector);

      await expect(
        service.execute(
          'synthetic-gw',
          {
            prompt: 'crash fallback prompt',
            model: 'synth-free',
            gatewaySingleAttempt: true,
            idempotencyKey: 'gw-crash-key',
          },
          'api-key-crash',
        ),
      ).rejects.toBeInstanceOf(GatewaySettlementUncertainError);

      // Tombstone write failed during outage, but dispatchBoundaryCrossedAt was persisted pre-send
      expect(store.tombstonesByKey.has('api-key-crash::gw-crash-key')).toBe(false);
      const stored = store.intentsByKey.get('api-key-crash::gw-crash-key')!;
      expect(stored.dispatchBoundaryCrossedAt).not.toBeNull();

      // DB recovers; TTL expires; sweepExpiredIntents releases hold AND installs tombstone
      dbDownForTombstone = false;
      stored.expiresAt = new Date(Date.now() - 10_000);
      stored.holdUsd = new Prisma.Decimal('0.250000');
      store.heldByApiKey.set('api-key-crash', new Prisma.Decimal('0.250000'));

      const sweep = await billing.sweepExpiredIntents();
      expect(sweep.swept).toBe(1);
      expect(store.heldByApiKey.get('api-key-crash')?.toString()).toBe('0');
      expect(store.tombstonesByKey.get('api-key-crash::gw-crash-key')?.stage).toBe(
        'expired_after_dispatch',
      );

      // Repeat must stay fenced
      const repeat = await service.execute(
        'synthetic-gw',
        {
          prompt: 'crash fallback prompt',
          model: 'synth-free',
          gatewaySingleAttempt: true,
          idempotencyKey: 'gw-crash-key',
        },
        'api-key-crash',
      );
      expect(repeat.status).toBe('error');
      expect(repeat.error?.type).toBe('dispatch_uncertain');
      expect(synth.physicalSendCount).toBe(1);
    });

    it('F2b: post-dispatch connector throw fences key with tombstone and releases hold without reopening reclaimIntent', async () => {
      const store = createInMemoryPrisma();
      const billing = new BillingService(store.prisma);
      const releaseSpy = vi.spyOn(billing, 'releaseIntent');
      const service = buildService(store.prisma, billing);

      const synth = makeSyntheticConnector(async () => {
        // Simulate throwing after upstream transmit
        throw new Error('simulated socket hangup after upstream write');
      });
      service.register(synth.connector);

      await expect(
        service.execute(
          'synthetic-gw',
          {
            prompt: 'f2b connector throw prompt',
            model: 'synth-free',
            gatewaySingleAttempt: true,
            idempotencyKey: 'f2b-throw-1',
          },
          'api-key-f2b',
        ),
      ).rejects.toThrow('simulated socket hangup after upstream write');

      expect(synth.physicalSendCount).toBe(1);
      expect(releaseSpy).not.toHaveBeenCalled();
      expect(store.tombstonesByKey.get('api-key-f2b::f2b-throw-1')?.stage).toBe(
        'post_dispatch_throw',
      );
      expect(store.intentsByKey.get('api-key-f2b::f2b-throw-1')?.state).toBe('expired');

      const repeat = await service.execute(
        'synthetic-gw',
        {
          prompt: 'f2b connector throw prompt',
          model: 'synth-free',
          gatewaySingleAttempt: true,
          idempotencyKey: 'f2b-throw-1',
        },
        'api-key-f2b',
      );
      expect(repeat.status).toBe('error');
      expect(repeat.error?.type).toBe('dispatch_uncertain');
      expect(synth.physicalSendCount).toBe(1);
    });

    it('F2b: finalizeFirstDispatchObservation throw fences key with observation_finalize_throw tombstone', async () => {
      const store = createInMemoryPrisma();
      const billing = new BillingService(store.prisma);
      const releaseSpy = vi.spyOn(billing, 'releaseIntent');
      const service = buildService(store.prisma, billing);

      const synth = makeSyntheticConnector(async () => ({
        id: 'ok-obs',
        connector: 'synthetic-gw',
        model: 'synth-free',
        result: 'provider answered before observation finalize threw',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: 0 },
        latencyMs: 5,
        status: 'success',
      }));
      service.register(synth.connector);

      // Force finalizeFirstDispatchObservation to throw after connector returns
      vi.spyOn(
        service as unknown as {
          reserveFirstDispatchObservation: () => Promise<unknown>;
        },
        'reserveFirstDispatchObservation',
      ).mockResolvedValue({ observationId: 'obs-1', observationKeySha256: 'hash-1' });
      vi.spyOn(
        service as unknown as {
          finalizeFirstDispatchObservation: () => Promise<unknown>;
        },
        'finalizeFirstDispatchObservation',
      ).mockRejectedValue(new Error('simulated observation finalize failure'));
      vi.spyOn(
        service as unknown as {
          markFirstDispatchIndeterminate: () => Promise<void>;
        },
        'markFirstDispatchIndeterminate',
      ).mockResolvedValue();

      await expect(
        service.execute(
          'synthetic-gw',
          {
            prompt: 'f2b obs finalize prompt',
            model: 'synth-free',
            gatewaySingleAttempt: true,
            idempotencyKey: 'gw-f2b-obs-key',
            firstDispatchMeasurement: {
              version: 'first-dispatch-measurement/v0',
              corpusId: 'corpus-f2b',
              caseId: 'case-obs-1',
              roleId: 'role-1',
              taskClassId: 'task-1',
              commandId: 'cmd-1',
              replayIndex: 1,
              variant: 'baseline',
              adapterBoundary: 'arcana-agent-system/driver/first-dispatch-v0',
            },
          },
          'api-key-f2b-obs',
        ),
      ).rejects.toThrow('simulated observation finalize failure');

      expect(synth.physicalSendCount).toBe(1);
      expect(releaseSpy).not.toHaveBeenCalled();
      expect(store.tombstonesByKey.get('api-key-f2b-obs::gw-f2b-obs-key')?.stage).toBe(
        'observation_finalize_throw',
      );

      const repeat = await service.execute(
        'synthetic-gw',
        {
          prompt: 'f2b obs finalize prompt',
          model: 'synth-free',
          gatewaySingleAttempt: true,
          idempotencyKey: 'gw-f2b-obs-key',
        },
        'api-key-f2b-obs',
      );
      expect(repeat.status).toBe('error');
      expect(repeat.error?.type).toBe('dispatch_uncertain');
      expect(synth.physicalSendCount).toBe(1);
    });

    it('preserves pre-dispatch failure retryability (no tombstone when reserveFirstDispatchObservation throws)', async () => {
      const store = createInMemoryPrisma();
      const billing = new BillingService(store.prisma);
      const service = buildService(store.prisma, billing);

      const synth = makeSyntheticConnector(async () => ({
        id: 'ok-after-pre-dispatch',
        connector: 'synthetic-gw',
        model: 'synth-free',
        result: 'succeeded on clean retry',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: 0 },
        latencyMs: 5,
        status: 'success',
      }));
      service.register(synth.connector);

      const reserveSpy = vi
        .spyOn(
          service as unknown as {
            reserveFirstDispatchObservation: () => Promise<unknown>;
          },
          'reserveFirstDispatchObservation',
        )
        .mockRejectedValueOnce(new Error('pre-dispatch reservation refused'));

      await expect(
        service.execute(
          'synthetic-gw',
          {
            prompt: 'pre-dispatch retryable prompt',
            model: 'synth-free',
            gatewaySingleAttempt: true,
            idempotencyKey: 'gw-predispatch-key',
            firstDispatchMeasurement: {
              version: 'first-dispatch-measurement/v0',
              corpusId: 'corpus-pre',
              caseId: 'case-pre-1',
              roleId: 'role-1',
              taskClassId: 'task-1',
              commandId: 'cmd-2',
              replayIndex: 1,
              variant: 'baseline',
              adapterBoundary: 'arcana-agent-system/driver/first-dispatch-v0',
            },
          },
          'api-key-pre',
        ),
      ).rejects.toThrow('pre-dispatch reservation refused');

      expect(synth.physicalSendCount).toBe(0);
      expect(store.tombstonesByKey.has('api-key-pre::gw-predispatch-key')).toBe(false);
      expect(store.intentsByKey.get('api-key-pre::gw-predispatch-key')?.state).toBe('released');
      expect(
        store.intentsByKey.get('api-key-pre::gw-predispatch-key')?.dispatchBoundaryCrossedAt,
      ).toBeNull();

      reserveSpy.mockRestore();
      const retried = await service.execute(
        'synthetic-gw',
        {
          prompt: 'pre-dispatch retryable prompt',
          model: 'synth-free',
          gatewaySingleAttempt: true,
          idempotencyKey: 'gw-predispatch-key',
        },
        'api-key-pre',
      );
      expect(retried.status).toBe('success');
      expect(retried.result).toBe('succeeded on clean retry');
      expect(synth.physicalSendCount).toBe(1);
    });
  });

  describe('5. C312 M1/M2/M3 concurrency & settlement guards', () => {
    it('M1: fails closed before connector dispatch when markDispatchBoundaryCrossed returns false (zero upstream sends)', async () => {
      const store = createInMemoryPrisma();
      const billing = new BillingService(store.prisma);
      const service = buildService(store.prisma, billing);

      const synth = makeSyntheticConnector(async () => ({
        id: 'should-never-send',
        connector: 'synthetic-gw',
        model: 'synth-free',
        result: 'must not dispatch',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: 0.001 },
        latencyMs: 5,
        status: 'success',
      }));
      service.register(synth.connector);

      const origMark = billing.markDispatchBoundaryCrossed.bind(billing);
      vi.spyOn(billing, 'markDispatchBoundaryCrossed').mockImplementationOnce(async (intent) => {
        // Simulate sweepExpiredIntents winning the row lock before mark runs
        const row = store.intentsById.get(intent.id)!;
        row.expiresAt = new Date(Date.now() - 5_000);
        const swept = await billing.sweepExpiredIntents();
        expect(swept.swept).toBe(1);
        return origMark(intent);
      });

      const res = await service.execute(
        'synthetic-gw',
        {
          prompt: 'm1 swept before dispatch prompt',
          model: 'synth-free',
          gatewaySingleAttempt: true,
          idempotencyKey: 'gw-m1-swept-key',
        },
        'api-key-m1',
      );

      expect(synth.physicalSendCount).toBe(0);
      expect(res.status).toBe('error');
      expect(res.error?.type).toBe('idempotency_conflict');
      expect(store.intentsByKey.get('api-key-m1::gw-m1-swept-key')?.state).toBe('expired');
      expect(
        store.intentsByKey.get('api-key-m1::gw-m1-swept-key')?.dispatchBoundaryCrossedAt,
      ).toBeNull();
    });

    it('M2: sweepExpiredIntents reads post-lock dispatch_boundary_crossed_at and installs tombstone despite stale findMany snapshot', async () => {
      const store = createInMemoryPrisma();
      const billing = new BillingService(store.prisma);
      const service = buildService(store.prisma, billing);

      const synth = makeSyntheticConnector(async () => ({
        id: 'should-never-redispatch',
        connector: 'synthetic-gw',
        model: 'synth-free',
        result: 'must not redispatch',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: 0.001 },
        latencyMs: 5,
        status: 'success',
      }));
      service.register(synth.connector);

      const fingerprint = intentPayloadFingerprint({
        connector: 'synthetic-gw',
        prompt: 'm2 unit toctou prompt',
        model: 'synth-free',
        gatewaySingleAttempt: true,
      });
      const opened = await billing.openIntent({
        apiKeyId: 'api-key-m2',
        intentKey: 'gw-m2-toctou-key',
        clientSupplied: true,
        payloadFingerprint: fingerprint,
        holdUsd: '0.500000',
        ttlMs: 1_000,
      });
      expect(opened.outcome).toBe('opened');
      if (opened.outcome !== 'opened') return;

      const row = store.intentsById.get(opened.intent.id)!;
      row.expiresAt = new Date(Date.now() - 5_000);
      store.heldByApiKey.set('api-key-m2', new Prisma.Decimal('0.500000'));

      // Pause sweepExpiredIntents AFTER findMany (dispatchBoundaryCrossedAt=null)
      // and BEFORE $transaction, then run markDispatchBoundaryCrossed().
      // `$transaction` is already a vi.fn: spyOn would return the same mock, so the
      // original must be taken from its implementation, not from the property.
      const txMock = store.prisma.$transaction as unknown as Mock<(...a: unknown[]) => unknown>;
      const origTx = txMock.getMockImplementation()!;
      txMock.mockImplementationOnce((...args: unknown[]) =>
        billing.markDispatchBoundaryCrossed(opened.intent).then((marked) => {
          expect(marked).toBe(true);
          return origTx(...args);
        }),
      );

      const sweep = await billing.sweepExpiredIntents();
      expect(sweep.swept).toBe(1);
      expect(store.heldByApiKey.get('api-key-m2')?.toString()).toBe('0');
      expect(store.tombstonesByKey.get('api-key-m2::gw-m2-toctou-key')?.stage).toBe(
        'expired_after_dispatch',
      );

      // Tombstone survives purgeSettledIntents and fences repeat with zero dispatch
      row.createdAt = new Date(Date.now() - 86_400_000 * 30);
      expect(await billing.purgeSettledIntents(1_000)).toBe(1);
      expect(store.intentsByKey.has('api-key-m2::gw-m2-toctou-key')).toBe(false);

      const repeat = await service.execute(
        'synthetic-gw',
        {
          prompt: 'm2 unit toctou prompt',
          model: 'synth-free',
          gatewaySingleAttempt: true,
          idempotencyKey: 'gw-m2-toctou-key',
        },
        'api-key-m2',
      );
      expect(repeat.status).toBe('error');
      expect(repeat.error?.type).toBe('dispatch_uncertain');
      expect(synth.physicalSendCount).toBe(0);
    });

    it('M3: fails closed with GatewaySettlementUncertainError and suppresses request_settled when intent expires mid-flight', async () => {
      const store = createInMemoryPrisma();
      const billing = new BillingService(store.prisma);
      const service = buildService(store.prisma, billing);
      const logSpy = vi.spyOn(
        (service as unknown as { logger: { log: (entry: unknown) => void } }).logger,
        'log',
      );

      const synth = makeSyntheticConnector(async () => {
        // Simulate slow upstream exceeding BILLING_HOLD_TTL_MS: sweeper expires
        // the held intent (and installs tombstone via M2) before persistAndSettle.
        const stored = store.intentsByKey.get('api-key-m3::gw-m3-slow-key')!;
        stored.expiresAt = new Date(Date.now() - 10_000);
        const swept = await billing.sweepExpiredIntents();
        expect(swept.swept).toBe(1);
        return {
          id: 'ok-slow-upstream',
          connector: 'synthetic-gw',
          model: 'synth-free',
          result: 'slow answer after hold expired',
          usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120, costUsd: 0.004 },
          latencyMs: 65_000,
          status: 'success',
        };
      });
      service.register(synth.connector);

      await expect(
        service.execute(
          'synthetic-gw',
          {
            prompt: 'm3 slow upstream prompt',
            model: 'synth-free',
            gatewaySingleAttempt: true,
            idempotencyKey: 'gw-m3-slow-key',
          },
          'api-key-m3',
        ),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(GatewaySettlementUncertainError);
        const e = err as GatewaySettlementUncertainError;
        expect(e.code).toBe('SETTLEMENT_UNCERTAIN');
        expect(e.getStatus()).toBe(503);
        return true;
      });

      const settledLogs = logSpy.mock.calls.filter(
        ([entry]) =>
          typeof entry === 'object' &&
          entry !== null &&
          (entry as { msg?: unknown }).msg === 'request_settled',
      );
      expect(settledLogs).toHaveLength(0);
      expect(store.prisma.creditsLedger.create).not.toHaveBeenCalled();
      expect(store.tombstonesByKey.get('api-key-m3::gw-m3-slow-key')?.stage).toBe(
        'expired_after_dispatch',
      );

      const repeat = await service.execute(
        'synthetic-gw',
        {
          prompt: 'm3 slow upstream prompt',
          model: 'synth-free',
          gatewaySingleAttempt: true,
          idempotencyKey: 'gw-m3-slow-key',
        },
        'api-key-m3',
      );
      expect(repeat.status).toBe('error');
      expect(repeat.error?.type).toBe('dispatch_uncertain');
      expect(synth.physicalSendCount).toBe(1);
    });
  });
});
