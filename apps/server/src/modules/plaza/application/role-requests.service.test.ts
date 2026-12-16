/**
 * 10-25 会员 v6：RoleRequestService.quota() 的取值口径（免费 = 终身 3 次；PRO+ = 本周 3 次，不再叠加）。
 * 这里只假 DB 的两条计数（plaza 配置 + 免费次数），计数按服务里 WHERE 条件出现的关键字返回，
 * 所以 SQL 少写一个过滤条件（例如 PRO+ 周计数只算 weekly）时用例会失败。
 */
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { CharacterCard, type FulfillRoleRequest, type RoleRequestConfig } from '@weiban/contracts';
import { TestClock } from '../../../platform/index.js';
import { plazaSettings, type RoleRequestRow } from '../infra/db/schema.js';
import { RoleRequestService } from './role-requests.service.js';

/** 周日 2026-10-25 21:00（北京时间），北京自然周 = 10-19 00:00 ~ 10-26 00:00。 */
const SUNDAY = '2026-10-25T21:00:00+08:00';
const clock = new TestClock(SUNDAY);
const NOTHING_USED = { lifetimeBeforeThisWeek: 0, lifetimeThisWeek: 0, weeklyThisWeek: 0 };

/** 已计入的免费申请分布（都是 pending / in_progress / completed）。 */
interface FreeUsage {
  /** 本周以前用掉的终身免费次数。 */
  lifetimeBeforeThisWeek: number;
  /** 本周用掉的终身免费次数（升级 PRO+ 前用掉的，应同样占当周额度）。 */
  lifetimeThisWeek: number;
  /** 本周用掉的 PRO+ 每周免费次数。 */
  weeklyThisWeek: number;
}

/** 条件里是否引用了某个标识（列名或参数值），用来按 WHERE 条件选择返回哪个计数。 */
function mentions(value: unknown, needle: string, seen = new Set<unknown>()): boolean {
  if (typeof value === 'string') return value.includes(needle);
  if (value === null || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  if ((value as { name?: unknown }).name === needle) return true;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    // table / session / schema 是回指，和计数口径无关且会成环。
    if (key === 'table' || key === 'session' || key === 'schema') continue;
    if (Array.isArray(child)) {
      for (const item of child) if (mentions(item, needle, seen)) return true;
    } else if (mentions(child, needle, seen)) return true;
  }
  return false;
}

/** 服务里 this.db 是 Database，this.db.db 才是 drizzle 实例。 */
function fakeStore(config: Partial<RoleRequestConfig> | null, usage: FreeUsage) {
  const drizzle = {
    select: () => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          if (table === plazaSettings)
            return Promise.resolve(config ? [{ key: 'role_request_config', value: config }] : []);
          // 只按类别过滤（coalesce(kind,'lifetime') = 'lifetime'）：终身次数。
          if (mentions(condition, 'weekly')) return Promise.resolve([{ n: usage.weeklyThisWeek }]);
          if (mentions(condition, 'free_quota_kind'))
            return Promise.resolve([{ n: usage.lifetimeBeforeThisWeek + usage.lifetimeThisWeek }]);
          // 只看时间窗（PRO+ 周额度）：本周所有计入的免费申请，不分类别。
          return Promise.resolve([{ n: usage.lifetimeThisWeek + usage.weeklyThisWeek }]);
        },
      }),
    }),
  };
  return { db: { db: drizzle }, clock };
}

function service(
  tier: 'free' | 'pro_plus',
  config: Partial<RoleRequestConfig> | null,
  usage: FreeUsage,
): RoleRequestService {
  const instance = Object.create(RoleRequestService.prototype) as RoleRequestService;
  Object.assign(instance, {
    store: fakeStore(config, usage),
    membership: {
      getMembership: async () => ({
        checkedAt: clock.now().toISOString(),
        tier,
        expiresAt: null,
        updatedAt: null,
      }),
    },
  });
  return instance;
}

describe('RoleRequestService.quota（会员 v6）', () => {
  it('免费用户：终身 3 次用完后第 4 次没有免费名额，报价 200 积分', async () => {
    const before = await service('free', null, {
      ...NOTHING_USED,
      lifetimeThisWeek: 2,
    }).quota('user');
    expect(before).toMatchObject({
      tier: 'free',
      limit: 3,
      used: 2,
      remaining: 1,
      nextPointsCost: 0,
      lifetimeLimit: 3,
      weeklyLimit: 0,
    });

    const fourth = await service('free', null, {
      ...NOTHING_USED,
      lifetimeThisWeek: 3,
    }).quota('user');
    expect(fourth).toMatchObject({
      tier: 'free',
      limit: 3,
      used: 3,
      remaining: 0,
      nextPointsCost: 200,
    });
    expect(fourth.quotedAt).toBe(clock.now().toISOString());
  });

  it('PRO+：同周第 4 次没有免费名额；有效额度只算本周，不与终身次数相加', async () => {
    const fourth = await service('pro_plus', null, {
      ...NOTHING_USED,
      lifetimeBeforeThisWeek: 3,
      weeklyThisWeek: 3,
    }).quota('user');
    expect(fourth).toMatchObject({
      tier: 'pro_plus',
      limit: 3,
      used: 3,
      remaining: 0,
      nextPointsCost: 200,
      weeklyLimit: 3,
      weeklyUsed: 3,
    });
    // 终身次数已用满也不恢复 PRO+ 的额度：limit 仍是 3 而不是 6。
    expect(fourth.limit).not.toBe(6);
  });

  it('PRO+：本周先用掉的终身免费次数同样占当周额度（升级 / 旧数据不会同周叠加）', async () => {
    // 本周：升级前用掉 3 次终身免费；没有 weekly 记录。周额度应已被占满。
    const quota = await service('pro_plus', null, {
      ...NOTHING_USED,
      lifetimeThisWeek: 3,
    }).quota('user');
    expect(quota).toMatchObject({
      tier: 'pro_plus',
      limit: 3,
      used: 3,
      remaining: 0,
      nextPointsCost: 200,
      weeklyLimit: 3,
      weeklyUsed: 3,
    });

    // 本周先用 2 次终身：PRO+ 本周只剩 1 次（不是 1 + 3）。
    const partial = await service('pro_plus', null, {
      ...NOTHING_USED,
      lifetimeThisWeek: 2,
    }).quota('user');
    expect(partial).toMatchObject({ remaining: 1, weeklyUsed: 2, nextPointsCost: 0 });
  });

  it('PRO+ 本周没用过时是 3 次（默认值），周期按北京时间周一开始', async () => {
    // 上周用满的终身次数不影响本周额度（周计数只看时间窗）。
    const quota = await service('pro_plus', null, {
      ...NOTHING_USED,
      lifetimeBeforeThisWeek: 3,
    }).quota('user');
    expect(quota).toMatchObject({
      tier: 'pro_plus',
      limit: 3,
      used: 0,
      remaining: 3,
      nextPointsCost: 0,
      weeklyLimit: 3,
      weeklyUsed: 0,
    });
    expect(quota.periodStart).toBe('2026-10-18T16:00:00.000Z');
    expect(quota.periodEnd).toBe('2026-10-25T16:00:00.000Z');
    expect(quota.timeZone).toBe('Asia/Shanghai');
  });

  it('后台配置缺 PRO+ 每周次数时用新默认值 3（不再是 2）', async () => {
    const config: Partial<RoleRequestConfig> = {
      enabled: true,
      pointsCost: 200,
      maxOpenPerUser: 3,
    };
    const quota = await service('pro_plus', config, NOTHING_USED).quota('user');
    expect(quota.weeklyLimit).toBe(3);
    expect(quota.remaining).toBe(3);
  });

  it('后台把 PRO+ 每周次数调成 5 时按配置走', async () => {
    const config: Partial<RoleRequestConfig> = {
      enabled: true,
      pointsCost: 200,
      maxOpenPerUser: 3,
      proPlusWeeklyFreeCount: 5,
    };
    const quota = await service('pro_plus', config, {
      ...NOTHING_USED,
      weeklyThisWeek: 4,
    }).quota('user');
    expect(quota).toMatchObject({ limit: 5, used: 4, remaining: 1, nextPointsCost: 0 });
  });
});

describe('RoleRequestService.fulfill（M4 幂等与孤儿清理、M5 冲突前置拒绝）', () => {
  const sampleCard = CharacterCard.parse(
    (
      JSON.parse(
        readFileSync(
          new URL('../../../../../../docs/ai/samples/S-01-cheng-che.md', import.meta.url),
          'utf8',
        ).match(/```json\s*([\s\S]*?)```/)![1]!,
      ) as { card: unknown }
    ).card,
  );
  const REQUEST_ID = '0190f3a1-0000-7000-8000-00000000aa01';
  const CHAR_ID = '0190f3a1-0000-7000-8000-00000000bb01';
  const ADMIN_ID = '0190f3a1-0000-7000-8000-00000000cc01';
  const USER_ID = '0190f3a1-0000-7000-8000-00000000dd01';
  const MEDIA_1 = '0190f3a1-0000-7000-8000-00000000ee01';
  const MEDIA_2 = '0190f3a1-0000-7000-8000-00000000ee02';

  function baseCharacter(
    overrides: Partial<NonNullable<FulfillRoleRequest['character']>> = {},
  ): NonNullable<FulfillRoleRequest['character']> {
    return {
      name: '程澈',
      aliases: [],
      works: ['灯塔'],
      tagline: '原创角色',
      intro: '测试简介',
      tags: [],
      categoryId: 'original',
      birthday: null,
      fanName: null,
      classification: {
        basis: 'original',
        realPersonKind: null,
        ageSetting: 'adult',
        childAppearance: false,
      },
      fallbackGreetings: ['你好'],
      card: structuredClone(sampleCard),
      avatarUrl: 'https://example.com/avatar.png',
      ...overrides,
    };
  }

  function makeFulfillHarness(opts: {
    requestRow: Partial<RoleRequestRow>;
    existingDraft?: {
      characterId: string;
      revision: number;
      status: string;
      body: ReturnType<typeof baseCharacter> & {
        avatar: {
          imageMediaId: string | null;
          display: {
            supportColors: string[];
            avatarText: null;
            avatarPattern: 'none';
            themeColor: null;
          };
        };
      };
      avatarMediaId: string | null;
      avatarSourceHash: string | null;
    } | null;
    stageImpl?: (
      tx: unknown,
      input: unknown,
    ) => Promise<{
      characterId: string;
      revision: number;
      reusedAvatar?: boolean;
    }>;
  }) {
    const row = {
      id: REQUEST_ID,
      userId: USER_ID,
      roleName: '程澈申请',
      basis: 'original',
      categoryId: 'original',
      sourceWork: '灯塔',
      status: 'pending',
      characterId: null,
      fulfillmentRevision: null,
      fulfillmentAttachPending: false,
      addedToContacts: false,
      history: [],
      adminMessage: null,
      ...opts.requestRow,
    } as RoleRequestRow;

    const safeFetch = vi.fn(async () => ({
      status: 200,
      contentType: 'image/png',
      body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    }));
    const putObject = vi.fn(async () => ({ mediaId: MEDIA_2 }));
    const deleteObject = vi.fn(async () => undefined);
    const stageRequestedPreset = vi.fn(
      opts.stageImpl ?? (async () => ({ characterId: CHAR_ID, revision: 1, reusedAvatar: false })),
    );
    const publishRequestedPreset = vi.fn(async () => ({
      status: 'check_failed' as const,
      failedChecks: ['required_fields' as const],
    }));
    const inspectRequestedPreset = vi.fn(async () => opts.existingDraft ?? null);

    const dbObj = {
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => [row],
            then: (resolve: (v: unknown) => void) => resolve([row]),
          }),
        }),
      }),
    };
    const tx = { db: dbObj };
    const instance = Object.create(RoleRequestService.prototype) as RoleRequestService;
    Object.assign(instance, {
      store: {
        db: {
          db: dbObj,
          transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
        },
        clock,
      },
      logger: { warn: vi.fn() },
      fetcher: { safeFetch },
      media: { putObject, deleteObject },
      characters: {
        inspectRequestedPreset,
        stageRequestedPreset,
        publishRequestedPreset,
      },
    });
    return {
      instance,
      safeFetch,
      putObject,
      deleteObject,
      stageRequestedPreset,
      publishRequestedPreset,
    };
  }

  it('已完成或已取消/已拒绝的申请在抓图前直接返回/拒绝，不产生孤儿媒体', async () => {
    const done = makeFulfillHarness({
      requestRow: {
        status: 'completed',
        characterId: CHAR_ID,
        fulfillmentRevision: 1,
        fulfillmentAttachPending: false,
        addedToContacts: true,
      },
    });
    const res = await done.instance.fulfill(ADMIN_ID, REQUEST_ID, { character: baseCharacter() });
    expect(res).toMatchObject({ status: 'completed', characterId: CHAR_ID, revision: 1 });
    expect(done.safeFetch).not.toHaveBeenCalled();
    expect(done.putObject).not.toHaveBeenCalled();

    for (const status of ['cancelled', 'rejected'] as const) {
      const closed = makeFulfillHarness({ requestRow: { status } });
      await expect(
        closed.instance.fulfill(ADMIN_ID, REQUEST_ID, { character: baseCharacter() }),
      ).rejects.toMatchObject({ status: 409 });
      expect(closed.safeFetch).not.toHaveBeenCalled();
      expect(closed.putObject).not.toHaveBeenCalled();
    }
  });

  it('分类冲突在抓图前直接报 422，不触发网络抓取或写入媒体（M5 + M4）', async () => {
    const h = makeFulfillHarness({ requestRow: { basis: 'real_person', categoryId: 'celebrity' } });
    await expect(
      h.instance.fulfill(ADMIN_ID, REQUEST_ID, { character: baseCharacter() }),
    ).rejects.toMatchObject({ status: 422 });
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(h.putObject).not.toHaveBeenCalled();
  });

  it('同稿重试命中已有有效头像草稿时直接复用，不重复抓图不写新媒体（M4）', async () => {
    const { avatarUrl: _u, ...rest } = baseCharacter();
    const h = makeFulfillHarness({
      requestRow: { status: 'pending' },
      existingDraft: {
        characterId: CHAR_ID,
        revision: 1,
        status: 'draft',
        body: {
          ...rest,
          avatar: {
            imageMediaId: MEDIA_1,
            display: {
              supportColors: [],
              avatarText: null,
              avatarPattern: 'none',
              themeColor: null,
            },
          },
        },
        avatarMediaId: MEDIA_1,
        avatarSourceHash: null,
      },
    });
    await h.instance.fulfill(ADMIN_ID, REQUEST_ID, { character: baseCharacter() });
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(h.putObject).not.toHaveBeenCalled();
    expect(h.deleteObject).not.toHaveBeenCalled();
    expect(h.stageRequestedPreset).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        body: expect.objectContaining({
          avatar: expect.objectContaining({ imageMediaId: MEDIA_1 }),
        }),
      }),
    );
  });

  it('上次抓图失败导致草稿无头像时，同稿重试重新抓取头像并提交（M4）', async () => {
    const { avatarUrl: _u, ...rest } = baseCharacter();
    const h = makeFulfillHarness({
      requestRow: { status: 'pending' },
      existingDraft: {
        characterId: CHAR_ID,
        revision: 1,
        status: 'draft',
        body: {
          ...rest,
          avatar: {
            imageMediaId: null,
            display: {
              supportColors: [],
              avatarText: null,
              avatarPattern: 'none',
              themeColor: null,
            },
          },
        },
        avatarMediaId: null,
        avatarSourceHash: null,
      },
    });
    await h.instance.fulfill(ADMIN_ID, REQUEST_ID, { character: baseCharacter() });
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
    expect(h.putObject).toHaveBeenCalledTimes(1);
    expect(h.deleteObject).not.toHaveBeenCalled();
  });

  it('并发重放复用旧头像或 stage 抛错时立即删除本次新写入的孤儿媒体（M4）', async () => {
    const raced = makeFulfillHarness({
      requestRow: { status: 'pending' },
      existingDraft: null,
      stageImpl: async () => ({ characterId: CHAR_ID, revision: 1, reusedAvatar: true }),
    });
    await raced.instance.fulfill(ADMIN_ID, REQUEST_ID, { character: baseCharacter() });
    expect(raced.putObject).toHaveBeenCalledTimes(1);
    expect(raced.deleteObject).toHaveBeenCalledWith(MEDIA_2);

    const failed = makeFulfillHarness({
      requestRow: { status: 'pending' },
      existingDraft: null,
      stageImpl: async () => {
        throw Object.assign(new Error('conflict'), { status: 409 });
      },
    });
    await expect(
      failed.instance.fulfill(ADMIN_ID, REQUEST_ID, { character: baseCharacter() }),
    ).rejects.toMatchObject({ status: 409 });
    expect(failed.deleteObject).toHaveBeenCalledWith(MEDIA_2);
  });
});
