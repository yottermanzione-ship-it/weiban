import { describe, expect, it, vi } from 'vitest';
import type { BillingReservationPort } from '@weiban/contracts';
import { TestClock } from '../../../platform/clock/clock.js';
import type { Database } from '../../../platform/db/database.js';
import type { JobQueue } from '../../../platform/jobs/job-queue.js';
import type { Logger } from '../../../platform/logging/logger.js';
import type { ChargeQuery, UpstreamProbe } from '../tokens.js';
import type { GenerationCache, GenerationRow } from './generation-cache.js';
import type { ModelGateway } from './gateway.js';
import { GatewayMaintenance } from './gateway-maintenance.js';
import type { ModelGatewayMedia } from './media-gateway.js';
import type { UpstreamService } from './upstreams.js';
import type { UsageRecorder } from './usage.js';
import type { WebToolsStore } from './web-tools-store.js';

function makeGenerationRow(
  id: string,
  createdAt: Date,
  phase: 'result' | 'pending' = 'result',
): GenerationRow {
  return {
    id,
    userId: '0199f0a0-0000-7000-8000-000000000001',
    keyHash: `kh-${id}`,
    requestHash: `rh-${id}`,
    phase,
    replayBlocked: false,
    usageRecordId: null,
    holdId: null,
    upstreamId: null,
    ciphertext: Buffer.from('cipher'),
    createdAt,
    expiresAt: new Date(createdAt.getTime() + 86_400_000),
  };
}

function makeMediaUsageRow(id: string, createdAt: Date, holdId: string | null = `hold-${id}`) {
  return {
    id,
    userId: '0199f0a0-0000-7000-8000-000000000001',
    idempotencyKey: `media:${id}`,
    status: 'pending',
    holdId,
    upstreamId: '0199f0a0-0000-7000-8000-000000000099',
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 0,
    estimated: false,
    latencyMs: 0,
    retryCount: 0,
    createdAt,
  };
}

function makeHarness(options: {
  generationBatches?: GenerationRow[][];
  mediaBatches?: Array<ReturnType<typeof makeMediaUsageRow>[]>;
  webToolsFail?: boolean;
  failingGenIds?: Set<string>;
  charges?: ChargeQuery;
}) {
  const clock = new TestClock('2026-12-16T08:00:00.000Z');
  const genQueue = [...(options.generationBatches ?? [[]])];
  const mediaQueue = [...(options.mediaBatches ?? [[]])];
  let deleteCalls = 0;

  const database = {
    db: {
      select: vi.fn(() => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => genQueue.shift() ?? [],
            }),
          }),
        }),
      })),
      delete: vi.fn(() => ({
        where: async () => {
          deleteCalls++;
        },
      })),
    },
  } as unknown as Database;

  const webTools = {
    cleanup: vi.fn(async () => {
      if (options.webToolsFail) throw new Error('synthetic webTools cleanup failure');
    }),
  } as unknown as WebToolsStore;

  const worked: string[] = [];
  const scheduled: string[] = [];
  const jobs = {
    work: vi.fn(async (name: string) => {
      worked.push(name);
    }),
    schedule: vi.fn(async (name: string) => {
      scheduled.push(name);
    }),
  } as unknown as JobQueue;

  const openedIds: string[] = [];
  const cache = {
    open: vi.fn(async (row: GenerationRow) => {
      openedIds.push(row.id);
      if (options.failingGenIds?.has(row.id)) throw new Error(`corrupted cache: ${row.id}`);
      return { ok: true, value: { text: `ok-${row.id}` } };
    }),
    get: vi.fn(async (id: string) =>
      makeGenerationRow(id, new Date(clock.nowMs() - 200_000), 'pending'),
    ),
    markInterrupted: vi.fn(async () => undefined),
  } as unknown as GenerationCache;

  const finalizedIds: string[] = [];
  const gateway = {
    finalize: vi.fn(async (row: GenerationRow) => {
      finalizedIds.push(row.id);
    }),
  } as unknown as ModelGateway;

  const finishedMediaIds: string[] = [];
  const recorder = {
    pendingForGeneration: vi.fn(async () => []),
    attemptsForRecovery: vi.fn(async () => []),
    byId: vi.fn(async () => null),
    interruptedMedia: vi.fn(async () => mediaQueue.shift() ?? []),
    writeSettleSnapshot: vi.fn(async () => undefined),
    writeReleaseSnapshot: vi.fn(async () => undefined),
    finish: vi.fn(async (id: string) => {
      finishedMediaIds.push(id);
    }),
    recoverAttempts: vi.fn(async () => undefined),
  } as unknown as UsageRecorder;

  const billing = {
    release: vi.fn(async () => ({ absorbedCostMicros: 0, costKnown: true })),
  } as unknown as BillingReservationPort;

  const errorLogs: Array<{ fields: Record<string, unknown>; msg: string }> = [];
  const logger = {
    error: vi.fn((fields: Record<string, unknown>, msg: string) => {
      errorLogs.push({ fields, msg });
    }),
    warn: vi.fn(),
    info: vi.fn(),
  } as unknown as Logger;

  const maintenance = new GatewayMaintenance(
    webTools,
    database,
    clock,
    jobs,
    cache,
    gateway,
    {} as UpstreamService,
    recorder,
    billing,
    {} as UpstreamProbe,
    {} as ModelGatewayMedia,
    options.charges,
    logger,
  );

  return {
    clock,
    maintenance,
    webTools,
    worked,
    scheduled,
    openedIds,
    finalizedIds,
    finishedMediaIds,
    errorLogs,
    getDeleteCalls: () => deleteCalls,
    recorder,
    billing,
  };
}

describe('GatewayMaintenance 单行隔离、阶段解耦与多批退避推进（S04）', () => {
  it('onModuleInit 将结果恢复、媒体恢复、webTools 清理拆分为独立调度任务', async () => {
    const h = makeHarness({});
    await h.maintenance.onModuleInit();
    expect(h.worked).toEqual([
      'model_access.recover_generations',
      'model_access.recover_media',
      'model_access.cleanup_web_tools',
      'model_access.probe_upstreams',
    ]);
    expect(h.scheduled).toEqual(h.worked);
  });

  it('坏行夹在正常行之间时：第 1、3 条均完成结算，媒体恢复与过期清理不被截断，且坏行进入退避窗口', async () => {
    const t0 = new Date('2026-12-16T07:50:00.000Z');
    const failingGenIds = new Set(['gen-2']);
    const r1 = makeGenerationRow('gen-1', t0);
    const r2 = makeGenerationRow('gen-2', new Date(t0.getTime() + 1000));
    const r3 = makeGenerationRow('gen-3', new Date(t0.getTime() + 2000));
    const mediaRow = makeMediaUsageRow('media-1', t0, null);

    const h = makeHarness({
      generationBatches: [[r1, r2, r3], [r2], [r2]],
      mediaBatches: [[mediaRow], [], []],
      failingGenIds,
    });

    await h.maintenance.recover();

    expect(h.finalizedIds).toEqual(['gen-1', 'gen-3']);
    expect(h.finishedMediaIds).toEqual(['media-1']);
    expect(h.getDeleteCalls()).toBe(1);
    expect(h.errorLogs).toHaveLength(1);
    expect(h.errorLogs[0]!.fields).toMatchObject({
      stage: 'recover_generations',
      generationId: 'gen-2',
      failures: 1,
    });

    // 10 秒内重跑：仍在 30 秒退避期内，直接跳过不重复打开坏行
    h.clock.advance(10_000);
    await h.maintenance.recover();
    expect(h.openedIds).toEqual(['gen-1', 'gen-2', 'gen-3']);

    // 拨过 30 秒退避期并修复坏行后，再次执行可成功恢复
    failingGenIds.delete('gen-2');
    h.clock.advance(25_000);
    await h.maintenance.recover();
    expect(h.finalizedIds).toEqual(['gen-1', 'gen-3', 'gen-2']);
  });

  it('webTools.cleanup 抛错不阻断模型结果恢复、媒体恢复与过期缓存清理', async () => {
    const t0 = new Date('2026-12-16T07:50:00.000Z');
    const h = makeHarness({
      webToolsFail: true,
      generationBatches: [[makeGenerationRow('gen-ok', t0)]],
      mediaBatches: [[makeMediaUsageRow('media-ok', t0, null)]],
    });

    await h.maintenance.recover();

    expect(h.webTools.cleanup).toHaveBeenCalledTimes(1);
    expect(h.finalizedIds).toEqual(['gen-ok']);
    expect(h.finishedMediaIds).toEqual(['media-ok']);
    expect(h.getDeleteCalls()).toBe(1);
    expect(h.errorLogs).toEqual([
      expect.objectContaining({ fields: expect.objectContaining({ stage: 'cleanup_web_tools' }) }),
    ]);
  });

  it('媒体恢复单条关联不一致或解冻抛错时，不影响同批其余媒体行及过期缓存清理', async () => {
    const t0 = new Date('2026-12-16T07:50:00.000Z');
    const m1 = makeMediaUsageRow('media-good-1', t0, 'hold-1');
    const m2 = makeMediaUsageRow('media-bad-2', new Date(t0.getTime() + 1000), 'hold-2');
    const m3 = makeMediaUsageRow('media-good-3', new Date(t0.getTime() + 2000), 'hold-3');

    const charges: ChargeQuery = {
      listChargesByDay: vi.fn(),
      getChargesByUsageRecordIds: vi.fn(),
      listActivePricedModelKeys: vi.fn(async () => []),
      getBillingStatesByHoldIds: vi.fn(async () => [
        {
          holdId: 'hold-1',
          accountKind: 'user' as const,
          usageRecordId: 'media-good-1',
          status: 'released' as const,
          settlement: null,
          release: { absorbedCostMicros: 0, costKnown: true },
        },
        {
          holdId: 'hold-2',
          accountKind: 'user' as const,
          usageRecordId: 'wrong-usage-id', // 制造关联不一致异常
          status: 'released' as const,
          settlement: null,
          release: { absorbedCostMicros: 0, costKnown: true },
        },
        {
          holdId: 'hold-3',
          accountKind: 'user' as const,
          usageRecordId: 'media-good-3',
          status: 'settled' as const,
          settlement: {
            ledgerEntryId: 'le-3',
            amountMicros: 100,
            costMicros: 50,
            balanceAfterMicros: 0,
            absorbedCostMicros: 0,
            costKnown: true,
          },
          release: null,
        },
      ]),
    };

    const h = makeHarness({
      mediaBatches: [[m1, m2, m3]],
      charges,
    });

    await h.maintenance.recover();

    expect(h.finishedMediaIds).toEqual(['media-good-1', 'media-good-3']);
    expect(h.getDeleteCalls()).toBe(1);
    expect(h.errorLogs).toEqual([
      expect.objectContaining({
        fields: expect.objectContaining({
          stage: 'recover_media',
          usageRecordId: 'media-bad-2',
        }),
      }),
    ]);
  });

  it('首整批均为坏行时，按稳定游标推进至下一批并恢复后续正常行（不卡死 >100 条队尾）', async () => {
    const t0 = new Date('2026-12-16T07:50:00.000Z');
    const bad1 = makeGenerationRow('gen-bad-1', t0);
    const bad2 = makeGenerationRow('gen-bad-2', new Date(t0.getTime() + 1000));
    const good3 = makeGenerationRow('gen-good-3', new Date(t0.getTime() + 2000));

    const h = makeHarness({
      generationBatches: [[bad1, bad2], [good3]],
      failingGenIds: new Set(['gen-bad-1', 'gen-bad-2']),
    });

    const stats = await h.maintenance.recoverGenerations({ batchSize: 2, maxBatches: 5 });

    expect(stats).toEqual({ scanned: 3, recovered: 1, failed: 2, skipped: 0 });
    expect(h.finalizedIds).toEqual(['gen-good-3']);
  });
});
