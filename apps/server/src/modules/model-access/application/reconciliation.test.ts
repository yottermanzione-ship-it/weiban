import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import type { UsageBillingState, UsageCharge } from '@weiban/contracts';
import { TestClock } from '../../../platform/clock/clock.js';
import type { AuditLog } from '../../../platform/audit/audit-log.js';
import type { Database } from '../../../platform/db/database.js';
import type { Outbox } from '../../../platform/events/outbox.js';
import type { Logger } from '../../../platform/logging/logger.js';
import type { ChargeQuery } from '../tokens.js';
import { UsageReconciliationService } from './reconciliation.js';
import type { UsageRecorder } from './usage.js';

function uid(n: number): string {
  return `0199f0a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

function makeUsageRow(n: number, missingSnapshot: boolean) {
  const id = uid(n);
  const holdId = uid(100_000 + n);
  const ledgerEntryId = uid(200_000 + n);
  const createdAt = new Date('2026-12-15T10:00:00.000Z');
  return {
    id,
    userId: uid(1),
    holdId,
    status: 'succeeded',
    billingOwner: 'user',
    chargedMicros: missingSnapshot ? 0 : 1000,
    costMicros: missingSnapshot ? 0 : 600,
    absorbedCostMicros: 0,
    costKnown: !missingSnapshot,
    uncertainCostMicros: 0,
    ledgerEntryId: missingSnapshot ? null : ledgerEntryId,
    snapshotAt: missingSnapshot ? null : createdAt,
    createdAt,
  };
}

function runHarness(totalRecords: number, missingIndices: Set<number>) {
  const dialect = new PgDialect();
  const store = new Map<string, ReturnType<typeof makeUsageRow>>();
  for (let i = 1; i <= totalRecords; i++) {
    const row = makeUsageRow(i, missingIndices.has(i));
    store.set(row.id, row);
  }

  let selectCall = 0;
  const rereadChunkSizes: number[] = [];

  const database = {
    db: {
      select: vi.fn(() => ({
        from: () => ({
          where: async (whereClause: unknown) => {
            selectCall++;
            if (selectCall === 1) {
              return [...store.values()].map((r) => ({ ...r }));
            }
            const compiled = dialect.sqlToQuery(whereClause as never);
            rereadChunkSizes.push(compiled.params.length);
            return compiled.params
              .map((p) => store.get(String(p)))
              .filter((r): r is NonNullable<typeof r> => !!r)
              .map((r) => ({ ...r }));
          },
        }),
      })),
    },
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
  } as unknown as Database;

  const recorder = {
    writeSettleSnapshot: vi.fn(
      async (
        id: string,
        settlement: {
          ledgerEntryId: string;
          amountMicros: number;
          costMicros: number;
          absorbedCostMicros?: number;
          costKnown?: boolean;
        },
      ) => {
        const row = store.get(id)!;
        row.chargedMicros = settlement.amountMicros;
        row.costMicros = settlement.costMicros;
        row.absorbedCostMicros = settlement.absorbedCostMicros ?? 0;
        row.costKnown = settlement.costKnown === true;
        row.ledgerEntryId = settlement.ledgerEntryId;
        row.snapshotAt = new Date('2026-12-16T03:45:00.000Z');
      },
    ),
    writeReleaseSnapshot: vi.fn(async () => undefined),
  } as unknown as UsageRecorder;

  const allCharges: UsageCharge[] = [...store.values()].map((r) => ({
    ledgerEntryId: r.ledgerEntryId ?? uid(200_000 + Number(r.id.slice(-12))),
    usageRecordId: r.id,
    holdId: r.holdId,
    amountMicros: 1000,
    signedAmountMicros: -1000,
    costMicros: 600,
    absorbed: false,
    safetyOverdraft: false,
    costCorrection: false,
    chargedAt: '2026-12-15T10:00:00.000Z',
  }));
  const chargesByUsage = new Map(allCharges.map((c) => [c.usageRecordId, c]));

  const charges: ChargeQuery = {
    listActivePricedModelKeys: vi.fn(async () => []),
    getBillingStatesByHoldIds: vi.fn(async (holdIds: readonly string[]) =>
      holdIds.map((holdId): UsageBillingState => {
        const n = Number(holdId.slice(-12)) - 100_000;
        return {
          holdId,
          usageRecordId: uid(n),
          accountKind: 'user',
          status: 'settled',
          settlement: {
            ledgerEntryId: uid(200_000 + n),
            amountMicros: 1000,
            costMicros: 600,
            balanceAfterMicros: 0,
            absorbedCostMicros: 0,
            costKnown: true,
          },
          release: null,
        };
      }),
    ),
    getChargesByUsageRecordIds: vi.fn(async (ids: readonly string[]) =>
      ids.map((id) => chargesByUsage.get(id)!).filter(Boolean),
    ),
    listChargesByDay: vi.fn(async (_day: string, opts?: { cursor?: string; limit?: number }) => {
      const offset = opts?.cursor ? Number(opts.cursor) : 0;
      const limit = opts?.limit ?? 1000;
      const items = allCharges.slice(offset, offset + limit);
      return {
        items,
        nextCursor: offset + limit < allCharges.length ? String(offset + limit) : null,
      };
    }),
  };

  const logger = {
    child: () => logger,
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  } as unknown as Logger;

  const service = new UsageReconciliationService(
    database,
    new TestClock('2026-12-16T03:45:00.000Z'),
    { publish: vi.fn(async () => undefined) } as unknown as Outbox,
    { record: vi.fn(async () => undefined) } as unknown as AuditLog,
    recorder,
    charges,
    logger,
  );

  return { service, rereadChunkSizes };
}

describe('UsageReconciliationService 快照修补仅按已修补 ID 分块重读（S09）', () => {
  it('2,500 条终态记录中仅 1 条缺失快照时，只重读该 1 条 ID，不传全部 2,500 个参数', async () => {
    const { service, rereadChunkSizes } = runHarness(2_500, new Set([1_234]));
    const result = await service.run('2026-12-15');

    expect(result).toMatchObject({
      day: '2026-12-15',
      snapshotsRepaired: 1,
      usageWithoutCharge: 0,
      chargeWithoutUsage: 0,
      amountMismatch: 0,
    });
    expect(rereadChunkSizes).toEqual([1]);
  });

  it('2,500 条全部修补时按每块 1,000 分块重读并完整合并，绝不触发单次超大 inArray', async () => {
    const allMissing = new Set(Array.from({ length: 2_500 }, (_, i) => i + 1));
    const { service, rereadChunkSizes } = runHarness(2_500, allMissing);
    const result = await service.run('2026-12-15');

    expect(result).toMatchObject({
      day: '2026-12-15',
      snapshotsRepaired: 2_500,
      usageWithoutCharge: 0,
      chargeWithoutUsage: 0,
      amountMismatch: 0,
    });
    expect(rereadChunkSizes).toEqual([1000, 1000, 500]);
    expect(Math.max(...rereadChunkSizes)).toBeLessThanOrEqual(1000);
  });
});
