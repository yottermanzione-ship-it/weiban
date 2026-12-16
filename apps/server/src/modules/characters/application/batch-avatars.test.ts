import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { AdminCharacterWrite, CharacterCard, CharacterSummary } from '@weiban/contracts';
import { TestClock } from '../../../platform/index.js';
import { characters } from '../infra/db/schema.js';
import { CharacterService } from './characters.js';
import { CustomCharacterService } from './custom-character.js';

const USER_ID = '0190f3a1-0000-7000-8000-00000000b001';
const ADMIN_ID = '0190f3a1-0000-7000-8000-00000000a001';
const ROLE_WB_1 = '0190f3a1-0000-7000-8000-00000000c001';
const ROLE_LEGACY_1 = '0190f3a1-0000-7000-8000-00000000c002';
const ROLE_LEGACY_BROKEN = '0190f3a1-0000-7000-8000-00000000c003';
const ROLE_CUSTOM_1 = '0190f3a1-0000-7000-8000-00000000c004';
const ROLE_CUSTOM_2 = '0190f3a1-0000-7000-8000-00000000c005';
const AVATAR_PRESET_1 = '0190f3a1-0000-7000-8000-00000000e001';
const AVATAR_PRESET_2 = '0190f3a1-0000-7000-8000-00000000e002';
const AVATAR_MISSING = '0190f3a1-0000-7000-8000-00000000e003';
const AVATAR_CUSTOM = '0190f3a1-0000-7000-8000-00000000e004';

const sample = JSON.parse(
  readFileSync(
    new URL('../../../../../../docs/ai/samples/S-01-cheng-che.md', import.meta.url),
    'utf8',
  ).match(/```json\s*([\s\S]*?)```/)![1]!,
) as { card: unknown };

type CharacterRow = typeof characters.$inferSelect;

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
      imageMediaId: AVATAR_PRESET_1,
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
    fallbackGreetings: ['你好'],
    card,
    ...overrides,
  });
}

function makePresetWbRow(id: string, body: AdminCharacterWrite): CharacterRow {
  const now = new Date('2026-12-16T02:00:00.000Z');
  return {
    id,
    ownerId: null,
    kind: 'preset',
    status: 'published',
    name: body.name,
    searchText: body.name,
    categoryId: 'original',
    basis: 'original',
    realPersonKind: null,
    ageSetting: 'adult',
    childAppearance: false,
    childFeaturesDetected: false,
    publishedChildFeaturesDetected: false,
    everPrivatePerson: false,
    draftCiphertext: Buffer.from(JSON.stringify(body), 'utf8'),
    publishedCiphertext: Buffer.from(JSON.stringify(body), 'utf8'),
    legacyCard: null,
    avatarMediaId: body.avatar.imageMediaId,
    publishedRevision: 1,
    roleRequestId: null,
    revision: 1,
    personaVersion: 1,
    checks: {
      revision: 1,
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
  };
}

function makeLegacyRow(
  id: string,
  avatarMediaId: string | null,
  legacyCard: Record<string, unknown>,
): CharacterRow {
  const now = new Date('2026-12-16T02:00:00.000Z');
  return {
    id,
    ownerId: null,
    kind: 'preset',
    status: 'published',
    name: String(legacyCard.display_name ?? '旧卡角色'),
    searchText: String(legacyCard.display_name ?? '旧卡角色'),
    categoryId: 'original',
    basis: 'original',
    realPersonKind: null,
    ageSetting: 'adult',
    childAppearance: false,
    childFeaturesDetected: false,
    publishedChildFeaturesDetected: false,
    everPrivatePerson: false,
    draftCiphertext: null,
    publishedCiphertext: null,
    legacyCard,
    avatarMediaId,
    publishedRevision: null,
    roleRequestId: null,
    revision: 1,
    personaVersion: 1,
    checks: {
      revision: 1,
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
  };
}

function makeCustomRow(id: string, name: string, avatarMediaId: string | null): CharacterRow {
  const now = new Date('2026-12-16T02:00:00.000Z');
  const payload = {
    name,
    description: '自定义简介',
    classification: {
      basis: 'original',
      realPersonKind: null,
      ageSetting: 'adult',
      childAppearance: false,
    },
    birthday: null,
    catchphrase: null,
    exampleDialogue: null,
    tags: [],
    avatarMediaId,
  };
  return {
    id,
    ownerId: USER_ID,
    kind: 'custom',
    status: 'active',
    name,
    searchText: name,
    categoryId: null,
    basis: 'original',
    realPersonKind: null,
    ageSetting: 'adult',
    childAppearance: false,
    childFeaturesDetected: false,
    publishedChildFeaturesDetected: false,
    everPrivatePerson: false,
    draftCiphertext: Buffer.from(JSON.stringify(payload), 'utf8'),
    publishedCiphertext: null,
    legacyCard: null,
    avatarMediaId,
    publishedRevision: null,
    roleRequestId: null,
    revision: 1,
    personaVersion: 1,
    checks: {
      revision: 1,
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
  };
}

function makeService(rows: CharacterRow[]) {
  const profileAvatarLinks = vi.fn(async (_userId: string, ids: readonly string[]) => {
    const out: Record<string, { mediaId: string; purpose: string; url: string }> = {};
    for (const id of ids) {
      if (id === AVATAR_MISSING) continue;
      out[id] = {
        mediaId: id,
        purpose: id === AVATAR_CUSTOM ? 'custom_character_avatar' : 'character_avatar',
        url: `https://media.test/batch/${id}`,
      };
    }
    return out;
  });

  const getMedia = vi.fn(async (_userId: string, mediaId: string) => {
    if (mediaId === AVATAR_CUSTOM) {
      return {
        mediaId,
        purpose: 'custom_character_avatar',
        url: `https://media.test/single/${mediaId}`,
      };
    }
    throw new Error('not_found');
  });

  const database = {
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async (n: number) => rows.slice(0, n),
              then: (resolve: (v: unknown) => void) => resolve(rows),
            }),
            then: (resolve: (v: unknown) => void) => resolve(rows),
          }),
        }),
      }),
    },
  };

  const service = new CharacterService(
    database as never,
    new TestClock('2026-12-16T02:00:00.000Z'),
    { open: vi.fn(async (_o: string, _a: string, c: Buffer) => Buffer.from(c)) } as never,
    { record: vi.fn() } as never,
    { publish: vi.fn() } as never,
    { send: vi.fn() } as never,
    { register: vi.fn() } as never,
    { getMedia, profileAvatarLinks } as never,
    null,
    null,
    null,
    { isUnseen: vi.fn(async () => false) } as never,
    null,
  );

  return { service, profileAvatarLinks, getMedia, database };
}

describe('S12 + M7：角色列表批量头像签发与多名称检索', () => {
  it('getProfiles / search / searchProfiles 一次批查预设与旧卡头像，保留自定义头像、旧卡缺图兜底与 32 字安全名规则', async () => {
    const wbBody = makeCardWrite({ name: '程澈' });
    wbBody.card.data.profileExtra = {
      ...(wbBody.card.data.profileExtra ?? { occupation: '插画师' }),
      weibo: {
        nickname: '超'.repeat(40), // >32 字：对外回退干净卡名，搜索仍保留完整微博昵称
        avatarUrl: 'https://tvax1.sinaimg.cn/a.jpg',
        userId: '1234567890',
      },
    };
    const rows = [
      makePresetWbRow(ROLE_WB_1, wbBody),
      makeLegacyRow(ROLE_LEGACY_1, AVATAR_PRESET_2, {
        display_name: '苏木',
        signature: '旧卡签名',
        core_persona: '旧卡简介',
        weibo_profile_json: JSON.stringify({ enabled: true, nickname: '苏木工作室' }),
      }),
      makeLegacyRow(ROLE_LEGACY_BROKEN, AVATAR_MISSING, {
        display_name: '坏图旧卡',
        signature: '签名',
        core_persona: '简介',
      }),
      makeCustomRow(ROLE_CUSTOM_1, '自定义一', AVATAR_CUSTOM),
      makeCustomRow(ROLE_CUSTOM_2, '自定义二', AVATAR_CUSTOM),
    ];

    const { service, profileAvatarLinks, getMedia } = makeService(rows);
    const profiles = await service.getProfiles(
      USER_ID,
      rows.map((r) => r.id),
    );

    expect(profiles).toHaveLength(5);
    // 仅调用 1 次批量头像签发（去重后 4 个 ID）
    expect(profileAvatarLinks).toHaveBeenCalledTimes(1);
    expect(profileAvatarLinks.mock.calls[0]?.[1]).toEqual([
      AVATAR_PRESET_1,
      AVATAR_PRESET_2,
      AVATAR_MISSING,
      AVATAR_CUSTOM,
    ]);

    // 预设新卡与旧卡命中批量结果：不走 getMedia；且 32 字安全名规则不变
    expect(CharacterSummary.parse(profiles[0]).name).toBe('程澈');
    expect(profiles[0]?.avatar.image).toEqual({
      mediaId: AVATAR_PRESET_1,
      url: `https://media.test/batch/${AVATAR_PRESET_1}`,
    });
    expect(CharacterSummary.parse(profiles[1]).name).toBe('苏木工作室');
    expect(profiles[1]?.avatar.image).toEqual({
      mediaId: AVATAR_PRESET_2,
      url: `https://media.test/batch/${AVATAR_PRESET_2}`,
    });

    // 旧卡缺图仍保持 image=null。
    expect(profiles[2]?.avatar.image).toBeNull();

    // 两个同图自定义角色共用一次签发。
    expect(profiles[3]?.avatar.image).toEqual({
      mediaId: AVATAR_CUSTOM,
      url: `https://media.test/batch/${AVATAR_CUSTOM}`,
    });
    expect(profiles[4]?.avatar.image).toEqual({
      mediaId: AVATAR_CUSTOM,
      url: `https://media.test/batch/${AVATAR_CUSTOM}`,
    });
    expect(
      await service.searchProfiles(
        USER_ID,
        rows.map((r) => r.id),
      ),
    ).toEqual(profiles);
    expect(profileAvatarLinks).toHaveBeenCalledTimes(2);
    expect(getMedia).not.toHaveBeenCalled();

    // search() 与 adminList() 同样仅 1 次批量签发
    const presetOnly = makeService([rows[0]!, rows[1]!]);
    const searchRes = await presetOnly.service.search(USER_ID, { limit: 20 });
    expect(searchRes.items).toHaveLength(2);
    expect(presetOnly.profileAvatarLinks).toHaveBeenCalledTimes(1);
    expect(presetOnly.getMedia).not.toHaveBeenCalled();

    presetOnly.profileAvatarLinks.mockClear();
    const adminRes = await presetOnly.service.adminList(ADMIN_ID, {});
    expect(adminRes).toHaveLength(2);
    expect(presetOnly.profileAvatarLinks).toHaveBeenCalledTimes(1);
    expect(presetOnly.getMedia).not.toHaveBeenCalled();
  });

  it('自定义列表批量解密、签发，预设卡不能使用自定义头像', async () => {
    const rows = [
      makeCustomRow(ROLE_CUSTOM_1, '自定义一', AVATAR_CUSTOM),
      makeCustomRow(ROLE_CUSTOM_2, '自定义二', null),
    ];
    const { service, database, profileAvatarLinks, getMedia } = makeService(rows);
    const openMany = vi.fn(async () => rows.map((r) => Buffer.from(r.draftCiphertext!)));
    const custom = new CustomCharacterService(
      database as never,
      new TestClock(),
      { openMany } as never,
      {} as never,
      {} as never,
      {} as never,
      service,
      {} as never,
    );
    const { items } = await custom.list(USER_ID);
    expect(openMany).toHaveBeenCalledTimes(1);
    expect(profileAvatarLinks).toHaveBeenCalledExactlyOnceWith(USER_ID, [AVATAR_CUSTOM]);
    expect(items.map((i) => i.avatar.image?.mediaId ?? null)).toEqual([AVATAR_CUSTOM, null]);
    expect(getMedia).not.toHaveBeenCalled();
    const bad = makeCardWrite();
    bad.avatar.imageMediaId = AVATAR_CUSTOM;
    await expect(
      makeService([makePresetWbRow(ROLE_WB_1, bad)]).service.getProfiles(USER_ID, [ROLE_WB_1]),
    ).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('M7：getSearchNames 返回角色本名与生效微博昵称（含超长微博昵称），禁用微博时不返回旧昵称', async () => {
    const longWeibo = '程澈的超级官方工作室'.repeat(4); // 40 字
    const wbBody = makeCardWrite({ name: '程澈' });
    wbBody.card.data.profileExtra = {
      ...(wbBody.card.data.profileExtra ?? { occupation: '插画师' }),
      weibo: {
        nickname: longWeibo,
        avatarUrl: 'https://tvax1.sinaimg.cn/a.jpg',
        userId: '1234567890',
      },
    };
    const wbService = makeService([makePresetWbRow(ROLE_WB_1, wbBody)]).service;
    expect(await wbService.getSearchNames(USER_ID, ROLE_WB_1)).toEqual(['程澈', longWeibo]);
    // 对外展示名仍受 32 字兼容保护
    expect(await wbService.getDisplayName(USER_ID, ROLE_WB_1)).toBe('程澈');

    // 旧卡启用微博
    const legacyEnabled = makeService([
      makeLegacyRow(ROLE_LEGACY_1, AVATAR_PRESET_2, {
        display_name: '苏木',
        weibo_profile_json: JSON.stringify({ enabled: true, nickname: '苏木官微' }),
      }),
    ]).service;
    expect(await legacyEnabled.getSearchNames(USER_ID, ROLE_LEGACY_1)).toEqual([
      '苏木',
      '苏木官微',
    ]);

    // 旧卡关闭微博：不返回已关闭的旧昵称
    const legacyDisabled = makeService([
      makeLegacyRow(ROLE_LEGACY_1, AVATAR_PRESET_2, {
        display_name: '苏木',
        weibo_profile_json: JSON.stringify({ enabled: false, nickname: '已停用微博名' }),
      }),
    ]).service;
    expect(await legacyDisabled.getSearchNames(USER_ID, ROLE_LEGACY_1)).toEqual(['苏木']);
  });
});
