import 'reflect-metadata';
import { randomUUID, randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuthResponse, PersonalVoice, type ModelGatewayMediaPort } from '@weiban/contracts';
import request from 'supertest';
import { afterAll, beforeAll, it, expect, vi } from 'vitest';
import { MediaAiService } from '../src/modules/ai-runtime/testing.js';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/main.js';
import { PersonalVoiceStore } from '../src/modules/media/index.js';
import {
  MediaService,
  MediaAssetService,
  encodePersonalVoice,
  personalVoicePcm,
} from '../src/modules/media/testing.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import { ScenarioService } from '../src/modules/model-access/testing.js';
import { MODEL_GATEWAY_MEDIA_PORT } from '../src/modules/model-access/index.js';
import { DATABASE, TestClock, type Database } from '../src/platform/index.js';
import { NestPinoLogger } from '../src/platform/logging/nest-logger.js';
import { describeDb, resetTestDatabase, roundTripMigration } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';

function wave(ms = 20000) {
  const n = ms * 48;
  const data = Buffer.alloc(44 + n);
  data.write('RIFF');
  data.writeUInt32LE(36 + n, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(24000, 24);
  data.writeUInt32LE(48000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(n, 40);
  for (let i = 0; i < n; i += 2) data.writeInt16LE(Math.round(2000 * Math.sin(i * 0.03)), 44 + i);
  return data;
}
it('规范录音精确处理边界，拒绝超长、伪装容器、尾巴与静音', () => {
  expect(personalVoicePcm(wave(3000)).durationMs).toBe(3000);
  expect(personalVoicePcm(wave()).durationMs).toBe(20000);
  for (const invalid of [
    wave(2999),
    wave(20001),
    wave(5000).fill(0, 44),
    wave(3300).fill(0, 4, 8),
    wave(3310).fill(2, 22, 24),
    Buffer.from('not audio'),
    Buffer.concat([wave(3000), Buffer.alloc(2)]),
  ]) {
    expect(() => personalVoicePcm(invalid)).toThrow();
  }
});

describeDb('专属音色：真实 PG、授权、并发、加密、删除，流量留在本机', () => {
  const clock = new TestClock('2026-12-30T09:00:00Z');
  const characterId = randomUUID(),
    otherId = randomUUID(),
    { logger } = captureLogger();
  let db: Database, app: INestApplication, url: string, store: PersonalVoiceStore;
  let a: { id: string; token: string }, b: typeof a;
  let available = true;
  const capability = vi.fn(async () => (available ? ('ready' as const) : ('unavailable' as const)));
  async function account() {
    const cmd = app.get(IdentityCommands);
    const username = 'sound_' + randomBytes(5).toString('hex'),
      password = randomBytes(24).toString('base64url');
    const id = await cmd.createAdmin(username, password);
    await cmd.setRole(username, 'user');
    const login = await request(url)
      .post('/api/v1/auth/login')
      .send({
        username,
        password,
        device: { platform: 'web', name: 'synthetic', appVersion: '1', timeZone: 'Asia/Shanghai' },
        kind: 'app',
      })
      .expect(200);
    return { id, token: AuthResponse.parse(login.body).session.token };
  }
  const path = (id: string = characterId) => '/api/v1/characters/' + id + '/personal-voice';
  const patch = (u: typeof a, id: string, voiceId: string | null) =>
    request(url)
      .patch('/api/v1/characters/' + id + '/companion-settings')
      .set('Authorization', 'Bearer ' + u.token)
      .send({ voiceId });
  const send = (u: typeof a, id = characterId, bytes = wave(), consented = true) =>
    request(url)
      .post(path(id))
      .set('Authorization', 'Bearer ' + u.token)
      .query(consented ? { authorization: 'adult_consent_v1' } : {})
      .attach('file', bytes, 'sample.wav');
  const erase = (u: typeof a, id: string, voiceId: string) =>
    request(url)
      .delete(path(id) + '/' + voiceId)
      .set('Authorization', 'Bearer ' + u.token);
  beforeAll(async () => {
    await resetTestDatabase();
    await roundTripMigration('0197_personal_voice');
    const config = testConfig({ HTTP_TRUST_PROXY: 'true' });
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
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    db = app.get(DATABASE);
    store = app.get(PersonalVoiceStore);
    vi.spyOn(store, 'ready').mockResolvedValue(true);
    const encoder = process.env.WB_TEST_FFMPEG;
    // CI 未配置 ffmpeg 时单独验证 HTTP/PG。启用编码器时走实际管道。
    vi.spyOn(store, 'encode').mockImplementation(async (bytes) => {
      if (encoder) return encodePersonalVoice(bytes, encoder);
      const { durationMs } = personalVoicePcm(bytes);
      return { durationMs, bytes: Buffer.alloc(120000, 73) };
    });
    vi.spyOn(
      app.get<ModelGatewayMediaPort>(MODEL_GATEWAY_MEDIA_PORT),
      'personalVoiceAvailable',
    ).mockImplementation(capability);
    a = await account();
    b = await account();
    for (const id of [characterId, otherId]) {
      await db.query(
        `INSERT INTO characters.characters
        (id,owner_id,kind,status,name,search_text,basis,age_setting,child_appearance,child_features_detected,checks,legacy_card,created_at,updated_at)
        VALUES ($1,NULL,'preset','published','测试角色','测试角色','original','adult',false,false,$2,$3,$4,$4)`,
        [
          id,
          JSON.stringify({
            revision: 1,
            requiredFieldsComplete: false,
            personaStabilityPassed: false,
            hardBoundaryCasesPassed: false,
            hasFallbackGreeting: false,
            checked: false,
          }),
          JSON.stringify({ display_name: '测试角色' }),
          clock.now(),
        ],
      );
      for (const user of [a, b]) {
        await db.query(
          `INSERT INTO contacts.contacts
        (id,user_id,character_id,status,request_id,acceptance_mode,accept_after,known_since,added_at,relationship_type,conversation_id)
        VALUES($1,$2,$3,'active',$4,'new',$5,'2026-12-30',$5,'friend',$6)`,
          [randomUUID(), user.id, id, randomUUID(), clock.now(), randomUUID()],
        );
      }
    }
  }, 90000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
  });
  it('同名角色各有自己的音色和试听，跨角色或全局写入无效；换绑后旧偏好不参与合成', async () => {
    const list = (id: string) =>
      request(url)
        .get('/api/v1/characters/' + id + '/voices')
        .set('Authorization', 'Bearer ' + a.token);
    await request(url)
      .get('/api/v1/characters/' + characterId + '/voices')
      .expect(401);
    await list(randomUUID()).expect(404);
    const sample = await app
      .get(MediaService)
      .upload(a.id, 'voice_sample', { buffer: wave(5000), mimetype: 'audio/wav' }, { admin: true });
    const [qwen, mimo, other, orphan, plain] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ] as const;
    const voices = [
      [qwen, '小夏 - 千问', 'qwen-audio', 'demo-qwen', sample.mediaId, ['legacy', 'clone']],
      [
        mimo,
        '小夏 / MiMo Clone',
        'mimo-v2',
        'mimo-reference:' + sample.mediaId,
        sample.mediaId,
        ['legacy', 'clone'],
      ],
      [other, '小冬 - Qwen', 'qwen-audio', 'demo-other', null, []],
      [
        orphan,
        '孤立 - MiMo Clone',
        'mimo-v2',
        'mimo-reference:' + randomUUID(),
        null,
        ['legacy', 'clone'],
      ],
      [plain, '通用', 'system', 'system', null, []],
    ] as const;
    for (const [id, name, model, key, sampleId, tags] of voices)
      await db.query(
        `INSERT INTO media.voices
        (id,name,model_key,provider_voice_key,sample_media_id,tags,enabled,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,true,now(),now())`,
        [id, name, model, key, sampleId, JSON.stringify(tags)],
      );
    const bind = (id: string, voice: string) =>
      db.query(
        `INSERT INTO characters.default_voices
      (character_id,voice_id,updated_at) VALUES($1,$2,now())
      ON CONFLICT(character_id) DO UPDATE SET voice_id=excluded.voice_id`,
        [id, voice],
      );
    await bind(characterId, qwen);
    await bind(otherId, other);
    const main = await list(characterId).expect(200);
    expect(main.body.items.map((v: { name: string }) => v.name).sort()).toEqual([
      'MIMO / 小夏',
      '千问 / 小夏',
    ]);
    expect(main.body.items).toEqual([
      expect.objectContaining({ tags: [], sampleUrl: expect.any(String) }),
      expect.objectContaining({ tags: [], sampleUrl: expect.any(String) }),
    ]);
    const second = await list(otherId).expect(200);
    expect(second.body.items).toEqual([
      expect.objectContaining({ voiceId: other, name: '千问 / 小冬' }),
    ]);
    expect(second.text).not.toContain(sample.mediaId);
    const generic = await request(url)
      .get('/api/v1/voices')
      .set('Authorization', 'Bearer ' + a.token)
      .expect(200);
    expect(generic.body.items).toEqual([expect.objectContaining({ voiceId: plain })]);
    await patch(a, characterId, mimo).expect(200);
    for (const id of [qwen, mimo, orphan]) await patch(a, otherId, id).expect(400);
    await request(url)
      .patch('/api/v1/me/companion-defaults')
      .set('Authorization', 'Bearer ' + a.token)
      .send({ voiceId: mimo })
      .expect(400);
    const ai = app.get(MediaAiService);
    expect(await ai.resolveVoice(characterId, mimo)).toBe(mimo);
    expect(await ai.resolveVoice(otherId, mimo)).toBe(other);
    expect(await ai.resolveVoice(otherId, null, 'demo-qwen')).toBe(other);
    await bind(characterId, plain);
    await bind(otherId, qwen);
    const get = await request(url)
      .get('/api/v1/characters/' + characterId + '/companion-settings')
      .set('Authorization', 'Bearer ' + a.token)
      .expect(200);
    expect(get.body.voiceId).toBeNull();
    expect(await ai.resolveVoice(characterId, mimo)).toBe(plain);
    await patch(a, characterId, mimo).expect(400);
    await patch(a, characterId, null).expect(200);
    await db.query('DELETE FROM characters.default_voices WHERE character_id IN ($1,$2)', [
      characterId,
      otherId,
    ]);
    await db.query('DELETE FROM media.voices WHERE id=ANY($1::uuid[])', [voices.map((v) => v[0])]);
  });
  it('只在用户仍选择 MiMo 复刻时允许转换旧样音，角色优先，清空偏好后失效', async () => {
    const scenarios = app.get(ScenarioService);
    const key = 'xiaomi/mimo-v2.5-tts-voiceclone';
    const check = async (expected: boolean) => {
      expect(await scenarios.isPlatformReferenceSelected(a.id, characterId)).toBe(expected);
      expect(
        await db.transaction((tx) => scenarios.isPlatformReferenceSelected(a.id, characterId, tx)),
      ).toBe(expected);
    };
    await check(false);
    try {
      await db.query(
        "INSERT INTO model_access.scenario_selections(user_id,scenario,model_key,updated_at) VALUES($1,'voice_message',$2,now())",
        [a.id, key],
      );
      await check(true);
      await db.query(
        "INSERT INTO model_access.character_scenario_overrides(user_id,character_id,scenario,model_key,updated_at) VALUES($1,$2,'voice_message','qwen',now())",
        [a.id, characterId],
      );
      await check(false);
    } finally {
      await db.query(
        "DELETE FROM model_access.character_scenario_overrides WHERE user_id=$1 AND scenario='voice_message'",
        [a.id],
      );
      await db.query(
        "DELETE FROM model_access.scenario_selections WHERE user_id=$1 AND scenario='voice_message'",
        [a.id],
      );
    }
    await check(false);
  });

  it('只有千问绑定的旧角色可用本角色唯一的平台样音交给 MiMo，不跨角色或复用已停用项', async () => {
    const assets = app.get(MediaAssetService);
    const sample = await app
      .get(MediaService)
      .upload(a.id, 'voice_sample', { buffer: wave(3600), mimetype: 'audio/wav' }, { admin: true });
    const qwen = randomUUID(),
      other = randomUUID(),
      key = 'xiaomi/mimo-v2.5-tts-voiceclone';
    const insert = (id: string, enabled: boolean) =>
      db.query(
        `INSERT INTO media.voices (id,name,tags,sample_media_id,provider_voice_key,model_key,enabled,created_at,updated_at)
      VALUES ($1,'测试音色','["legacy"]',$2,$3,'qwen-audio-3.0-tts-plus',$4,now(),now())`,
        [id, sample.mediaId, 'platform-' + id, enabled],
      );
    await insert(qwen, true);
    await db.query(
      'INSERT INTO characters.default_voices (character_id,voice_id,updated_at) VALUES($1,$2,now())',
      [characterId, qwen],
    );
    try {
      expect(await assets.messageVoiceId(characterId, qwen, key)).toBe(qwen);
      expect(await assets.messageVoiceId(otherId, qwen, key)).toBeNull();
      // 普通 MiMo 不能用参考录音，保留旧槽位播放，不进行 MiMo 复刻。
      expect(await assets.messageVoiceId(characterId, qwen, 'xiaomi/mimo-v2.5-tts')).toBe(qwen);
      expect(
        await assets.messageVoiceId(
          characterId,
          qwen,
          'xiaomi/mimo-v2.5-tts',
          undefined,
          sample.mediaId,
        ),
      ).toBeNull();
      await db.query(
        'INSERT INTO characters.default_voices (character_id,voice_id,updated_at) VALUES($1,$2,now())',
        [otherId, qwen],
      );
      expect(await assets.messageVoiceId(characterId, qwen, key)).toBeNull();
      expect(await assets.messageVoiceId(otherId, qwen, key)).toBeNull();
      await db.query('DELETE FROM characters.default_voices WHERE character_id=$1', [otherId]);
      expect(
        await assets.messageVoiceId(characterId, qwen, key, undefined, randomUUID()),
      ).toBeNull();
      await db.query("UPDATE media.objects SET state='pending' WHERE id=$1", [sample.mediaId]);
      expect(await assets.messageVoiceId(characterId, qwen, key)).toBeNull();
      await db.query("UPDATE media.objects SET state='ready',size_bytes=7340033 WHERE id=$1", [
        sample.mediaId,
      ]);
      expect(await assets.messageVoiceId(characterId, qwen, key)).toBeNull();
      await db.query('UPDATE media.objects SET size_bytes=$2 WHERE id=$1', [
        sample.mediaId,
        wave(3600).length,
      ]);
      expect(
        await db.transaction((tx) =>
          assets.messageVoiceId(characterId, qwen, key, tx, sample.mediaId),
        ),
      ).toBe(qwen);
      await insert(other, false);
      expect(await assets.messageVoiceId(characterId, qwen, key)).toBeNull();
      expect(await assets.messageVoiceId(characterId, qwen, 'qwen-audio-3.0-tts-plus')).toBe(qwen);
    } finally {
      await db.query('DELETE FROM characters.default_voices WHERE character_id IN ($1,$2)', [
        characterId,
        otherId,
      ]);
      await db.query('DELETE FROM media.voices WHERE id IN ($1,$2)', [qwen, other]);
    }
  });
  it.each(['qwen', 'mimo'])(
    '旧卡从 %s 找同源音色时，重复键、异角占用都拒绝列表和写入',
    async (source) => {
      const sample = await app
        .get(MediaService)
        .upload(
          a.id,
          'voice_sample',
          { buffer: wave(4200), mimetype: 'audio/wav' },
          { admin: true },
        );
      const qwen = randomUUID(),
        mimo = randomUUID(),
        duplicate = randomUUID();
      const model = 'demo-old-qwen',
        key = 'old-q-' + randomUUID(),
        ref = 'mimo-reference:' + sample.mediaId;
      const [baseKey, peerId, baseId]: [string, string, string] =
        source === 'qwen' ? [key, mimo, qwen] : [ref, qwen, mimo];
      const insert = async (id: string, provider: string, media: string | null) => {
        await db.query(
          `INSERT INTO media.voices (id,name,model_key,provider_voice_key,sample_media_id,tags,enabled,created_at,updated_at)
        VALUES ($1,'同名测试',$2,$3,$4,'["legacy","clone"]',true,now(),now())`,
          [id, provider === key ? model : 'xiaomi/mimo', provider, media],
        );
      };
      const legacy = (voice: string | null) =>
        db.query('UPDATE characters.characters SET legacy_card=$1 WHERE id=$2', [
          JSON.stringify({ display_name: '测试角色', qwen_voice_id: voice }),
          characterId,
        ]);
      const list = async (id = characterId) =>
        (
          await request(url)
            .get('/api/v1/characters/' + id + '/voices')
            .set('Authorization', 'Bearer ' + a.token)
            .expect(200)
        ).body.items as { voiceId: string }[];
      const ai = app.get(MediaAiService);
      try {
        await insert(qwen, key, sample.mediaId);
        await insert(mimo, ref, sample.mediaId);
        await legacy(baseKey);
        expect((await list()).map((v) => v.voiceId).sort()).toEqual([qwen, mimo].sort());
        await patch(a, characterId, peerId).expect(200);
        await patch(a, characterId, null).expect(200);
        await insert(duplicate, baseKey, null);
        expect(await list()).toEqual([]);
        await patch(a, characterId, peerId).expect(400);
        expect(await ai.resolveVoice(characterId, peerId)).toBeNull();
        await db.query('DELETE FROM media.voices WHERE id=$1', [duplicate]);
        await db.query(
          'INSERT INTO characters.default_voices (character_id,voice_id,updated_at) VALUES($1,$2,now())',
          [otherId, peerId],
        );
        expect(await list()).toEqual([]);
        await patch(a, characterId, baseId).expect(400);
        await patch(a, characterId, peerId).expect(400);
        expect(await ai.resolveVoice(characterId, baseId)).toBeNull();
        expect((await list(otherId)).map((v) => v.voiceId)).toContain(peerId);
      } finally {
        await legacy(null);
        await db.query('DELETE FROM characters.default_voices WHERE character_id=$1', [otherId]);
        await db.query('DELETE FROM media.voices WHERE id=ANY($1::uuid[])', [
          [duplicate, qwen, mimo],
        ]);
      }
    },
  );
  it('只有旧卡登记、未带迁移标签的音色不进入通用列表，退役键可用普通音色', async () => {
    const held = randomUUID(),
      plain = randomUUID();
    try {
      await db.query(
        `INSERT INTO media.voices (id,name,model_key,provider_voice_key,tags,enabled,created_at,updated_at)
        VALUES ($1,'旧角色','qwen','old-no-tag','[]',true,now(),now()),
          ($2,'通用','system','generic-test','[]',true,now(),now())`,
        [held, plain],
      );
      await db.query(
        `UPDATE characters.characters SET legacy_card=jsonb_build_object('display_name','测试角色','voice_json','{"voiceId":"old-no-tag"}') WHERE id=$1`,
        [characterId],
      );
      await db.query(
        `UPDATE characters.characters SET legacy_card=jsonb_build_object('display_name','测试角色','cartesia_voice_id','retired-id') WHERE id=$1`,
        [otherId],
      );
      const read = async (path: string) =>
        (
          await request(url)
            .get(path)
            .set('Authorization', 'Bearer ' + a.token)
            .expect(200)
        ).body.items;
      expect(await read('/api/v1/voices')).toEqual([expect.objectContaining({ voiceId: plain })]);
      expect(await read('/api/v1/characters/' + characterId + '/voices')).toEqual([
        expect.objectContaining({ voiceId: held }),
      ]);
      expect(await read('/api/v1/characters/' + otherId + '/voices')).toEqual([
        expect.objectContaining({ voiceId: plain }),
      ]);
      await patch(a, otherId, held).expect(400);
      await patch(a, otherId, plain).expect(200);
      await patch(a, otherId, null).expect(200);
    } finally {
      await db.query(
        `UPDATE characters.characters SET legacy_card='{"display_name":"测试角色"}' WHERE id IN ($1,$2)`,
        [characterId, otherId],
      );
      await db.query('DELETE FROM media.voices WHERE id IN ($1,$2)', [held, plain]);
    }
  });
  it('必须登录、确认授权、是当前好友且编码有效，异常状态禁止新增', async () => {
    await request(url).get(path()).expect(401);
    await send(a, characterId, wave(5000), false).expect(400);
    await send(a, randomUUID(), wave(5000)).expect(404);
    await send(a, characterId, wave(5000).fill(0, 44)).expect(400);
    await send(a, characterId, wave(20001)).expect(413);
    available = false;
    try {
      await send(a).expect(503);
    } finally {
      available = true;
    }
    expect(await store.info(a.id, characterId)).toBeNull();
  });
  it('固定官方复刻线路，试听不要求选用，换选、撤回或下架后不再发起请求', async () => {
    const scenarios = app.get(ScenarioService);
    const model = 'mimo-v2.5-tts-voiceclone',
      key = 'xiaomi/' + model;
    const baseUrl = 'https://api.xiaomimimo.com/v1',
      upstream = randomUUID();
    const first = PersonalVoice.parse((await send(b, otherId, wave(5100)).expect(201)).body);
    const preview = (u: typeof b, id = otherId) =>
      request(url)
        .post(path(id) + '/' + first.voiceId + '/preview')
        .set('Authorization', 'Bearer ' + u.token);
    await request(url)
      .post(path(otherId) + '/' + first.voiceId + '/preview')
      .expect(401);
    await preview(a).expect(404);
    await preview(b, characterId).expect(404);
    await preview(b).send({ text: '自带文本' }).expect(400);
    await preview(b).query({ voice: '自带录音' }).expect(400);
    await preview(b).attach('file', wave(3000), 'file.wav').expect(400);
    await preview(b).expect(503);
    available = false;
    try {
      await patch(b, otherId, first.voiceId).expect(400);
      expect(await store.selected(b.id, otherId, first.voiceId)).toBe(false);
    } finally {
      available = true;
    }
    await db.query(
      `INSERT INTO model_access.upstreams(id,name,kind,base_url,secret_ciphertext,display_prefix,display_suffix,status,status_changed_at,created_at,updated_at)
      VALUES($1,'synthetic','openai_compatible',$2,'\\x00','','','active',now(),now(),now())`,
      [upstream, baseUrl],
    );
    await db.query(
      `INSERT INTO model_access.model_catalog(model_key,display_name,vendor_name,upstream_id,upstream_model_id,capabilities,tags,sort_order,default_for,enabled,created_at,updated_at,scenarios,billing_bounds)
      VALUES($1,$1,'synthetic',$2,$3,'{voice_output}','{}',0,'{}',true,now(),now(),'{voice_message}',$4)`,
      [
        key,
        upstream,
        model,
        JSON.stringify({
          format: 'billing-bounds-v1',
          tts: { maxTextBytes: 8000, counting: 'codepoints' },
        }),
      ],
    );
    const route = await scenarios.personalVoiceRoute();
    if (!route) throw new Error('没有测试复刻线路');
    const start = vi.fn().mockResolvedValue('sent');
    const attempt = () =>
      scenarios.startPersonalVoice(
        route,
        (tx) => store.lockForSpeech(tx, b.id, otherId, first.voiceId),
        start,
      );
    expect(await attempt()).toBeNull();
    const gateway = app.get(MODEL_GATEWAY_MEDIA_PORT) as {
      synthesizePersonal: (
        route: object,
        target: object,
        adapter: object,
        input: object,
      ) => Promise<{ ok: boolean }>;
      withTarget: (
        route: unknown,
        call: (target: object, adapter: object) => Promise<unknown>,
      ) => Promise<unknown>;
    };
    const reply = {
      ok: true,
      value: { bytes: wave(1000), mimeType: 'audio/wav', durationMs: 1000 },
    };
    const synthesize = vi.fn().mockResolvedValue(reply);
    const target = vi
      .spyOn(gateway, 'withTarget')
      .mockImplementation(async (_route, call) => call({ baseUrl, model }, { synthesize }));
    const softDelete = () =>
      db.query(
        "UPDATE contacts.contacts SET status='deleted', deleted_at=now(), purge_after=now()+interval '30 days' WHERE user_id=$1 AND character_id=$2",
        [b.id, otherId],
      );
    const restore = () =>
      db.query(
        "UPDATE contacts.contacts SET status='active', deleted_at=NULL, purge_after=NULL, request_id=$3 WHERE user_id=$1 AND character_id=$2",
        [b.id, otherId, randomUUID()],
      );
    const dispatch = vi.fn().mockResolvedValue(reply);
    const personalMessage = () =>
      gateway.synthesizePersonal(
        route,
        { baseUrl, model },
        { synthesize: dispatch },
        {
          use: 'message',
          userId: b.id,
          characterId: otherId,
          voiceId: first.voiceId,
          text: '测试',
          format: 'wav',
        },
      );
    try {
      // 在实际两个短事务之间撤权。没有发出请求，用户和平台的计数都应回到零。
      target.mockImplementationOnce(async (_route, call) => {
        await softDelete();
        return call({ baseUrl, model }, { synthesize });
      });
      await preview(b).expect(404);
      await restore();
      expect(synthesize).not.toHaveBeenCalled();
      expect(
        (
          await db.query(
            "SELECT count,minute_count FROM model_access.platform_purpose_limits WHERE purpose='personal_voice_preview' AND user_id=$1",
            [b.id],
          )
        ).rows,
      ).toEqual([{ count: 0, minute_count: 0 }]);
      expect(
        (
          await db.query(
            "SELECT count FROM model_access.web_tool_limits WHERE key LIKE 'personal_voice_preview:global:%'",
          )
        ).rows,
      ).toEqual([{ count: 0 }, { count: 0 }]);
      const audit = await db.query<{ action: string; actor_id: string | null; details: object }>(
        "SELECT action,actor_id,details FROM platform.audit_log WHERE module='model_access' AND action LIKE 'personal_voice_preview.%' ORDER BY action",
      );
      expect(audit.rows.map((r) => r.action)).toEqual([
        'personal_voice_preview.cancelled',
        'personal_voice_preview.reserved',
      ]);
      for (const row of audit.rows) {
        expect(row.actor_id).toBeNull();
        expect(row.details).toEqual({
          day: '2026-12-30',
          ttsChars: 10,
          billedTo: 'platform',
          dailyLimit: 1000,
        });
      }
      const heard = await preview(b).expect(200).expect('Cache-Control', 'private, no-store');
      expect(heard.body).toEqual({ audioBase64: wave(1000).toString('base64') });
      expect(await store.selected(b.id, otherId, first.voiceId)).toBe(false);
      expect(await attempt()).toBeNull();
      expect((await personalMessage()).ok).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      const globalDay = 'personal_voice_preview:global:day';
      const other = PersonalVoice.parse((await send(a, otherId, wave(3500)).expect(201)).body);
      try {
        await db.query('UPDATE model_access.web_tool_limits SET count=1000 WHERE key=$1', [
          globalDay,
        ]);
        await request(url)
          .post(path(otherId) + '/' + other.voiceId + '/preview')
          .set('Authorization', 'Bearer ' + a.token)
          .expect(429);
        await preview(b).expect(429);
        expect(
          (
            await db.query(
              "SELECT count FROM model_access.platform_purpose_limits WHERE purpose='personal_voice_preview' AND user_id=$1",
              [a.id],
            )
          ).rows,
        ).toHaveLength(0);
      } finally {
        await db.query('UPDATE model_access.web_tool_limits SET count=1 WHERE key=$1', [globalDay]);
        await erase(a, otherId, other.voiceId).expect(204);
      }
      const burst = await Promise.all([preview(b), preview(b), preview(b)]);
      expect(burst.map((r) => r.status).sort()).toEqual([200, 200, 429]);
      expect(synthesize).toHaveBeenCalledTimes(3);
      expect(
        (await db.query('SELECT 1 FROM model_access.usage_records WHERE user_id=$1', [b.id])).rows,
      ).toHaveLength(0);
      await patch(b, otherId, first.voiceId).expect(200);
      expect(await attempt()).toBe('sent');
      expect((await personalMessage()).ok).toBe(true);
      const read = store.readForSpeech.bind(store);
      const readSpy = vi.spyOn(store, 'readForSpeech').mockImplementationOnce(async (...args) => {
        const bytes = await read(...args);
        await softDelete();
        return bytes;
      });
      try {
        expect((await personalMessage()).ok).toBe(false);
        expect(await store.selected(b.id, otherId, first.voiceId)).toBe(true);
        expect(dispatch).toHaveBeenCalledOnce();
      } finally {
        readSpy.mockRestore();
        await restore();
      }
      await db.query(
        `INSERT INTO model_access.scenario_selections(user_id,scenario,model_key,updated_at)
          VALUES($1,'voice_message','qwen',now())`,
        [b.id],
      );
      await db.query(
        `INSERT INTO model_access.character_scenario_overrides(user_id,character_id,scenario,model_key,updated_at)
        VALUES($1,$2,'voice_message','qwen-other',now())`,
        [b.id, otherId],
      );
      expect(await attempt()).toBe('sent');
      expect((await scenarios.raw(b.id)).get('voice_message')).toBe('qwen');
      expect((await scenarios.rawOverrides(b.id, otherId)).get('voice_message')).toBe('qwen-other');
      await db.query("UPDATE model_access.upstreams SET status='unavailable' WHERE id=$1", [
        upstream,
      ]);
      expect(await attempt()).toBeNull();
      await db.query("UPDATE model_access.upstreams SET status='active' WHERE id=$1", [upstream]);
      await patch(b, otherId, null).expect(200);
      expect(await attempt()).toBeNull();
      expect(start).toHaveBeenCalledTimes(2);
      clock.advance(60_000);
      // 已派发时释放事务。删除不会卡住，返回的旧音频也不会下发客户端。
      let resolve!: (value: typeof reply) => void;
      synthesize.mockReturnValueOnce(
        new Promise<typeof reply>((done) => {
          resolve = done;
        }),
      );
      const pending = preview(b).then((r) => r);
      try {
        await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(4));
        await erase(b, otherId, first.voiceId).timeout(4000).expect(204);
      } finally {
        resolve(reply);
      }
      expect((await pending).status).toBe(404);
      await preview(b).expect(404);
      expect(await attempt()).toBeNull();
      expect(synthesize).toHaveBeenCalledTimes(4);
    } finally {
      target.mockRestore();
      await db.query('DELETE FROM model_access.character_scenario_overrides WHERE user_id=$1', [
        b.id,
      ]);
      await db.query('DELETE FROM model_access.scenario_selections WHERE user_id=$1', [b.id]);
      await db.query('DELETE FROM model_access.model_catalog WHERE model_key=$1', [key]);
      await db.query('DELETE FROM model_access.upstreams WHERE id=$1', [upstream]);
    }
  });
  it('同一用户同角色并发只留一个，样本不公开，切换或撤回后拒绝使用，旧 DELETE 不能误删下一条', async () => {
    const results = await Promise.all([send(a), send(a)]);
    expect(results.map((x) => x.status).sort()).toEqual([201, 409]);
    const first = PersonalVoice.parse(results.find((x) => x.status === 201)!.body);
    expect(first.durationMs).toBe(20000);
    expect(first.sizeBytes).toBeGreaterThan(100000);
    expect(first.sizeBytes).toBeLessThanOrEqual(128000);
    expect(
      (
        await request(url)
          .get(path())
          .set('Authorization', 'Bearer ' + b.token)
          .expect(200)
      ).body,
    ).toEqual({ state: 'ready', sample: null });
    expect(
      (
        await request(url)
          .get(path())
          .set('Authorization', 'Bearer ' + a.token)
          .expect(200)
      ).body,
    ).toEqual({ state: 'ready', sample: first });
    const sample = () => store.readForSpeech(a.id, characterId, first.voiceId);
    expect(await sample()).toBeNull();
    await patch(b, characterId, first.voiceId).expect(400);
    await patch(a, otherId, first.voiceId).expect(400);
    await request(url)
      .patch('/api/v1/me/companion-defaults')
      .set('Authorization', 'Bearer ' + a.token)
      .send({ voiceId: first.voiceId })
      .expect(400);
    await patch(a, characterId, first.voiceId).expect(200);
    expect(await store.readForSpeech(b.id, characterId, first.voiceId)).toBeNull();
    expect(await store.readForSpeech(a.id, otherId, first.voiceId)).toBeNull();
    const bytes = Buffer.from((await sample())!);
    expect(bytes.length).toBe(first.sizeBytes);
    const rows = await db.query<{ sample_ciphertext: Buffer }>(
      'SELECT sample_ciphertext FROM media.personal_voices WHERE id=$1',
      [first.voiceId],
    );
    expect(rows.rows[0]!.sample_ciphertext.includes(bytes.subarray(0, 32))).toBe(false);
    expect(
      (await db.query('SELECT 1 FROM media.voices WHERE id=$1', [first.voiceId])).rows,
    ).toHaveLength(0);
    await patch(a, characterId, null).expect(200);
    expect(await sample()).toBeNull();
    await patch(a, characterId, first.voiceId).expect(200);
    await erase(b, characterId, first.voiceId).expect(204);
    expect(await sample()).not.toBeNull();
    await send(a, otherId, wave(3000)).expect(201);
    await send(b, characterId, wave(3000)).expect(201);
    available = false;
    try {
      await erase(a, characterId, first.voiceId).expect(204);
    } finally {
      available = true;
    }
    expect(await sample()).toBeNull();
    const companion = await request(url)
      .get('/api/v1/characters/' + characterId + '/companion-settings')
      .set('Authorization', 'Bearer ' + a.token)
      .expect(200);
    expect(companion.body.voiceId).toBeNull();
    const second = PersonalVoice.parse((await send(a, characterId, wave(3000)).expect(201)).body);
    await erase(a, characterId, first.voiceId).expect(409);
    expect((await store.info(a.id, characterId))?.voiceId).toBe(second.voiceId);
    const media = app.get(MediaService);
    expect(await media.countUserData(a.id)).toBeGreaterThanOrEqual(2);
    await media.purgeUser(a.id);
    expect(await store.info(a.id, otherId)).toBeNull();
    expect(await store.info(a.id, characterId)).toBeNull();
    expect(await store.info(b.id, characterId)).not.toBeNull();
  }, 40000);
});
