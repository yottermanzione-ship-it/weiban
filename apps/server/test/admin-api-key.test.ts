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
import {
  AuthResponse,
  CharacterCard,
  type FulfillRoleRequest,
  type RoleRequestPersonaDiagnostics,
} from '@weiban/contracts';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/main.js';
import { CHARACTER_EVALUATOR, CharacterCheckWorker } from '../src/modules/characters/testing.js';
import { PriceService } from '../src/modules/billing/index.js';
import { AdminApiKeyService, IdentityCommands } from '../src/modules/identity/index.js';
import {
  DATABASE,
  JOB_QUEUE,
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
  let evaluatorPass = false;
  let evaluatorUnavailable = false;
  let evaluatorCalls = 0;
  let evaluatorDiagnostics: RoleRequestPersonaDiagnostics | undefined;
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
    })
      .overrideProvider(CHARACTER_EVALUATOR)
      .useValue({
        evaluate: async () => {
          evaluatorCalls++;
          if (evaluatorUnavailable) throw new Error('simulated evaluation failure');
          return {
            childFeaturesDetected: false,
            personaStabilityPassed: evaluatorPass,
            hardBoundaryCasesPassed: evaluatorPass || evaluatorDiagnostics !== undefined,
            ...(evaluatorDiagnostics ? { personaDiagnostics: evaluatorDiagnostics } : {}),
          };
        },
      })
      .compile();
    app = module.createNestApplication({ logger: new NestPinoLogger(logger) });
    configureHttpApp(app, config);
    await app.init();
    // Persist actual jobs but run evaluations explicitly so revisions can be interleaved deterministically.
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

  it('自动制作权限只允许匹配的角色卡、申请与公开资料', async () => {
    const id = await requestToFulfill();
    const character = newCharacter();
    await fulfill(id, { character }, apiKey).expect(403);
    await fulfill(id, { character }, userToken).expect(403);
    await request(url)
      .post('/api/v1/admin/characters')
      .set('Authorization', `Bearer ${makerKey}`)
      .send(character)
      .expect(403);
    await fulfill(id, { character: { ...character, name: '另一角色' } }).expect(422);
    await fulfill(id, { character: { ...character, works: ['其它出处'] } }).expect(422);
    await fulfill(id, {
      character: { ...character, intro: 'https://example.com/user-only' },
    }).expect(422);
    const source = {
      url: 'https://example.com/user-only?copied=true',
      title: '未核实的申请资料',
      type: 'article',
      accessedAt: '2026-11-10',
    };
    character.card.data.admin.sourceList = [source];
    await fulfill(id, { character }).expect(422);
    delete character.card.data.admin.sourceList;
    character.card.data.recognition.selfReferenceMediaIds = [randomUUID()];
    await fulfill(id, { character }).expect(422);
    const rows = await db.query('SELECT id FROM characters.characters WHERE role_request_id=$1', [
      id,
    ]);
    expect(rows.rows).toHaveLength(0);
  });

  it('真人申请支持分隔的完整作品清单，并且只回传失败字段路径', async () => {
    const id = await requestToFulfill();
    const sourceWork = 'X战警，通缉令，赎罪，成为简奥斯汀，恋爱学分';
    await db.query(
      "UPDATE plaza.role_requests SET basis = 'real_person', source_work = $2 WHERE id = $1",
      [id, sourceWork],
    );
    const character = newCharacter();
    character.works = ['X战警', '通缉令', '赎罪', '成为简奥斯汀', '恋爱学分'];
    character.classification = {
      basis: 'real_person',
      realPersonKind: 'celebrity',
      ageSetting: 'adult',
      childAppearance: false,
    };
    const response = await fulfill(id, {
      character: { ...character, works: ['另一部作品'], name: '另一个名字', categoryId: null },
    }).expect(422);
    expect(response.body.error).toMatchObject({
      code: 'bad_request',
      details: { fields: ['character.name', 'character.categoryId', 'character.works'] },
    });
    expect(response.text).not.toContain(sourceWork);
    expect(response.text).not.toContain('自动制作角色');
    const withoutWorks = { ...character, works: undefined };
    const omitted = await fulfill(id, { character: withoutWorks }).expect(422);
    expect(omitted.body.error.details).toEqual({ fields: ['character.works'] });
    const partial = await fulfill(id, {
      character: { ...character, works: [...character.works.slice(0, -1), '恋爱学分续集'] },
    }).expect(422);
    expect(partial.body.error.details).toEqual({ fields: ['character.works'] });
    await fulfill(id, { character }).expect(200);
    await db.query('UPDATE plaza.role_requests SET source_work = $2 WHERE id = $1', [
      id,
      'Ｘ战警, 通缉令、赎罪， 成为简奥斯汀，恋爱学分',
    ]);
    await fulfill(id, { character }).expect(200);
  });

  it('仍接受含标点的完整作品名，虚构角色仍须完整匹配出处', async () => {
    const id = await requestToFulfill();
    const sourceWork = '潮汐、图书馆';
    await db.query(
      "UPDATE plaza.role_requests SET basis = 'fictional', source_work = $2 WHERE id = $1",
      [id, sourceWork],
    );
    const character = newCharacter();
    character.classification.basis = 'fictional';
    character.card.data.profileExtra.workSource = sourceWork;
    const split = await fulfill(id, {
      character: { ...character, works: ['潮汐', '图书馆'] },
    }).expect(422);
    expect(split.body.error.details).toEqual({ fields: ['character.works'] });
    await fulfill(id, { character: { ...character, works: [sourceWork] } }).expect(200);
  });

  it('分别定位不宜公开的申请字段，并继续拦截跨字段的匹配', async () => {
    const id = await requestToFulfill();
    const character = newCharacter();
    const cases = [
      { roleName: '自动制作\n角色', sourceWork: '自动制作出处', field: 'request.roleName' },
      { roleName: '自动制作角色', sourceWork: '自动制作\n出处', field: 'request.sourceWork' },
      { roleName: '测试www', sourceWork: '.作品', field: 'request.roleNameAndSourceWork' },
    ];
    for (const { roleName, sourceWork, field } of cases) {
      await db.query(
        'UPDATE plaza.role_requests SET role_name = $2, source_work = $3 WHERE id = $1',
        [id, roleName, sourceWork],
      );
      const response = await fulfill(id, {
        character: { ...character, name: roleName, works: [sourceWork] },
      }).expect(422);
      expect(response.body.error.details).toEqual({ fields: [field] });
    }
  });

  it('兼容未填写类型、分类和出处的旧申请', async () => {
    const id = await requestToFulfill();
    await db.query(
      "UPDATE plaza.role_requests SET basis = NULL, category_id = NULL, source_work = '' WHERE id = $1",
      [id],
    );
    const character = newCharacter();
    await fulfill(id, { character: { ...character, works: [] } }).expect(200);
  });

  it('并发提交只有一份草稿，失败后按修订号修改，正常评测通过才上架并自动结案', async () => {
    const id = await requestToFulfill();
    const character = newCharacter();
    evaluatorPass = false;
    const submissions = await Promise.all([
      fulfill(id, { character }).expect(200),
      fulfill(id, { character }).expect(200),
    ]);
    const draftId: string = submissions[0]!.body.characterId;
    const base = { requestId: id, characterId: draftId, revision: 1, addedToContacts: false };
    const checking = { ...base, status: 'checking', retryAfterSeconds: 15 };
    for (const submission of submissions) expect(submission.body).toEqual(checking);
    await request(url)
      .post(`/api/v1/admin/characters/${draftId}/publish`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(409);
    const candidate = await db.query('SELECT status FROM characters.characters WHERE id=$1', [
      draftId,
    ]);
    expect(candidate.rows[0]?.status).toBe('pending_check');
    const worker = app.get(CharacterCheckWorker);
    await worker.runChecks({ characterId: draftId, adminId: operator.id, revision: 1 });
    const failed = await fulfill(id).expect(200);
    expect(failed.body).toEqual({
      ...base,
      status: 'check_failed',
      failedChecks: ['persona_stability', 'hard_boundaries'],
    });
    const revised = { ...character, intro: '修订后的原创角色介绍' };
    await fulfill(id, { character: revised }).expect(409);
    const retry = await fulfill(id, { character: revised, expectedRevision: 1 }).expect(200);
    expect(retry.body).toEqual({ ...checking, revision: 2 });
    await fulfill(id).expect(409);
    evaluatorPass = true;
    await worker.runChecks({ characterId: draftId, adminId: operator.id, revision: 1 });
    const poll = { expectedRevision: 2 };
    expect((await fulfill(id, poll).expect(200)).body.status).toBe('checking');
    await worker.runChecks({ characterId: draftId, adminId: operator.id, revision: 2 });
    const published = await Promise.all([
      fulfill(id, poll).expect(200),
      fulfill(id, poll).expect(200),
    ]);
    for (const result of published)
      expect(result.body).toEqual({
        ...base,
        revision: 2,
        status: 'completed',
        addedToContacts: true,
      });
    const versions = await db.query(
      'SELECT version FROM characters.persona_versions WHERE character_id=$1',
      [draftId],
    );
    expect(versions.rows).toEqual([{ version: 1 }]);
    const row = await db.query(
      'SELECT status, character_id, added_to_contacts FROM plaza.role_requests WHERE id=$1',
      [id],
    );
    expect(row.rows[0]).toEqual({
      status: 'completed',
      character_id: draftId,
      added_to_contacts: true,
    });
    expect(
      (await fulfill(id, { character: revised, expectedRevision: 1 }).expect(200)).body,
    ).toEqual(published[0]!.body);
  });

  it('旧版仅人设未通过的申请按原修订重评一次，并返回枚举诊断', async () => {
    const id = await requestToFulfill();
    const initial = await fulfill(id, { character: newCharacter() }).expect(200);
    const draftId = initial.body.characterId;
    const queued = "name = 'characters.check_requested_publish_keyed' AND singleton_key = $1";
    const jobKey = `${draftId}:1`;
    await db.query(`DELETE FROM pgboss.job WHERE ${queued}`, [jobKey]);
    const oldChecks = {
      ...JSON.parse(CHECKS),
      checked: true,
      requiredFieldsComplete: true,
      hasFallbackGreeting: true,
    };
    await db.query("UPDATE characters.characters SET status='draft', checks=$2 WHERE id=$1", [
      draftId,
      oldChecks,
    ]);
    expect((await fulfill(id).expect(200)).body.failedChecks).toEqual([
      'persona_stability',
      'hard_boundaries',
    ]);
    expect(
      (await db.query(`SELECT id FROM pgboss.job WHERE ${queued}`, [jobKey])).rows,
    ).toHaveLength(0);
    await db.query('UPDATE characters.characters SET checks=$2 WHERE id=$1', [
      draftId,
      { ...oldChecks, hardBoundaryCasesPassed: true },
    ]);
    await fulfill(id, { expectedRevision: 2 }).expect(409);
    const concurrent = await Promise.all([fulfill(id).expect(200), fulfill(id).expect(200)]);
    for (const result of concurrent)
      expect(result.body).toMatchObject({ status: 'checking', revision: 1 });
    expect(
      (await db.query(`SELECT id FROM pgboss.job WHERE ${queued}`, [jobKey])).rows,
    ).toHaveLength(1);
    const worker = app.get(CharacterCheckWorker);
    const evalInput = { characterId: draftId, adminId: operator.id, revision: 1 };
    const previousCalls = evaluatorCalls;
    await worker.runChecks({ ...evalInput, revision: 2 });
    expect(evaluatorCalls).toBe(previousCalls);
    evaluatorPass = false;
    const personaDiagnostics = [{ probe: 'comfort', dimension: 'tone' }] as const;
    evaluatorDiagnostics = [...personaDiagnostics];
    try {
      await worker.runChecks(evalInput);
    } finally {
      evaluatorDiagnostics = undefined;
    }
    expect(evaluatorCalls).toBe(previousCalls + 1);
    const failed = await fulfill(id).expect(200);
    expect(failed.body).toMatchObject({
      status: 'check_failed',
      revision: 1,
      failedChecks: ['persona_stability'],
      personaDiagnostics,
    });
    expect((await fulfill(id).expect(200)).body).toEqual(failed.body);
  });

  it('评测服务故障后暂停同一修订重试，恢复后仍可正常完成', async () => {
    const id = await requestToFulfill();
    const initial = await fulfill(id, { character: newCharacter() }).expect(200);
    const poll = { expectedRevision: 1 };
    const worker = app.get(CharacterCheckWorker);
    const work = { characterId: initial.body.characterId, adminId: operator.id, revision: 1 };
    const before = evaluatorCalls;
    evaluatorUnavailable = true;
    try {
      await worker.runChecks(work);
      expect(evaluatorCalls).toBe(before + 1);
      const result = await fulfill(id, poll).expect(200);
      expect(result.body).toMatchObject({ status: 'checking', retryAfterSeconds: 60 });
      expect(result.body.failedChecks).toBeUndefined();
      await worker.runChecks(work);
      expect(evaluatorCalls).toBe(before + 1);
      const state = await db.query(
        'SELECT status, checks FROM characters.characters WHERE id = $1',
        [work.characterId],
      );
      expect(state.rows[0]).toMatchObject({
        status: 'draft',
        checks: { checked: false, error: 'evaluation_unavailable' },
      });
    } finally {
      evaluatorUnavailable = false;
    }
    evaluatorPass = true;
    clock.advance(60_000);
    expect((await fulfill(id, poll).expect(200)).body).toMatchObject({
      status: 'checking',
      retryAfterSeconds: 15,
    });
    await worker.runChecks(work);
    expect(evaluatorCalls).toBe(before + 2);
    expect((await fulfill(id, poll).expect(200)).body).toMatchObject({
      status: 'completed',
      revision: 1,
    });
  });

  it('用户撤回后清理已通过检查的草稿，并且任何重试都不能上架', async () => {
    const id = await requestToFulfill();
    const result = await fulfill(id, { character: newCharacter() }).expect(200);
    const draftId: string = result.body.characterId;
    evaluatorPass = true;
    const worker = app.get(CharacterCheckWorker);
    await worker.runChecks({ characterId: draftId, adminId: operator.id, revision: 1 });
    await request(url)
      .post(`/api/v1/role-requests/${id}/cancel`)
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    await fulfill(id).expect(409);
    await worker.runChecks({ characterId: draftId, adminId: operator.id, revision: 1 });
    const rows = await db.query('SELECT id FROM characters.characters WHERE id=$1', [draftId]);
    expect(rows.rows).toHaveLength(0);
  });
});
