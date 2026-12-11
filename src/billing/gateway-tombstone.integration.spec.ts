/**
 * C312 (F2a/F2b) — durable dispatch-uncertain tombstone separated from monetary
 * hold release, verified end-to-end against REAL PostgreSQL + REAL Fastify HTTP
 * (`POST /execute` -> `ConnectorsController` -> `ConnectorsService` -> `BillingService`).
 *
 * Requires DATABASE_URL pointing at a migrated database (`prisma migrate deploy`).
 * Zero paid upstream calls: uses a deterministic in-process synthetic connector.
 */

import { Prisma } from '@prisma/client';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { BillingService } from './billing.service';
import { intentPayloadFingerprint } from './intent';
import { PrismaService } from '../prisma/prisma.service';
import { ConnectorsController } from '../connectors/connectors.controller';
import {
  ConnectorsService,
  GatewaySettlementUncertainError,
} from '../connectors/connectors.service';
import { ImageGenerationService } from '../connectors/image-generation/image-generation.service';
import { CascadeRouterService } from '../connectors/cascade/cascade-router.service';
import { BaseApiConnector } from '../connectors/base-api.connector';
import { OutputGuardMiddleware } from '../connectors/output-guard/output-guard.middleware';
import type { CatalogRepositoryLike } from '../connectors/catalog.repository';
import type { ModalityCatalogService } from '../connectors/modality-catalog.service';
import { validateEnv } from '../config/env.schema';
import type {
  ConnectorCapabilities,
  ConnectorRequest,
  ConnectorResponse,
} from '../connectors/interfaces/connector.interface';

const KEY_ID = '77777777-7777-4777-8777-777777777777';

const BASE_ENV = {
  PORT: '3900',
  NODE_ENV: 'development',
  DATABASE_URL: process.env.DATABASE_URL ?? 'postgresql://user:pass@localhost:5432/test',
  REDIS_HOST: '127.0.0.1',
  REDIS_PORT: '6379',
  REDIS_PREFIX: 'conn:',
  API_KEY_SALT_ROUNDS: '10',
  CONNECTOR_TIMEOUT_MS: '300000',
  CONNECTOR_MAX_CONCURRENCY: '1',
  BILLING_ENFORCED: 'true',
  BILLING_HOLD_TTL_MS: '60000',
  BILLING_MAX_REQUEST_COST_USD: '10',
  STT_PROVIDER_GROQ_ENABLED: 'false',
};

class SyntheticBaseApiConnector extends BaseApiConnector {
  readonly name = 'synth-api';
  physicalSendCount = 0;

  constructor(private handler: (req: ConnectorRequest) => Promise<ConnectorResponse>) {
    super();
  }

  setHandler(handler: (req: ConnectorRequest) => Promise<ConnectorResponse>): void {
    this.handler = handler;
  }

  getCapabilities(): ConnectorCapabilities {
    return {
      name: this.name,
      type: 'api',
      models: ['synth-paid'],
      supportsStreaming: false,
      supportsJsonSchema: false,
      supportsTools: false,
      maxTimeout: 60_000,
    };
  }

  protected getBaseUrl(): string {
    return 'http://127.0.0.1:0';
  }

  protected buildRequestUrl(): string {
    return 'http://127.0.0.1:0/unused';
  }

  protected buildRequestBody(): Record<string, unknown> {
    return {};
  }

  protected parseResponse() {
    return {
      text: '',
      model: 'synth-paid',
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      isError: false,
    };
  }

  override async execute(request: ConnectorRequest): Promise<ConnectorResponse> {
    this.physicalSendCount += 1;
    return this.handler(request);
  }
}

function makeCatalogRepo(): CatalogRepositoryLike {
  return {
    findAll: vi.fn(async () => []),
    findPricing: vi.fn(async () => ({
      tier: 'paid',
      inputPerMTok: 10,
      outputPerMTok: 10,
    })),
    findPricingByModel: vi.fn(async () => ({
      tier: 'paid',
      inputPerMTok: 10,
      outputPerMTok: 10,
    })),
  };
}

function makeService(
  prisma: PrismaService,
  billing: BillingService,
  connector: SyntheticBaseApiConnector,
): ConnectorsService {
  const mockQueue = { add: vi.fn() } as unknown as Queue;
  const mockMetrics = {
    record: vi.fn(),
    getAll: vi.fn().mockReturnValue({}),
    incrementProcessingTierUnknown: vi.fn(),
  };
  const emptyModalityCatalog = {
    getEntries: () => [],
    getFilteredEntries: () => [],
  } as unknown as ModalityCatalogService;

  const svc = new ConnectorsService(
    mockQueue,
    prisma,
    mockMetrics as never,
    new OutputGuardMiddleware({ enabled: true, maxRetries: 3, timeoutMs: 30_000 }),
    emptyModalityCatalog,
    makeCatalogRepo(),
    null,
    undefined,
    undefined,
    billing,
  );
  svc.register(connector);
  return svc;
}

describe('C312 F2a/F2b durable dispatch-uncertain tombstone (real Postgres + HTTP)', () => {
  let prisma: PrismaService;

  beforeAll(async () => {
    validateEnv({ ...BASE_ENV, DATABASE_URL: process.env.DATABASE_URL ?? BASE_ENV.DATABASE_URL });
    prisma = new PrismaService();
    await prisma.apiKey.upsert({
      where: { id: KEY_ID },
      create: { id: KEY_ID, name: 'c312-tombstone-integ', keyHash: `hash-${KEY_ID}` },
      update: {},
    });
  });

  beforeEach(async () => {
    await prisma.dispatchUncertainTombstone.deleteMany({ where: { apiKeyId: KEY_ID } });
    await prisma.requestIntent.deleteMany({ where: { apiKeyId: KEY_ID } });
    await prisma.request.deleteMany({ where: { apiKeyId: KEY_ID } });
    await prisma.creditsLedger.deleteMany({ where: { apiKeyId: KEY_ID } });
    await prisma.creditsBalance.deleteMany({ where: { apiKeyId: KEY_ID } });
    const billing = new BillingService(prisma);
    await billing.credit({
      apiKeyId: KEY_ID,
      amountUsd: '5.000000',
      idempotencyKey: `fund-${KEY_ID}-${Math.random()}`,
      reason: 'c312 test balance',
    });
  });

  afterAll(async () => {
    await prisma.dispatchUncertainTombstone.deleteMany({ where: { apiKeyId: KEY_ID } });
    await prisma.requestIntent.deleteMany({ where: { apiKeyId: KEY_ID } });
    await prisma.request.deleteMany({ where: { apiKeyId: KEY_ID } });
    await prisma.creditsLedger.deleteMany({ where: { apiKeyId: KEY_ID } });
    await prisma.creditsBalance.deleteMany({ where: { apiKeyId: KEY_ID } });
    await prisma.apiKey.deleteMany({ where: { id: KEY_ID } });
    await prisma.$disconnect();
  });

  it('F2a real HTTP 503 -> sweepExpiredIntents releases held_usd -> purge + restart still returns HTTP 409 dispatch_uncertain', async () => {
    const connector = new SyntheticBaseApiConnector(async () => ({
      id: 'resp-f2a-pg',
      connector: 'synth-api',
      model: 'synth-paid',
      result: 'paid provider answer',
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.0015 },
      latencyMs: 12,
      status: 'success',
    }));

    const buildApp = async () => {
      const b = new BillingService(prisma);
      const svc = makeService(prisma, b, connector);
      const mod = await Test.createTestingModule({
        controllers: [ConnectorsController],
        providers: [
          { provide: ConnectorsService, useValue: svc },
          { provide: ImageGenerationService, useValue: {} },
          { provide: CascadeRouterService, useValue: {} },
        ],
      }).compile();
      const adapter = new FastifyAdapter();
      adapter.getInstance().addHook('onRequest', async (req) => {
        (req as unknown as { apiKey?: { id: string } }).apiKey = { id: KEY_ID };
      });
      const app = mod.createNestApplication<NestFastifyApplication>(adapter);
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
      return { app, billing: b, service: svc };
    };

    const billing = new BillingService(prisma);
    const harness1 = await buildApp();
    try {
      const origTx = prisma.$transaction.bind(prisma);
      let failPersistOnce = true;
      const txSpy = vi.spyOn(prisma, '$transaction').mockImplementation(((...args: unknown[]) => {
        if (failPersistOnce && connector.physicalSendCount === 1) {
          failPersistOnce = false;
          return Promise.reject(new Error('simulated SQL settlement rollback'));
        }
        return (origTx as (...a: unknown[]) => unknown)(...args);
      }) as typeof prisma.$transaction);

      const res1 = await harness1.app.inject({
        method: 'POST',
        url: '/execute',
        headers: { 'idempotency-key': 'pg-f2a-key-1' },
        payload: {
          connector: 'synth-api',
          model: 'synth-paid',
          prompt: 'real postgres f2a test prompt',
          gatewaySingleAttempt: true,
        },
      });
      txSpy.mockRestore();

      expect(res1.statusCode).toBe(503);
      expect(res1.json().code).toBe('SETTLEMENT_UNCERTAIN');
      expect(connector.physicalSendCount).toBe(1);

      const intentBeforeSweep = await prisma.requestIntent.findUnique({
        where: { apiKeyId_intentKey: { apiKeyId: KEY_ID, intentKey: 'pg-f2a-key-1' } },
      });
      expect(intentBeforeSweep?.state).toBe('held');
      expect(intentBeforeSweep?.dispatchBoundaryCrossedAt).not.toBeNull();
      const balBefore = await prisma.creditsBalance.findUnique({ where: { apiKeyId: KEY_ID } });
      expect(new Prisma.Decimal(balBefore!.heldUsd).greaterThan(0)).toBe(true);

      const tombBefore = await prisma.dispatchUncertainTombstone.findUnique({
        where: { apiKeyId_intentKey: { apiKeyId: KEY_ID, intentKey: 'pg-f2a-key-1' } },
      });
      expect(tombBefore?.stage).toBe('settlement_rollback');

      await prisma.requestIntent.update({
        where: { id: intentBeforeSweep!.id },
        data: { expiresAt: new Date(Date.now() - 10_000) },
      });
      const sweep = await billing.sweepExpiredIntents();
      expect(sweep.swept).toBe(1);

      const balAfterSweep = await prisma.creditsBalance.findUnique({ where: { apiKeyId: KEY_ID } });
      expect(new Prisma.Decimal(balAfterSweep!.heldUsd).equals(0)).toBe(true);

      const res2 = await harness1.app.inject({
        method: 'POST',
        url: '/execute',
        headers: { 'idempotency-key': 'pg-f2a-key-1' },
        payload: {
          connector: 'synth-api',
          model: 'synth-paid',
          prompt: 'real postgres f2a test prompt',
          gatewaySingleAttempt: true,
        },
      });
      expect(res2.statusCode).toBe(409);
      expect(res2.json().error?.type).toBe('dispatch_uncertain');
      expect(res2.json().error?.retryable).toBe(false);
      expect(res2.json().error?.recommendation).toBe('abort');
      expect(connector.physicalSendCount).toBe(1);

      await prisma.requestIntent.update({
        where: { id: intentBeforeSweep!.id },
        data: { createdAt: new Date(Date.now() - 86_400_000 * 30) },
      });
      const purged = await billing.purgeSettledIntents(1000);
      expect(purged).toBe(1);
    } finally {
      await harness1.app.close();
    }

    // Fresh app instance simulating process restart
    const harness2 = await buildApp();
    try {
      const res3 = await harness2.app.inject({
        method: 'POST',
        url: '/execute',
        headers: { 'idempotency-key': 'pg-f2a-key-1' },
        payload: {
          connector: 'synth-api',
          model: 'synth-paid',
          prompt: 'real postgres f2a test prompt',
          gatewaySingleAttempt: true,
        },
      });
      expect(res3.statusCode).toBe(409);
      expect(res3.json().error?.type).toBe('dispatch_uncertain');
      expect(connector.physicalSendCount).toBe(1);
    } finally {
      await harness2.app.close();
    }
  });

  it('F2b post-dispatch throw + crash-sweep fallback + A2-425 preservation against real Postgres', async () => {
    const billing = new BillingService(prisma);
    const connector = new SyntheticBaseApiConnector(async () => {
      throw new Error('upstream reset after transmit');
    });
    const svc = makeService(prisma, billing, connector);

    // 1. F2b post-dispatch throw -> tombstone persisted, held_usd immediately 0, repeat fenced
    await expect(
      svc.execute(
        'synth-api',
        {
          prompt: 'f2b real pg prompt',
          model: 'synth-paid',
          gatewaySingleAttempt: true,
          idempotencyKey: 'pg-f2b-key',
        },
        KEY_ID,
      ),
    ).rejects.toThrow('upstream reset after transmit');

    expect(connector.physicalSendCount).toBe(1);
    const balAfterF2b = await prisma.creditsBalance.findUnique({ where: { apiKeyId: KEY_ID } });
    expect(new Prisma.Decimal(balAfterF2b!.heldUsd).equals(0)).toBe(true);
    const tombF2b = await prisma.dispatchUncertainTombstone.findUnique({
      where: { apiKeyId_intentKey: { apiKeyId: KEY_ID, intentKey: 'pg-f2b-key' } },
    });
    expect(tombF2b?.stage).toBe('post_dispatch_throw');

    const repeatF2b = await svc.execute(
      'synth-api',
      {
        prompt: 'f2b real pg prompt',
        model: 'synth-paid',
        gatewaySingleAttempt: true,
        idempotencyKey: 'pg-f2b-key',
      },
      KEY_ID,
    );
    expect(repeatF2b.status).toBe('error');
    expect(repeatF2b.error?.type).toBe('dispatch_uncertain');
    expect(connector.physicalSendCount).toBe(1);

    // 2. Crash fallback: intent has dispatchBoundaryCrossedAt set and expires without tombstone
    const openedCrash = await billing.openIntent({
      apiKeyId: KEY_ID,
      intentKey: 'pg-crash-key',
      clientSupplied: true,
      payloadFingerprint: 'fp-crash',
      holdUsd: '0.500000',
      ttlMs: 1000,
    });
    expect(openedCrash.outcome).toBe('opened');
    if (openedCrash.outcome !== 'opened') throw new Error('expected opened');
    expect(await billing.markDispatchBoundaryCrossed(openedCrash.intent)).toBe(true);
    await prisma.requestIntent.update({
      where: { id: openedCrash.intent.id },
      data: { expiresAt: new Date(Date.now() - 5000) },
    });

    const sweepCrash = await billing.sweepExpiredIntents();
    expect(sweepCrash.swept).toBe(1);
    const balAfterCrash = await prisma.creditsBalance.findUnique({ where: { apiKeyId: KEY_ID } });
    expect(new Prisma.Decimal(balAfterCrash!.heldUsd).equals(0)).toBe(true);
    const tombCrash = await prisma.dispatchUncertainTombstone.findUnique({
      where: { apiKeyId_intentKey: { apiKeyId: KEY_ID, intentKey: 'pg-crash-key' } },
    });
    expect(tombCrash?.stage).toBe('expired_after_dispatch');

    const reopenCrash = await billing.openIntent({
      apiKeyId: KEY_ID,
      intentKey: 'pg-crash-key',
      clientSupplied: true,
      payloadFingerprint: 'fp-crash',
      holdUsd: '0.500000',
    });
    expect(reopenCrash.outcome).toBe('dispatch_uncertain');

    // 3. A2-425 single bounded timeout retry still works (clears dispatchBoundaryCrossedAt, zero tombstone)
    let timeoutCalls = 0;
    connector.setHandler(async () => {
      timeoutCalls += 1;
      if (timeoutCalls === 1) {
        return {
          id: 'to-1',
          connector: 'synth-api',
          model: 'synth-paid',
          result: '',
          usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10, costUsd: 0, estimated: true },
          latencyMs: 5000,
          status: 'timeout',
          error: {
            type: 'timeout',
            message: 'timed out once',
            retryable: false,
            recommendation: 'abort',
          },
        };
      }
      return {
        id: 'to-2-ok',
        connector: 'synth-api',
        model: 'synth-paid',
        result: 'retry succeeded',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: 0.0002 },
        latencyMs: 15,
        status: 'success',
      };
    });

    const firstTo = await svc.execute(
      'synth-api',
      {
        prompt: 'a2-425 timeout prompt',
        model: 'synth-paid',
        gatewaySingleAttempt: true,
        idempotencyKey: 'pg-a2-425-key',
      },
      KEY_ID,
    );
    expect(firstTo.status).toBe('timeout');
    expect(firstTo.error?.retryable).toBe(true);
    expect(firstTo.error?.recommendation).toBe('retry');

    const tombA2 = await prisma.dispatchUncertainTombstone.findUnique({
      where: { apiKeyId_intentKey: { apiKeyId: KEY_ID, intentKey: 'pg-a2-425-key' } },
    });
    expect(tombA2).toBeNull();

    const retryTo = await svc.execute(
      'synth-api',
      {
        prompt: 'a2-425 timeout prompt',
        model: 'synth-paid',
        gatewaySingleAttempt: true,
        idempotencyKey: 'pg-a2-425-key',
      },
      KEY_ID,
    );
    expect(retryTo.status).toBe('success');
    expect(retryTo.result).toBe('retry succeeded');
    expect(timeoutCalls).toBe(2);
  });

  it('M1 (real Postgres + HTTP): fails closed with HTTP 409 and zero upstream sends when intent expires before markDispatchBoundaryCrossed', async () => {
    const connector = new SyntheticBaseApiConnector(async () => ({
      id: 'resp-m1-never',
      connector: 'synth-api',
      model: 'synth-paid',
      result: 'must never be dispatched',
      usage: { inputTokens: 50, outputTokens: 25, totalTokens: 75, costUsd: 0.001 },
      latencyMs: 10,
      status: 'success',
    }));

    const billing = new BillingService(prisma);
    const svc = makeService(prisma, billing, connector);
    const mod = await Test.createTestingModule({
      controllers: [ConnectorsController],
      providers: [
        { provide: ConnectorsService, useValue: svc },
        { provide: ImageGenerationService, useValue: {} },
        { provide: CascadeRouterService, useValue: {} },
      ],
    }).compile();
    const adapter = new FastifyAdapter();
    adapter.getInstance().addHook('onRequest', async (req) => {
      (req as unknown as { apiKey?: { id: string } }).apiKey = { id: KEY_ID };
    });
    const app = mod.createNestApplication<NestFastifyApplication>(adapter);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    try {
      const origMark = billing.markDispatchBoundaryCrossed.bind(billing);
      const markSpy = vi
        .spyOn(billing, 'markDispatchBoundaryCrossed')
        .mockImplementationOnce(async (intent) => {
          await prisma.requestIntent.update({
            where: { id: intent.id },
            data: { expiresAt: new Date(Date.now() - 5_000) },
          });
          const swept = await billing.sweepExpiredIntents();
          expect(swept.swept).toBe(1);
          return origMark(intent);
        });

      const res = await app.inject({
        method: 'POST',
        url: '/execute',
        headers: { 'idempotency-key': 'pg-m1-key-1' },
        payload: {
          connector: 'synth-api',
          model: 'synth-paid',
          prompt: 'real postgres m1 pre-dispatch sweep race',
          gatewaySingleAttempt: true,
        },
      });
      markSpy.mockRestore();

      expect(res.statusCode).toBe(409);
      expect(res.json().status).toBe('error');
      expect(res.json().error?.type).toBe('idempotency_conflict');
      expect(connector.physicalSendCount).toBe(0);

      const intentRow = await prisma.requestIntent.findUnique({
        where: { apiKeyId_intentKey: { apiKeyId: KEY_ID, intentKey: 'pg-m1-key-1' } },
      });
      expect(intentRow?.state).toBe('expired');
      expect(intentRow?.dispatchBoundaryCrossedAt).toBeNull();

      const reqCount = await prisma.request.count({ where: { apiKeyId: KEY_ID } });
      expect(reqCount).toBe(0);
      const chargeCount = await prisma.creditsLedger.count({
        where: { apiKeyId: KEY_ID, entryType: 'charge' },
      });
      expect(chargeCount).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('M2 (real PG16 TOCTOU): pause sweepExpiredIntents between findMany and $transaction -> markDispatchBoundaryCrossed -> tombstone exists and survives purgeSettledIntents', async () => {
    const billing = new BillingService(prisma);
    const connector = new SyntheticBaseApiConnector(async () => ({
      id: 'resp-m2-never',
      connector: 'synth-api',
      model: 'synth-paid',
      result: 'must never redispatch after m2 fence',
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: 0.0002 },
      latencyMs: 5,
      status: 'success',
    }));
    const svc = makeService(prisma, billing, connector);

    const payloadFingerprint = intentPayloadFingerprint({
      connector: 'synth-api',
      prompt: 'real pg16 m2 toctou prompt',
      model: 'synth-paid',
      gatewaySingleAttempt: true,
    });
    const opened = await billing.openIntent({
      apiKeyId: KEY_ID,
      intentKey: 'pg-m2-toctou-key',
      clientSupplied: true,
      payloadFingerprint,
      holdUsd: '0.500000',
      ttlMs: 1_000,
    });
    expect(opened.outcome).toBe('opened');
    if (opened.outcome !== 'opened') throw new Error('expected opened');

    await prisma.requestIntent.update({
      where: { id: opened.intent.id },
      data: { expiresAt: new Date(Date.now() - 5_000) },
    });

    // Deterministically pause sweepExpiredIntents AFTER findMany (which loaded
    // dispatchBoundaryCrossedAt = null) and BEFORE its $transaction begins.
    const origTx = prisma.$transaction.bind(prisma);
    let pausedOnce = false;
    const txSpy = vi.spyOn(prisma, '$transaction').mockImplementation(((...args: unknown[]) => {
      if (!pausedOnce) {
        pausedOnce = true;
        return billing.markDispatchBoundaryCrossed(opened.intent).then((marked) => {
          expect(marked).toBe(true);
          return (origTx as (...a: unknown[]) => unknown)(...args);
        });
      }
      return (origTx as (...a: unknown[]) => unknown)(...args);
    }) as typeof prisma.$transaction);

    const sweep = await billing.sweepExpiredIntents();
    txSpy.mockRestore();

    expect(sweep.swept).toBe(1);
    const balAfterSweep = await prisma.creditsBalance.findUnique({ where: { apiKeyId: KEY_ID } });
    expect(new Prisma.Decimal(balAfterSweep!.heldUsd).equals(0)).toBe(true);

    const tomb = await prisma.dispatchUncertainTombstone.findUnique({
      where: { apiKeyId_intentKey: { apiKeyId: KEY_ID, intentKey: 'pg-m2-toctou-key' } },
    });
    expect(tomb).not.toBeNull();
    expect(tomb?.stage).toBe('expired_after_dispatch');

    // Purge expired RequestIntent rows past retention -> tombstone still fences repeat
    await prisma.requestIntent.update({
      where: { id: opened.intent.id },
      data: { createdAt: new Date(Date.now() - 86_400_000 * 30) },
    });
    const purged = await billing.purgeSettledIntents(1_000);
    expect(purged).toBe(1);

    const repeat = await svc.execute(
      'synth-api',
      {
        prompt: 'real pg16 m2 toctou prompt',
        model: 'synth-paid',
        gatewaySingleAttempt: true,
        idempotencyKey: 'pg-m2-toctou-key',
      },
      KEY_ID,
    );
    expect(repeat.status).toBe('error');
    expect(repeat.error?.type).toBe('dispatch_uncertain');
    expect(repeat.error?.retryable).toBe(false);
    expect(connector.physicalSendCount).toBe(0);
  });

  it('M3 (real Postgres): mid-flight sweep expiry before persistAndSettle throws GatewaySettlementUncertainError and does not emit request_settled or zero-charge success', async () => {
    const billing = new BillingService(prisma);
    const connector = new SyntheticBaseApiConnector(async () => {
      const held = await prisma.requestIntent.findUnique({
        where: { apiKeyId_intentKey: { apiKeyId: KEY_ID, intentKey: 'pg-m3-slow-key' } },
      });
      expect(held?.state).toBe('held');
      expect(held?.dispatchBoundaryCrossedAt).not.toBeNull();
      await prisma.requestIntent.update({
        where: { id: held!.id },
        data: { expiresAt: new Date(Date.now() - 10_000) },
      });
      const swept = await billing.sweepExpiredIntents();
      expect(swept.swept).toBe(1);

      return {
        id: 'resp-m3-slow',
        connector: 'synth-api',
        model: 'synth-paid',
        result: 'slow paid provider answer after sweep',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.0015 },
        latencyMs: 65_000,
        status: 'success',
      };
    });
    const svc = makeService(prisma, billing, connector);
    const logSpy = vi.spyOn(
      (svc as unknown as { logger: { log: (entry: unknown) => void } }).logger,
      'log',
    );

    await expect(
      svc.execute(
        'synth-api',
        {
          prompt: 'real postgres m3 slow upstream prompt',
          model: 'synth-paid',
          gatewaySingleAttempt: true,
          idempotencyKey: 'pg-m3-slow-key',
        },
        KEY_ID,
      ),
    ).rejects.toBeInstanceOf(GatewaySettlementUncertainError);

    expect(connector.physicalSendCount).toBe(1);
    const settledLogs = logSpy.mock.calls.filter(
      ([entry]) =>
        typeof entry === 'object' &&
        entry !== null &&
        (entry as { msg?: unknown }).msg === 'request_settled',
    );
    expect(settledLogs).toHaveLength(0);

    // Transaction rolled back: no Request row and no charge row committed
    const reqCount = await prisma.request.count({ where: { apiKeyId: KEY_ID } });
    expect(reqCount).toBe(0);
    const chargeCount = await prisma.creditsLedger.count({
      where: { apiKeyId: KEY_ID, entryType: 'charge' },
    });
    expect(chargeCount).toBe(0);

    const tomb = await prisma.dispatchUncertainTombstone.findUnique({
      where: { apiKeyId_intentKey: { apiKeyId: KEY_ID, intentKey: 'pg-m3-slow-key' } },
    });
    expect(tomb?.stage).toBe('expired_after_dispatch');

    const repeat = await svc.execute(
      'synth-api',
      {
        prompt: 'real postgres m3 slow upstream prompt',
        model: 'synth-paid',
        gatewaySingleAttempt: true,
        idempotencyKey: 'pg-m3-slow-key',
      },
      KEY_ID,
    );
    expect(repeat.status).toBe('error');
    expect(repeat.error?.type).toBe('dispatch_uncertain');
    expect(connector.physicalSendCount).toBe(1);
  });
});
