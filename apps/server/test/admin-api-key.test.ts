/**
 * 管理员 API key：结案接口用 key 鉴权（迁移 0172）。
 * 真实 HTTP + 真实 PostgreSQL：合法 key 调通 complete；作废 / 过期 / 随机串 401；
 * 结案 key 可读取精简制作队列，其它管理员接口保持 403；普通用户和管理员会话也覆盖回归。
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuthResponse, CharacterCard, type FulfillRoleRequest } from '@weiban/contracts';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/main.js';
import { PriceService } from '../src/modules/billing/index.js';
import { AdminApiKeyService, IdentityCommands } from '../src/modules/identity/index.js';
import { LinkPreviewService } from '../src/modules/media/index.js';
import {
  DATABASE,
  JOB_QUEUE,
  SCOPE_CHARACTERS_CORRECT,
  SCOPE_MUSE_WEIBO_PUBLISH,
  SCOPE_ROLE_REQUESTS_COMPLETE,
  SCOPE_ROLE_REQUESTS_FULFILL,
  TestClock,
  type Database,
  type JobQueue,
} from '../src/platform/index.js';
import { NestPinoLogger } from '../src/platform/logging/nest-logger.js';
import { describeDb, resetTestDatabase } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';

const device = { platform: 'web', name: 'apikey-test', appVersion: '1', timeZone: 'Asia/Shanghai' };
const secret = () => randomBytes(24).toString('base64url');
const CHECKS =
  '{"revision":1,"requiredFieldsComplete":false,"personaStabilityPassed":false,"hardBoundaryCasesPassed":false,"hasFallbackGreeting":false,"checked":false}';

function newCharacter(): NonNullable<FulfillRoleRequest['character']> {
  const sample = readFileSync(
    new URL('../../../docs/ai/samples/S-01-cheng-che.md', import.meta.url),
    'utf8',
  ).match(/```json\s*([\s\S]*?)```/)![1]!;
  const card = CharacterCard.parse(JSON.parse(sample).card);
  card.data.modes = { adminAllowlist: [] };
  card.data.admin = { creationMethod: 'manual' };
  delete card.data.social.voiceId;
  delete card.data.social.stickerPacks;
  return {
    name: '自动制作角色',
    classification: {
      basis: 'original',
      realPersonKind: null,
      ageSetting: 'adult',
      childAppearance: false,
    },
    works: ['自动制作出处'],
    categoryId: 'original',
    tagline: '原创角色',
    intro: '原创角色测试简介',
    aliases: [],
    tags: [],
    birthday: null,
    fanName: null,
    fallbackGreetings: ['你好，今天想聊些什么？'],
    card,
  };
}

describeDb('管理员 API key：结案接口鉴权', () => {
  let app: INestApplication;
  let url: string;
  let db: Database;
  let commands: IdentityCommands;
  let keys: AdminApiKeyService;
  let operator: { id: string; username: string; password: string };
  let applicant: { id: string; username: string; password: string };
  let userToken: string;
  let adminToken: string;
  let keyId: string;
  let apiKey: string;
  let makerKey: string;
  let priceKey: string;
  let priceVersionId: string;
  const priceModelKey = 'deepseek/deepseek-flash';
  let characterId: string;
  let requestId: string;
  let secondRequestId: string;
  let inProgressRequestId: string;
  let ip = 0;
  const clock = new TestClock('2026-11-10T01:00:00.000Z');
  const { logger } = captureLogger();
  const secrets = new Set<string>();

  const auth = (username: string, password: string, kind: 'admin' | 'app' = 'app') =>
    request(url)
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', `10.9.1.${++ip}`)
      .send({ username, password, kind, device });

  async function account(role: 'admin' | 'user' = 'user') {
    const username = `apikey_${randomBytes(5).toString('hex')}`;
    const password = secret();
    secrets.add(password);
    const id = await commands.createAdmin(username, password);
    if (role === 'user') await commands.setRole(username, 'user');
    return { id, username, password };
  }

  function complete(id: string, bearer: string | null, character: string) {
    const req = request(url).post(`/api/v1/admin/role-requests/${id}/complete`);
    if (bearer) req.set('Authorization', `Bearer ${bearer}`);
    return req.send({ characterId: character, message: '已做好' });
  }

  function workQueue(bearer?: string) {
    const req = request(url).get('/api/v1/admin/role-requests/work-queue');
    return bearer ? req.set('Authorization', `Bearer ${bearer}`) : req;
  }

  function activePriceTable(bearer?: string) {
    const req = request(url).get('/api/v1/admin/billing/prices');
    return bearer ? req.set('Authorization', `Bearer ${bearer}`) : req;
  }

  function fulfill(id: string, body: object = { expectedRevision: 1 }, bearer = makerKey) {
    return request(url)
      .post(`/api/v1/admin/role-requests/${id}/fulfill`)
      .set('Authorization', `Bearer ${bearer}`)
      .send(body);
  }

  /** 头像抓取走安全出站；测试里把抓取替换成本地生成的 PNG，不连外网。 */
  async function stubAvatarFetch() {
    const image = await sharp({
      create: { width: 64, height: 64, channels: 3, background: '#235177' },
    })
      .png()
      .toBuffer();
    return vi
      .spyOn(app.get(LinkPreviewService), 'safeFetch')
      .mockImplementation(async (source) => ({
        status: 200,
        finalUrl: new URL(source),
        contentType: 'image/png',
        body: image,
      }));
  }

  async function requestToFulfill() {
    const id = randomUUID();
    await db.query(
      `INSERT INTO plaza.role_requests
        (id, user_id, client_request_id, role_name, category_id, status, basis, source_work, reference_text, created_at, updated_at)
       VALUES ($1, $2, $3, '自动制作角色', 'original', 'pending', 'original', '自动制作出处', 'https://example.com/user-only', $4, $4)`,
      [id, applicant.id, randomUUID(), clock.now()],
    );
    return id;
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
    }).compile();
    app = module.createNestApplication({ logger: new NestPinoLogger(logger) });
    configureHttpApp(app, config);
    await app.init();
    // 保持真实队列启动，制作申请不再依赖评测任务。
    await app.get<JobQueue>(JOB_QUEUE).start();
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    db = app.get(DATABASE);
    commands = app.get(IdentityCommands);
    keys = app.get(AdminApiKeyService);

    operator = await account('admin');
    applicant = await account('user');
    adminToken = AuthResponse.parse(
      (await auth(operator.username, operator.password, 'admin').expect(200)).body,
    ).session.token;
    userToken = AuthResponse.parse(
      (await auth(applicant.username, applicant.password).expect(200)).body,
    ).session.token;
    secrets.add(adminToken);
    secrets.add(userToken);

    // 一把合法 key（scope role-requests:complete），创建者为 operator。
    const created = await keys.create(
      'muse-closing-test',
      SCOPE_ROLE_REQUESTS_COMPLETE,
      operator.id,
    );
    keyId = created.id;
    apiKey = created.key;
    secrets.add(apiKey);
    makerKey = (await keys.create('maker-test', SCOPE_ROLE_REQUESTS_FULFILL, operator.id)).key;
    secrets.add(makerKey);
    // 生产启动钩子登记价目表只读凭证；重复调用只保留一行，展示为 prices:read。
    expect(await keys.ensurePriceReadKey()).toBe('created');
    expect(await keys.ensurePriceReadKey()).toBe('exists');
    const bootstrapped = await db.query(
      "SELECT scope FROM identity.admin_api_keys WHERE key_hash=decode('0f020e3f08ca816a9b5731a9cd6a520d0fc5ac9eb1b96c6e6ff15999443b28d5','hex')",
    );
    expect(bootstrapped.rowCount).toBe(1);
    expect(bootstrapped.rows[0]?.scope).toBe(SCOPE_MUSE_WEIBO_PUBLISH);
    expect((await keys.list()).find((row) => row.keyPrefix === 'wbak_F1d')?.scope).toBe(
      'prices:read',
    );
    priceKey = (await keys.create('muse-price-read', SCOPE_MUSE_WEIBO_PUBLISH, operator.id)).key;
    secrets.add(priceKey);
    const prices = app.get(PriceService);
    const draft = await prices.createDraft(operator.id, {
      versionLabel: 'price-test',
      note: null,
      items: [
        {
          modelKey: priceModelKey,
          unit: 'input_tokens_per_million',
          priceMicros: 2_000_000,
          costMicros: 1_200_000,
          band: null,
        },
      ],
    });
    priceVersionId = draft.priceVersionId;
    await prices.activate(operator.id, priceVersionId, null);

    // 一个已上架的旧卡预设角色 + 各状态的申请。
    characterId = randomUUID();
    await db.query(
      `INSERT INTO characters.characters
        (id, kind, status, name, search_text, basis, age_setting, child_appearance,
         child_features_detected, checks, legacy_card, created_at, updated_at)
       VALUES ($1,'preset','published','Key 测试角色','key 测试角色','fictional','adult',false,false,
         $2::jsonb, '{"display_name":"Key 测试角色"}'::jsonb, $3, $3)`,
      [characterId, CHECKS, clock.now()],
    );
    requestId = randomUUID();
    secondRequestId = randomUUID();
    inProgressRequestId = randomUUID();
    for (const [id, status] of [
      [requestId, 'pending'],
      [secondRequestId, 'pending'],
      [inProgressRequestId, 'in_progress'],
      [randomUUID(), 'cancelled'],
      [randomUUID(), 'rejected'],
      [randomUUID(), 'completed'],
    ]) {
      await db.query(
        `INSERT INTO plaza.role_requests
          (id, user_id, client_request_id, role_name, status, source_work, reference_text, note, admin_message, created_at, updated_at)
         VALUES ($1, $2, $3, 'Key 测试', $4, '测试出处', '测试资料', '测试备注', '内部留言', $5, $5)`,
        [id, applicant.id, randomUUID(), status, clock.now()],
      );
    }
  }, 120_000);
  afterAll(async () => {
    await app?.close();
  });

  it('合法 key 分页读取待处理与制作中的申请，只返回制作资料', async () => {
    const ids = [requestId, secondRequestId, inProgressRequestId].sort();
    const workItem = (requestId: string) => ({
      requestId,
      roleName: 'Key 测试',
      basis: null,
      categoryId: null,
      sourceWork: '测试出处',
      referenceText: '测试资料',
      referenceImages: [],
      note: '测试备注',
      status: requestId === inProgressRequestId ? 'in_progress' : 'pending',
    });
    const first = await workQueue(apiKey).query({ limit: 2 }).expect(200);
    expect(first.body).toEqual({ items: ids.slice(0, 2).map(workItem), nextCursor: ids[1] });
    const second = await workQueue(apiKey)
      .query({ limit: 2, cursor: first.body.nextCursor })
      .expect(200);
    expect(second.body).toEqual({ items: [workItem(ids[2]!)], nextCursor: null });
    const filtered = await workQueue(apiKey).query({ status: 'in_progress' }).expect(200);
    expect(filtered.body).toEqual({ items: [workItem(inProgressRequestId)], nextCursor: null });
    await workQueue(apiKey).query({ status: 'completed' }).expect(400);
    await workQueue(apiKey).query({ cursor: 'invalid' }).expect(400);
    await workQueue(apiKey).query({ limit: 51 }).expect(400);
  });

  it('制作队列要求管理员会话或匹配的 key，普通后台列表维持原权限', async () => {
    const other = await keys.create('publish-test', SCOPE_MUSE_WEIBO_PUBLISH, operator.id);
    const maker = await keys.create('fulfill-test', SCOPE_ROLE_REQUESTS_FULFILL, operator.id);
    secrets.add(other.key);
    secrets.add(maker.key);
    await workQueue().expect(401);
    await workQueue(userToken).expect(403);
    await workQueue(other.key).expect(403);
    await workQueue(maker.key).expect(200);
    await complete(secondRequestId, maker.key, characterId).expect(403);
    await workQueue(adminToken).expect(200);
    const adminList = (token: string) =>
      request(url).get('/api/v1/admin/role-requests').set('Authorization', `Bearer ${token}`);
    await adminList(apiKey).expect(403);
    await adminList(maker.key).expect(403);
    const admin = await adminList(adminToken).query({ status: 'pending' }).expect(200);
    expect(admin.body.items[0]).toMatchObject({
      userId: applicant.id,
      username: applicant.username,
    });
  });

  it('价目表只读 key 返回生效版本、状态及每模型售价与成本', async () => {
    const response = await activePriceTable(priceKey).expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toMatchObject({
      priceVersionId,
      versionLabel: 'price-test',
      status: 'active',
      items: [
        {
          modelKey: priceModelKey,
          unit: 'input_tokens_per_million',
          priceMicros: 2_000_000,
          costMicros: 1_200_000,
          points: 200,
          costPoints: 120,
          band: null,
        },
      ],
    });
    await activePriceTable(adminToken).expect(200);
    await activePriceTable().expect(401);
    await activePriceTable(userToken).expect(403);
    await activePriceTable(apiKey).expect(403);
    await request(url)
      .get('/api/v1/admin/billing/accounts')
      .set('Authorization', `Bearer ${priceKey}`)
      .expect(403);
  });

  it('合法 key 调 complete 通过（200），申请变 completed，last_used_at 被更新', async () => {
    await complete(requestId, apiKey, characterId).expect(200);
    const rows = await db.query(
      'SELECT status, character_id FROM plaza.role_requests WHERE id=$1',
      [requestId],
    );
    expect(rows.rows[0]).toMatchObject({ status: 'completed', character_id: characterId });
    const keyRows = await db.query('SELECT last_used_at FROM identity.admin_api_keys WHERE id=$1', [
      keyId,
    ]);
    expect(keyRows.rows[0]?.last_used_at).not.toBeNull();
  });

  it('已作废的 key 调 complete 返回 401', async () => {
    const created = await keys.create('revoke-test', SCOPE_ROLE_REQUESTS_COMPLETE, operator.id);
    secrets.add(created.key);
    expect(await keys.revoke(created.id)).toBe(true);
    await complete(secondRequestId, created.key, characterId).expect(401);
  });

  it('已过期的 key 调 complete 返回 401', async () => {
    const created = await keys.create('expired-test', SCOPE_ROLE_REQUESTS_COMPLETE, operator.id);
    secrets.add(created.key);
    // 过期时间设在测试时钟之前。
    await db.query('UPDATE identity.admin_api_keys SET expires_at=$2 WHERE id=$1', [
      created.id,
      new Date('2026-11-10T00:00:00.000Z'),
    ]);
    await complete(secondRequestId, created.key, characterId).expect(401);
  });

  it('随机串调 complete 返回 401', async () => {
    await complete(
      secondRequestId,
      `wbak_${randomBytes(24).toString('base64url')}`,
      characterId,
    ).expect(401);
  });

  it('合法 key 仍不能读取后台申请详情（scope fail-closed）', async () => {
    await request(url)
      .get(`/api/v1/admin/role-requests/${secondRequestId}`)
      .set('Authorization', `Bearer ${apiKey}`)
      .expect(403);
  });

  it('普通用户 token 调 complete 仍返回 403（回归）', async () => {
    await complete(secondRequestId, userToken, characterId).expect(403);
  });

  it('管理员会话调 complete 仍通过（回归）', async () => {
    await complete(secondRequestId, adminToken, characterId).expect(200);
    const rows = await db.query('SELECT status FROM plaza.role_requests WHERE id=$1', [
      secondRequestId,
    ]);
    expect(rows.rows[0]?.status).toBe('completed');
  });
  it('制作申请不调用 AI，名字用角色包干净名、类型分类作品用申请单，带头像直接结案', async () => {
    const id = await requestToFulfill();
    const character = newCharacter();
    character.name = '另一个名字';
    character.works = ['另一部作品'];
    character.categoryId = null;
    character.classification = {
      basis: 'fictional',
      realPersonKind: null,
      ageSetting: 'adult',
      childAppearance: false,
    };
    character.avatarUrl = 'https://example.com/avatar.png';
    const fetching = await stubAvatarFetch();
    const result = await fulfill(id, { character }).expect(200);
    fetching.mockRestore();
    expect(result.body).toMatchObject({
      requestId: id,
      status: 'completed',
      revision: 1,
      addedToContacts: true,
    });
    const rows = await db.query(
      `SELECT id, status, role_request_id, name, category_id, child_features_detected, checks,
              avatar_media_id
         FROM characters.characters WHERE id=$1`,
      [result.body.characterId],
    );
    expect(rows.rows[0]).toMatchObject({
      status: 'published',
      // 名字以角色包的干净名为准，不再用申请原文覆盖（2026-12-15）。
      name: '另一个名字',
      avatar_media_id: expect.any(String),
      category_id: 'original',
      child_features_detected: false,
      checks: {
        requiredFieldsComplete: true,
        hasFallbackGreeting: true,
        personaStabilityPassed: true,
        hardBoundaryCasesPassed: true,
        checked: true,
      },
    });
    const detail = await request(url)
      .get(`/api/v1/admin/characters/${result.body.characterId}/detail`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(detail.body).toMatchObject({
      name: '另一个名字',
      categoryId: 'original',
      works: ['自动制作出处'],
      classification: { basis: 'original' },
      publishChecks: {
        requiredFieldsComplete: true,
        hasFallbackGreeting: true,
        personaStabilityPassed: true,
        hardBoundaryCasesPassed: true,
      },
    });
    const requestRow = await db.query(
      'SELECT status, character_id, added_to_contacts FROM plaza.role_requests WHERE id=$1',
      [id],
    );
    expect(requestRow.rows[0]).toEqual({
      status: 'completed',
      character_id: rows.rows[0]!.id,
      added_to_contacts: true,
    });
    const usage = await db.query(
      `SELECT count(*)::int AS n FROM model_access.usage_records
        WHERE purpose IN ('admin_persona_check', 'admin_eval')`,
    );
    expect(usage.rows[0]?.n).toBe(0);
  });

  it('没头像不静默上架：报 failedChecks avatar，申请不结案', async () => {
    const id = await requestToFulfill();
    const result = await fulfill(id, { character: newCharacter() }).expect(200);
    expect(result.body).toMatchObject({
      requestId: id,
      status: 'check_failed',
      failedChecks: ['avatar'],
      addedToContacts: false,
    });
    const rows = await db.query(
      'SELECT status, avatar_media_id FROM characters.characters WHERE id=$1',
      [result.body.characterId],
    );
    expect(rows.rows[0]).toEqual({ status: 'draft', avatar_media_id: null });
    const requestRow = await db.query('SELECT status FROM plaza.role_requests WHERE id=$1', [id]);
    expect(requestRow.rows[0]?.status).toBe('pending');
  });

  it('微博标记缺 UID 报 required_fields，不结案', async () => {
    const id = await requestToFulfill();
    const character = newCharacter();
    character.card.data.profileExtra.weibo = {
      nickname: '公开账号',
      avatarUrl: 'https://example.com/avatar.png',
    };
    const fetching = await stubAvatarFetch();
    const result = await fulfill(id, { character }).expect(200);
    fetching.mockRestore();
    expect(result.body).toMatchObject({
      requestId: id,
      status: 'check_failed',
      failedChecks: ['required_fields'],
      addedToContacts: false,
    });
    const requestRow = await db.query('SELECT status FROM plaza.role_requests WHERE id=$1', [id]);
    expect(requestRow.rows[0]?.status).toBe('pending');
  });

  it('缺开场白时被契约挡下，不创建角色', async () => {
    const id = await requestToFulfill();
    await fulfill(id, {
      character: { ...newCharacter(), fallbackGreetings: [] },
    }).expect(400);
    const rows = await db.query('SELECT id FROM characters.characters WHERE role_request_id=$1', [
      id,
    ]);
    expect(rows.rows).toHaveLength(0);
  });

  it('带图同包无 expectedRevision 重试零 409 零孤儿媒体；失败补图重试成功；终态重放不抓图（M4）', async () => {
    const countAvatars = async () =>
      (
        await db.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM media.objects WHERE purpose = 'character_avatar'",
        )
      ).rows[0]!.n;

    // 1. 首次带图但缺 UID -> 暂存草稿 rev 1 + 报 required_fields
    const reqUid = await requestToFulfill();
    const charMissingUid = newCharacter();
    charMissingUid.card.data.profileExtra.weibo = {
      nickname: '重试微博号',
      avatarUrl: 'https://example.com/retry-avatar.png',
    };
    const fetching = await stubAvatarFetch();
    const beforeCount = await countAvatars();
    const first = await fulfill(reqUid, { character: charMissingUid }).expect(200);
    expect(first.body).toMatchObject({
      status: 'check_failed',
      failedChecks: ['required_fields'],
      revision: 1,
    });
    expect(await countAvatars()).toBe(beforeCount + 1);
    expect(fetching).toHaveBeenCalledTimes(1);

    // 未发布的申请态草稿禁止被 correctProfile 修改（M2）
    const correctKey = (await keys.create('correct-block', SCOPE_CHARACTERS_CORRECT, operator.id))
      .key;
    secrets.add(correctKey);
    await request(url)
      .patch(`/api/v1/admin/characters/${first.body.characterId}/profile`)
      .set('Authorization', `Bearer ${correctKey}`)
      .send({ name: '非法修正草稿' })
      .expect(409);

    // 同包无 expectedRevision 重试 -> 复用已有头像，0 409、0 新增媒体、0 重复抓图、revision 保持 1
    const retrySame = await fulfill(reqUid, { character: charMissingUid }).expect(200);
    expect(retrySame.body).toMatchObject({
      characterId: first.body.characterId,
      status: 'check_failed',
      failedChecks: ['required_fields'],
      revision: 1,
    });
    expect(await countAvatars()).toBe(beforeCount + 1);
    expect(fetching).toHaveBeenCalledTimes(1);

    // 补齐 UID + 带 expectedRevision=1 -> 复用同源头像并结案
    const charWithUid = structuredClone(charMissingUid);
    charWithUid.card.data.profileExtra.weibo!.userId = '8888812345';
    const completed = await fulfill(reqUid, {
      character: charWithUid,
      expectedRevision: 1,
    }).expect(200);
    expect(completed.body).toMatchObject({
      characterId: first.body.characterId,
      status: 'completed',
      revision: 2,
    });
    expect(await countAvatars()).toBe(beforeCount + 1);
    expect(fetching).toHaveBeenCalledTimes(1);

    // 已完成申请再次带图重放 -> 0 抓图、0 新媒体
    await fulfill(reqUid, { character: charWithUid }).expect(200);
    expect(await countAvatars()).toBe(beforeCount + 1);
    expect(fetching).toHaveBeenCalledTimes(1);
    fetching.mockRestore();

    // 2. 首次抓图失败导致草稿无头像 -> 图床恢复后同包无 expectedRevision 重试自动补图并结案
    const reqRefill = await requestToFulfill();
    const charWithImg = newCharacter();
    charWithImg.avatarUrl = 'https://example.com/recover-avatar.jpg';
    const failFetch = vi.spyOn(app.get(LinkPreviewService), 'safeFetch').mockResolvedValue(null);
    const failedImg = await fulfill(reqRefill, { character: charWithImg }).expect(200);
    expect(failedImg.body).toMatchObject({
      status: 'check_failed',
      failedChecks: ['avatar'],
      revision: 1,
    });
    failFetch.mockRestore();

    const jpeg = await sharp({
      create: { width: 32, height: 32, channels: 3, background: '#113355' },
    })
      .jpeg()
      .toBuffer();
    const recoverFetch = vi
      .spyOn(app.get(LinkPreviewService), 'safeFetch')
      .mockImplementation(async (source) => ({
        status: 200,
        finalUrl: new URL(source),
        // 同步验证非标 image/jpg 归并并经真实 sharp 解码入库
        contentType: 'image/jpg',
        body: jpeg,
      }));
    const refilled = await fulfill(reqRefill, { character: charWithImg }).expect(200);
    recoverFetch.mockRestore();
    expect(refilled.body).toMatchObject({
      characterId: failedImg.body.characterId,
      status: 'completed',
      revision: 2,
    });

    // 3. 兼容 CDN 返回 WebP 正文但标 image/jpeg 头（经真实 sharp 解码）
    const reqWebp = await requestToFulfill();
    const webp = await sharp({
      create: { width: 32, height: 32, channels: 3, background: '#335511' },
    })
      .webp()
      .toBuffer();
    const webpFetch = vi
      .spyOn(app.get(LinkPreviewService), 'safeFetch')
      .mockImplementation(async (source) => ({
        status: 200,
        finalUrl: new URL(source),
        contentType: 'image/jpeg',
        body: webp,
      }));
    const charWebp = newCharacter();
    charWebp.avatarUrl = 'https://tvax1.sinaimg.cn/cdn-webp.jpg';
    const webpRes = await fulfill(reqWebp, { character: charWebp }).expect(200);
    webpFetch.mockRestore();
    expect(webpRes.body).toMatchObject({ status: 'completed', revision: 1 });
  });

  it('分类双向冲突报 422 且不抓图不建草稿；纯空格名被契约 400 拒绝（M5 + M9）', async () => {
    const fetching = await stubAvatarFetch();
    const countAvatars = async () =>
      (
        await db.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM media.objects WHERE purpose = 'character_avatar'",
        )
      ).rows[0]!.n;
    const before = await countAvatars();

    // 正向冲突：申请真人 + 包非真人 -> 422
    const realReqId = randomUUID();
    await db.query(
      `INSERT INTO plaza.role_requests
        (id, user_id, client_request_id, role_name, category_id, status, basis, source_work, reference_text, created_at, updated_at)
       VALUES ($1, $2, $3, '真人申请', 'celebrity', 'pending', 'real_person', '', '', $4, $4)`,
      [realReqId, applicant.id, randomUUID(), clock.now()],
    );
    const fictionalPkg = newCharacter();
    fictionalPkg.avatarUrl = 'https://example.com/conflict1.png';
    await fulfill(realReqId, { character: fictionalPkg }).expect(422);

    // 反向冲突：申请非真人 + 包为真人 -> 422（绝不降级真人硬边界）
    const origReqId = await requestToFulfill();
    const realPkg = newCharacter();
    realPkg.avatarUrl = 'https://example.com/conflict2.png';
    realPkg.classification = {
      basis: 'real_person',
      realPersonKind: 'celebrity',
      ageSetting: 'adult',
      childAppearance: false,
    };
    await fulfill(origReqId, { character: realPkg }).expect(422);

    // 纯空格名被契约 400 拒绝
    const blankPkg = newCharacter();
    blankPkg.name = '   ';
    await fulfill(origReqId, { character: blankPkg }).expect(400);

    expect(fetching).not.toHaveBeenCalled();
    expect(await countAvatars()).toBe(before);
    const drafts = await db.query(
      'SELECT id FROM characters.characters WHERE role_request_id IN ($1, $2)',
      [realReqId, origReqId],
    );
    expect(drafts.rows).toHaveLength(0);
    fetching.mockRestore();
  });
});
