/**
 * Muse #198 加固单测（M1–M4、M6–M8）：
 * 在无外部数据库环境下，直接驱动真实 CharacterService / CharacterPlazaService /
 * CharacterSearchIndex / WeiboPublication 代码路径，验证每条修复及边界条件。
 */
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../platform/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../platform/index.js')>()),
  asDbTx: (tx: unknown) => tx,
}));
import {
  AdminCharacterWrite,
  CharacterCard,
  CharacterProfile,
  CharacterSummary,
} from '@weiban/contracts';
import { TestClock } from '../../../platform/index.js';
import {
  characters,
  legacyCharacterRevisions,
  legacyExampleDialogues,
  legacyLorebookEntries,
  personaVersions,
} from '../infra/db/schema.js';
import { CharacterService } from './characters.js';
import { CharacterPlazaService } from './plaza-port.js';
import { CharacterSearchIndex } from './search-index.js';
import { WeiboPublication } from './weibo.js';

const ADMIN_ID = '0190f3a1-0000-7000-8000-00000000a001';
const USER_ID = '0190f3a1-0000-7000-8000-00000000b001';
const ROLE_ID = '0190f3a1-0000-7000-8000-00000000c001';
const REQ_ID = '0190f3a1-0000-7000-8000-00000000d001';
const MEDIA_OLD = '0190f3a1-0000-7000-8000-00000000e001';
const MEDIA_NEW = '0190f3a1-0000-7000-8000-00000000e002';

const sample = JSON.parse(
  readFileSync(
    new URL('../../../../../../docs/ai/samples/S-01-cheng-che.md', import.meta.url),
    'utf8',
  ).match(/```json\s*([\s\S]*?)```/)![1]!,
) as { card: unknown };

type CharacterRow = typeof characters.$inferSelect;
type PersonaVersionRow = typeof personaVersions.$inferSelect;
type LegacySnapshotRow = typeof legacyCharacterRevisions.$inferInsert;

function makeCardWrite(overrides: Partial<AdminCharacterWrite> = {}): AdminCharacterWrite {
  const card = CharacterCard.parse(structuredClone(sample.card));
  return AdminCharacterWrite.parse({
    name: '程澈',
    aliases: ['阿澈'],
    works: ['灯塔'],
    tagline: '海边画画的人',
    intro: '原创成年角色',
    tags: [],
    categoryId: 'original',
    avatar: {
      imageMediaId: MEDIA_OLD,
      display: { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null },
    },
    birthday: '1994-03-02',
    fanName: null,
    classification: {
      basis: 'original',
      realPersonKind: null,
      ageSetting: 'adult',
      childAppearance: false,
    },
    fallbackGreetings: ['你好，今天怎么样？'],
    card,
    ...overrides,
  });
}

function withWeibo(
  body: AdminCharacterWrite,
  weibo: { nickname: string; avatarUrl: string; userId?: string } | undefined,
): AdminCharacterWrite {
  const clone = structuredClone(body);
  const profileExtra = { ...(clone.card.data.profileExtra ?? { occupation: '插画师' }) };
  if (weibo) profileExtra.weibo = weibo;
  else delete profileExtra.weibo;
  clone.card.data.profileExtra = profileExtra;
  return clone;
}

interface HarnessOptions {
  row: CharacterRow;
  versions?: PersonaVersionRow[];
  failNextUpdate?: boolean;
  fetchResult?: { status: number; contentType: string; body: Uint8Array } | null;
}

function createHarness(opts: HarnessOptions) {
  const clock = new TestClock('2026-12-16T02:00:00.000Z');
  const state = {
    row: structuredClone(opts.row),
    versions: structuredClone(opts.versions ?? []),
    snapshots: [] as LegacySnapshotRow[],
    audits: [] as Array<{ action: string; details?: Record<string, unknown> }>,
    outbox: [] as Array<{ type: string; payload: unknown }>,
    deletedMedia: [] as string[],
    failNextUpdate: opts.failNextUpdate ?? false,
    nextMediaCounter: 0,
  };

  const openSpy = vi.fn(async (_owner: string, _aad: string, cipher: Buffer) =>
    Buffer.from(cipher),
  );
  const sealSpy = vi.fn(async (_owner: string, _aad: string, plaintext: string) =>
    Buffer.from(plaintext, 'utf8'),
  );
  const isUnseenSpy = vi.fn(async () => false);
  const safeFetchSpy = vi.fn(async () =>
    opts.fetchResult !== undefined
      ? opts.fetchResult
      : {
          status: 200,
          contentType: 'image/png',
          body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        },
  );
  const putObjectSpy = vi.fn(async () => ({
    mediaId:
      state.nextMediaCounter++ === 0
        ? MEDIA_NEW
        : `0190f3a1-0000-7000-8000-00000000f${String(state.nextMediaCounter).padStart(3, '0')}`,
  }));
  const deleteObjectSpy = vi.fn(async (mediaId: string) => {
    state.deletedMedia.push(mediaId);
  });

  function makeDb() {
    const dbObj = {
      select: () => ({
        from: (table: unknown) => {
          const resolveRows = () => {
            if (table === characters) return [structuredClone(state.row)];
            if (table === personaVersions) {
              return [...state.versions].sort((a, b) => b.version - a.version);
            }
            if (table === legacyLorebookEntries || table === legacyExampleDialogues) return [];
            return [{ id: 'original', name: '原创', order: 1 }];
          };
          const chain = {
            where: () => ({
              for: async () => resolveRows(),
              orderBy: () => ({
                limit: async (n: number) => resolveRows().slice(0, n),
                then: (resolve: (v: unknown) => void) => resolve(resolveRows()),
              }),
              then: (resolve: (v: unknown) => void) => resolve(resolveRows()),
            }),
            orderBy: () => ({
              limit: async (n: number) => resolveRows().slice(0, n),
              then: (resolve: (v: unknown) => void) => resolve(resolveRows()),
            }),
          };
          return chain;
        },
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              if (table === characters) {
                if (state.failNextUpdate) {
                  state.failNextUpdate = false;
                  return [];
                }
                state.row = { ...state.row, ...values } as CharacterRow;
                return [structuredClone(state.row)];
              }
              return [];
            },
          }),
        }),
      }),
      insert: (table: unknown) => ({
        values: (values: Record<string, unknown>) => {
          const applyInsert = () => {
            if (table === personaVersions) {
              state.versions.push(values as unknown as PersonaVersionRow);
              return [values];
            }
            if (table === legacyCharacterRevisions) {
              const dup = state.snapshots.some(
                (s) => s.characterId === values.characterId && s.revision === values.revision,
              );
              if (dup) return [];
              state.snapshots.push(values as unknown as LegacySnapshotRow);
              return [{ revision: values.revision }];
            }
            return [values];
          };
          return {
            onConflictDoNothing: () => ({
              returning: async () => applyInsert(),
            }),
            then: (resolve: (v: unknown) => void) => resolve(applyInsert()),
          };
        },
      }),
    };
    const tx = { db: dbObj, query: async () => ({ rows: [] }), afterCommit: () => undefined };
    return {
      db: dbObj,
      transaction: async <T>(fn: (t: typeof tx) => Promise<T>): Promise<T> => {
        const snapshotRow = structuredClone(state.row);
        const snapshotVersions = structuredClone(state.versions);
        const snapshotLegacy = structuredClone(state.snapshots);
        const snapshotAudits = structuredClone(state.audits);
        try {
          return await fn(tx);
        } catch (error) {
          state.row = snapshotRow;
          state.versions = snapshotVersions;
          state.snapshots = snapshotLegacy;
          state.audits = snapshotAudits;
          throw error;
        }
      },
    };
  }

  const database = makeDb();
  const avatar = (mediaId: string) => ({
    mediaId,
    purpose: 'character_avatar',
    url: `https://media.test/${mediaId}`,
  });
  const profileAvatarLinks = vi.fn(async (_u: string, ids: readonly string[]) =>
    Object.fromEntries(ids.map((id) => [id, avatar(id)])),
  );
  const service = new CharacterService(
    database as never,
    clock,
    { open: openSpy, seal: sealSpy } as never,
    {
      record: async (entry: { action: string; details?: Record<string, unknown> }) => {
        state.audits.push({ action: entry.action, details: entry.details });
      },
    } as never,
    {
      publish: async (_tx: unknown, type: string, _producer: string, payload: unknown) => {
        state.outbox.push({ type, payload });
      },
    } as never,
    { send: vi.fn(async () => undefined) } as never,
    { register: vi.fn() } as never,
    {
      getMedia: async (_u: string, mediaId: string) => avatar(mediaId),
      profileAvatarLinks,
      characterAvatarUrls: async () => ({}),
    } as never,
    null,
    { safeFetch: safeFetchSpy } as never,
    { putObject: putObjectSpy, deleteObject: deleteObjectSpy } as never,
    {
      isUnseen: isUnseenSpy,
      variantChildFeaturesDetected: async () => false,
    } as never,
    null,
    { warn: vi.fn() } as never,
  );

  const plazaPort = Object.create(CharacterPlazaService.prototype) as CharacterPlazaService;
  Object.assign(plazaPort, { characters: service });

  const weiboPub = new WeiboPublication(clock, { open: openSpy } as never);

  const searchIndex = new CharacterSearchIndex(
    database as never,
    { work: vi.fn(), schedule: vi.fn() } as never,
    { warn: vi.fn() } as never,
    service,
    {
      projectionInput: async () => ({
        approved: [],
        blocked: new Set<string>(),
        entity: null,
      }),
    } as never,
  );

  return {
    state,
    service,
    plazaPort,
    profileAvatarLinks,
    weiboPub,
    searchIndex,
    openSpy,
    sealSpy,
    isUnseenSpy,
    safeFetchSpy,
    putObjectSpy,
    deleteObjectSpy,
  };
}

function wbcardRow(
  draftBody: AdminCharacterWrite,
  publishedBody: AdminCharacterWrite | null,
  overrides: Partial<CharacterRow> = {},
): CharacterRow {
  const now = new Date('2026-12-16T01:00:00.000Z');
  return {
    id: ROLE_ID,
    ownerId: null,
    kind: 'preset',
    status: publishedBody ? 'published' : 'draft',
    name: (publishedBody ?? draftBody).name,
    searchText: (publishedBody ?? draftBody).name,
    categoryId: 'original',
    basis: 'original',
    realPersonKind: null,
    ageSetting: 'adult',
    childAppearance: false,
    childFeaturesDetected: false,
    publishedChildFeaturesDetected: false,
    everPrivatePerson: false,
    draftCiphertext: Buffer.from(JSON.stringify(draftBody), 'utf8'),
    legacyCard: null,
    avatarMediaId: (publishedBody ?? draftBody).avatar.imageMediaId,
    publishedCiphertext: publishedBody ? Buffer.from(JSON.stringify(publishedBody), 'utf8') : null,
    publishedRevision: publishedBody ? 4 : null,
    roleRequestId: null,
    revision: 4,
    personaVersion: publishedBody ? 3 : 1,
    checks: {
      revision: 4,
      requiredFieldsComplete: true,
      personaStabilityPassed: true,
      hardBoundaryCasesPassed: true,
      hasFallbackGreeting: true,
      checked: true,
    },
    createdAt: now,
    updatedAt: now,
    trialConversationId: null,
    isTrial: false,
    originKind: 'created',
    originImportJobId: null,
    plazaWorkId: null,
    plazaVersion: null,
    plazaAuthorName: null,
    plazaIdempotencyKey: null,
    eligibilityOverride: null,
    ...overrides,
  };
}

function legacyRow(
  legacyCard: Record<string, unknown>,
  overrides: Partial<CharacterRow> = {},
): CharacterRow {
  const now = new Date('2026-12-16T01:00:00.000Z');
  return {
    id: ROLE_ID,
    ownerId: null,
    kind: 'preset',
    status: 'published',
    name: String(legacyCard.display_name ?? '程澈').slice(0, 32),
    searchText: String(legacyCard.display_name ?? '程澈'),
    categoryId: 'original',
    basis: 'original',
    realPersonKind: null,
    ageSetting: 'adult',
    childAppearance: false,
    childFeaturesDetected: false,
    publishedChildFeaturesDetected: false,
    everPrivatePerson: false,
    draftCiphertext: null,
    legacyCard,
    avatarMediaId: MEDIA_OLD,
    publishedCiphertext: null,
    publishedRevision: null,
    roleRequestId: null,
    revision: 2,
    personaVersion: 1,
    checks: {
      revision: 2,
      requiredFieldsComplete: false,
      personaStabilityPassed: false,
      hardBoundaryCasesPassed: false,
      hasFallbackGreeting: true,
      checked: false,
    },
    createdAt: now,
    updatedAt: now,
    trialConversationId: null,
    isTrial: false,
    originKind: 'created',
    originImportJobId: null,
    plazaWorkId: null,
    plazaVersion: null,
    plazaAuthorName: null,
    plazaIdempotencyKey: null,
    eligibilityOverride: null,
    ...overrides,
  };
}

describe('M3 + M8：32/80 字微博昵称向后兼容与运行时干净本名', () => {
  it('32 字微博昵称对外直接展示；33 字与 80 字回退干净卡名，0 ZodError，同时保留 80 字用于管理端与微博绑定', async () => {
    const nick32 = '甲'.repeat(32);
    const nick33 = '乙'.repeat(33);
    const nick80 = '丙'.repeat(80);

    for (const [nick, expectedPublic] of [
      [nick32, nick32],
      [nick33, '程澈'],
      [nick80, '程澈'],
    ] as const) {
      // 新卡
      const body = withWeibo(makeCardWrite(), {
        nickname: nick,
        avatarUrl: 'https://tvax1.sinaimg.cn/a.jpg',
        userId: '1234567890',
      });
      const h = createHarness({ row: wbcardRow(body, body) });
      const profile = await h.service.getProfile(USER_ID, ROLE_ID);
      expect(CharacterProfile.parse(profile).name).toBe(expectedPublic);
      expect(CharacterSummary.parse(profile).name).toBe(expectedPublic);
      const cards = await h.plazaPort.getOfficialCards(USER_ID, [ROLE_ID]);
      expect(h.profileAvatarLinks).toHaveBeenCalledWith(USER_ID, [MEDIA_OLD]);
      expect(cards[0]?.name).toBe(expectedPublic);
      expect(await h.service.getDisplayName(USER_ID, ROLE_ID)).toBe(expectedPublic);
      const admin = await h.service.adminDetail(ADMIN_ID, ROLE_ID);
      expect(admin.name).toBe('程澈');
      expect(admin.weibo?.nickname).toBe(nick);

      // 旧卡
      const lh = createHarness({
        row: legacyRow({
          display_name: '程澈',
          core_persona: '原创角色',
          weibo_profile_json: JSON.stringify({
            enabled: true,
            nickname: nick,
            userId: '1234567890',
          }),
        }),
      });
      const lProfile = await lh.service.getProfile(USER_ID, ROLE_ID);
      expect(CharacterProfile.parse(lProfile).name).toBe(expectedPublic);
      expect(CharacterSummary.parse(lProfile).name).toBe(expectedPublic);
      expect((await lh.plazaPort.getOfficialCards(USER_ID, [ROLE_ID]))[0]?.name).toBe(
        expectedPublic,
      );
      expect(await lh.service.getDisplayName(USER_ID, ROLE_ID)).toBe(expectedPublic);
      const lAdmin = await lh.service.adminDetail(ADMIN_ID, ROLE_ID);
      expect(lAdmin.weibo?.nickname).toBe(nick);
    }
  });

  it('getForRuntime 始终返回干净卡名、新卡仅解密一次且不调用 supplements.isUnseen（M8）', async () => {
    const body = withWeibo(makeCardWrite({ name: '程澈' }), {
      nickname: '程澈官方工作室',
      avatarUrl: 'https://tvax1.sinaimg.cn/a.jpg',
      userId: '1234567890',
    });
    const h = createHarness({ row: wbcardRow(body, body) });
    const runtime = await h.service.getForRuntime(USER_ID, ROLE_ID);
    expect(runtime?.profile.name).toBe('程澈');
    expect(runtime?.profile.personaUpdatedUnseen).toBe(false);
    expect(h.openSpy).toHaveBeenCalledTimes(1);
    expect(h.isUnseenSpy).not.toHaveBeenCalled();

    const lh = createHarness({
      row: legacyRow({
        display_name: '程澈',
        core_persona: '原创角色',
        weibo_profile_json: JSON.stringify({ enabled: true, nickname: '程澈官方工作室' }),
      }),
    });
    const lRuntime = await lh.service.getForRuntime(USER_ID, ROLE_ID);
    expect(lRuntime?.profile.name).toBe('程澈');
    expect(lh.isUnseenSpy).not.toHaveBeenCalled();
  });
});

describe('M1：新卡关闭微博、双版校验与旧卡关闭保护', () => {
  it('新卡关闭微博时删除 draft 与 published 的 profileExtra.weibo、保留其他键、不抓 avatarUrl', async () => {
    const base = withWeibo(makeCardWrite(), {
      nickname: '程澈工作室',
      avatarUrl: 'https://tvax1.sinaimg.cn/old.jpg',
      userId: '1234567890',
    });
    const draft = structuredClone(base);
    draft.intro = '草稿未发布简介';
    const h = createHarness({
      row: wbcardRow(draft, base, { publishedRevision: 3 }),
      versions: [
        {
          characterId: ROLE_ID,
          version: 3,
          ciphertext: Buffer.from(JSON.stringify(base), 'utf8'),
          publishedAt: new Date('2026-12-16T01:00:00.000Z'),
          summary: null,
          modifiedBy: ADMIN_ID,
          stabilityPassed: true,
        },
      ],
    });
    const res = await h.service.correctProfile(ADMIN_ID, ROLE_ID, {
      weibo: {
        enabled: false,
        nickname: '',
        avatarUrl: 'https://tvax1.sinaimg.cn/should-not-download.jpg',
      },
    });
    expect(h.safeFetchSpy).not.toHaveBeenCalled();
    expect(h.state.row.avatarMediaId).toBe(MEDIA_OLD);
    expect(res.weibo).toBeUndefined();
    const afterDraft = AdminCharacterWrite.parse(
      JSON.parse(h.state.row.draftCiphertext!.toString('utf8')),
    );
    const afterPublished = AdminCharacterWrite.parse(
      JSON.parse(h.state.row.publishedCiphertext!.toString('utf8')),
    );
    expect(afterDraft.card.data.profileExtra?.weibo).toBeUndefined();
    expect(afterDraft.card.data.profileExtra?.occupation).toBe(
      base.card.data.profileExtra?.occupation,
    );
    expect(afterDraft.intro).toBe('草稿未发布简介');
    expect(afterPublished.card.data.profileExtra?.weibo).toBeUndefined();
    expect(afterPublished.intro).toBe(base.intro);
    expect((await h.service.getProfile(USER_ID, ROLE_ID)).name).toBe('程澈');
  });

  it('新卡开启微博时分别校验草稿与已发布版，任一缺 avatarUrl 或两版 UID 分裂均在抓图前整单 422 拒绝', async () => {
    const withWb = withWeibo(makeCardWrite(), {
      nickname: '程澈工作室',
      avatarUrl: 'https://tvax1.sinaimg.cn/a.jpg',
      userId: '111111',
    });
    const withoutWb = withWeibo(makeCardWrite(), undefined);

    // 仅草稿有微博、已发布版没有 -> 不传 avatarUrl 必须 422
    const h1 = createHarness({ row: wbcardRow(withWb, withoutWb) });
    await expect(
      h1.service.correctProfile(ADMIN_ID, ROLE_ID, {
        weibo: { enabled: true, nickname: '新昵称', userId: '111111' },
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(h1.safeFetchSpy).not.toHaveBeenCalled();
    expect(h1.state.row.revision).toBe(4);

    // 仅已发布版有微博、草稿没有 -> 不传 avatarUrl 必须 422
    const h2 = createHarness({ row: wbcardRow(withoutWb, withWb) });
    await expect(
      h2.service.correctProfile(ADMIN_ID, ROLE_ID, {
        weibo: { enabled: true, nickname: '新昵称', userId: '111111' },
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(h2.safeFetchSpy).not.toHaveBeenCalled();

    // 两版 UID 不同且 patch 未显式传 userId -> 422
    const otherUid = withWeibo(makeCardWrite(), {
      nickname: '程澈工作室',
      avatarUrl: 'https://tvax1.sinaimg.cn/a.jpg',
      userId: '222222',
    });
    const h3 = createHarness({ row: wbcardRow(withWb, otherUid) });
    await expect(
      h3.service.correctProfile(ADMIN_ID, ROLE_ID, {
        weibo: { enabled: true, nickname: '新昵称' },
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(h3.safeFetchSpy).not.toHaveBeenCalled();
  });

  it('旧卡关闭微博时不下载 patch.weibo.avatarUrl，且 nickname 为空时清理 raw.weibo_nickname 脏值', async () => {
    const h = createHarness({
      row: legacyRow({
        display_name: '程澈',
        core_persona: '原创角色',
        weibo_nickname: '旧脏昵称',
        weibo_profile_json: JSON.stringify({
          enabled: true,
          nickname: '旧脏昵称',
          userId: '123456',
        }),
      }),
    });
    const res = await h.service.correctProfile(ADMIN_ID, ROLE_ID, {
      weibo: {
        enabled: false,
        nickname: '',
        avatarUrl: 'https://tvax1.sinaimg.cn/must-not-download.jpg',
      },
    });
    expect(h.safeFetchSpy).not.toHaveBeenCalled();
    expect(h.state.row.avatarMediaId).toBe(MEDIA_OLD);
    expect(res.weibo?.enabled).toBe(false);
    expect(res.weibo?.nickname).toBe('');
    expect('weibo_nickname' in (h.state.row.legacyCard as Record<string, unknown>)).toBe(false);
    expect((await h.service.getProfile(USER_ID, ROLE_ID)).name).toBe('程澈');
  });
});

describe('M2 + M4 + M6 + M7：版本/检查/稳定标记/草稿隔离/回滚/快照/搜索/孤儿清理', () => {
  it('拦截未发布的申请态草稿（409），不触发抓图', async () => {
    const body = makeCardWrite();
    const h = createHarness({
      row: wbcardRow(body, null, { roleRequestId: REQ_ID, status: 'draft' }),
    });
    await expect(
      h.service.correctProfile(ADMIN_ID, ROLE_ID, {
        name: '改名',
        avatarUrl: 'https://example.com/a.png',
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(h.safeFetchSpy).not.toHaveBeenCalled();
  });

  it('已发布卡修正同步推进 checks.revision 与 publishedRevision，重复提交幂等不升版不写审计', async () => {
    const body = withWeibo(makeCardWrite(), {
      nickname: '旧微博名',
      avatarUrl: 'https://tvax1.sinaimg.cn/a.jpg',
      userId: '123456',
    });
    const h = createHarness({
      row: wbcardRow(body, body, { revision: 4, publishedRevision: 4, personaVersion: 3 }),
      versions: [
        {
          characterId: ROLE_ID,
          version: 3,
          ciphertext: Buffer.from(JSON.stringify(body), 'utf8'),
          publishedAt: new Date('2026-12-16T01:00:00.000Z'),
          summary: null,
          modifiedBy: ADMIN_ID,
          stabilityPassed: true,
        },
      ],
    });
    await h.service.correctProfile(ADMIN_ID, ROLE_ID, {
      weibo: {
        enabled: true,
        nickname: '新微博名',
        avatarUrl: 'https://tvax1.sinaimg.cn/a.jpg',
        userId: '123456',
      },
      note: '改微博昵称',
    });
    expect(h.state.row.revision).toBe(5);
    expect(h.state.row.checks.revision).toBe(5);
    expect(h.state.row.publishedRevision).toBe(5);
    expect(h.state.row.personaVersion).toBe(4);
    expect(h.state.versions).toHaveLength(2);
    expect(h.state.versions[1]?.stabilityPassed).toBe(true);
    expect(h.state.audits).toHaveLength(1);
    expect(h.state.audits[0]?.details).toMatchObject({
      format: 'wbcard',
      previousRevision: 4,
      revision: 5,
      previousPersonaVersion: 3,
      personaVersion: 4,
      publishedUpdated: true,
      changed: ['weibo.nickname'],
    });

    // 重复提交完全一致的修正：幂等跳过（0 抓图、不升 revision/personaVersion、不加版本和审计）
    h.safeFetchSpy.mockClear();
    await h.service.correctProfile(ADMIN_ID, ROLE_ID, {
      weibo: {
        enabled: true,
        nickname: '新微博名',
        avatarUrl: 'https://tvax1.sinaimg.cn/a.jpg',
        userId: '123456',
      },
    });
    expect(h.safeFetchSpy).not.toHaveBeenCalled();
    expect(h.state.row.revision).toBe(5);
    expect(h.state.row.personaVersion).toBe(4);
    expect(h.state.versions).toHaveLength(2);
    expect(h.state.audits).toHaveLength(1);
  });

  it('有未检独立草稿时：不泄漏草稿名/搜索词到公开列，不推进 publishedRevision，且继承上一已发布版 stabilityPassed=true', async () => {
    const published = withWeibo(makeCardWrite({ name: '公开本名' }), {
      nickname: '旧公开微博',
      avatarUrl: 'https://tvax1.sinaimg.cn/a.jpg',
      userId: '123456',
    });
    const draft = structuredClone(published);
    draft.name = '草稿未发名';
    draft.card.data.profileExtra!.searchKeywords = ['机密草稿词'];
    const h = createHarness({
      row: wbcardRow(draft, published, {
        revision: 5,
        publishedRevision: 4,
        personaVersion: 3,
        checks: {
          revision: 5,
          requiredFieldsComplete: true,
          personaStabilityPassed: false,
          hardBoundaryCasesPassed: false,
          hasFallbackGreeting: true,
          checked: false,
        },
      }),
      versions: [
        {
          characterId: ROLE_ID,
          version: 3,
          ciphertext: Buffer.from(JSON.stringify(published), 'utf8'),
          publishedAt: new Date('2026-12-16T01:00:00.000Z'),
          summary: null,
          modifiedBy: ADMIN_ID,
          stabilityPassed: true,
        },
      ],
    });
    await h.service.correctProfile(ADMIN_ID, ROLE_ID, {
      weibo: { enabled: true, nickname: '新公开微博', userId: '123456' },
    });
    expect(h.state.row.name).toBe('公开本名');
    expect(h.state.row.searchText).not.toContain('草稿未发名');
    expect(h.state.row.searchText).not.toContain('机密草稿词');
    expect(h.state.row.searchText).toContain('新公开微博');
    expect(h.state.row.publishedRevision).toBe(4);
    expect(h.state.row.checks.revision).toBe(6);
    expect(h.state.row.checks.personaStabilityPassed).toBe(false);
    expect(h.state.versions[1]?.stabilityPassed).toBe(true);
  });

  it('rollbackPersonaVersion 同步更新 characters.avatarMediaId 列与 searchText（M2）', async () => {
    const v1 = makeCardWrite({
      name: '一版名字',
      avatar: {
        imageMediaId: MEDIA_OLD,
        display: { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null },
      },
    });
    const v2 = makeCardWrite({
      name: '二版名字',
      avatar: {
        imageMediaId: MEDIA_NEW,
        display: { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null },
      },
    });
    const h = createHarness({
      row: wbcardRow(v2, v2, { avatarMediaId: MEDIA_NEW, personaVersion: 2, revision: 2 }),
      versions: [
        {
          characterId: ROLE_ID,
          version: 1,
          ciphertext: Buffer.from(JSON.stringify(v1), 'utf8'),
          publishedAt: new Date('2026-12-16T01:00:00.000Z'),
          summary: null,
          modifiedBy: ADMIN_ID,
          stabilityPassed: true,
        },
      ],
    });
    await h.service.rollbackPersonaVersion(ADMIN_ID, ROLE_ID, 1);
    expect(h.state.row.avatarMediaId).toBe(MEDIA_OLD);
    expect(h.state.row.name).toBe('一版名字');
    expect(h.state.row.searchText).toContain('一版名字');
  });

  it('correctProfile 事务冲突 409 时立即清理本次新抓取的孤儿头像（M4）', async () => {
    const body = makeCardWrite();
    const h = createHarness({ row: wbcardRow(body, body), failNextUpdate: true });
    await expect(
      h.service.correctProfile(ADMIN_ID, ROLE_ID, {
        avatarUrl: 'https://example.com/new-avatar.png',
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(h.putObjectSpy).toHaveBeenCalledTimes(1);
    expect(h.deleteObjectSpy).toHaveBeenCalledWith(MEDIA_NEW);
  });

  it('旧卡 correctProfile 写入修改前快照、重建 searchText 止膨胀，并跳过无变化提交（M6 + M7）', async () => {
    const h = createHarness({
      row: legacyRow(
        {
          display_name: '程澈',
          core_persona: '原创角色',
          weibo_profile_json: JSON.stringify({ enabled: true, nickname: '初昵称' }),
        },
        { searchText: '程澈\n初昵称\n程澈\n旧脏词' },
      ),
    });
    await h.service.correctProfile(ADMIN_ID, ROLE_ID, {
      weibo: { enabled: true, nickname: '新昵称', userId: '987654321' },
      note: '回填 UID',
    });
    expect(h.state.snapshots).toHaveLength(1);
    expect(h.state.snapshots[0]?.revision).toBe(2);
    expect(h.state.row.revision).toBe(3);
    expect(h.state.row.checks.revision).toBe(3);
    expect(h.state.row.searchText.split('\n')).toEqual(['程澈', '新昵称']);
    expect(h.state.audits[0]?.details).toMatchObject({
      format: 'legacy',
      previousRevision: 2,
      revision: 3,
      snapshotRevision: 2,
    });

    // 再次提交相同内容：幂等跳过
    await h.service.correctProfile(ADMIN_ID, ROLE_ID, {
      weibo: { enabled: true, nickname: '新昵称', userId: '987654321' },
    });
    expect(h.state.row.revision).toBe(3);
    expect(h.state.snapshots).toHaveLength(1);
    expect(h.state.audits).toHaveLength(1);
  });

  it('站内搜索投影 officialTerms 纳入新旧卡生效微博昵称，关闭旧卡微博后不收录（M7）', async () => {
    const body = withWeibo(makeCardWrite({ name: '程澈' }), {
      nickname: '程澈新卡微博',
      avatarUrl: 'https://tvax1.sinaimg.cn/a.jpg',
      userId: '123456',
    });
    const h = createHarness({ row: wbcardRow(body, body) });
    const projectedWb = await (
      h.searchIndex as unknown as {
        projectOfficial: (row: CharacterRow) => Promise<Array<{ term: string; kind: string }>>;
      }
    ).projectOfficial(h.state.row);
    expect(projectedWb.some((t) => t.term === '程澈新卡微博' && t.kind === 'alias')).toBe(true);

    const lhEnabled = createHarness({
      row: legacyRow({
        display_name: '程澈',
        core_persona: '原创角色',
        weibo_profile_json: JSON.stringify({ enabled: true, nickname: '程澈旧卡微博' }),
      }),
    });
    const projectedLegacyOn = await (
      lhEnabled.searchIndex as unknown as {
        projectOfficial: (row: CharacterRow) => Promise<Array<{ term: string; kind: string }>>;
      }
    ).projectOfficial(lhEnabled.state.row);
    expect(projectedLegacyOn.some((t) => t.term === '程澈旧卡微博' && t.kind === 'alias')).toBe(
      true,
    );

    const lhDisabled = createHarness({
      row: legacyRow({
        display_name: '程澈',
        core_persona: '原创角色',
        weibo_profile_json: JSON.stringify({ enabled: false, nickname: '程澈旧卡微博' }),
      }),
    });
    const projectedLegacyOff = await (
      lhDisabled.searchIndex as unknown as {
        projectOfficial: (row: CharacterRow) => Promise<Array<{ term: string; kind: string }>>;
      }
    ).projectOfficial(lhDisabled.state.row);
    expect(projectedLegacyOff.some((t) => t.term === '程澈旧卡微博')).toBe(false);
  });

  it('stageRequestedPreset：同稿带图重放复用已有头像不 409；上次无头像则重试补图更新草稿（M4）', async () => {
    // 场景 1：已有草稿带有效头像，同稿带新 mediaId 且同源 hash 重放 -> reusedAvatar=true，不 409 不升版
    const draftWithAvatar = makeCardWrite({
      avatar: {
        imageMediaId: MEDIA_OLD,
        display: { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null },
      },
    });
    const h1 = createHarness({
      row: wbcardRow(draftWithAvatar, null, {
        roleRequestId: REQ_ID,
        status: 'draft',
        revision: 1,
        avatarMediaId: MEDIA_OLD,
        checks: {
          revision: 1,
          requiredFieldsComplete: true,
          personaStabilityPassed: true,
          hardBoundaryCasesPassed: true,
          hasFallbackGreeting: true,
          checked: true,
          avatarSourceHash: 'hash-same',
        },
      }),
    });
    const replayBody = makeCardWrite({
      avatar: {
        imageMediaId: MEDIA_NEW,
        display: { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null },
      },
    });
    let staged: { characterId: string; revision: number; reusedAvatar?: boolean } | null = null;
    await (
      h1.service as unknown as {
        database: { transaction: <T>(fn: (tx: unknown) => Promise<T>) => Promise<T> };
      }
    ).database.transaction(async (tx) => {
      staged = await h1.service.stageRequestedPreset(tx as never, {
        adminId: ADMIN_ID,
        requestId: REQ_ID,
        body: replayBody,
        avatarSourceHash: 'hash-same',
      });
    });
    expect(staged).toEqual({ characterId: ROLE_ID, revision: 1, reusedAvatar: true });
    expect(h1.state.row.revision).toBe(1);
    expect(h1.state.row.avatarMediaId).toBe(MEDIA_OLD);

    // 场景 2：上次抓图失败导致草稿无头像，同稿重试带新头像（不传 expectedRevision）-> 补齐头像并升版
    const draftNoAvatar = makeCardWrite({
      avatar: {
        imageMediaId: null,
        display: { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null },
      },
    });
    const h2 = createHarness({
      row: wbcardRow(draftNoAvatar, null, {
        roleRequestId: REQ_ID,
        status: 'draft',
        revision: 1,
        avatarMediaId: null,
      }),
    });
    let refilled: { characterId: string; revision: number; reusedAvatar?: boolean } | null = null;
    await (
      h2.service as unknown as {
        database: { transaction: <T>(fn: (tx: unknown) => Promise<T>) => Promise<T> };
      }
    ).database.transaction(async (tx) => {
      refilled = await h2.service.stageRequestedPreset(tx as never, {
        adminId: ADMIN_ID,
        requestId: REQ_ID,
        body: replayBody,
        avatarSourceHash: 'hash-new',
      });
    });
    expect(refilled).toEqual({ characterId: ROLE_ID, revision: 2, reusedAvatar: false });
    expect(h2.state.row.revision).toBe(2);
    expect(h2.state.row.avatarMediaId).toBe(MEDIA_NEW);
    expect(h2.state.row.checks.avatarSourceHash).toBe('hash-new');
  });
});
