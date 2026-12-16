/**
 * Muse #198 存量修正与展示加固（M1–M3、M6–M8）真实 PostgreSQL 集成测试：
 * - PATCH /api/v1/admin/characters/:characterId/profile 鉴权与 scope 隔离（401/403/200）；
 * - 新旧卡开启、改昵称、回填 UID、关闭（含附带 avatarUrl 关闭）、无变化幂等、旧卡快照与恢复；
 * - 草稿与发布版分离不泄漏、修正后普通发布不卡死、stabilityPassed 继承、回滚同步 avatar_media_id；
 * - 32 / 33 / 80 字微博昵称在 /plaza/official、/characters、/search/characters、/characters/:id 与 getForRuntime 全链路 0 报错。
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AdminCharacter,
  AdminCharacterWrite,
  AdminLegacyCharacterDetail,
  AuthResponse,
  CharacterCard,
  CharacterProfile,
  CharacterSummary,
  PlazaOfficialEndpoints,
  SearchEndpoints,
} from '@weiban/contracts';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/main.js';
import {
  CharacterCheckWorker,
  CharacterService,
  CHARACTER_EVALUATOR,
} from '../src/modules/characters/testing.js';
import { AdminApiKeyService, IdentityCommands } from '../src/modules/identity/index.js';
import { ContactsCommands, ContactsTestQueries } from '../src/modules/contacts/testing.js';
import { LinkPreviewService } from '../src/modules/media/index.js';
import {
  DATABASE,
  JOB_QUEUE,
  SCOPE_CHARACTERS_CORRECT,
  SCOPE_MUSE_WEIBO_PUBLISH,
  SCOPE_ROLE_REQUESTS_COMPLETE,
  TestClock,
  type Database,
  type JobQueue,
} from '../src/platform/index.js';
import { NestPinoLogger } from '../src/platform/logging/nest-logger.js';
import { describeDb, resetTestDatabase } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';

const device = {
  platform: 'web',
  name: 'profile-correction-test',
  appVersion: '1',
  timeZone: 'Asia/Shanghai',
};
const CHECKS_LEGACY =
  '{"revision":1,"requiredFieldsComplete":false,"personaStabilityPassed":false,"hardBoundaryCasesPassed":false,"hasFallbackGreeting":true,"checked":false}';

const sampleCard = CharacterCard.parse(
  (
    JSON.parse(
      readFileSync(
        new URL('../../../docs/ai/samples/S-01-cheng-che.md', import.meta.url),
        'utf8',
      ).match(/```json\s*([\s\S]*?)```/)![1]!,
    ) as { card: unknown }
  ).card,
);

function makeWrite(
  name: string,
  weibo?: { nickname: string; avatarUrl: string; userId?: string },
): AdminCharacterWrite {
  const card = structuredClone(sampleCard);
  card.data.modes = { adminAllowlist: [] };
  card.data.admin = { creationMethod: 'manual' };
  delete card.data.social.voiceId;
  delete card.data.social.stickerPacks;
  if (weibo) card.data.profileExtra.weibo = weibo;
  else delete card.data.profileExtra.weibo;
  return AdminCharacterWrite.parse({
    name,
    aliases: [],
    works: ['测试作品'],
    tagline: '角色简介标签',
    intro: '原创成年角色测试简介',
    tags: [],
    categoryId: 'original',
    avatar: {
      imageMediaId: null,
      display: { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null },
    },
    birthday: '1995-05-01',
    fanName: null,
    classification: {
      basis: 'original',
      realPersonKind: null,
      ageSetting: 'adult',
      childAppearance: false,
    },
    fallbackGreetings: ['你好，很高兴认识你'],
    card,
  });
}

describeDb('Muse #198 存量修正与展示加固（真实 PostgreSQL）', () => {
  let app: INestApplication;
  let url: string;
  let db: Database;
  let characters: CharacterService;
  let checkWorker: CharacterCheckWorker;
  let commands: IdentityCommands;
  let keys: AdminApiKeyService;
  let adminId: string;
  let adminToken: string;
  let userToken: string;
  let correctKey: string;
  let weiboKey: string;
  let completeKey: string;
  let ip = 0;
  const clock = new TestClock('2026-12-16T02:00:00.000Z');
  const { logger } = captureLogger();

  async function createAccount(role: 'admin' | 'user') {
    const username = `pcorr_${randomBytes(5).toString('hex')}`;
    const password = randomBytes(24).toString('base64url');
    const id = await commands.createAdmin(username, password);
    if (role === 'user') await commands.setRole(username, 'user');
    const res = await request(url)
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', `10.12.1.${++ip}`)
      .send({ username, password, kind: role === 'admin' ? 'admin' : 'app', device })
      .expect(200);
    return { id, token: AuthResponse.parse(res.body).session.token };
  }

  async function publishWbcard(
    name: string,
    weibo?: { nickname: string; avatarUrl: string; userId?: string },
  ) {
    const created = await characters.create(adminId, makeWrite(name, weibo));
    await checkWorker.runChecks({ characterId: created.characterId, adminId, revision: 1 });
    return characters.publish(adminId, created.characterId);
  }

  async function insertLegacy(
    displayName: string,
    extra: Record<string, unknown> = {},
  ): Promise<string> {
    const id = randomUUID();
    const legacyCard = {
      id,
      display_name: displayName,
      core_persona: '原创成年人物测试人设',
      signature: '旧卡测试签名',
      opening_messages_json: JSON.stringify(['你好，我是测试旧卡']),
      ...extra,
    };
    await db.query(
      `INSERT INTO characters.characters
        (id, kind, status, name, search_text, category_id, basis, age_setting, child_appearance,
         child_features_detected, checks, legacy_card, created_at, updated_at)
       VALUES ($1, 'preset', 'published', $2, $2, 'original', 'original', 'adult', false, false,
         $3::jsonb, $4::jsonb, $5, $5)`,
      [id, displayName.slice(0, 32), CHECKS_LEGACY, JSON.stringify(legacyCard), clock.now()],
    );
    return id;
  }

  async function stubAvatarFetch(color = '#2c6e91') {
    const png = await sharp({
      create: { width: 48, height: 48, channels: 3, background: color },
    })
      .png()
      .toBuffer();
    return vi
      .spyOn(app.get(LinkPreviewService), 'safeFetch')
      .mockImplementation(async (source) => ({
        status: 200,
        finalUrl: new URL(source),
        contentType: 'image/png',
        body: png,
      }));
  }

  async function avatarObjectCount(): Promise<number> {
    const res = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM media.objects WHERE purpose = 'character_avatar'",
    );
    return res.rows[0]?.n ?? 0;
  }

  function patchProfile(id: string, body: object, bearer?: string) {
    const req = request(url).patch(`/api/v1/admin/characters/${id}/profile`);
    if (bearer) req.set('Authorization', `Bearer ${bearer}`);
    return req.send(body);
  }

  beforeAll(async () => {
    await resetTestDatabase();
    const config = testConfig({ APP_ROLE: 'web', HTTP_TRUST_PROXY: 'true' });
    const module = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config,
          clock,
          logger,
          kekRing: testKekRing().ring,
          background: false,
        }),
      ],
    })
      .overrideProvider(CHARACTER_EVALUATOR)
      .useValue({
        evaluate: async () => ({
          childFeaturesDetected: false,
          personaStabilityPassed: true,
          hardBoundaryCasesPassed: true,
        }),
      })
      .compile();
    app = module.createNestApplication({ logger: new NestPinoLogger(logger) });
    configureHttpApp(app, config);
    await app.init();
    await app.get<JobQueue>(JOB_QUEUE).start();
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    db = app.get(DATABASE);
    characters = app.get(CharacterService);
    checkWorker = app.get(CharacterCheckWorker);
    commands = app.get(IdentityCommands);
    keys = app.get(AdminApiKeyService);

    const admin = await createAccount('admin');
    adminId = admin.id;
    adminToken = admin.token;
    const viewer = await createAccount('user');
    userToken = viewer.token;

    correctKey = (await keys.create('correct-test', SCOPE_CHARACTERS_CORRECT, adminId)).key;
    weiboKey = (await keys.create('weibo-test', SCOPE_MUSE_WEIBO_PUBLISH, adminId)).key;
    completeKey = (await keys.create('complete-test', SCOPE_ROLE_REQUESTS_COMPLETE, adminId)).key;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
  });

  it('全局聊天搜索按本人的备注、已发布卡名与生效微博昵称分别命中，别人搜不到此会话', async () => {
    const viewer = await createAccount('user');
    const role = await publishWbcard('夏日原名', {
      nickname: '海边工作室',
      userId: '1111234567',
      avatarUrl: 'https://tvax1.sinaimg.cn/sample.jpg',
    });
    const characterId = role.characterId;
    const contacts = app.get(ContactsCommands);
    await contacts.add(viewer.id, { characterId });
    const pending = await new ContactsTestQueries(db).row(viewer.id, characterId);
    clock.advance(Math.max(0, pending!.accept_after.getTime() - clock.nowMs()));
    await contacts.accept({ userId: viewer.id, characterId, requestId: pending!.request_id });
    await contacts.update(viewer.id, characterId, { remark: '我的晴天' });
    const search = async (token: string, q: string) =>
      (
        await request(url)
          .get('/api/v1/search')
          .query({ q })
          .set('Authorization', `Bearer ${token}`)
          .expect(200)
      ).body.characterIds;
    for (const name of ['我的晴天', '夏日原名', '海边工作室']) {
      expect(await search(viewer.token, name)).toEqual([characterId]);
      expect(await search(userToken, name)).toEqual([]);
    }
  });

  it('PATCH /admin/characters/:id/profile 严格按鉴权与 characters:correct scope 放行', async () => {
    const role = await publishWbcard('鉴权测试卡');
    await patchProfile(role.characterId, { name: '无凭证' }).expect(401);
    await patchProfile(role.characterId, { name: '普通用户' }, userToken).expect(403);
    await patchProfile(role.characterId, { name: '错scope1' }, completeKey).expect(403);
    await patchProfile(role.characterId, { name: '错scope2' }, weiboKey).expect(403);
    await patchProfile(role.characterId, { name: '   ' }, correctKey).expect(400);

    const okByKey = await patchProfile(
      role.characterId,
      { name: '  凭证改名  ' },
      correctKey,
    ).expect(200);
    expect(AdminCharacter.parse(okByKey.body).name).toBe('凭证改名');

    const okByAdmin = await patchProfile(role.characterId, { name: '会话改名' }, adminToken).expect(
      200,
    );
    expect(AdminCharacter.parse(okByAdmin.body).name).toBe('会话改名');
  });

  it('新卡：开启/回填/幂等/草稿隔离/普通发布不卡死/回滚同步头像列/关闭清空（M1+M2+M4+M6+M7）', async () => {
    const fetching = await stubAvatarFetch('#225588');
    const role = await publishWbcard('新卡原名');
    const id = role.characterId;

    // 1. 开启微博并抓取头像
    const enabled = await patchProfile(
      id,
      {
        weibo: {
          enabled: true,
          nickname: '新卡微博昵称',
          avatarUrl: 'https://tvax1.sinaimg.cn/newcard-1.png',
          userId: '1000012345',
        },
        note: '首次绑定微博',
      },
      correctKey,
    ).expect(200);
    const afterEnable = AdminCharacter.parse(enabled.body);
    expect(afterEnable.weibo).toMatchObject({
      enabled: true,
      nickname: '新卡微博昵称',
      userId: '1000012345',
    });
    expect(afterEnable.revision).toBe(2);
    expect(afterEnable.personaVersion).toBe(2);
    const firstAvatarId = afterEnable.avatar.image?.mediaId ?? null;
    expect(firstAvatarId).not.toBeNull();
    expect(fetching).toHaveBeenCalledTimes(1);

    // 2. 相同修正重复提交：幂等不抓图、不升 revision/personaVersion、不加版本行
    const mediaBeforeRepeat = await avatarObjectCount();
    const repeated = await patchProfile(
      id,
      {
        weibo: {
          enabled: true,
          nickname: '新卡微博昵称',
          avatarUrl: 'https://tvax1.sinaimg.cn/newcard-1.png',
          userId: '1000012345',
        },
      },
      correctKey,
    ).expect(200);
    expect(AdminCharacter.parse(repeated.body).revision).toBe(2);
    expect(AdminCharacter.parse(repeated.body).personaVersion).toBe(2);
    expect(fetching).toHaveBeenCalledTimes(1);
    expect(await avatarObjectCount()).toBe(mediaBeforeRepeat);

    // 3. 修正后立即走普通发布不卡死（checks.revision 已同步推进），下架再修正后再上架同样不卡死
    const vEnabled = afterEnable.personaVersion;
    await request(url)
      .post(`/api/v1/admin/characters/${id}/publish`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    await request(url)
      .post(`/api/v1/admin/characters/${id}/unpublish`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    await patchProfile(
      id,
      { weibo: { enabled: true, nickname: '下架期修正微博昵称', userId: '1000012345' } },
      correctKey,
    ).expect(200);
    const republished = await request(url)
      .post(`/api/v1/admin/characters/${id}/publish`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(AdminCharacter.parse(republished.body).status).toBe('published');

    // 4. 制造一份未检查的独立草稿（改名 + 未发布搜索词 + 未通过检查），再调 correctProfile
    const draftCard = structuredClone(sampleCard);
    draftCard.data.profileExtra.searchKeywords = ['未发布草稿暗词'];
    draftCard.data.profileExtra.weibo = {
      nickname: '新卡微博昵称',
      avatarUrl: 'https://tvax1.sinaimg.cn/newcard-1.png',
      userId: '1000012345',
    };
    await request(url)
      .patch(`/api/v1/admin/characters/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: '未发布草稿名', intro: '草稿改过简介', card: draftCard })
      .expect(200);

    const correctedWithDraft = await patchProfile(
      id,
      {
        weibo: {
          enabled: true,
          nickname: '更新后微博昵称',
          avatarUrl: 'https://tvax1.sinaimg.cn/newcard-2.png',
          userId: '1000012345',
        },
        note: '含草稿时改昵称换图',
      },
      correctKey,
    ).expect(200);
    const vCorrected = AdminCharacter.parse(correctedWithDraft.body).personaVersion;
    const secondAvatarId = AdminCharacter.parse(correctedWithDraft.body).avatar.image?.mediaId;
    expect(secondAvatarId).not.toBeNull();
    expect(secondAvatarId).not.toBe(firstAvatarId);

    // 公开列 characters.name / search_text 必须以已发布版为准，不泄漏未发布草稿名/暗词
    const rowAfter = await db.query<{
      name: string;
      search_text: string;
      published_revision: number;
      revision: number;
      avatar_media_id: string | null;
    }>(
      'SELECT name, search_text, published_revision, revision, avatar_media_id FROM characters.characters WHERE id=$1',
      [id],
    );
    expect(rowAfter.rows[0]?.name).toBe('新卡原名');
    expect(rowAfter.rows[0]?.search_text).toContain('更新后微博昵称');
    expect(rowAfter.rows[0]?.search_text).not.toContain('未发布草稿名');
    expect(rowAfter.rows[0]?.search_text).not.toContain('未发布草稿暗词');
    expect(rowAfter.rows[0]?.published_revision).toBeLessThan(rowAfter.rows[0]!.revision);
    expect(rowAfter.rows[0]?.avatar_media_id).toBe(secondAvatarId);

    // 新写入的 persona_versions 必须继承上一已发布版 stability_passed = true，并可回滚且同步 avatar_media_id
    const pvRow = await db.query<{ stability_passed: boolean }>(
      'SELECT stability_passed FROM characters.persona_versions WHERE character_id=$1 AND version=$2',
      [id, vCorrected],
    );
    expect(pvRow.rows[0]?.stability_passed).toBe(true);

    // 回滚到 vCorrected（应成功），再回滚到 vEnabled（firstAvatarId），验证 avatar_media_id 同步！
    await request(url)
      .post(`/api/v1/admin/characters/${id}/persona-versions/${vCorrected}/rollback`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(201);
    await request(url)
      .post(`/api/v1/admin/characters/${id}/persona-versions/${vEnabled}/rollback`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(201);
    const afterRollback = await db.query<{ avatar_media_id: string | null; search_text: string }>(
      'SELECT avatar_media_id, search_text FROM characters.characters WHERE id=$1',
      [id],
    );
    expect(afterRollback.rows[0]?.avatar_media_id).toBe(firstAvatarId);
    expect(afterRollback.rows[0]?.search_text).toContain('新卡微博昵称');

    // 5. 关闭新卡微博（附带 avatarUrl 也不抓取、不覆写头像；公开绑定与用户态均清空）
    const fetchesBeforeDisable = fetching.mock.calls.length;
    const disabled = await patchProfile(
      id,
      {
        weibo: {
          enabled: false,
          nickname: '',
          avatarUrl: 'https://tvax1.sinaimg.cn/should-not-download.png',
        },
      },
      correctKey,
    ).expect(200);
    expect(fetching.mock.calls.length).toBe(fetchesBeforeDisable);
    expect(AdminCharacter.parse(disabled.body).weibo).toBeUndefined();
    expect(AdminCharacter.parse(disabled.body).avatar.image?.mediaId).toBe(firstAvatarId);

    const bindings = await request(url)
      .get('/api/v1/admin/ecology/muse-weibo/bindings')
      .set('Authorization', `Bearer ${weiboKey}`)
      .expect(200);
    expect(
      (bindings.body.items as Array<{ characterId: string }>).some((i) => i.characterId === id),
    ).toBe(false);

    const publicAfterDisable = await request(url)
      .get(`/api/v1/characters/${id}`)
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    expect(CharacterProfile.parse(publicAfterDisable.body).name).toBe('新卡原名');

    // 6. 仅草稿有微博、已发布版无微博 -> 开启微博不给 avatarUrl 必须 422 且零孤儿媒体
    const draftWithOnlyDraftWeibo = structuredClone(sampleCard);
    draftWithOnlyDraftWeibo.data.profileExtra.weibo = {
      nickname: '仅草稿微博',
      avatarUrl: 'https://tvax1.sinaimg.cn/only-draft.png',
      userId: '2000012345',
    };
    await request(url)
      .patch(`/api/v1/admin/characters/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ card: draftWithOnlyDraftWeibo })
      .expect(200);
    const mediaBefore422 = await avatarObjectCount();
    await patchProfile(
      id,
      { weibo: { enabled: true, nickname: '试图假成功', userId: '2000012345' } },
      correctKey,
    ).expect(422);
    expect(await avatarObjectCount()).toBe(mediaBefore422);

    fetching.mockRestore();
  });

  it('旧卡：快照可恢复、search_text 不膨胀、关闭不覆写头像且清理脏 weibo_nickname（M1+M6+M7）', async () => {
    const fetching = await stubAvatarFetch('#553377');
    const id = await insertLegacy('旧卡本名', {
      weibo_nickname: '旧卡初昵称',
      weibo_profile_json: JSON.stringify({ enabled: true, nickname: '旧卡初昵称' }),
    });

    // 先上传一次头像并回填 UID
    const r1 = await patchProfile(
      id,
      {
        avatarUrl: 'https://example.com/legacy-avatar.png',
        weibo: { enabled: true, nickname: '旧卡微博二号', userId: '3000012345' },
        note: '回填 UID 并设头像',
      },
      correctKey,
    ).expect(200);
    const initialAvatarId = AdminCharacter.parse(r1.body).avatar.image?.mediaId;
    expect(initialAvatarId).not.toBeNull();
    expect(AdminCharacter.parse(r1.body).revision).toBe(2);

    // 连续改两次微博昵称：验证 search_text 从生效字段重建、不拼接旧词
    await patchProfile(
      id,
      { weibo: { enabled: true, nickname: '旧卡微博三号', userId: '3000012345' } },
      correctKey,
    ).expect(200);
    const afterThird = await db.query<{ search_text: string }>(
      'SELECT search_text FROM characters.characters WHERE id=$1',
      [id],
    );
    expect(afterThird.rows[0]?.search_text).toContain('旧卡微博三号');
    expect(afterThird.rows[0]?.search_text).not.toContain('旧卡微博二号');
    expect(afterThird.rows[0]?.search_text).not.toContain('旧卡初昵称');

    // 站内搜索能搜到旧卡生效微博昵称（M7）
    const found = await request(url)
      .get('/api/v1/search/characters')
      .query({ q: '旧卡微博三号' })
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    expect(
      SearchEndpoints.results.response
        .parse(found.body)
        .items.some((item) => item.characterId === id),
    ).toBe(true);

    // 重复相同修正幂等跳过
    const revBeforeNoop = (
      await db.query<{ revision: number }>(
        'SELECT revision FROM characters.characters WHERE id=$1',
        [id],
      )
    ).rows[0]!.revision;
    await patchProfile(
      id,
      { weibo: { enabled: true, nickname: '旧卡微博三号', userId: '3000012345' } },
      correctKey,
    ).expect(200);
    const revAfterNoop = (
      await db.query<{ revision: number }>(
        'SELECT revision FROM characters.characters WHERE id=$1',
        [id],
      )
    ).rows[0]!.revision;
    expect(revAfterNoop).toBe(revBeforeNoop);

    // 关闭旧卡微博（附带 avatarUrl 也不下载、不覆写头像；清空 raw.weibo_nickname）
    const fetchCountBeforeDisable = fetching.mock.calls.length;
    const disabled = await patchProfile(
      id,
      {
        weibo: {
          enabled: false,
          nickname: '',
          avatarUrl: 'https://tvax1.sinaimg.cn/should-not-download.png',
        },
      },
      correctKey,
    ).expect(200);
    expect(fetching.mock.calls.length).toBe(fetchCountBeforeDisable);
    expect(AdminCharacter.parse(disabled.body).avatar.image?.mediaId).toBe(initialAvatarId);
    expect(AdminCharacter.parse(disabled.body).weibo?.enabled).toBe(false);
    const legacyRawRow = await db.query<{ legacy_card: Record<string, unknown> }>(
      'SELECT legacy_card FROM characters.characters WHERE id=$1',
      [id],
    );
    expect('weibo_nickname' in legacyRawRow.rows[0]!.legacy_card).toBe(false);

    // 通过旧卡详情验证快照留存，并可恢复到修正前 revision 1
    const legacyDetailRes = await request(url)
      .get(`/api/v1/admin/characters/${id}/legacy`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const legacyDetail = AdminLegacyCharacterDetail.parse(legacyDetailRes.body);
    expect(legacyDetail.history.some((h) => h.revision === 1)).toBe(true);
    const restored = await request(url)
      .post(`/api/v1/admin/characters/${id}/legacy/restore`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        revision: 1,
        expectedRevision: legacyDetail.revision,
        confirm: true,
        note: '还原到修正前快照',
      })
      .expect(200);
    expect(AdminLegacyCharacterDetail.parse(restored.body).fields.weibo?.nickname).toBe(
      '旧卡初昵称',
    );

    fetching.mockRestore();
  });

  it('32/33/80 字微博昵称在全部公开端点 0 个 500、0 个 ZodError，且 getForRuntime 保持干净本名且不写 persona_update_seen（M3+M8）', async () => {
    const nick32 = `三二${'甲'.repeat(30)}`;
    const nick33 = `三三${'乙'.repeat(31)}`;
    const nick80 = `八零超长微博昵称检索前缀${'丙'.repeat(68)}`;
    expect(nick32).toHaveLength(32);
    expect(nick33).toHaveLength(33);
    expect(nick80).toHaveLength(80);

    const wb32 = await publishWbcard('新卡三二', {
      nickname: nick32,
      avatarUrl: 'https://tvax1.sinaimg.cn/32.png',
      userId: '5000000032',
    });
    const wb33 = await publishWbcard('新卡三三', {
      nickname: nick33,
      avatarUrl: 'https://tvax1.sinaimg.cn/33.png',
      userId: '5000000033',
    });
    const wb80 = await publishWbcard('新卡八零', {
      nickname: nick80,
      avatarUrl: 'https://tvax1.sinaimg.cn/80.png',
      userId: '5000000080',
    });
    const legacy80Id = await insertLegacy('旧卡八零', {
      weibo_profile_json: JSON.stringify({
        enabled: true,
        nickname: `旧卡超长昵称前缀${'丁'.repeat(72)}`,
        userId: '6000000080',
      }),
    });

    // 1. GET /api/v1/plaza/official 整页 200 且通过契约解析
    const officialRes = await request(url)
      .get('/api/v1/plaza/official')
      .query({ limit: 50 })
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    const officialPage = PlazaOfficialEndpoints.list.response.parse(officialRes.body);
    const byOfficialId = new Map(
      officialPage.items.map((item) => [item.character.characterId, item.character.name]),
    );
    expect(byOfficialId.get(wb32.characterId)).toBe(nick32);
    expect(byOfficialId.get(wb33.characterId)).toBe('新卡三三');
    expect(byOfficialId.get(wb80.characterId)).toBe('新卡八零');
    expect(byOfficialId.get(legacy80Id)).toBe('旧卡八零');

    // 2. GET /api/v1/characters 整页 200 且通过 CharacterSummary 校验
    const listRes = await request(url)
      .get('/api/v1/characters')
      .query({ limit: 50 })
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    for (const item of listRes.body.items as unknown[]) {
      expect(() => CharacterSummary.parse(item)).not.toThrow();
    }

    // 3. GET /api/v1/search/characters 按 80 字微博昵称前缀可命中且 200 通过契约解析
    const searchWb = await request(url)
      .get('/api/v1/search/characters')
      .query({ q: '八零超长微博昵称检索前缀' })
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    const parsedSearchWb = SearchEndpoints.results.response.parse(searchWb.body);
    expect(parsedSearchWb.items.some((i) => i.characterId === wb80.characterId)).toBe(true);

    const searchLegacy = await request(url)
      .get('/api/v1/search/characters')
      .query({ q: '旧卡超长昵称前缀' })
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    const parsedSearchLegacy = SearchEndpoints.results.response.parse(searchLegacy.body);
    expect(parsedSearchLegacy.items.some((i) => i.characterId === legacy80Id)).toBe(true);

    // 4. GET /api/v1/characters/:id 全部 200 通过 CharacterProfile 解析
    for (const [charId, expectedName] of [
      [wb32.characterId, nick32],
      [wb33.characterId, '新卡三三'],
      [wb80.characterId, '新卡八零'],
      [legacy80Id, '旧卡八零'],
    ] as const) {
      const detail = await request(url)
        .get(`/api/v1/characters/${charId}`)
        .set('Authorization', `Bearer ${userToken}`)
        .expect(200);
      expect(CharacterProfile.parse(detail.body).name).toBe(expectedName);
    }

    // 5. 公开微博投稿绑定保留完整 80 字昵称
    const bindings = await request(url)
      .get('/api/v1/admin/ecology/muse-weibo/bindings')
      .set('Authorization', `Bearer ${weiboKey}`)
      .expect(200);
    const wb80Binding = (
      bindings.body.items as Array<{ characterId: string; authorNickname: string }>
    ).find((i) => i.characterId === wb80.characterId);
    expect(wb80Binding?.authorNickname).toBe(nick80);

    // 6. getForRuntime 始终使用干净本名且不写 characters.persona_update_seen（M8）
    const freshUser = await createAccount('user');
    const rtWb = await characters.getForRuntime(freshUser.id, wb32.characterId);
    expect(rtWb?.profile.name).toBe('新卡三二');
    const rtLegacy = await characters.getForRuntime(freshUser.id, legacy80Id);
    expect(rtLegacy?.profile.name).toBe('旧卡八零');
    const seenRows = await db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM characters.persona_update_seen WHERE user_id=$1',
      [freshUser.id],
    );
    expect(seenRows.rows[0]?.n).toBe(0);
  });
});
