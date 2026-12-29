import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AdminCharacterWrite,
  AuthResponse,
  MuseWeiboReceipt,
  type BillingReadPort,
  type HolidayEventPort,
  type ModelGatewayPort,
  type ModelGatewayPlatformPort,
  type MediaReadPort,
  type MediaSystemPort,
} from '@weiban/contracts';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/main.js';
import {
  MomentsAiService,
  publicMomentPhotoDraw,
  MuseWeiboService,
  PlannerService,
} from '../src/modules/ai-runtime/testing.js';
import { BILLING_READ_PORT } from '../src/modules/billing/index.js';
import { AdminApiKeyService, IdentityCommands } from '../src/modules/identity/index.js';
import { MomentsService } from '../src/modules/moments/testing.js';
import {
  MEDIA_READ_PORT,
  PublicMomentPhotos,
  LinkPreviewService,
  MEDIA_SYSTEM_PORT,
} from '../src/modules/media/index.js';
import {
  MODEL_GATEWAY_PORT,
  MODEL_PLATFORM_GATEWAY_PORT,
} from '../src/modules/model-access/index.js';
import { HOLIDAY_EVENT_PORT } from '../src/modules/proactive/index.js';
import {
  DATABASE,
  ENVELOPE_CRYPTO,
  PLATFORM_KEY_OWNER,
  SCOPE_MUSE_WEIBO_PUBLISH,
  SCOPE_ROLE_REQUESTS_COMPLETE,
  TestClock,
  type Database,
  type EnvelopeCrypto,
} from '../src/platform/index.js';
import { NestPinoLogger } from '../src/platform/logging/nest-logger.js';
import { describeDb, resetTestDatabase, roundTripMigration } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';

const path = '/api/v1/admin/ecology/muse-weibo';
const author = '示例工作室';
const uid = '1234567890';
const mobileId = '4331051486294436';
const code = 'Hd1N2qpta';
const publishedOn = '2026-11-22';
const device = { platform: 'web', name: 'synthetic', appVersion: '1', timeZone: 'Asia/Shanghai' };
const post = (suffix: string) => 'https://weibo.com/' + uid + '/' + suffix;
const sourceKey = (url: string) => 'weibo:' + createHash('sha256').update(url).digest('hex');

describeDb('Muse 公开微博：HTTP、PostgreSQL、朋友圈', () => {
  const role = randomUUID();
  const privateRole = randomUUID();
  const clock = new TestClock('2026-11-27T05:00:00.000Z');
  const { logger } = captureLogger();
  let app: INestApplication;
  let url: string;
  let db: Database;
  let commands: IdentityCommands;
  let muse: MuseWeiboService;
  let key: string;
  let closingKey: string;
  let friend: { id: string; token: string };
  let other: { id: string; token: string };
  let disabled: { id: string; token: string };
  let newcomer: { id: string; token: string };
  let banned: { id: string; token: string };
  let loginCount = 0;

  async function account(role: 'admin' | 'user' = 'user') {
    const username = 'muse_' + randomBytes(5).toString('hex');
    const password = randomBytes(24).toString('base64url');
    const id = await commands.createAdmin(username, password);
    if (role === 'user') await commands.setRole(username, 'user');
    const result = await request(url)
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', '10.46.1.' + ++loginCount)
      .send({ username, password, device, kind: role === 'admin' ? 'admin' : 'app' })
      .expect(200);
    return { id, token: AuthResponse.parse(result.body).session.token };
  }

  async function contact(userId: string, characterId = role) {
    const epoch = randomUUID();
    await db.query(
      `INSERT INTO contacts.contacts
        (id,user_id,character_id,status,request_id,acceptance_mode,accept_after,known_since,added_at,relationship_type,conversation_id)
        VALUES ($1,$2,$3,'active',$4,'new',$5,$6,$5,'friend',$7)`,
      [randomUUID(), userId, characterId, epoch, clock.now(), publishedOn, randomUUID()],
    );
    return epoch;
  }

  const submit = (token: string | undefined, body: object) => {
    const req = request(url).post(path);
    if (token) req.set('Authorization', 'Bearer ' + token);
    return req.send(body);
  };
  const feed = async (token: string) =>
    (
      await request(url)
        .get('/api/v1/moments/feed')
        .set('Authorization', 'Bearer ' + token)
        .expect(200)
    ).body.items as Array<{
      text: string;
      postId: string;
      textCiphertext?: string;
      images: { mediaId: string }[];
      link?: { url: string; source: string };
    }>;

  beforeAll(async () => {
    await resetTestDatabase();
    await roundTripMigration('0177_muse_weibo_inbox');
    const config = testConfig({ HTTP_TRUST_PROXY: 'true' });
    const module = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config,
          logger,
          clock,
          kekRing: testKekRing().ring,
          background: false,
        }),
      ],
    }).compile();
    app = module.createNestApplication({ logger: new NestPinoLogger(logger) });
    configureHttpApp(app, config);
    await app.init();
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    db = app.get(DATABASE);
    muse = app.get(MuseWeiboService);
    commands = app.get(IdentityCommands);
    const operator = await account('admin');
    const keys = app.get(AdminApiKeyService);
    key = (await keys.create('synthetic-muse', SCOPE_MUSE_WEIBO_PUBLISH, operator.id)).key;
    closingKey = (await keys.create('synthetic-closing', SCOPE_ROLE_REQUESTS_COMPLETE, operator.id))
      .key;
    friend = await account();
    disabled = await account();
    other = await account();
    newcomer = await account();
    banned = await account();

    const card = JSON.stringify({
      display_name: author,
      weibo_profile_json: JSON.stringify({ enabled: true, nickname: author, userId: uid }),
    });
    const checks = JSON.stringify({
      revision: 1,
      requiredFieldsComplete: false,
      personaStabilityPassed: false,
      hardBoundaryCasesPassed: false,
      hasFallbackGreeting: false,
      checked: false,
    });
    await db.query(
      `INSERT INTO characters.characters
        (id,owner_id,kind,status,name,search_text,basis,real_person_kind,age_setting,child_appearance,
        child_features_detected,checks,legacy_card,created_at,updated_at)
        VALUES ($1,NULL,'preset','published',$2,$2,'real_person','celebrity','adult',false,false,$3,$4,$5,$5),
               ($6,NULL,'preset','published',$2,$2,'real_person','private_person','adult',false,false,$3,$4,$5,$5)`,
      [role, author, checks, card, clock.now(), privateRole],
    );
    await contact(friend.id);
    await contact(disabled.id);
    await contact(banned.id);
    await db.query('UPDATE identity.users SET banned_at=$2 WHERE id=$1', [banned.id, clock.now()]);
    await db.query(
      `INSERT INTO ai_runtime.ecology_settings (user_id,enabled,disabled_actions,updated_at)
       VALUES ($1,false,ARRAY['weibo_sync','moment_post']::text[],$2)`,
      [disabled.id, clock.now()],
    );
  }, 120_000);

  afterAll(async () => app?.close());

  it('只向有投稿权限的调用方提供公开角色的微博绑定', async () => {
    const bindings = `${path}/bindings`;
    await request(url).get(bindings).expect(401);
    await request(url)
      .get(bindings)
      .set('Authorization', 'Bearer ' + closingKey)
      .expect(403);
    const response = await request(url)
      .get(bindings)
      .set('Authorization', 'Bearer ' + key)
      .expect('Cache-Control', 'no-store')
      .expect(200);
    expect(response.body).toEqual({
      items: [{ characterId: role, name: author, authorNickname: author, authorWeiboId: uid }],
      nextCursor: null,
    });
    const after = await request(url)
      .get(bindings)
      .query({ cursor: role })
      .set('Authorization', 'Bearer ' + key)
      .expect(200);
    expect(after.body).toEqual({ items: [], nextCursor: null });
  });

  it('用已上架版本的字段，并让空扫描页返回可继续的游标', async () => {
    const modernRole = '00000000-0000-4000-8000-000000000101';
    const sample = JSON.parse(
      readFileSync(
        new URL('../../../docs/ai/samples/S-01-cheng-che.md', import.meta.url),
        'utf8',
      ).match(/```json\s*([\s\S]*?)```/)![1]!,
    );
    const published = AdminCharacterWrite.parse({
      name: '已发布角色名',
      tagline: '',
      intro: '',
      categoryId: null,
      avatar: {
        imageMediaId: null,
        display: { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null },
      },
      birthday: null,
      fanName: null,
      classification: {
        basis: 'original',
        realPersonKind: null,
        ageSetting: 'adult',
        childAppearance: false,
      },
      card: {
        ...sample.card,
        data: {
          ...sample.card.data,
          profileExtra: {
            occupation: '作家',
            weibo: { nickname: '公开账号', avatarUrl: 'https://example.com/avatar.png' },
          },
        },
      },
    });
    const crypto = app.get<EnvelopeCrypto>(ENVELOPE_CRYPTO);
    const ciphertext = await crypto.seal(
      PLATFORM_KEY_OWNER,
      `character:${modernRole}:published:1`,
      JSON.stringify(published),
    );
    const draft = await crypto.seal(
      PLATFORM_KEY_OWNER,
      `character:${modernRole}:draft:1`,
      JSON.stringify({ ...published, name: '未发布草稿名' }),
    );
    await db.query(
      `INSERT INTO characters.characters
        (id,kind,status,name,search_text,basis,real_person_kind,eligibility_override,
        age_setting,child_appearance,child_features_detected,checks,legacy_card,draft_ciphertext,
        published_ciphertext,persona_version,created_at,updated_at)
        SELECT synthetic.id,kind,status,'未发布草稿名','',basis,real_person_kind,synthetic.override,
               age_setting,child_appearance,
               child_features_detected,checks,synthetic.legacy,synthetic.draft,
               synthetic.ciphertext,1,created_at,updated_at
          FROM characters.characters AS fixture
          CROSS JOIN (
            SELECT ('00000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid AS id,
                   CASE WHEN i = 101 THEN $2::bytea END AS ciphertext,
                   CASE WHEN i = 101 THEN $3::bytea END AS draft,
                   CASE WHEN i <> 101 THEN $4::jsonb END AS legacy,
                   CASE WHEN i = 0 THEN '{"realPersonKind":"private_person"}'::jsonb END AS override
            FROM generate_series(0,101) AS i
          ) AS synthetic
          WHERE fixture.id=$1`,
      [
        role,
        ciphertext,
        draft,
        JSON.stringify({
          display_name: '关闭微博标记的角色',
          weibo_profile_json: JSON.stringify({ enabled: false, nickname: '未启用账号' }),
        }),
      ],
    );
    try {
      const bindings = `${path}/bindings`;
      const first = await request(url)
        .get(bindings)
        .set('Authorization', 'Bearer ' + key)
        .expect(200);
      expect(first.body).toEqual({ items: [], nextCursor: '00000000-0000-4000-8000-000000000100' });
      const second = await request(url)
        .get(bindings)
        .query({ cursor: first.body.nextCursor })
        .set('Authorization', 'Bearer ' + key)
        .expect(200);
      expect(second.body).toEqual({
        items: [
          {
            characterId: modernRole,
            name: '已发布角色名',
            authorNickname: '公开账号',
            authorWeiboId: null,
          },
          { characterId: role, name: author, authorNickname: author, authorWeiboId: uid },
        ],
        nextCursor: null,
      });
    } finally {
      await db.query('DELETE FROM characters.characters WHERE id BETWEEN $1 AND $2', [
        '00000000-0000-4000-8000-000000000000',
        modernRole,
      ]);
    }
  });

  it('限制机器凭证、角色和来源，手机和桌面重试使用同一回执', async () => {
    const body = {
      characterId: role,
      authorNickname: author,
      sourceUrl: post(code),
      publishedOn,
      text: '今天发布了一段新的作品片花。',
    };
    await submit(undefined, body).expect(401);
    await submit(friend.token, body).expect(403);
    await submit(closingKey, body).expect(403);
    await request(url)
      .get('/api/v1/admin/role-requests')
      .set('Authorization', 'Bearer ' + key)
      .expect(403);
    await submit(key, { ...body, characterId: privateRole }).expect(422);
    await submit(key, { ...body, sourceUrl: post(code).replace(uid, '9876543210') }).expect(422);
    await submit(key, { ...body, sourceUrl: 'https://m.weibo.cn/detail/' + mobileId }).expect(400);
    await submit(key, { ...body, text: '这是一段病历资料。' }).expect(400);

    const oldUrl = 'https://m.weibo.cn/detail/' + mobileId;
    const oldUpdate = randomUUID();
    await db.query(
      `INSERT INTO characters.public_updates
        (id,character_id,kind,content,start_date,effective_date,source_url,
         source_key,source,status,created_at,updated_at)
        VALUES ($1,$2,'other',$3,$4,$4,$5,$6,'weibo_sync','effective',$7,$7)`,
      [oldUpdate, role, body.text, publishedOn, oldUrl, sourceKey(oldUrl), clock.now()],
    );
    const moments = app.get(MomentsService);
    const prior = await moments.createPost(null, {
      ownerUserId: friend.id,
      characterId: role,
      text: body.text,
      imageMediaIds: [],
      link: null,
      sourceRef: { kind: 'public_update', id: oldUpdate },
      forwardedPublic: true,
      idempotencyKey: 'legacy',
    });
    expect(prior.ok).toBe(true);

    const results = await Promise.all([
      submit(key, body).expect(202),
      submit(key, {
        ...body,
        sourceUrl: 'https://m.weibo.cn/status/' + mobileId + '?from=share',
        authorWeiboId: uid,
      }).expect(202),
    ]);
    const receipts = results.map((result) => MuseWeiboReceipt.parse(result.body));
    expect(receipts[0]?.receiptId).toBe(receipts[1]?.receiptId);
    expect(receipts[0]?.state).toBe('queued');
    expect(Object.keys(receipts[0]!)).toEqual([
      'receiptId',
      'characterId',
      'state',
      'acceptedAt',
      'imageCount',
      'storedImageCount',
      'lastError',
      'imageAttempts',
      'maxImageAttempts',
      'failedImageIndex',
    ]);
    await submit(key, { ...body, text: '修改了原稿' }).expect(409);
    await request(url)
      .get(path + '/' + receipts[0]!.receiptId)
      .set('Authorization', 'Bearer ' + key)
      .expect(200);
  });

  it('暂停后自动追上全部不同原帖，生态关闭仍更新且旧微博不重复发布', async () => {
    const body = {
      characterId: role,
      authorNickname: author,
      sourceUrl: post('AbC9'),
      publishedOn,
      text: '今天发布了一段新的作品片花。',
    };
    const accepted = await submit(key, body).expect(202);
    const second = MuseWeiboReceipt.parse(accepted.body);
    const writer = vi
      .spyOn(app.get(MomentsService), 'createPost')
      .mockRejectedValueOnce(new Error('synthetic transient'));
    try {
      await muse.sweep();
    } finally {
      writer.mockRestore();
    }
    expect(
      (
        await db.query(
          "SELECT count(*)::int AS count FROM ai_runtime.muse_weibo_inbox WHERE state='publishing'",
        )
      ).rows[0],
    ).toEqual({ count: 1 });
    clock.advance(5 * 60_000);
    await Promise.all([muse.sweep(), muse.sweep()]);
    await muse.sweep();
    expect((await muse.get(second.receiptId)).state).toBe('published');
    const counts = await db.query(
      `SELECT owner_user_id,count(*)::int AS count FROM moments.posts
        WHERE author_character_id=$1 GROUP BY owner_user_id ORDER BY owner_user_id`,
      [role],
    );
    expect(counts.rows).toHaveLength(2);
    expect(counts.rows).toEqual(
      expect.arrayContaining([
        { owner_user_id: friend.id, count: 2 },
        { owner_user_id: disabled.id, count: 2 },
      ]),
    );
    expect(
      (
        await db.query(
          'SELECT count(*)::int AS count FROM characters.public_updates WHERE character_id=$1',
          [role],
        )
      ).rows[0],
    ).toEqual({ count: 2 });
    expect(await feed(friend.token)).toHaveLength(2);
    expect(await feed(disabled.token)).toHaveLength(2);
    expect(await feed(other.token)).toHaveLength(0);
    const published = (await feed(disabled.token)).find((item) => item.link?.source === '微博');
    expect(published?.text).toContain(body.text);
    expect(published?.textCiphertext).toBeUndefined();

    const eventsFor = (userId: string) =>
      db.query<{ muse: boolean | null }>(
        `SELECT (event->'payload'->>'museWeibo')::boolean AS muse FROM platform.outbox
        WHERE event_type='moments.post_created' AND event->'payload'->>'ownerUserId'=$1`,
        [userId],
      );
    expect((await eventsFor(disabled.id)).rows).toEqual([{ muse: true }, { muse: true }]);

    const epoch = await contact(newcomer.id);
    const countUpdates = () =>
      db.query('SELECT count(*)::int AS count FROM realtime.user_updates WHERE user_id=$1', [
        newcomer.id,
      ]);
    const updatesBefore = (await countUpdates()).rows;
    await muse.backfillContact({ userId: newcomer.id, characterId: role, epoch, afterId: null });
    expect(await feed(newcomer.token)).toHaveLength(2);
    expect((await eventsFor(newcomer.id)).rows).toEqual([]);
    expect((await countUpdates()).rows).toEqual(updatesBefore);
    await db.query(
      "UPDATE contacts.contacts SET status='deleted', deleted_at=$3,purge_after=$3 WHERE user_id=$1 AND character_id=$2",
      [newcomer.id, role, clock.now()],
    );
    expect(await feed(newcomer.token)).toHaveLength(0);
  });
  it('普通自定义角色只在本人开启生态和私人朋友圈后发布', async () => {
    clock.advance(9 * 3600_000);
    const ordinary = randomUUID();
    const memberUntil = new Date(clock.nowMs() + 86400_000);
    await db.query(
      `INSERT INTO characters.characters
        (id,owner_id,kind,status,name,search_text,basis,age_setting,child_appearance,
        child_features_detected,checks,legacy_card,created_at,updated_at)
        SELECT $1,$2,'custom','active','合成普通角色','合成普通角色','original','adult',false,false,
          checks,$3,$4,$4 FROM characters.characters WHERE id=$5`,
      [
        ordinary,
        disabled.id,
        JSON.stringify({
          display_name: '合成普通角色',
          core_persona: '喜欢日常手作',
          moment_profile_json: { frequency_per_week: [7, 7] },
        }),
        clock.now(),
        role,
      ],
    );
    await contact(disabled.id, ordinary);
    await db.query(
      'INSERT INTO identity.memberships(user_id,pro_plus_until,updated_at) VALUES($1,$2,$3)',
      [disabled.id, memberUntil, clock.now()],
    );
    const patch = (body: object) =>
      request(url)
        .patch('/api/v1/me/ecology')
        .set('Authorization', 'Bearer ' + disabled.token)
        .send(body)
        .expect(200);
    const billing = vi
      .spyOn(app.get<BillingReadPort>(BILLING_READ_PORT), 'getSpendStatus')
      .mockResolvedValue({
        availableMicros: 100_000,
        depleted: false,
        insufficient: false,
        backgroundRemainingTodayMicros: 100_000,
      });
    const holiday = vi
      .spyOn(app.get<HolidayEventPort>(HOLIDAY_EVENT_PORT), 'getUpcomingForUser')
      .mockResolvedValue([
        {
          daysAhead: 0,
          holidayId: 'synthetic_day',
          name: '手作日',
          romantic: false,
          date: '2026-11-27',
        },
      ]);
    const plan = vi.spyOn(app.get(PlannerService), 'decide').mockResolvedValue({
      choice: 'post_at:9',
      confidence: 1,
      reason: 'synthetic',
      implementation: 'rules',
      fallback: null,
      usageRecordId: null,
    });
    const gateway = vi
      .spyOn(app.get<ModelGatewayPort>(MODEL_GATEWAY_PORT), 'generateText')
      .mockResolvedValue({
        ok: true,
        value: {
          text: '给刚做好的一只陶杯留个纪念。',
          modelKey: 'synthetic-model',
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 8, estimated: false },
          chargedMicros: 0,
          latencyMs: 1,
          usageRecordId: randomUUID(),
        },
      });
    try {
      const momentsAi = app.get(MomentsAiService);
      await momentsAi.maybePost(disabled.id, ordinary);
      const stillOff = await patch({ enabled: true });
      expect(
        stillOff.body.actions.find((item: { key: string }) => item.key === 'private_moments')
          ?.enabled,
      ).toBe(false);
      await momentsAi.maybePost(disabled.id, ordinary);
      expect(gateway).not.toHaveBeenCalled();
      await patch({ actions: [{ key: 'private_moments', enabled: true }] });
      await Promise.all([
        momentsAi.maybePost(disabled.id, ordinary),
        momentsAi.maybePost(disabled.id, ordinary),
      ]);
      expect(gateway).toHaveBeenCalledTimes(1);
      expect(gateway).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: disabled.id,
          characterId: ordinary,
          purpose: 'moments',
          billingOwner: 'user',
          ecologyTask: true,
        }),
      );
      expect(
        (await feed(disabled.token)).filter((item) => item.text === '给刚做好的一只陶杯留个纪念。'),
      ).toHaveLength(1);
      expect(
        (await feed(friend.token)).some((item) => item.text === '给刚做好的一只陶杯留个纪念。'),
      ).toBe(false);
      expect(
        (
          await db.query(
            'SELECT forwarded_public FROM moments.posts WHERE author_character_id=$1',
            [ordinary],
          )
        ).rows,
      ).toEqual([{ forwarded_public: false }]);
    } finally {
      billing.mockRestore();
      holiday.mockRestore();
      plan.mockRestore();
      gateway.mockRestore();
    }
  });

  it('近期恋人卡占正常私人动态时段一次，其他角色、其他用户与互评队列都收不到', async () => {
    const before = clock.now();
    clock.set('2026-12-03T14:00:00Z');
    const owner = await account();
    const id = randomUUID();
    const cardId = randomUUID();
    await db.query(
      `INSERT INTO characters.characters
        (id,owner_id,kind,status,name,search_text,basis,age_setting,child_appearance,
        child_features_detected,checks,legacy_card,created_at,updated_at)
        SELECT $1,$2,'custom','active','手作家','手作家','original','adult',false,false,
          checks,$3,$4,$4 FROM characters.characters WHERE id=$5`,
      [
        id,
        owner.id,
        JSON.stringify({
          display_name: '手作家',
          core_persona: '做手作',
          moment_profile_json: { frequency_per_week: [7, 7] },
        }),
        clock.now(),
        role,
      ],
    );
    await contact(owner.id, id);
    await contact(owner.id, role);
    await db.query(
      'INSERT INTO identity.memberships(user_id,pro_plus_until,updated_at) VALUES($1,$2,$3)',
      [owner.id, new Date(clock.nowMs() + 14 * 86400000), clock.now()],
    );
    await request(url)
      .patch('/api/v1/me/ecology')
      .set('Authorization', 'Bearer ' + owner.token)
      .send({ enabled: true, actions: [{ key: 'private_moments', enabled: true }] })
      .expect(200);
    await db.query(
      `INSERT INTO growth.familiarity(id,user_id,character_id,total_points,level,daily_points_date,updated_at,romance_paused)
      VALUES($1,$2,$3,1700,5,'2026-12-03',$4,true)`,
      [randomUUID(), owner.id, id, clock.now()],
    );
    await db.query(
      `INSERT INTO growth.cards(id,user_id,character_id,kind,serial_no,title,line,obtained_on,idempotency_key,created_at)
      VALUES($1,$2,$3,'familiarity',1,'恋人','恋人','2026-12-03','familiarity:5',$4)`,
      [cardId, owner.id, id, clock.now()],
    );
    const billing = vi
      .spyOn(app.get<BillingReadPort>(BILLING_READ_PORT), 'getSpendStatus')
      .mockResolvedValue({
        availableMicros: 200000,
        depleted: false,
        insufficient: false,
        backgroundRemainingTodayMicros: 100000,
      });
    const planner = vi
      .spyOn(app.get(PlannerService), 'decide')
      .mockResolvedValue({
        choice: 'post_at:9',
        confidence: 1,
        reason: 'test',
        implementation: 'rules',
        fallback: null,
        usageRecordId: null,
      });
    const ai = app.get(MomentsAiService);
    const gateway = vi
      .spyOn(app.get<ModelGatewayPort>(MODEL_GATEWAY_PORT), 'generateText')
      .mockRejectedValue(new Error('不应请求模型'));
    const noSource = vi
      .spyOn(ai as unknown as { pickSource(): Promise<null> }, 'pickSource')
      .mockResolvedValue(null);
    try {
      await ai.maybePost(owner.id, id);
      expect(await feed(owner.token)).toHaveLength(0);
      await db.query(
        'UPDATE growth.familiarity SET romance_paused=false WHERE user_id=$1 AND character_id=$2',
        [owner.id, id],
      );
      await Promise.all([ai.maybePost(owner.id, id), ai.maybePost(owner.id, id)]);
      const first = await feed(owner.token);
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({
        onlyForYou: true,
        forwardedPublic: false,
        images: [],
        link: null,
      });
      const post = first[0]!.postId;
      const moments = app.get(MomentsService);
      expect(await moments.getPostVisibleToCharacter(owner.id, post, id)).toMatchObject({
        onlyForYou: true,
      });
      expect(await moments.getPostVisibleToCharacter(owner.id, post, role)).toBeNull();
      expect(await moments.getPost(friend.id, post)).toBeNull();
      expect(
        (
          await db.query(
            `SELECT 1 FROM platform.outbox WHERE event_type='moments.post_created' AND event->'payload'->>'postId'=$1`,
            [post],
          )
        ).rows,
      ).toHaveLength(0);
      clock.advance(86400000);
      await ai.maybePost(owner.id, id);
      expect(await feed(owner.token)).toHaveLength(1);
      expect(gateway).not.toHaveBeenCalled();
    } finally {
      clock.set(before);
      noSource.mockRestore();
      gateway.mockRestore();
      planner.mockRestore();
      billing.mockRestore();
    }
  });

  it('纯图片微博送出原帖卡片，角色临时下架时留下回执等恢复', async () => {
    const result = await submit(key, {
      characterId: role,
      authorNickname: author,
      sourceUrl: post('AbD9'),
      publishedOn,
    }).expect(202);
    const receiptId = MuseWeiboReceipt.parse(result.body).receiptId;
    await db.query("UPDATE characters.characters SET status='unpublished' WHERE id=$1", [role]);
    await muse.sweep();
    expect((await muse.get(receiptId)).state).toBe('blocked');
    await db.query("UPDATE characters.characters SET status='published' WHERE id=$1", [role]);
    clock.advance(5 * 60_000);
    await muse.sweep();
    expect((await muse.get(receiptId)).state).toBe('published');
    const forwarded = (await feed(friend.token)).find((item) => item.link?.url === post('AbD9'));
    expect(forwarded?.images).toEqual([]);
  });

  it('Muse 按顺序共享链接，失败等待，恢复不重复抓图或投递', async () => {
    const images = [
      { url: 'https://wx1.sinaimg.cn/large/synthetic-first.jpg' },
      { url: 'https://wx2.sinaimg.cn/large/synthetic-second.png' },
    ];
    const sharp = (await import('sharp')).default;
    const firstBytes = await sharp({
      create: { width: 540, height: 1080, channels: 3, background: '#235177' },
    })
      .jpeg()
      .toBuffer();
    const secondBytes = await sharp({
      create: { width: 1080, height: 540, channels: 3, background: '#628845' },
    })
      .png()
      .toBuffer();
    const packet = {
      characterId: role,
      authorNickname: author,
      sourceUrl: post('Img2026'),
      publishedOn,
      text: '  今天的原文。\n第二段。 ',
      images,
    };
    let failSecond = true;
    const fetcher = app.get(LinkPreviewService);
    const downloads: string[] = [];
    const fetching = vi.spyOn(fetcher, 'safeFetch').mockImplementation(async (source) => {
      downloads.push(source);
      if (source === images[1]!.url && failSecond) return null;
      const second = source === images[1]!.url;
      return {
        status: 200,
        finalUrl: new URL(source),
        contentType: second ? 'image/png' : 'image/jpeg',
        body: second ? secondBytes : firstBytes,
      };
    });
    try {
      await submit(key, {
        ...packet,
        images: [
          ...images,
          ...Array.from({ length: 8 }, (_, i) => ({
            url: 'https://wx1.sinaimg.cn/large/more' + i + '.jpg',
          })),
        ],
      }).expect(400);
      await submit(key, { ...packet, images: [{ url: 'http://127.0.0.1/private' }] }).expect(400);
      await submit(key, { ...packet, images: [{ url: 'https://example.org/photo.jpg' }] }).expect(
        400,
      );
      const accepted = (await submit(key, packet).expect(202)).body;
      expect(accepted).toMatchObject({
        imageCount: 2,
        storedImageCount: 0,
        lastError: null,
        imageAttempts: 0,
        maxImageAttempts: 6,
      });
      expect((await submit(key, packet).expect(202)).body.receiptId).toBe(accepted.receiptId);
      await submit(key, { ...packet, images: [...images].reverse() }).expect(409);
      await submit(key, { ...packet, images: [] }).expect(409);
      await Promise.all([muse.sweep(), muse.sweep()]);
      const waiting = await muse.get(accepted.receiptId);
      expect(waiting).toMatchObject({
        state: 'queued',
        storedImageCount: 1,
        lastError: 'image_fetch_failed',
        failedImageIndex: 2,
        imageAttempts: 1,
      });
      expect((await feed(friend.token)).some((p) => p.link?.url === packet.sourceUrl)).toBe(false);
      failSecond = false;
      clock.advance(5 * 60_000);
      await muse.sweep();
      const completed = await muse.get(accepted.receiptId);
      expect(completed).toMatchObject({
        state: 'published',
        storedImageCount: 2,
        lastError: null,
        imageAttempts: 2,
      });
      const a = (await feed(friend.token)).find((p) => p.link?.url === packet.sourceUrl)!;
      const b = (await feed(disabled.token)).find((p) => p.link?.url === packet.sourceUrl)!;
      expect(a.text).toBe(packet.text);
      expect(a.images).toHaveLength(2);
      expect(a.images).toEqual(b.images);
      expect(a.images).toMatchObject([
        { width: 540, height: 1080 },
        { width: 1080, height: 540 },
      ]);
      const linked = await db.query(
        `SELECT id FROM media.objects WHERE id=ANY($1::uuid[])
        AND storage_key LIKE 'weibo-ref/v1/%' AND thumb_storage_key IS NULL AND owner_id IS NULL AND purpose='weibo_material'`,
        [a.images.map((i) => i.mediaId)],
      );
      expect(linked.rowCount).toBe(2);
      expect(downloads.filter((x) => x === images[0]!.url)).toHaveLength(1);
      expect(downloads.filter((x) => x === images[1]!.url)).toHaveLength(2);
      const reader = app.get<MediaReadPort>(MEDIA_READ_PORT);
      for (const user of [friend, disabled]) {
        for (const [i, image] of a.images.entries()) {
          const object = await reader.getMedia(user.id, image.mediaId);
          const signed = new URL(object.url);
          const main = await request(url)
            .get(signed.pathname + signed.search)
            .expect(200);
          expect(Buffer.compare(main.body, i === 0 ? firstBytes : secondBytes)).toBe(0);
          expect(object.width).toBe(i === 0 ? 540 : 1080);
          expect(object.height).toBe(i === 0 ? 1080 : 540);
          expect(object.thumbnailUrl).toBeTruthy();
          const thumb = new URL(object.thumbnailUrl!);
          const deniedPreview = await request(url)
            .head(thumb.pathname + thumb.search)
            .set('X-Weiban-Public-Photo', '1')
            .expect(404);
          expect(deniedPreview.headers['x-weiban-photo-source']).toBeUndefined();
          expect(deniedPreview.headers['x-weiban-photo-sha256']).toBeUndefined();
          const hint = await request(url)
            .head(signed.pathname + signed.search)
            .set('X-Weiban-Public-Photo', '1')
            .expect(200);
          expect(hint.headers['x-weiban-photo-source']).toBe(images[i]!.url);
          expect(hint.headers['x-weiban-photo-sha256']).toBe(
            createHash('sha256')
              .update(i === 0 ? firstBytes : secondBytes)
              .digest('hex'),
          );
          expect(hint.headers['x-weiban-photo-variant']).toBe('o');
          expect(hint.headers['cache-control']).toContain('no-store');
          expect(hint.headers.location).toBeUndefined();
          expect(main.headers['x-weiban-photo-source']).toBeUndefined();
          await request(url)
            .head(thumb.pathname + '?token=wrong')
            .set('X-Weiban-Public-Photo', '1')
            .expect(403);
          await request(url)
            .get(thumb.pathname + thumb.search)
            .expect(200);
        }
      }
      await muse.sweep();
      await submit(key, packet).expect(202);
      expect(
        (await feed(friend.token)).filter((p) => p.link?.url === packet.sourceUrl),
      ).toHaveLength(1);
      expect(downloads).toHaveLength(3);
    } finally {
      fetching.mockRestore();
    }
  }, 60_000);

  it('受信来源返回临时签名地址时只展示原帖入口，不永久保存参数或阻断整帖', async () => {
    const packet = {
      characterId: role,
      authorNickname: author,
      sourceUrl: post('ImgClean1'),
      publishedOn,
      text: '',
      images: [{ url: 'https://wx1.sinaimg.cn/large/short.jpg' }],
    };
    const fetching = vi.spyOn(app.get(LinkPreviewService), 'safeFetch').mockResolvedValue({
      finalUrl: new URL(packet.images[0]!.url + '?token=synthetic'),
      body: Buffer.from('unused'),
      contentType: 'image/jpeg',
      status: 200,
    });
    try {
      const id = (await submit(key, packet).expect(202)).body.receiptId;
      await muse.sweep();
      await muse.sweep();
      expect(await muse.get(id)).toMatchObject({
        state: 'published',
        lastError: 'image_source_link_only',
        storedImageCount: 0,
      });
      const matches = (await feed(friend.token)).filter((p) => p.link?.url === packet.sourceUrl);
      expect(matches).toHaveLength(1);
      expect(matches[0]!.images).toEqual([]);
      expect(fetching).toHaveBeenCalledTimes(1);
    } finally {
      fetching.mockRestore();
    }
  });
  it('中间一张为临时链接时保留前后图片和原始下标，重复领取不重复发帖', async () => {
    const sharp = (await import('sharp')).default;
    const jpg = await sharp({
      create: { width: 25, height: 25, channels: 3, background: '#467292' },
    })
      .jpeg()
      .toBuffer();
    const images = ['head', 'short', 'last'].map((name) => ({
      url: 'https://wx2.sinaimg.cn/mw2000/' + name + '.jpg',
    }));
    const packet = {
      characterId: role,
      authorNickname: author,
      sourceUrl: post('ImgClean2'),
      publishedOn,
      text: '新的一天',
      images,
    };
    const fetch = vi
      .spyOn(app.get(LinkPreviewService), 'safeFetch')
      .mockImplementation(async (raw) => ({
        finalUrl: new URL(raw + (raw.includes('short') ? '?expires=123' : '')),
        body: Buffer.from(jpg),
        contentType: 'image/jpeg',
        status: 200,
      }));
    try {
      const id = (await submit(key, packet).expect(202)).body.receiptId;
      await muse.sweep();
      await muse.sweep();
      expect(await muse.get(id)).toMatchObject({
        state: 'published',
        imageCount: 3,
        storedImageCount: 2,
        lastError: 'image_source_link_only',
        failedImageIndex: 2,
      });
      const ids = (
        await db.query<{ image_media_ids: (string | null)[] }>(
          'SELECT image_media_ids FROM ai_runtime.muse_weibo_inbox WHERE id=$1',
          [id],
        )
      ).rows[0]!.image_media_ids;
      expect(ids[1]).toBeNull();
      const rows = (await feed(friend.token)).filter((p) => p.link?.url === packet.sourceUrl);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.images.map((i) => i.mediaId)).toEqual([ids[0], ids[2]]);
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      fetch.mockRestore();
    }
  });
  it('图片按稿件最多六次尝试，暂停不计数，并发及重复投稿不会重开失败稿', async () => {
    const packet = {
      characterId: role,
      authorNickname: author,
      sourceUrl: post('AbE9'),
      publishedOn,
      text: '图片尚未准备好。',
      images: [{ url: 'https://wx1.sinaimg.cn/large/permanent-missing.jpg' }],
    };
    const fetcher = app.get(LinkPreviewService);
    const fetching = vi.spyOn(fetcher, 'safeFetch').mockResolvedValue({
      status: 403,
      finalUrl: new URL(packet.images[0]!.url),
      contentType: 'text/plain',
      body: Buffer.from('Forbidden'),
    });
    try {
      const accepted = (await submit(key, packet).expect(202)).body;
      expect(accepted).toMatchObject({ imageAttempts: 0, maxImageAttempts: 6 });
      await db.query("UPDATE characters.characters SET status='unpublished' WHERE id=$1", [role]);
      await muse.sweep();
      clock.advance(5 * 60_000);
      await muse.sweep();
      expect(await muse.get(accepted.receiptId)).toMatchObject({
        state: 'blocked',
        imageAttempts: 0,
      });
      expect(fetching).not.toHaveBeenCalled();
      await db.query("UPDATE characters.characters SET status='published' WHERE id=$1", [role]);
      clock.advance(5 * 60_000);
      for (let attempt = 1; attempt <= 6; attempt++) {
        await Promise.all([muse.sweep(), muse.sweep()]);
        const receipt = await request(url)
          .get(path + '/' + accepted.receiptId)
          .set('Authorization', 'Bearer ' + key)
          .expect(200);
        expect(MuseWeiboReceipt.parse(receipt.body)).toMatchObject({
          state: attempt === 6 ? 'failed' : 'blocked',
          imageAttempts: attempt,
          maxImageAttempts: 6,
          lastError: 'image_http_403',
          failedImageIndex: 1,
          storedImageCount: 0,
        });
        expect(fetching).toHaveBeenCalledTimes(attempt);
        expect(fetching).toHaveBeenLastCalledWith(
          packet.images[0]!.url,
          10 * 1024 * 1024,
          'weibo-image',
        );
        await muse.sweep();
        expect(fetching).toHaveBeenCalledTimes(attempt);
        clock.advance(5 * 60_000);
      }
      expect((await feed(friend.token)).some((p) => p.link?.url === packet.sourceUrl)).toBe(false);
      expect(
        (
          await db.query('SELECT public_update_id FROM ai_runtime.muse_weibo_inbox WHERE id=$1', [
            accepted.receiptId,
          ])
        ).rows[0]?.public_update_id,
      ).toBeNull();
      expect((await submit(key, packet).expect(202)).body).toMatchObject({
        receiptId: accepted.receiptId,
        state: 'failed',
        imageAttempts: 6,
      });
      clock.advance(24 * 3600_000);
      await muse.sweep();
      expect(fetching).toHaveBeenCalledTimes(6);
    } finally {
      await db.query("UPDATE characters.characters SET status='published' WHERE id=$1", [role]);
      fetching.mockRestore();
    }
  });

  it('第六次图片任务崩溃后，租约到期明确失败并保留最后的具体错误', async () => {
    const packet = {
      characterId: role,
      authorNickname: author,
      sourceUrl: post('AbF9'),
      publishedOn,
      text: '等待原图。',
      images: [{ url: 'https://wx1.sinaimg.cn/large/interrupted.jpg' }],
    };
    const accepted = (await submit(key, packet).expect(202)).body;
    await db.query(
      `UPDATE ai_runtime.muse_weibo_inbox SET image_attempts=6,image_lease_id=$2,
       image_lease_until=$3,last_error='image_http_404' WHERE id=$1`,
      [accepted.receiptId, randomUUID(), new Date(clock.nowMs() + 5 * 60_000)],
    );
    const fetching = vi.spyOn(app.get(LinkPreviewService), 'safeFetch');
    try {
      await muse.sweep();
      expect(await muse.get(accepted.receiptId)).toMatchObject({
        state: 'queued',
        imageAttempts: 6,
      });
      clock.advance(5 * 60_000);
      await Promise.all([muse.sweep(), muse.sweep()]);
      expect(await muse.get(accepted.receiptId)).toMatchObject({
        state: 'failed',
        imageAttempts: 6,
        lastError: 'image_http_404',
        failedImageIndex: 1,
      });
      expect(fetching).not.toHaveBeenCalled();
      expect(
        (
          await db.query(
            'SELECT image_lease_id,image_lease_until FROM ai_runtime.muse_weibo_inbox WHERE id=$1',
            [accepted.receiptId],
          )
        ).rows[0],
      ).toEqual({ image_lease_id: null, image_lease_until: null });
      const noError = (await submit(key, { ...packet, sourceUrl: post('AbG9') }).expect(202)).body;
      await db.query(
        `UPDATE ai_runtime.muse_weibo_inbox SET image_attempts=6,image_lease_id=$2,
         image_lease_until=$3 WHERE id=$1`,
        [noError.receiptId, randomUUID(), clock.now()],
      );
      await muse.sweep();
      expect(await muse.get(noError.receiptId)).toMatchObject({
        state: 'failed',
        imageAttempts: 6,
        lastError: 'image_attempt_interrupted',
        failedImageIndex: 1,
      });
      expect(fetching).not.toHaveBeenCalled();
    } finally {
      fetching.mockRestore();
    }
  });

  it('微博图片引用纠正 JPEG 方向，保留小动图和 WebP，重试使用同一对象', async () => {
    const sharp = (await import('sharp')).default;
    const pixels = Buffer.concat([Buffer.alloc(40 * 30 * 3, 20), Buffer.alloc(40 * 30 * 3, 210)]);
    const gif = await sharp(pixels, { raw: { width: 40, height: 60, channels: 3, pageHeight: 30 } })
      .gif({ loop: 0, delay: [80, 120] })
      .toBuffer();
    expect((await sharp(gif, { animated: true }).metadata()).pages).toBe(2);
    const jpeg = await sharp({
      create: { width: 900, height: 700, channels: 3, background: '#316359' },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const webp = await sharp({
      create: { width: 800, height: 500, channels: 3, background: '#453267' },
    })
      .webp()
      .toBuffer();
    const system = app.get<MediaSystemPort>(MEDIA_SYSTEM_PORT);
    for (const [mime, bytes] of [
      ['image/jpeg', jpeg],
      ['image/gif', gif],
      ['image/webp', webp],
    ] as const) {
      const input = {
        ownerUserId: null,
        purpose: 'weibo_material' as const,
        bytes,
        mimeType: mime,
        originalWeiboImageKey: createHash('sha256').update(bytes).digest('hex'),
        weiboSourceUrl: 'https://wx2.sinaimg.cn/mw2000/photo.' + mime.slice(6),
      };
      const made = await system.putObject(input);
      expect((await system.putObject(input)).mediaId).toBe(made.mediaId);
      const image = await app.get<MediaReadPort>(MEDIA_READ_PORT).getMedia(friend.id, made.mediaId);
      const original = new URL(image.url);
      const content = await request(url)
        .get(original.pathname + original.search)
        .expect(200);
      if (mime !== 'image/jpeg') {
        expect(Buffer.compare(content.body, bytes)).toBe(0);
        expect(content.headers['content-type']).toContain(mime);
      }
      if (mime === 'image/jpeg') {
        expect(content.headers['content-type']).toContain('image/webp');
        expect((await sharp(content.body).metadata()).exif).toBeUndefined();
        expect([made.width, made.height]).toEqual([700, 900]);
        const thumb = new URL(image.thumbnailUrl!);
        const downloaded = await request(url)
          .get(thumb.pathname + thumb.search)
          .expect(200);
        const dimensions = await sharp(downloaded.body).metadata();
        expect(dimensions.width).toBeLessThan(dimensions.height!);
      }
    }
  });

  it('公共草稿按旧比例只选一次图，多位好友复用平台媒体，历史上限和图库失败都保留文字', async () => {
    const characterId = 'e2f3ccbe-1e77-4fd5-b29c-8728ab4e89d2';
    const profile = {
      display_name: '风景合成角色',
      moment_profile_json: { frequency_per_week: [7, 7], image_ratio: 0.3 },
    };
    await db.query(
      `INSERT INTO characters.characters
       (id,kind,status,name,search_text,basis,age_setting,child_appearance,child_features_detected,checks,legacy_card,created_at,updated_at)
       SELECT $1,'preset','published',$2,$2,'original','adult',false,false,checks,$3,$4,$4 FROM characters.characters WHERE id=$5`,
      [characterId, profile.display_name, JSON.stringify(profile), clock.now(), role],
    );
    const first = await account();
    const second = await account();
    await contact(first.id, characterId);
    await contact(second.id, characterId);
    const service = app.get(MomentsAiService);
    const gallery = vi.spyOn(app.get(PublicMomentPhotos), 'pick');
    const generator = vi
      .spyOn(app.get<ModelGatewayPlatformPort>(MODEL_PLATFORM_GATEWAY_PORT), 'generatePlatformText')
      .mockImplementation(async () => ({
        ok: true,
        value: {
          text: '给今天的晚风记上一笔。' + clock.now().getUTCDate(),
          modelKey: 'synthetic-model',
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 8, estimated: false },
          chargedMicros: 0,
          latencyMs: 1,
          usageRecordId: randomUUID(),
        },
      }));
    let cursor = Date.parse('2026-12-01T14:17:00Z'); // 22:17 上海时间，已到所有有效发帖窗口。
    function nextDay(selected: boolean) {
      for (;;) {
        cursor += 86400_000;
        const date = new Date(cursor).toISOString().slice(0, 10);
        if (publicMomentPhotoDraw(characterId, date).chance < 0.3 === selected) {
          clock.set(cursor);
          return date;
        }
      }
    }
    async function draft(date: string) {
      return (
        await db.query<{ photo: { mediaId: string } | null }>(
          "SELECT photo FROM ai_runtime.public_moment_drafts WHERE character_id=$1 AND local_date=$2 AND status='ready'",
          [characterId, date],
        )
      ).rows[0];
    }
    try {
      const selected = nextDay(true);
      await service.runForUser(first.id);
      await Promise.all([service.runForUser(first.id), service.runForUser(second.id)]);
      const a = (await feed(first.token))[0]!;
      const b = (await feed(second.token))[0]!;
      expect(generator).toHaveBeenCalledTimes(1);
      expect(gallery).toHaveBeenCalledTimes(1);
      expect(a.images).toHaveLength(1);
      const mediaId = a.images[0]!.mediaId;
      expect(b.images[0]?.mediaId).toBe(mediaId);
      expect(a.link).toBeNull();
      expect(b.link).toBeNull();
      expect((await draft(selected))?.photo).toMatchObject({
        mediaId,
        sourceUrl: expect.stringMatching(/^https:\/\//),
        creator: expect.stringMatching(/\S/),
        license: 'CC0-1.0',
      });
      const media = app.get<MediaReadPort>(MEDIA_READ_PORT);
      for (const user of [first, second]) {
        const image = await media.getMedia(user.id, mediaId);
        const signed = new URL(image.url);
        await request(url)
          .get(signed.pathname + signed.search)
          .expect(200)
          .expect('Content-Type', /image\/webp/);
      }
      expect(
        (await db.query('SELECT owner_id, purpose FROM media.objects WHERE id=$1', [mediaId])).rows,
      ).toEqual([{ owner_id: null, purpose: 'card_template' }]);

      const limited = nextDay(true); // 1/1 已带图，保护上限跳过本稿配图。
      await service.runForUser(first.id);
      expect((await draft(limited))?.photo).toBeNull();
      const before = gallery.mock.calls.length;
      const unselected = nextDay(false);
      await service.runForUser(first.id);
      expect((await draft(unselected))?.photo).toBeNull();
      expect(gallery.mock.calls.length).toBe(before);
      nextDay(false);
      await service.runForUser(first.id); // 1/4 已带图，具备配图余额。
      gallery.mockRejectedValueOnce(new Error('unavailable gallery'));
      const missing = nextDay(true);
      await service.runForUser(first.id);
      expect((await draft(missing))?.photo).toBeNull();
      await service.runForUser(second.id);
      expect((await feed(second.token))[0]?.images).toEqual([]);
    } finally {
      generator.mockRestore();
      gallery.mockRestore();
    }
  });
});
