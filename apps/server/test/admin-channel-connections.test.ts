import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { beforeAll, afterAll, it, expect } from 'vitest';
import { AdminChannelEndpoints, AuthResponse } from '@weiban/contracts';
import { AppModule } from '../src/app.module.js';
import { DATABASE, newId, TestClock, type Database } from '../src/platform/index.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import { ChannelStore, QqSessionStore } from '../src/modules/channels/testing.js';
import { describeDb, resetTestDatabase } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';

describeDb('管理员渠道连接目录（HTTP 与 PostgreSQL）', () => {
  let app: INestApplication, db: Database, admin: string, ordinary: string, owner: string;
  const path = AdminChannelEndpoints.list.path;
  const clock = new TestClock('2026-12-03T00:00:00Z');
  const now = clock.now();
  const native = newId(),
    legacy = newId(),
    other = newId(),
    role = newId();
  const privateMarker = 'private-external-marker';
  const password = 'correct horse battery';
  beforeAll(async () => {
    await resetTestDatabase();
    const module = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config: testConfig(),
          clock,
          logger: captureLogger().logger,
          kekRing: testKekRing().ring,
          background: false,
        }),
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
    db = app.get(DATABASE);
    const identity = app.get(IdentityCommands);
    await identity.createAdmin('channel_admin', password);
    owner = await identity.createAdmin('channel_user', password);
    await identity.setRole('channel_user', 'user');
    async function signIn(username: string, kind: string) {
      const r = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({
          username,
          password,
          kind,
          device: { platform: 'web', name: 'test', appVersion: '1', timeZone: 'Asia/Shanghai' },
        })
        .expect(200);
      return AuthResponse.parse(r.body).session.token;
    }
    admin = await signIn('channel_admin', 'admin');
    ordinary = await signIn('channel_user', 'app');
    await db.query(
      `INSERT INTO channels.bindings
      (id,user_id,channel,status,character_id,character_name,account_id,bot_token_sealed,last_error,bound_at,last_event_at,last_poll_at,created_at,updated_at)
      VALUES ($1,$2,'wechat','active',$3,'角色甲',$4,convert_to($4,'UTF8'),$4,$5,$5,$5,$5,$5)`,
      [native, owner, role, privateMarker, now],
    );
    await db.query(
      `INSERT INTO channels.legacy_bindings
      (id,channel,legacy_binding_id,generation,user_id,character_id,conversation_id,peer_hash,persona_hash,auth_key_sealed,enabled,after_seq,offered_seq,cutover_at,created_at,updated_at)
      VALUES ($1,'wechat',$2,1,$3,$4,$5,repeat('a',64),repeat('b',64),convert_to($2,'UTF8'),true,0,0,$6,$6,$6)`,
      [legacy, privateMarker, owner, role, newId(), now],
    );
    await db.query(
      `INSERT INTO channels.bind_attempts(id,user_id,channel,status,character_id,character_name,qrcode_sealed,bind_url,expires_at,created_at,updated_at)
      VALUES ($1,$2,'wechat','wait',$3,'待绑定角色',convert_to($4,'UTF8'),$4,$5,$6,$6)`,
      [newId(), other, role, privateMarker, new Date(now.getTime() + 60000), now],
    );
  });
  afterAll(async () => {
    await app?.close();
  });
  const get = () => request(app.getHttpServer()).get(path);
  it('禁止匿名和普通用户访问，拒绝无效分页', async () => {
    await get().expect(401);
    await get()
      .set('Authorization', 'Bearer ' + ordinary)
      .expect(403);
    await get()
      .set('Authorization', 'Bearer ' + admin)
      .query({ pageSize: 101 })
      .expect(400);
  });
  it('区分绑定、异常、被直连替代的中继和待扫码，批量显示账号且不传凭据', async () => {
    const result = await get()
      .set('Authorization', 'Bearer ' + admin)
      .query({ userId: owner })
      .expect(200);
    const parsed = AdminChannelEndpoints.list.response.parse(result.body);
    expect(parsed.total).toBe(2);
    expect(parsed.boundUsers).toBe(1);
    expect(parsed.boundConnections).toBe(1);
    expect(parsed.items.map((r) => [r.id, r.status])).toEqual([
      [native, 'issue'],
      [legacy, 'paused'],
    ]);
    expect(parsed.items[0]).toMatchObject({
      user: { username: 'channel_user' },
      characterName: '角色甲',
      lastActivityAt: now.toISOString(),
    });
    expect(result.text).not.toContain(privateMarker);
    const pending = await get()
      .set('Authorization', 'Bearer ' + admin)
      .query({ status: 'pending', channel: 'wechat' })
      .expect(200);
    expect(pending.body).toMatchObject({ total: 1, items: [{ userId: other }] });
    const beyond = await get()
      .set('Authorization', 'Bearer ' + admin)
      .query({ page: 4, pageSize: 1 })
      .expect(200);
    expect(beyond.body).toEqual({ total: 3, boundUsers: 1, boundConnections: 1, items: [] });
    clock.advance(60001);
    expect(
      (
        await get()
          .set('Authorization', 'Bearer ' + admin)
          .query({ status: 'pending' })
          .expect(200)
      ).body.total,
    ).toBe(0);
  });
  it('成功检查清掉旧错误，前一次绑定的迟到回执不会改变当前连接', async () => {
    const store = app.get(ChannelStore);
    const binding = (await store.bindingById(native))!;
    const current = clock.now();
    await db.transaction((tx) =>
      store.recordPoll(tx, {
        bindingId: native,
        generation: binding.generation,
        cursor: '',
        contextTokenSealed: null,
        now: current,
      }),
    );
    const stale = { ...binding, generation: binding.generation - 1 };
    await store.recordConnectionCheck(stale, privateMarker, current);
    await store.touchEvent(stale, current);
    const result = await get()
      .set('Authorization', 'Bearer ' + admin)
      .query({ userId: owner, status: 'bound' })
      .expect(200);
    expect(result.body).toMatchObject({
      boundUsers: 1,
      items: [
        {
          id: native,
          status: 'bound',
          lastCheckAt: current.toISOString(),
          lastActivityAt: now.toISOString(),
        },
      ],
    });
  });
  it('旧转接的最近活动只取实际接收，不把更新映射当作心跳；配对码过期仍可定位', async () => {
    const qq = newId();
    await db.query(
      `INSERT INTO channels.bindings(id,user_id,channel,status,created_at,updated_at)
      VALUES ($1,$2,'qq','unbound',$3,$3)`,
      [qq, other, now],
    );
    await db.query(
      `INSERT INTO channels.qq_sessions(binding_id,generation,app_fingerprint,app_id_sealed,app_secret_sealed,pairing_hash,pairing_expires_at)
      VALUES ($1,1,'fixture','x','x','test-hash',$2)`,
      [qq, now],
    );
    await db.query(
      `INSERT INTO channels.inbound_messages(id,binding_id,user_id,channel,external_message_id,sender_id,client_msg_id,outcome,created_at,updated_at)
      VALUES ($1,$2,$3,'wechat',$4,$4,$1,'accepted',$5,$5)`,
      [newId(), legacy, owner, privateMarker, now],
    );
    const legacyList = await get()
      .set('Authorization', 'Bearer ' + admin)
      .query({ status: 'paused' })
      .expect(200);
    expect(legacyList.body.items).toMatchObject([
      { id: legacy, lastActivityAt: now.toISOString(), lastCheckAt: null },
    ]);
    const qqList = await get()
      .set('Authorization', 'Bearer ' + admin)
      .query({ channel: 'qq' })
      .expect(200);
    expect(qqList.body.items).toMatchObject([{ id: qq, status: 'expired' }]);
    await db.query('UPDATE channels.qq_sessions SET pairing_expires_at=$2 WHERE binding_id=$1', [
      qq,
      new Date(clock.nowMs() + 60000),
    ]);
    const binding = (await app.get(ChannelStore).bindingById(qq))!;
    await app.get(QqSessionStore).recordError(binding, privateMarker, clock.now());
    const awaiting = await get()
      .set('Authorization', 'Bearer ' + admin)
      .query({ status: 'pairing_issue', channel: 'qq' })
      .expect(200);
    expect(awaiting.body).toMatchObject({
      boundUsers: 0,
      boundConnections: 0,
      total: 1,
      items: [{ id: qq, status: 'pairing_issue', lastCheckAt: clock.now().toISOString() }],
    });
    expect(awaiting.text).not.toContain(privateMarker);
    await app.get(QqSessionStore).recordError(binding, null, clock.now());
    const recovered = await get()
      .set('Authorization', 'Bearer ' + admin)
      .query({ channel: 'qq', status: 'pending' })
      .expect(200);
    expect(recovered.body).toMatchObject({
      boundUsers: 0,
      boundConnections: 0,
      items: [{ id: qq, status: 'pending' }],
    });
  });
  it('上一代微信连接的永久失效回执不能清掉重绑后的新凭据，同代仅有效连接可撤销一次', async () => {
    const store = app.get(ChannelStore);
    const initial = {
      id: newId(),
      userId: newId(),
      channel: 'wechat' as const,
      characterId: role,
      characterName: '测试角色',
      accountId: 'test-rebind-owner',
      accountName: null,
      botId: null,
      baseUrl: '',
      botTokenSealed: Buffer.from('test-old-sealed'),
      weiboAppIdSealed: null,
      weiboAppSecretSealed: null,
      now: clock.now(),
    };
    const previous = await db.transaction((tx) => store.saveBinding(tx, initial));
    const nextCredentials = Buffer.from('test-new-sealed');
    const current = await db.transaction((tx) =>
      store.saveBinding(tx, { ...initial, botTokenSealed: nextCredentials }),
    );
    expect(current.generation).toBe(previous.generation + 1);
    expect(await store.markRevoked(previous, '旧会话的失效回执', clock.now())).toBe(false);
    expect(await store.bindingById(initial.id)).toMatchObject({
      status: 'active',
      bot_token_sealed: nextCredentials,
      last_error: null,
    });
    expect(await store.markRevoked(current, '当前会话已失效', clock.now())).toBe(true);
    expect(await store.markRevoked(current, '重复回执', clock.now())).toBe(false);
    expect(await store.bindingById(initial.id)).toMatchObject({
      status: 'revoked',
      bot_token_sealed: null,
      last_poll_at: clock.now(),
      last_error: '当前会话已失效',
    });
  });
});
