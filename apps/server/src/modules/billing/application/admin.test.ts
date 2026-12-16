import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import {
  microsToPoints,
  type AdminUserSummary,
  type IdentityAccountStatusPort,
  type IdentityAdminDirectoryPort,
  type IdentityDirectoryPort,
} from '@weiban/contracts';
import type { AuditLog } from '../../../platform/audit/audit-log.js';
import { TestClock } from '../../../platform/clock/clock.js';
import type { AppConfig } from '../../../platform/config/config.js';
import type { Database } from '../../../platform/db/database.js';
import type { Ledger } from './ledger.js';
import type { PlatformBudget } from './platform-budget.js';
import { BillingAdminService } from './admin.js';

const USER_HIGH = '0199f0a0-0000-7000-8000-000000004001';
const USER_LOW = '0199f0a0-0000-7000-8000-000000004002';
const USER_NO_WALLET = '0199f0a0-0000-7000-8000-000000004003';

function makeSummary(userId: string, username: string): AdminUserSummary {
  return {
    userId,
    username,
  } as unknown as AdminUserSummary;
}

describe('S11：BillingAdminService.userPage 按近 30 天消费排序复用汇总结果', () => {
  it('spent_desc / spent_asc 仅执行 1 次 DB 聚合查询，不再二次调用 listAccounts 重算近 30 天流水，且金额/排名/无钱包用户口径一致', async () => {
    const updatedHigh = new Date('2026-12-16T06:00:00.000Z');
    const updatedLow = new Date('2026-12-16T05:00:00.000Z');
    const executedSql: string[] = [];

    const query = vi.fn(async (sqlText: string, params: unknown[]) => {
      executedSql.push(sqlText);
      if (
        sqlText.includes('FROM unnest($1::uuid[])') &&
        sqlText.includes('billing.ledger_entries')
      ) {
        const asc = sqlText.includes('ASC, candidate.id');
        const rows = [
          {
            id: USER_HIGH,
            user_id: USER_HIGH,
            balance: '5000000',
            held: '200000',
            bonus: '1000000',
            spent: '3500000',
            updated_at: updatedHigh,
          },
          {
            id: USER_LOW,
            user_id: USER_LOW,
            balance: '9000000',
            held: '0',
            bonus: '0',
            spent: '400000',
            updated_at: updatedLow,
          },
          {
            id: USER_NO_WALLET,
            user_id: null,
            balance: null,
            held: null,
            bonus: null,
            spent: '0',
            updated_at: null,
          },
        ];
        return { rows: asc ? [...rows].reverse() : rows, rowCount: rows.length };
      }
      if (sqlText.includes('FROM unnest($1::uuid[])')) {
        // balance_* 排序
        return { rows: [{ id: USER_LOW }, { id: USER_HIGH }], rowCount: 2 };
      }
      if (sqlText.includes('FROM billing.accounts a')) {
        const ids = params[1] as string[];
        const rows = ids
          .filter((id) => id !== USER_NO_WALLET)
          .map((id) =>
            id === USER_HIGH
              ? {
                  user_id: USER_HIGH,
                  balance: '5000000',
                  held: '200000',
                  bonus: '1000000',
                  spent: '3500000',
                  updated_at: updatedHigh,
                }
              : {
                  user_id: USER_LOW,
                  balance: '9000000',
                  held: '0',
                  bonus: '0',
                  spent: '400000',
                  updated_at: updatedLow,
                },
          );
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    });

    const adminDirectory: IdentityAdminDirectoryPort = {
      matchingIds: vi.fn(async () => ({
        total: 3,
        ids: [USER_HIGH, USER_LOW, USER_NO_WALLET],
      })),
      summariesFor: vi.fn(async (ids: string[]) =>
        ids.map((id) =>
          makeSummary(id, id === USER_HIGH ? 'alice' : id === USER_LOW ? 'bob' : 'charlie'),
        ),
      ),
    } as unknown as IdentityAdminDirectoryPort;

    const service = new BillingAdminService(
      { query } as unknown as Database,
      {} as Ledger,
      {} as PlatformBudget,
      {} as IdentityAccountStatusPort,
      { getUsernames: vi.fn(), getUserLabels: vi.fn() } as unknown as IdentityDirectoryPort,
      {} as AuditLog,
      new TestClock('2026-12-16T08:00:00.000Z'),
      {} as AppConfig,
      adminDirectory,
    );

    const listAccountsSpy = vi.spyOn(service, 'listAccounts');

    // 1. spent_desc：仅 1 次 SQL，不触发 listAccounts 二次聚合
    const descPage = await service.userPage({ page: 1, pageSize: 20, sort: 'spent_desc' });
    expect(descPage.total).toBe(3);
    expect(descPage.items.map((i) => i.userId)).toEqual([USER_HIGH, USER_LOW, USER_NO_WALLET]);
    expect(descPage.items[0]?.account).toEqual({
      userId: USER_HIGH,
      username: 'alice',
      balanceMicros: 5_000_000,
      heldMicros: 200_000,
      spentLast30DaysMicros: 3_500_000,
      balancePoints: microsToPoints(5_000_000),
      spentLast30DaysPoints: microsToPoints(3_500_000),
      bonusBalanceMicros: 1_000_000,
      bonusBalancePoints: microsToPoints(1_000_000),
      updatedAt: updatedHigh.toISOString(),
    });
    expect(descPage.items[1]?.account?.spentLast30DaysMicros).toBe(400_000);
    // 无钱包用户保持 account = undefined，与原口径完全一致
    expect(descPage.items[2]?.account).toBeUndefined();
    expect(listAccountsSpy).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);

    // 2. spent_asc：同样仅 1 次 SQL，排名倒序且数据一致
    query.mockClear();
    const ascPage = await service.userPage({ page: 1, pageSize: 20, sort: 'spent_asc' });
    expect(ascPage.items.map((i) => i.userId)).toEqual([USER_NO_WALLET, USER_LOW, USER_HIGH]);
    expect(ascPage.items[0]?.account).toBeUndefined();
    expect(ascPage.items[2]?.account?.spentLast30DaysMicros).toBe(3_500_000);
    expect(listAccountsSpy).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);

    // 3. balance_desc：排序不扫描全量流水，仍由 listAccounts 按当前页补查近 30 天消费
    query.mockClear();
    const balPage = await service.userPage({ page: 1, pageSize: 20, sort: 'balance_desc' });
    expect(balPage.items.map((i) => i.userId)).toEqual([USER_LOW, USER_HIGH]);
    expect(balPage.items[0]?.account?.balanceMicros).toBe(9_000_000);
    expect(balPage.items[1]?.account?.spentLast30DaysMicros).toBe(3_500_000);
    expect(listAccountsSpy).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(2);
    expect(executedSql.filter((s) => s.includes('billing.ledger_entries'))).toHaveLength(3);
  });
});
