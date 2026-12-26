/**
 * 用户端：钱包、提醒线与后台上限设置、流水分页、用量汇总；以及只读端口 BillingReadPort.getSpendStatus。
 * 钱包按需创建（billing.md 8.3 第 3 条）：用户第一次打开余额页时还没有钱包就建一个余额 0 的。
 */
import { Inject, Injectable } from '@nestjs/common';
import {
  BillingEndpoints,
  Id,
  Timestamp,
  microsToPoints,
  pointsToMicros,
  type BillingReadPort,
  type IdentityReadPort,
  type LedgerEntry,
  type SpendStatus,
  type UsageSummaryQuery,
  type Wallet,
} from '@weiban/contracts';
import { and, desc, eq, getTableColumns, gt, gte, isNotNull, lt, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import {
  AppError,
  CLOCK,
  DATABASE,
  type Clock,
  type Database,
  type DbTx,
} from '../../../platform/index.js';
import { IDENTITY_READ_PORT } from '../../identity/index.js';
import {
  addDays,
  daysBetween,
  isValidTimeZone,
  localDate,
  nextLocalMidnight,
  safeTimeZone,
  startOfLocalDay,
} from '../domain/local-time.js';
import { categoryOf } from '../domain/rules.js';
import { accounts, ledgerEntries } from '../infra/db/schema.js';
import { available, Ledger, type AccountRow, type LedgerRow } from './ledger.js';
import { ReservationService } from './reservations.js';
import { hasRecharged } from './paid-history.js';

type UsageQuery = z.output<typeof UsageSummaryQuery>;

/** 用量汇总一次最多查这么多天。 */
const MAX_SUMMARY_DAYS = 366;

export const ledgerCursorTime = sql<string>`to_char(${ledgerEntries.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export function encodeCursor(row: Pick<LedgerRow, 'id'>, timestamp: string): string {
  return Buffer.from(`${timestamp}|${row.id}`, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string) {
  const [time, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (
    !time ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,6}Z$/.test(time) ||
    !Timestamp.safeParse(time).success ||
    !Id.safeParse(id).success
  ) {
    throw new AppError('bad_request', '分页游标不正确');
  }
  return { time, id };
}

/** 按时间倒序分页的条件：严格早于游标那一条。 */
export function beforeCursor(cursor: string | undefined): SQL | undefined {
  if (!cursor) return undefined;
  const c = decodeCursor(cursor);
  return sql`(${ledgerEntries.createdAt}, ${ledgerEntries.id}) < (${c.time}::timestamptz, ${c.id}::uuid)`;
}

export function toLedgerEntry(row: LedgerRow): LedgerEntry {
  let creditSource: LedgerEntry['creditSource'];
  if (row.type === 'admin_grant') {
    if (
      row.purpose === 'scan_recharge' ||
      row.purpose === 'membership_bonus' ||
      row.purpose === 'signup_bonus'
    )
      creditSource = row.purpose;
    else if (row.operatorUserId && row.idempotencyKey.startsWith('admin:')) creditSource = 'admin';
  }
  return {
    entryId: row.id,
    type: row.type as LedgerEntry['type'],
    amountMicros: row.amountMicros,
    balanceAfterMicros: row.balanceAfterMicros,
    category: categoryOf(row.purpose),
    modelKey: row.modelKey,
    characterId: row.characterId,
    note: row.reason,
    creditSource,
    createdAt: row.createdAt.toISOString(),
    points: microsToPoints(row.amountMicros),
    balanceAfterPoints: microsToPoints(row.balanceAfterMicros),
    usageRecordId: row.type === 'charge' ? row.usageRecordId : null,
  };
}

@Injectable()
export class WalletService implements BillingReadPort {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(Ledger) private readonly ledger: Ledger,
    @Inject(ReservationService) private readonly reservations: ReservationService,
    @Inject(IDENTITY_READ_PORT) private readonly identity: IdentityReadPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  private async timeZoneOf(userId: string): Promise<string> {
    return safeTimeZone((await this.identity.getProfile(userId))?.timeZone);
  }

  /** 单条条件UPDATE持行锁，等待者重新检查pending，跨设备只返回一次。 */
  async consumeEcologyInsufficientNotice(userId: string) {
    const [consumed] = await this.database.db
      .update(accounts)
      .set({
        ecologyNoticePending: false,
        updatedAt: this.clock.now(),
        version: sql`${accounts.version} + 1`,
      })
      .where(
        and(
          eq(accounts.userId, userId),
          eq(accounts.kind, 'user'),
          eq(accounts.ecologyNoticePending, true),
          isNotNull(accounts.ecologyInsufficientSince),
        ),
      )
      .returning({ since: accounts.ecologyInsufficientSince });
    return {
      notice: consumed?.since
        ? {
            message: '积分不足，角色暂停了日常与主动消息',
            insufficientSince: consumed.since.toISOString(),
          }
        : null,
    };
  }

  async getWallet(userId: string): Promise<Wallet> {
    const timeZone = await this.timeZoneOf(userId);
    return this.database.transaction(async (tx) => {
      const account = await this.ledger.lockUserAccount(tx, userId, timeZone);
      return this.toWallet(tx, account);
    });
  }

  async updateSettings(
    userId: string,
    input: {
      lowBalanceThresholdMicros?: number;
      backgroundDailyLimitMicros?: number;
      lowBalanceThresholdPoints?: number;
      backgroundDailyLimitPoints?: number;
    },
  ): Promise<Wallet> {
    // v3.3：可按积分设置；同时传时以微元为准。
    const patch = {
      lowBalanceThresholdMicros:
        input.lowBalanceThresholdMicros ??
        (input.lowBalanceThresholdPoints !== undefined
          ? pointsToMicros(input.lowBalanceThresholdPoints)
          : undefined),
      backgroundDailyLimitMicros:
        input.backgroundDailyLimitMicros ??
        (input.backgroundDailyLimitPoints !== undefined
          ? pointsToMicros(input.backgroundDailyLimitPoints)
          : undefined),
    };
    const timeZone = await this.timeZoneOf(userId);
    return this.database.transaction(async (tx) => {
      let account = await this.ledger.lockUserAccount(tx, userId, timeZone);
      const set: Partial<AccountRow> = {};
      if (patch.lowBalanceThresholdMicros !== undefined) {
        set.lowBalanceThresholdMicros = patch.lowBalanceThresholdMicros;
      }
      if (patch.backgroundDailyLimitMicros !== undefined) {
        set.backgroundDailyLimitMicros = patch.backgroundDailyLimitMicros;
      }
      if (Object.keys(set).length > 0) {
        const [updated] = await tx.db
          .update(accounts)
          .set({ ...set, updatedAt: this.clock.now(), version: account.version + 1 })
          .where(eq(accounts.id, account.id))
          .returning();
        if (updated) account = updated;
      }
      return this.toWallet(tx, account);
    });
  }

  async listLedger(
    userId: string,
    query: z.output<NonNullable<typeof BillingEndpoints.listLedger.query>>,
  ): Promise<z.output<typeof BillingEndpoints.listLedger.response>> {
    if (query.timeZone && !isValidTimeZone(query.timeZone))
      throw new AppError('bad_request', '时区无效');
    const [account] = await this.database.db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.userId, userId));
    if (!account) return { items: [], nextCursor: null };
    const typeFilter =
      query.type === 'topup'
        ? gt(ledgerEntries.amountMicros, 0)
        : query.type === 'spend'
          ? lt(ledgerEntries.amountMicros, 0)
          : undefined;
    const rows = await this.database.db
      .select({ ...getTableColumns(ledgerEntries), cursorTime: ledgerCursorTime })
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.accountId, account.id), typeFilter, beforeCursor(query.cursor)))
      .orderBy(desc(ledgerEntries.createdAt), desc(ledgerEntries.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    const next = rows[query.limit];
    let tailDay = null;
    if (last && next && query.timeZone) {
      const date = localDate(last.createdAt, query.timeZone);
      if (localDate(next.createdAt, query.timeZone) === date) {
        const [total] = await this.database.db
          .select({
            spent: sql<string>`coalesce(-sum(${ledgerEntries.amountMicros}) filter (where ${ledgerEntries.amountMicros}<0),0)`,
            added: sql<string>`coalesce(sum(${ledgerEntries.amountMicros}) filter (where ${ledgerEntries.amountMicros}>0),0)`,
            count: sql<number>`count(*)::int`,
          })
          .from(ledgerEntries)
          .where(
            and(
              eq(ledgerEntries.accountId, account.id),
              typeFilter,
              gte(ledgerEntries.createdAt, startOfLocalDay(date, query.timeZone)),
              lt(ledgerEntries.createdAt, startOfLocalDay(addDays(date, 1), query.timeZone)),
            ),
          );
        if (total) {
          tailDay = {
            date,
            spentPoints: microsToPoints(Number(total.spent)),
            addedPoints: microsToPoints(Number(total.added)),
            count: total.count,
          };
        }
      }
    }
    return {
      items: page.map(toLedgerEntry),
      nextCursor: next && last ? encodeCursor(last, last.cursorTime) : null,
      ...(query.timeZone ? { tailDay } : {}),
    };
  }

  /** 用量汇总：按用户当地日期 [from, to]（含两端），只算调用扣费（charge，不含平台吸收）。 */
  async usageSummary(
    userId: string,
    query: UsageQuery,
  ): Promise<{
    rows: Array<{ key: string; amountMicros: number; calls: number; points: number }>;
    totalMicros: number;
    totalPoints: number;
  }> {
    const span = daysBetween(query.from, query.to);
    if (span < 0 || span >= MAX_SUMMARY_DAYS) {
      throw new AppError('bad_request', `日期范围不正确（from ≤ to，最多 ${MAX_SUMMARY_DAYS} 天）`);
    }
    const timeZone = await this.timeZoneOf(userId);
    const [account] = await this.database.db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.userId, userId));
    if (!account) return { rows: [], totalMicros: 0, totalPoints: 0 };
    const keyExpr: Record<UsageQuery['groupBy'], string> = {
      day: `to_char((created_at AT TIME ZONE $4)::date, 'YYYY-MM-DD')`,
      character: `coalesce(character_id::text, 'none')`,
      category: `coalesce(purpose, 'none')`,
      model: `coalesce(model_key, 'none')`,
    };
    const { rows } = await this.database.query<{ key: string; amount: string; calls: string }>(
      `SELECT ${keyExpr[query.groupBy]} AS key, -sum(amount_micros) AS amount, count(*) AS calls
         FROM billing.ledger_entries
        WHERE account_id = $1 AND type = 'charge' AND NOT absorbed
          AND created_at >= $2 AND created_at < $3
        GROUP BY 1 ORDER BY 1`,
      [
        account.id,
        startOfLocalDay(query.from, timeZone),
        startOfLocalDay(addDays(query.to, 1), timeZone),
        ...(query.groupBy === 'day' ? [timeZone] : []),
      ],
    );
    // 用途 → 分组（billing.md 5.2）在代码里换算，同组合并
    const merged = new Map<string, { amountMicros: number; calls: number }>();
    for (const r of rows) {
      const key = query.groupBy === 'category' ? (categoryOf(r.key) ?? 'none') : r.key;
      const acc = merged.get(key) ?? { amountMicros: 0, calls: 0 };
      acc.amountMicros += Number(r.amount);
      acc.calls += Number(r.calls);
      merged.set(key, acc);
    }
    const result = [...merged.entries()]
      .map(([key, v]) => ({ key, ...v, points: microsToPoints(v.amountMicros) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const totalMicros = result.reduce((s, r) => s + r.amountMicros, 0);
    return { rows: result, totalMicros, totalPoints: microsToPoints(totalMicros) };
  }

  // ---------- BillingReadPort ----------

  async getSpendStatus(userId: string): Promise<SpendStatus> {
    const [account] = await this.database.db
      .select()
      .from(accounts)
      .where(eq(accounts.userId, userId));
    if (!account) {
      return {
        availableMicros: 0,
        depleted: true,
        insufficient: true,
        backgroundRemainingTodayMicros: 0,
      };
    }
    const avail = available(account);
    const today = localDate(this.clock.now(), account.timeZone);
    const spent = await this.database.transaction((tx) =>
      this.reservations.backgroundSpent(tx, account.id, today),
    );
    return {
      availableMicros: avail,
      depleted: avail <= 0,
      insufficient: avail <= 0 || account.insufficientSince !== null,
      backgroundRemainingTodayMicros: Math.max(0, account.backgroundDailyLimitMicros - spent),
    };
  }

  private async toWallet(tx: DbTx, account: AccountRow): Promise<Wallet> {
    const now = this.clock.now();
    const today = localDate(now, account.timeZone);
    const spent = await this.reservations.backgroundSpent(tx, account.id, today);
    const avail = available(account);
    return {
      balanceMicros: account.balanceMicros,
      heldMicros: account.heldMicros,
      availableMicros: avail,
      lowBalanceThresholdMicros: account.lowBalanceThresholdMicros,
      backgroundBudget: {
        dailyLimitMicros: account.backgroundDailyLimitMicros,
        spentTodayMicros: spent,
        resetsAt: nextLocalMidnight(now, account.timeZone).toISOString(),
        dailyLimitPoints: microsToPoints(account.backgroundDailyLimitMicros),
        spentTodayPoints: microsToPoints(spent),
      },
      balancePoints: microsToPoints(account.balanceMicros),
      heldPoints: microsToPoints(account.heldMicros),
      availablePoints: microsToPoints(avail),
      lowBalanceThresholdPoints: microsToPoints(account.lowBalanceThresholdMicros),
      hasRecharged: await hasRecharged(tx, account.id),
      bonusMicros: account.bonusBalanceMicros,
      bonusPoints: microsToPoints(account.bonusBalanceMicros),
      updatedAt: account.updatedAt.toISOString(),
    };
  }
}
