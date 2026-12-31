import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AuthResponse,
  IdentityEndpoints as E,
  PhoneAccess,
  PhoneChallenge,
  CONTRACT_VERSION,
  WsCloseCode,
} from '@weiban/contracts';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/main.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import {
  DATABASE,
  SESSION_VERIFIER,
  TestClock,
  type SessionVerifier,
  type Database,
} from '../src/platform/index.js';
import { NestPinoLogger } from '../src/platform/logging/nest-logger.js';
import { describeDb, resetTestDatabase } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';

const deadline = '2027-01-07T00:00:00+08:00';
const device = { platform: 'web', name: 'local', appVersion: '1.0.0', timeZone: 'Asia/Shanghai' };
const password = 'only-for-local-flow-47';

describeDb('仅在服务端启用的站点切换手机号注册及老号绑定', () => {
  let app: INestApplication, base: string, db: Database;
  const clock = new TestClock(Date.parse(deadline) - 60000);
  const { logger, capture } = captureLogger();
  const kekRing = testKekRing().ring;
  const post = (path: string, body: object, token?: string) => {
    const client = request(base).post('/api/v1/' + path);
    if (token) client.set('Authorization', 'Bearer ' + token);
    return client.send(body);
  };
  const get = (path: string, token: string) =>
    request(base)
      .get('/api/v1/' + path)
      .set('Authorization', 'Bearer ' + token);
  const credentials = (username: string) => ({ username, password, device, kind: 'app' });
  const start = async (settings: Record<string, string>) => {
    const config = testConfig(settings);
    const mod = await Test.createTestingModule({
      imports: [AppModule.forRoot({ config, clock, logger, kekRing, background: false })],
    }).compile();
    app = mod.createNestApplication({ logger: new NestPinoLogger(logger) });
    configureHttpApp(app, config);
    await app.init();
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    db = app.get<Database>(DATABASE);
  };
  const legacy = new Map<string, AuthResponse>();
  const pre = (name: string) => legacy.get(name)!;
  const issue = async (username: string, phone: string) => {
    const res = await post('auth/phone/bind-login/code', { username, password, phone }).expect(200);
    expect(res.headers['cache-control']).toContain('no-store');
    const proof = E.requestLoginBinding.response.parse(res.body);
    expect(proof.demoCode).toBeTruthy();
    expect(res.body.session).toBeUndefined();
    expect(capture.text).not.toContain(proof.ticket);
    return {
      phone,
      device,
      code: proof.demoCode!,
      challengeId: proof.challengeId,
      ticket: proof.ticket,
    };
  };
  const counts = async (userId: string) =>
    (
      await db.query<{ sessions: number; bound: number }>(
        `
  SELECT (SELECT count(*)::int FROM identity.sessions WHERE user_id=$1) sessions,
         (SELECT count(*)::int FROM identity.phone_bindings WHERE user_id=$1) bound`,
        [userId],
      )
    ).rows[0]!;
  beforeAll(async () => {
    await resetTestDatabase();
    await start({});
    for (const username of ['legacy_a', 'legacy_b', 'legacy_c', 'legacy_d', 'legacy_e']) {
      const created = await post('auth/register', { username, password, device }).expect(201);
      legacy.set(username, AuthResponse.parse(created.body));
    }
    await app.get(IdentityCommands).createAdmin('old_admin', password);
    await app.close();
    const dir = mkdtempSync(join(tmpdir(), 'wb-first-'));
    try {
      const file = join(dir, 'local.json');
      writeFileSync(
        file,
        JSON.stringify({
          environment: 'test',
          mode: 'demo',
          indexKey: randomBytes(32).toString('hex'),
          dailyLimit: 20,
        }),
        { mode: 0o600 },
      );
      await start({ PHONE_LOGIN_FILE: file, PHONE_BINDING_REQUIRED_AT: deadline });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
  afterAll(async () => {
    await app?.close();
  });
  it('只允许手机注册；截止前老账号仍可密码登录，旧会话可正常使用', async () => {
    const access = PhoneAccess.parse(
      (await request(base).get('/api/v1/auth/phone/status').expect(200)).body,
    );
    expect(access.bindingPolicy).toEqual({
      required: false,
      requiredAt: '2027-01-06T16:00:00.000Z',
      secondsUntilRequired: 60,
    });
    await post('auth/register', { username: 'other_user', password, device }).expect(403);
    await post('auth/register', { username: 'legacy_a', password, device }).expect(403);
    await post('auth/phone/bind-login/code', {
      username: 'legacy_a',
      password,
      phone: '19900006101',
    }).expect(403);
    await get('me', pre('legacy_a').session.token).expect(200);
    clock.advance(59999);
    await post('auth/login', credentials('legacy_a')).expect(200);
  });
  it('跨过截止时间的旧连接与重新连接都提示绑定，不能把原账号误判为会话已过期', async () => {
    clock.set(Date.parse(deadline) - 1);
    const token = pre('legacy_c').session.token;
    const connect = async (allowed: boolean) => {
      const socket = new WebSocket(base.replace(/^http:/, 'ws:') + '/api/v1/ws');
      const done = once(socket, 'close');
      try {
        await once(socket, 'open');
        const ack = allowed ? once(socket, 'message') : null;
        socket.send(
          JSON.stringify({
            v: 1,
            type: 'auth',
            data: { token, device, contractVersion: CONTRACT_VERSION, lastUpdateSeq: 0 },
          }),
        );
        if (ack) {
          const [data] = await ack;
          expect(JSON.parse(String(data)).type).toBe('auth.ok');
          clock.set(deadline);
          socket.send(JSON.stringify({ v: 1, type: 'ping', data: {} }));
        }
        expect((await done)[0]).toBe(WsCloseCode.phoneBindingRequired);
      } finally {
        socket.terminate();
      }
    };
    await connect(true);
    await connect(false);
    await get('me/phone', token).expect(200);
  });
  it('北京时间零点起，密码正确才提示绑定，没有普通会话；旧会话只可办理绑定或退出', async () => {
    clock.set(deadline);
    const user = pre('legacy_a'),
      before = await counts(user.user.userId);
    const access = PhoneAccess.parse((await request(base).get('/api/v1/auth/phone/status')).body);
    expect(access.bindingPolicy).toMatchObject({ required: true, secondsUntilRequired: 0 });
    const wrong = await post('auth/login', {
      ...credentials('legacy_a'),
      password: 'wrong',
    }).expect(401);
    expect(wrong.body.error.details?.reason).toBeUndefined();
    const blocked = await post('auth/login', credentials('legacy_a')).expect(403);
    expect(blocked.body.error.details?.reason).toBe('phone_binding_required');
    expect(blocked.body.session).toBeUndefined();
    expect(await counts(user.user.userId)).toEqual(before);
    await post('auth/phone/bind-login/code', {
      username: 'legacy_a',
      password: 'wrong',
      phone: '19900006101',
    }).expect(401);
    await get('me', user.session.token).expect(403);
    await get('billing/wallet', user.session.token).expect(403);
    await get('me/phone', user.session.token).expect(200);
    expect(
      await app.get<SessionVerifier>(SESSION_VERIFIER).verify(user.session.token, 'user'),
    ).toBeNull();
    await post('auth/logout', {}, pre('legacy_e').session.token).expect(204);
    await post('auth/login', { ...credentials('old_admin'), kind: 'admin' }).expect(200);
    await post('auth/login', { ...credentials('legacy_a'), kind: 'admin' }).expect(403);
  });
  it('密码登录绑定与普通绑定、短信登录隔离，双击只成功一次，原账号保留', async () => {
    const old = pre('legacy_a'),
      n = await counts(old.user.userId);
    const link = 'auth/phone/bind-login',
      body = await issue('legacy_a', '19900006101');
    const { phone, challengeId, code } = body;
    await post(link, { ...body, ticket: '0'.repeat(64) }).expect(400);
    await post(link, { ...body, phone: '19900006102' }).expect(400);
    await post(link, { ...body, code: code === '123456' ? '654321' : '123456' }).expect(400);
    await post('auth/phone/login', { phone, code, challengeId, device }).expect(400);
    await post('me/phone/bind', { phone, code, challengeId }, old.session.token).expect(409);
    const replies = await Promise.all([post(link, body), post(link, body)]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 400]);
    const auth = AuthResponse.parse(replies.find((r) => r.status === 200)!.body);
    expect(auth.user.userId).toBe(old.user.userId);
    expect(auth.session.kind).toBe('app');
    expect(await counts(old.user.userId)).toEqual({ sessions: n.sessions + 1, bound: 1 });
    await get('me', auth.session.token).expect(200);
    await post(link, body).expect(400);
    await post('auth/login', credentials('legacy_a')).expect(200);
    await post('auth/phone/bind-login/code', {
      username: 'legacy_a',
      password,
      phone: '19900006109',
    }).expect(409);
  });
  it('已存在的会话可以从账号与安全绑定；解绑立即恢复限制', async () => {
    const u = pre('legacy_b'),
      phone = '19900006102',
      token = u.session.token;
    const raw = await post('me/phone/code', { phone, password }, token).expect(200);
    const { demoCode, challengeId } = PhoneChallenge.parse(raw.body);
    await post('auth/phone/bind-login', {
      phone,
      challengeId,
      code: demoCode,
      ticket: 'a'.repeat(64),
      device,
    }).expect(400);
    await post('me/phone/bind', { phone, code: demoCode, challengeId }, token).expect(200);
    await get('me', token).expect(200);
    await post('me/phone/unbind', { password }, token).expect(200);
    await get('me', token).expect(403);
    await post('auth/login', credentials('legacy_b')).expect(403);
  });
  it('别人已使用的手机号不合并账号，不补发会话', async () => {
    clock.advance(61000);
    const other = pre('legacy_c'),
      before = await counts(other.user.userId);
    const body = await issue('legacy_c', '19900006101');
    await post('auth/phone/bind-login', body).expect(409);
    expect(await counts(other.user.userId)).toEqual(before);
    expect((await counts(pre('legacy_a').user.userId)).bound).toBe(1);
  });
  it('凭证过期及密码变更后失效，不提前发会话，不记录密码和手机号', async () => {
    const old = pre('legacy_d'),
      before = await counts(old.user.userId);
    const first = await issue('legacy_d', '19900006104');
    clock.advance(300001);
    await post('auth/phone/bind-login', first).expect(400);
    const next = await issue('legacy_d', '19900006104');
    await db.query("UPDATE identity.users SET password_hash=password_hash||'changed' WHERE id=$1", [
      old.user.userId,
    ]);
    await post('auth/phone/bind-login', next).expect(400);
    expect(await counts(old.user.userId)).toEqual(before);
    for (const secret of [password, first.phone, next.ticket, first.ticket])
      expect(capture.text).not.toContain(secret);
  });
  it('到期后新手机注册仍然建号、绑定、登录，密码登录不再要求新码', async () => {
    const phone = '19900006105';
    const result = PhoneChallenge.parse(
      (await post('auth/phone/register/code', { phone }).expect(200)).body,
    );
    const auth = AuthResponse.parse(
      (
        await post('auth/phone/register', {
          phone,
          challengeId: result.challengeId,
          code: result.demoCode,
          password,
          device,
        }).expect(201)
      ).body,
    );
    expect(await counts(auth.user.userId)).toEqual({ sessions: 1, bound: 1 });
    await post('auth/login', credentials(auth.user.username)).expect(200);
  });
});
