/**
 * 年度回忆服务（10-25 会员 v6）：假 Clock、幂等、隔离、正常 ACL、提前读拒绝、夜间跨日、无常驻手动入口。
 *
 * 不连数据库：recap 自己的表用 `Database.query` 的最小内存实现；chat 侧是端口假实现，
 * 所以这里验证的是「服务怎么用这些数据」，而不是 SQL 本身（SQL 的可见口径在 chat 模块里）。
 */
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import {
  AnnualRecap,
  RecapEndpoints,
  type ChatRecapAggregates,
  type ChatRecapReadPort,
  type ChatRecapWindow,
  type CharacterNameReadPort,
  type IdentityReadPort,
  type IdentityRegistrationReadPort,
  type PushPort,
  type PushRequest,
  type SyncPort,
  type UserUpdatePayload,
} from '@weiban/contracts';
import { TestClock } from '../../../platform/index.js';
import { RecapService } from './recap.service.js';

const CUTOFF = '2027-01-01T00:00:00+08:00';
const PRO = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const FREE = '33333333-3333-4333-8333-333333333333';
const LATE = '44444444-4444-4444-8444-444444444444';
const NOBODY = '55555555-5555-4555-8555-555555555555';
const EMPTY = '66666666-6666-4666-8666-666666666666';
const CHARACTER = '77777777-7777-4777-8777-777777777777';
const CONVERSATION_A = '88888888-8888-4888-8888-888888888888';
const CONVERSATION_B = '99999999-9999-4999-8999-999999999999';

interface Row {
  id: string;
  userId: string;
  year: number;
  payload: Buffer;
  generatedAt: Date;
  seenAt: Date | null;
}

/** 最小内存实现：只认服务里实际用到的几条 SQL（含幂等插入与按用户隔离）。 */
class MemoryDb {
  readonly rows = new Map<string, Row>();
  readonly statements: Array<{ sql: string; args: unknown[] }> = [];

  async query(sql: string, args: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    this.statements.push({ sql, args });
    if (sql.includes('SELECT user_id::text AS user_id') && sql.includes('FROM recap.year_recaps')) {
      const [year, userIds] = args as [number, readonly string[]];
      const set = new Set(userIds);
      const matched = [...this.rows.values()]
        .filter((row) => row.year === year && set.has(row.userId))
        .map((row) => ({ user_id: row.userId }));
      return { rows: matched, rowCount: matched.length };
    }
    if (sql.includes('INSERT INTO recap.year_recaps')) {
      const [id, userId, year, payload] = args as [string, string, number, Buffer];
      const key = `${userId}:${year}`;
      if (this.rows.has(key)) return { rows: [], rowCount: 0 };
      this.rows.set(key, {
        id,
        userId,
        year,
        payload,
        generatedAt: args[4] instanceof Date ? args[4] : new Date(String(args[4])),
        seenAt: null,
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (sql.includes('SELECT id::text AS id, year, payload_ciphertext, generated_at')) {
      const userId = args[0];
      const pending = [...this.rows.values()]
        .filter((row) => row.userId === userId && row.seenAt === null)
        .sort((a, b) => b.generatedAt.getTime() - a.generatedAt.getTime());
      return {
        rows: pending.slice(0, 1).map((row) => ({
          id: row.id,
          year: row.year,
          payload_ciphertext: row.payload,
          generated_at: row.generatedAt,
        })),
        rowCount: Math.min(pending.length, 1),
      };
    }
    if (sql.includes('UPDATE recap.year_recaps SET seen_at')) {
      const userId = args[0];
      const pending = [...this.rows.values()]
        .filter((row) => row.userId === userId && row.seenAt === null)
        .sort((a, b) => b.generatedAt.getTime() - a.generatedAt.getTime())[0];
      if (!pending) return { rows: [], rowCount: 0 };
      pending.seenAt = new Date(String(args[1]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SET delivered_at')) return { rows: [], rowCount: 1 };
    if (sql.includes('DELETE FROM recap.year_recaps')) {
      const userId = args[0];
      let deleted = 0;
      for (const [key, row] of this.rows)
        if (row.userId === userId) {
          this.rows.delete(key);
          deleted += 1;
        }
      return { rows: [], rowCount: deleted };
    }
    if (sql.includes('SELECT count(*)::int AS n FROM recap.year_recaps')) {
      const userId = args[0];
      const n = [...this.rows.values()].filter((row) => row.userId === userId).length;
      return { rows: [{ n }], rowCount: 1 };
    }
    throw new Error(`MemoryDb 不认识的 SQL：${sql.slice(0, 60)}`);
  }
}

function aggregates(override: Partial<ChatRecapAggregates> = {}): ChatRecapAggregates {
  return {
    totalMessages: 120,
    userMessages: 50,
    characterMessages: 70,
    groupMessages: 20,
    directMessages: 100,
    characterCount: 2,
    activeDays: 9,
    monthlyUserMessages: Array.from({ length: 12 }, (_, index) => ({
      month: index + 1,
      count: index === 9 ? 30 : 0,
    })),
    topCharacters: [
      { characterId: CHARACTER, userMessages: 40, lastMessageAt: '2026-10-03T12:00:00.000Z' },
    ],
    busiestDays: [{ date: '2026-10-03', userMessages: 21, totalMessages: 40 }],
    nightCandidates: [],
    nightCount: 0,
    activeDates: ['2026-10-01', '2026-10-02', '2026-10-03'],
    migratedMessages: 0,
    ...override,
  };
}

interface HarnessOptions {
  /** 用户真实注册时间（ISO）与个人时区；默认普通非会员、0 积分也可生成。 */
  users?: Record<string, { registeredAt: string | null; timeZone?: string }>;
  aggregatesByUser?: Record<string, ChatRecapAggregates>;
  candidates?: string[][];
}

function buildHarness(options: HarnessOptions = {}) {
  const clock = new TestClock(CUTOFF);
  const db = new MemoryDb();
  const sealed: Array<{ owner: string; aad: string; json: string }> = [];
  const pushes: PushRequest[] = [];
  const updates: Array<{ userId: string; update: UserUpdatePayload }> = [];
  const aggregateCalls: Array<{ userId: string; window: ChatRecapWindow }> = [];
  const candidateCalls: Array<{ afterUserId?: string; fromIso: string; toIso: string }> = [];
  const candidatePages = [...(options.candidates ?? [[PRO]])];
  const users = options.users ?? {
    [PRO]: { registeredAt: '2025-11-01T00:00:00.000Z', timeZone: 'Asia/Shanghai' },
  };
  const registered: string[] = [];
  const schedules: Array<[string, string, string]> = [];

  const chat: ChatRecapReadPort = {
    recapCandidates: async (input) => {
      candidateCalls.push({
        afterUserId: input.afterUserId,
        fromIso: input.fromIso,
        toIso: input.toIso,
      });
      return { userIds: candidatePages.shift() ?? [] };
    },
    recapAggregates: async (userId, window) => {
      aggregateCalls.push({ userId, window });
      return options.aggregatesByUser?.[userId] ?? aggregates();
    },
  };
  const identity = {
    getProfile: async (userId: string) => ({
      userId,
      nickname: '合成用户',
      timeZone: users[userId]?.timeZone ?? 'Asia/Shanghai',
    }),
  } as unknown as IdentityReadPort;
  const registration: IdentityRegistrationReadPort = {
    getRegisteredAt: async (userId: string) => users[userId]?.registeredAt ?? null,
  };
  const names: CharacterNameReadPort = { getDisplayName: async () => '小青' };
  const push = {
    send: async (request: PushRequest) => {
      pushes.push(request);
      return { delivered: true };
    },
  } as unknown as PushPort;
  const sync = {
    appendUpdate: async (_tx: unknown, userId: string, update: UserUpdatePayload) => {
      updates.push({ userId, update });
    },
  } as unknown as SyncPort;

  // Use the real constructor so onModuleInit exercises the module field initializer.
  type Dependencies = ConstructorParameters<typeof RecapService>;
  const service = new RecapService(
    {
      query: (sql: string, args?: unknown[]) => db.query(sql, args),
      transaction: async (run: (tx: unknown) => Promise<unknown>) => run({}),
    } as unknown as Dependencies[0],
    clock,
    {
      seal: async (owner: string, aad: string, plaintext: string) => {
        sealed.push({ owner, aad, json: plaintext });
        return Buffer.from(plaintext, 'utf8');
      },
      open: async (owner: string, aad: string, sealedValue: Buffer) => {
        expect(aad).toBe('recap:year:2026');
        expect(owner).toBeTypeOf('string');
        return Buffer.from(sealedValue);
      },
    } as unknown as Dependencies[2],
    {
      work: async () => undefined,
      schedule: async (name: string, cron: string, options: { tz: string }) => {
        schedules.push([name, cron, options.tz]);
      },
    } as unknown as Dependencies[3],
    {
      register: (owner: { module: string }) => {
        if (owner.module !== 'recap') throw new Error('模块名必须是 recap');
        registered.push(owner.module);
      },
    } as unknown as Dependencies[4],
    chat,
    identity,
    registration,
    names,
    { info: () => undefined, warn: () => undefined } as unknown as Dependencies[9],
    push,
    sync,
  );
  return {
    service,
    clock,
    db,
    sealed,
    pushes,
    updates,
    aggregateCalls,
    candidateCalls,
    registered,
    schedules,
  };
}

describe('年度回忆服务（按用户时区完整年终结算）', () => {
  it('在年末完整结束后分批覆盖所有时区，最后一批之后再补跑', async () => {
    const ctx = buildHarness({ candidates: [] });
    await ctx.service.onModuleInit();
    expect(ctx.registered).toEqual(['recap']);
    expect(ctx.schedules).toEqual([
      ['recap.year_end', '0 0,3,6,9,12,15,18,20 1 1 *', 'Asia/Shanghai'],
      ['recap.year_end_retry', '15 3 2-7 1 *', 'Asia/Shanghai'],
    ]);
  });

  it('12-31 22:00 和 23:59:59 绝不提前冻结北京用户；当地 2027-01-01 00:00 才完整结算（含最后两小时）', async () => {
    const early22 = buildHarness({ candidates: [[PRO], [PRO]] });
    early22.clock.set('2026-12-31T22:00:00+08:00');
    expect(await early22.service.generate(2026, { retry: false })).toEqual({
      year: 2026,
      candidates: 1,
      generated: 0,
      skipped: 1,
    });
    expect(early22.aggregateCalls).toHaveLength(0);
    expect(early22.db.rows.size).toBe(0);

    // 12-31 23:59:59.999+08 仍未跨年，继续等待不提前冻结
    early22.clock.set('2026-12-31T23:59:59.999+08:00');
    expect(await early22.service.generate(2026, { retry: false })).toEqual({
      year: 2026,
      candidates: 1,
      generated: 0,
      skipped: 1,
    });
    expect(early22.aggregateCalls).toHaveLength(0);

    // 2027-01-01 00:00:00+08 正式结算完整 2026 年 [2026-01-01 00:00+08, 2027-01-01 00:00+08)
    const onTime = buildHarness();
    expect(await onTime.service.generate(2026, { retry: false })).toEqual({
      year: 2026,
      candidates: 1,
      generated: 1,
      skipped: 0,
    });
    expect(onTime.aggregateCalls[0]?.window.fromIso).toBe('2025-12-31T16:00:00.000Z');
    expect(onTime.aggregateCalls[0]?.window.toIso).toBe('2026-12-31T16:00:00.000Z');
    expect(onTime.aggregateCalls[0]?.userId).toBe(PRO);
    expect(onTime.sealed[0]?.owner).toBe(PRO);
    expect(onTime.sealed[0]?.aad).toBe('recap:year:2026');
    expect(onTime.pushes).toHaveLength(1);
    expect(onTime.pushes[0]?.title).toBe('年度回忆已准备好');
    // 推送不泄露角色 / 内容。
    expect(JSON.stringify(onTime.pushes[0])).not.toContain('小青');
    expect(onTime.updates).toEqual([
      {
        userId: PRO,
        update: {
          type: 'data.changed',
          data: { section: 'recap', characterId: null, itemId: null },
        },
      },
    ]);
  });

  it('幂等与去重剪枝：同一用户同一年只有一份，重跑按页批量排除已结算用户、不再重算聚合也不再推送', async () => {
    const harness = buildHarness({ candidates: [[PRO], [PRO]] });
    await harness.service.generate(2026, { retry: false });
    expect(harness.aggregateCalls).toHaveLength(1);
    const again = await harness.service.generate(2026, { retry: false });
    expect(again).toEqual({ year: 2026, candidates: 1, generated: 0, skipped: 1 });
    // 重跑前已批量排除，不再次触发 chat.recapAggregates
    expect(harness.aggregateCalls).toHaveLength(1);
    expect(harness.db.rows.size).toBe(1);
    expect(harness.pushes).toHaveLength(1);
    expect(harness.updates).toHaveLength(1);
  });

  it('跨年跨时区与最后一晚：东十四区先结、北京午夜结、洛杉矶不因北京补跑提前冻结且包含洛杉矶 12-31 23:30', async () => {
    const harness = buildHarness({
      candidates: [
        [PRO, FREE, OTHER],
        [PRO, FREE, OTHER],
        [PRO, FREE, OTHER],
        [PRO, FREE, OTHER],
      ],
      users: {
        // 东十四区老用户
        [OTHER]: { registeredAt: '2025-10-01T00:00:00.000Z', timeZone: 'Pacific/Kiritimati' },
        // 北京年中注册普通非会员（0 积分）
        [FREE]: { registeredAt: '2026-06-15T08:30:00+08:00', timeZone: 'Asia/Shanghai' },
        // 洛杉矶普通非会员（UTC-8）
        [PRO]: { registeredAt: '2026-03-01T10:00:00-08:00', timeZone: 'America/Los_Angeles' },
      },
      aggregatesByUser: {
        // 洛杉矶 12-31 最后一晚 23:30-08:00（= 2027-01-01T07:30:00Z = 北京 2027-01-01 15:30）必须包含进洛杉矶 2026
        [PRO]: aggregates({
          nightCount: 1,
          nightCandidates: [
            {
              date: '2026-12-31',
              time: '23:30',
              nightOffsetMinutes: 90,
              conversationId: CONVERSATION_A,
              characterId: CHARACTER,
              atIso: '2027-01-01T07:30:00.000Z',
            },
          ],
        }),
      },
    });

    // 1. 北京 12-31 22:00（东十四区已是 2027-01-01 04:00）：只结算东十四区，北京与洛杉矶均不提前冻结
    harness.clock.set('2026-12-31T22:00:00+08:00');
    expect(await harness.service.generate(2026, { retry: false })).toMatchObject({
      generated: 1,
      skipped: 2,
    });
    expect([...harness.db.rows.values()].map((r) => r.userId)).toEqual([OTHER]);
    const kCall = harness.aggregateCalls.find((c) => c.userId === OTHER);
    expect(kCall?.window.fromIso).toBe('2025-12-31T10:00:00.000Z');
    expect(kCall?.window.toIso).toBe('2026-12-31T10:00:00.000Z');

    // 2. 北京 2027-01-01 00:00：结算北京年中注册用户（下界对齐注册时刻，上界 2027-01-01 00:00+08）；洛杉矶仍是 12-31 08:00，继续等待
    harness.clock.set('2027-01-01T00:00:00+08:00');
    expect(await harness.service.generate(2026, { retry: false })).toMatchObject({
      generated: 1,
      skipped: 2,
    });
    const freeCall = harness.aggregateCalls.find((c) => c.userId === FREE);
    expect(freeCall?.window.fromIso).toBe('2026-06-15T00:30:00.000Z');
    expect(freeCall?.window.toIso).toBe('2026-12-31T16:00:00.000Z');
    const freeRecap = await harness.service.getPending(FREE);
    expect(freeRecap?.cutoffNote).toContain('2026-06-15 08:30');
    expect(freeRecap?.cutoffNote).toContain('2026-12-31 24:00');
    expect(freeRecap?.cutoffNote).toContain('不含注册前与次年消息');

    // 3. 北京 2027-01-01 03:15 补跑触发（洛杉矶当地仅 12-31 11:15）：补跑同样不提前冻结洛杉矶
    harness.clock.set('2027-01-01T03:15:00+08:00');
    expect(await harness.service.generate(2026, { retry: true })).toMatchObject({
      generated: 0,
      skipped: 3,
    });
    expect(harness.aggregateCalls.some((c) => c.userId === PRO)).toBe(false);

    // 4. 洛杉矶 2027-01-01 00:00-08:00（= 2027-01-01T08:00:00Z）：正式结算洛杉矶，含其 12-31 23:30 最后一晚，且北京/东十四区幂等不重推
    harness.clock.set('2027-01-01T08:00:00.000Z');
    expect(await harness.service.generate(2026, { retry: false })).toMatchObject({
      generated: 1,
      skipped: 2,
    });
    const laCall = harness.aggregateCalls.find((c) => c.userId === PRO);
    expect(laCall?.window.fromIso).toBe('2026-03-01T18:00:00.000Z');
    expect(laCall?.window.toIso).toBe('2027-01-01T08:00:00.000Z');
    expect(laCall?.window.timeZone).toBe('America/Los_Angeles');
    const laRecap = await harness.service.getPending(PRO);
    expect(laRecap?.stats.latestNight).toMatchObject({ date: '2026-12-31', time: '23:30' });
    expect(laRecap?.cutoffNote).toContain('2026-12-31 24:00');
    expect(harness.pushes).toHaveLength(3);
  });

  it('恰好满一个自然月（不含余量）即使在 1 月 3 日补跑也不满足资格；同一 UTC 注册时刻按各自个人时区裁定', async () => {
    // 2026-11-30T16:00:00.000Z = 上海 2026-12-01 00:00:00+08（+1自然月 = 2027-01-01 00:00:00+08，刚好满月→拒绝）
    //                          = 洛杉矶 2026-11-30 08:00:00-08（+1自然月 = 2026-12-30 08:00:00-08 < 2027-01-01 00:00-08 → 允许）
    // 2026-11-30T15:59:59.999Z = 上海 2026-11-30 23:59:59.999+08（+1自然月 = 2026-12-30 23:59:59.999+08 < 2027-01-01 00:00+08 → 允许）
    const harness = buildHarness({
      candidates: [[PRO, FREE, LATE, OTHER, NOBODY]],
      users: {
        [PRO]: { registeredAt: '2026-11-30T15:59:59.999Z', timeZone: 'Asia/Shanghai' },
        [FREE]: { registeredAt: '2026-11-30T16:00:00.000Z', timeZone: 'Asia/Shanghai' },
        [LATE]: { registeredAt: '2026-12-02T00:00:00+08:00', timeZone: 'Asia/Shanghai' },
        [OTHER]: { registeredAt: '2026-11-30T16:00:00.000Z', timeZone: 'America/Los_Angeles' },
        [NOBODY]: { registeredAt: null, timeZone: 'Asia/Shanghai' },
      },
    });
    harness.clock.set('2027-01-03T03:15:00+08:00');
    const res = await harness.service.generate(2026, { retry: true });
    expect(res.generated).toBe(2);
    expect(res.skipped).toBe(3);
    expect([...harness.db.rows.values()].map((r) => r.userId)).toEqual([PRO, OTHER]);
  });

  it('没有可见消息的用户不生成空壳', async () => {
    const harness = buildHarness({
      candidates: [[EMPTY]],
      users: { [EMPTY]: { registeredAt: '2025-11-01T00:00:00.000Z', timeZone: 'Asia/Shanghai' } },
      aggregatesByUser: {
        [EMPTY]: aggregates({
          totalMessages: 0,
          userMessages: 0,
          characterMessages: 0,
          activeDays: 0,
        }),
      },
    });
    const result = await harness.service.generate(2026, { retry: false });
    expect(result.generated).toBe(0);
    expect(harness.db.rows.size).toBe(0);
    expect(harness.pushes).toHaveLength(0);
  });

  it('隔离：只能读自己的那一份，标记已读也只动自己的行', async () => {
    const harness = buildHarness({
      candidates: [[PRO, OTHER]],
      users: {
        [PRO]: { registeredAt: '2025-11-01T00:00:00.000Z', timeZone: 'Asia/Shanghai' },
        [OTHER]: { registeredAt: '2025-11-01T00:00:00.000Z', timeZone: 'Asia/Shanghai' },
      },
    });
    await harness.service.generate(2026, { retry: false });
    expect(harness.db.rows.size).toBe(2);

    expect(await harness.service.getPending(PRO)).not.toBeNull();
    const pendingQueries = harness.db.statements.filter((item) =>
      item.sql.includes('SELECT id::text AS id, year, payload_ciphertext'),
    );
    expect(pendingQueries[0]?.args[0]).toBe(PRO);
    // 一份文件都没有的账号读不到别人的报告。
    expect(await harness.service.getPending(NOBODY)).toBeNull();

    await harness.service.markSeen(PRO);
    const seenQuery = harness.db.statements.find((item) => item.sql.includes('SET seen_at'));
    expect(seenQuery?.args[0]).toBe(PRO);
    expect(await harness.service.getPending(PRO)).toBeNull();
    // 别人的那一份没有被标记掉。
    expect(await harness.service.getPending(OTHER)).not.toBeNull();
  });

  it('已生成的年度回忆跨年后仍由本人收下（读接口只读且不依赖外部资格状态）', async () => {
    const harness = buildHarness();
    await harness.service.generate(2026, { retry: false });
    harness.clock.set('2027-01-01T09:00:00+08:00');
    expect(await harness.service.getPending(PRO)).not.toBeNull();
    await harness.service.markSeen(PRO);
    expect(await harness.service.getPending(PRO)).toBeNull();
  });

  it('夜间跨日：03:15 比 23:59 更晚，展示真实日期', async () => {
    const harness = buildHarness({
      aggregatesByUser: {
        [PRO]: aggregates({
          nightCount: 2,
          nightCandidates: [
            {
              date: '2026-03-07',
              time: '23:59',
              nightOffsetMinutes: 119,
              conversationId: CONVERSATION_A,
              characterId: CHARACTER,
              atIso: '2026-03-07T15:59:00.000Z',
            },
            {
              date: '2026-03-08',
              time: '03:15',
              nightOffsetMinutes: 315,
              conversationId: CONVERSATION_B,
              characterId: null,
              atIso: '2026-03-07T19:15:00.000Z',
            },
          ],
        }),
      },
    });
    await harness.service.generate(2026, { retry: false });
    const recap = await harness.service.getPending(PRO);
    expect(recap?.stats.latestNight).toEqual({
      date: '2026-03-08',
      time: '03:15',
      conversationId: CONVERSATION_B,
      characterId: null,
    });
    expect(recap?.lines.join('\n')).toContain('最晚的一次是 3 月 8 日 03:15');
  });

  it('契约里没有常驻的生成 / 列表 / 按年份查询入口', () => {
    expect(Object.keys(RecapEndpoints)).toEqual(['pending', 'markSeen']);
    const paths = Object.values(RecapEndpoints).map((endpoint) => endpoint.path);
    expect(paths).toEqual(['/api/v1/me/recap/pending', '/api/v1/me/recap/pending/seen']);
    for (const path of paths) {
      expect(path).not.toContain(':year');
      expect(path).not.toContain('generate');
      expect(path).not.toMatch(/\/recaps\//);
    }
    // 生成的入口只在服务层（任务调用），没有按年份对外暴露的读取方法。
    const prototype = RecapService.prototype as unknown as Record<string, unknown>;
    expect(prototype.getByYear).toBeUndefined();
    expect(prototype.list).toBeUndefined();
  });

  it('服务返回的对象符合 AnnualRecap 契约（统计、文案、口径都齐全）', async () => {
    const harness = buildHarness();
    await harness.service.generate(2026, { retry: false });
    const recap = await harness.service.getPending(PRO);
    expect(recap).not.toBeNull();
    expect(AnnualRecap.safeParse(recap).success).toBe(true);
    expect(recap?.year).toBe(2026);
    expect(recap?.cutoffNote).toContain('2026-12-31 24:00');
    expect(recap?.stats.topCharacters[0]?.name).toBe('小青');
    expect(recap?.stats.monthlyUserMessages).toHaveLength(12);
  });

  it('注销清理：删除本人的年报行且可重复执行', async () => {
    const harness = buildHarness();
    await harness.service.generate(2026, { retry: false });
    expect(await harness.service.countUserData(PRO)).toBe(1);
    expect(await harness.service.purgeUser(PRO)).toBe(1);
    expect(await harness.service.countUserData(PRO)).toBe(0);
    expect(await harness.service.purgeUser(PRO)).toBe(0);
  });
});
