import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
  completedAt: Date | null;
  expiresAt: Date;
}

/**
 * In-memory Prisma double that faithfully implements the `requestIntent` state
 * machine used by the real `BillingService` (`openIntent`, `resolveReplay`,
 * `reclaimIntent`, `settleIntentInTx`, `releaseIntent`) plus injectable failure
 * modes on the `persistAndSettle` transaction.
 */
function createInMemoryPrisma(options?: {
  onPersistTx?: (tx: unknown, fn: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
}) {
  const intentsByKey = new Map<string, StoredIntent>();
  const intentsById = new Map<string, StoredIntent>();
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
      findUnique: vi.fn(async () => ({
        balanceUsd: new Prisma.Decimal(100),
        heldUsd: new Prisma.Decimal(0),
      })),
    },
    $queryRaw: vi.fn(async () => [{ balance_usd: new Prisma.Decimal(100) }]),
    $executeRaw: vi.fn(async () => 1),
    requestIntent: {
      create: vi.fn(
        async ({
          data,
        }: {
          data: Omit<StoredIntent, 'id' | 'requestId' | 'response' | 'completedAt'>;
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
            completedAt: null,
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
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string; state: string | { in: string[] } };
          data: Partial<StoredIntent>;
        }) => {
          const row = intentsById.get(where.id);
          if (!row) return { count: 0 };
          const allowedStates = typeof where.state === 'string' ? [where.state] : where.state.in;
          if (!allowedStates.includes(row.state)) return { count: 0 };
          if (data.state !== undefined) row.state = data.state;
          if (data.holdUsd !== undefined) row.holdUsd = new Prisma.Decimal(data.holdUsd);
          if (data.expiresAt !== undefined) row.expiresAt = data.expiresAt;
          if (data.requestId !== undefined) row.requestId = data.requestId;
          if (data.response !== undefined) {
            row.response = data.response === Prisma.DbNull ? null : data.response;
          }
          if (data.completedAt !== undefined) row.completedAt = data.completedAt;
          return { count: 1 };
        },
      ),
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
      expect(repeat.error?.type).toBe('idempotency_conflict');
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
});
