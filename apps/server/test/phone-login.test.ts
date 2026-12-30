import 'reflect-metadata';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuthResponse, PhoneChallenge } from '@weiban/contracts';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { PhoneChannel } from '../src/modules/identity/testing.js';
import { AppError } from '../src/platform/index.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/main.js';
import { DATABASE, TestClock, type Database } from '../src/platform/index.js';
import { NestPinoLogger } from '../src/platform/logging/nest-logger.js';
import { describeDb, resetTestDatabase, roundTripMigration } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';

const password = 'test-only-password-42';
const device = { platform: 'web', name: 'Test', appVersion: '1.0.0', timeZone: 'Asia/Shanghai' };
describeDb('手机登录和账号绑定（回环演练）', () => {
  let app: INestApplication, base: string, db: Database;
  const { logger, capture } = captureLogger();
  const clock = new TestClock('2026-12-30T01:30:00Z');
  const secrets = new Set<string>([password]);
  const post = (path: string, body: object, token?: string) => {
    const req = request(base).post('/api/v1/' + path);
    if (token) req.set('Authorization', 'Bearer ' + token);
    return req.send(body);
  };
  async function register(username: string) {
    const data = AuthResponse.parse(
      (await post('auth/register', { username, password, device }).expect(201)).body,
    );
    secrets.add(data.session.token);
    return data;
  }
  async function issue(phone: string, token?: string) {
    secrets.add(phone);
    const res = token
      ? await post('me/phone/code', { phone, password }, token).expect(200)
      : await post('auth/phone/code', { phone }).expect(200);
    const { challengeId, demoCode } = PhoneChallenge.parse(res.body);
    expect(demoCode).toMatch(/^\d{6}$/);
    return { phone, code: demoCode!, challengeId };
  }
  beforeAll(async () => {
    await resetTestDatabase();
    await roundTripMigration('0202_phone_registration');
    const dir = mkdtempSync(join(tmpdir(), 'wb-login-'));
    try {
      const file = join(dir, 'demo.json');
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
      const config = testConfig({ PHONE_LOGIN_FILE: file });
      const ref = await Test.createTestingModule({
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
      app = ref.createNestApplication({ logger: new NestPinoLogger(logger) });
      configureHttpApp(app, config);
      await app.init();
      await app.listen(0, '127.0.0.1');
      base = await app.getUrl();
      db = app.get<Database>(DATABASE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
  afterAll(async () => {
    await app?.close();
  });
  it('独立测试域在应用层禁用外发、真实扫码及管理入口，不影响普通业务接口', async () => {
    const cfg = testConfig({ MEDIA_PUBLIC_BASE_URL: 'https://test.weiban.online' });
    const ref = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config: cfg,
          clock,
          logger,
          kekRing: testKekRing().ring,
          background: false,
        }),
      ],
    }).compile();
    const trial = ref.createNestApplication({ logger: new NestPinoLogger(logger) });
    try {
      configureHttpApp(trial, cfg);
      await trial.init();
      await trial.listen(0, '127.0.0.1');
      const agent = request(await trial.getUrl());
      for (const path of [
        'admin/users',
        'Admin/users',
        'Billing/scan/options',
        'billing/SCAN/orders',
        'billing/opc',
        'Push/vapid-public-key',
        'Channels',
        'channels/wechat/qr',
      ]) {
        await agent.get('/api/v1/' + path).expect(404);
        await agent
          .post('/api/v1/' + path)
          .send({})
          .expect(404);
      }
      await agent.get('/api/v1/auth/phone/status').expect(200);
      await agent.get('/api/v1/characters?limit=50').expect(401);
    } finally {
      await trial.close();
    }
  });
  it('仅允许本人确认密码，限制重发，绑定后只显示尾号，禁止跨用途和重复验证', async () => {
    const phone = '19900000001';
    const status = await request(base).get('/api/v1/auth/phone/status').expect(200);
    expect(status.body).toEqual({
      mode: 'demo',
      environment: 'test',
      signature: null,
      registration: true,
      passwordReset: true,
    });
    expect(status.headers['cache-control']).toContain('no-store');
    await post('me/phone/code', { phone, password }).expect(401);
    const first = await register('own_phone');
    const token = first.session.token;
    await post('me/phone/code', { phone, password: 'wrong' }, token).expect(403);
    const proof = await issue(phone, token);
    await post('auth/phone/code', { phone }).expect(429);
    await post('auth/phone/login', { ...proof, device }).expect(400);
    const alice = await register('other_phone');
    await post('me/phone/bind', proof, alice.session.token).expect(400);
    const another = AuthResponse.parse(
      (
        await post('auth/login', {
          username: first.user.username,
          device,
          password,
          kind: 'app',
        }).expect(200)
      ).body,
    );
    await post('me/phone/bind', proof, another.session.token).expect(409);
    const bound = await post('me/phone/bind', proof, token).expect(200);
    expect(bound.body).toEqual({ maskedPhone: '199****0001' });
    await post('me/phone/bind', proof, token).expect(400);
    await request(base)
      .get('/api/v1/me/phone')
      .set('Authorization', 'Bearer ' + token)
      .expect(200, bound.body);
    clock.advance(61000);
    const consumed = await issue(phone);
    const attempts = await Promise.all(
      Array.from({ length: 7 }, () => post('auth/phone/login', { ...consumed, device })),
    );
    expect(attempts.map((t) => t.status).sort()).toEqual([200, 400, 400, 400, 400, 400, 400]);
    const session = AuthResponse.parse(attempts.find((c) => c.status === 200)!.body);
    expect(session.user.userId).toBe(first.user.userId);
    expect(session.session.token).not.toBe(token);
    clock.advance(61000);
    const other = await issue(phone, alice.session.token);
    await post('me/phone/bind', other, alice.session.token).expect(409);
    clock.advance(61000);
    const last = await issue(phone);
    await post('me/phone/unbind', { password: 'wrong' }, token).expect(403);
    await post('me/phone/unbind', { password }, token).expect(200, { maskedPhone: null });
    await post('auth/phone/login', { ...last, device }).expect(400);
  });
  it('未绑定手机号不能自动注册，过期或猜测五次后不允许使用原验证码', async () => {
    const phone = '19900000002';
    clock.advance(3600001);
    const absent = PhoneChallenge.parse(
      (await post('auth/phone/code', { phone }).expect(200)).body,
    );
    expect(absent.demoCode).toBeUndefined();
    expect(
      (await db.query('SELECT id FROM identity.phone_challenges WHERE id=$1', [absent.challengeId]))
        .rowCount,
    ).toBe(0);
    await post('auth/phone/login', {
      phone,
      challengeId: absent.challengeId,
      code: '111111',
      device,
    }).expect(400);
    const user = await register('expiry_phone');
    const bind = await issue(phone, user.session.token);
    await post('me/phone/bind', bind, user.session.token).expect(200);
    clock.advance(61000);
    const stale = await issue(phone);
    clock.advance(300000);
    await post('auth/phone/login', { ...stale, device }).expect(400);
    const limited = await issue(phone);
    const code = limited.code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++)
      await post('auth/phone/login', { ...limited, code, device }).expect(400);
    await post('auth/phone/login', { ...limited, device }).expect(400);
  });
  it('并发申请只放行一次，更换密码使验证作废', async () => {
    clock.advance(3600001);
    const user = await register('phone_burst');
    const phone = '19900000003';
    secrets.add(phone);
    const attempts = await Promise.all(
      Array.from({ length: 9 }, () =>
        post('me/phone/code', { phone, password }, user.session.token),
      ),
    );
    expect(attempts.filter((c) => c.status === 200)).toHaveLength(1);
    expect(attempts.filter((c) => c.status === 429)).toHaveLength(8);
    clock.advance(61000);
    const proof = await issue(phone, user.session.token);
    expect(
      (
        await db.query(
          "UPDATE identity.users SET password_hash=password_hash||'changed' WHERE id=$1",
          [user.user.userId],
        )
      ).rowCount,
    ).toBe(1);
    const res = await post('me/phone/bind', proof, user.session.token);
    expect([401, 409]).toContain(res.status);
    expect(
      (await db.query('SELECT 1 FROM identity.phone_bindings WHERE user_id=$1', [user.user.userId]))
        .rowCount,
    ).toBe(0);
  });
  it('注销清除账号关联但保留限流，在新账号重绑也不能退还额度', async () => {
    clock.advance(3600001);
    const phone = '19900000005';
    const owner = await register('delete_phone');
    const first = await issue(phone, owner.session.token);
    await post('me/phone/bind', first, owner.session.token).expect(200);
    clock.advance(61000);
    const second = await issue(phone);
    await request(base)
      .delete('/api/v1/me')
      .set('Authorization', 'Bearer ' + owner.session.token)
      .send({ password, confirm: 'DELETE' })
      .expect(202);
    const attempts = await db.query(
      'SELECT user_id,binding_id,state_mac,closed,ready FROM identity.phone_challenges WHERE id = ANY($1::uuid[])',
      [[first.challengeId, second.challengeId]],
    );
    expect(attempts.rowCount).toBe(2);
    for (const row of attempts.rows)
      expect(row).toEqual({
        user_id: null,
        binding_id: null,
        state_mac: '',
        closed: true,
        ready: false,
      });
    await post('auth/phone/login', { ...second, device }).expect(400);
    const other = await register('new_phone');
    await post('me/phone/code', { phone, password }, other.session.token).expect(429);
    clock.advance(61000);
    await issue(phone, other.session.token);
  });
  it('封禁后解封、升管理员再转回普通账号都不能恢复旧验证码', async () => {
    clock.advance(3600001);
    const phone = '19900000006';
    const commands = app.get(IdentityCommands);
    await commands.createAdmin('phone_admin', password);
    const admin = AuthResponse.parse(
      (
        await post('auth/login', {
          username: 'phone_admin',
          device,
          password,
          kind: 'admin',
        }).expect(200)
      ).body,
    );
    const user = await register('ban_phone');
    const bind = await issue(phone, user.session.token);
    await post('me/phone/bind', bind, user.session.token).expect(200);
    clock.advance(61000);
    const before = await issue(phone);
    const path = 'admin/users/' + user.user.userId;
    await post(path + '/ban', { reason: '测试封禁' }, admin.session.token).expect(200);
    await post(path + '/unban', {}, admin.session.token).expect(200);
    await post('auth/phone/login', { ...before, device }).expect(400);
    clock.advance(61000);
    const old = await issue(phone);
    await commands.setRole(user.user.username, 'admin');
    await commands.setRole(user.user.username, 'user');
    await post('auth/phone/login', { ...old, device }).expect(400);
    clock.advance(61000);
    const current = await issue(phone);
    await post('auth/phone/login', { ...current, device }).expect(200);
  });
  it('未绑定号码不触发短信，换号码或跨午夜仍受整站滚动上限约束', async () => {
    clock.advance(86400001);
    const count = async () =>
      Number(
        (
          await db.query<{ c: string }>(
            "SELECT count(*) AS c FROM identity.phone_challenges WHERE created_at>$1::timestamptz-interval '24 hours'",
            [clock.now()],
          )
        ).rows[0]!.c,
      );
    for (let i = 0; i < 25; i++)
      await post('auth/phone/code', { phone: '199000010' + String(i).padStart(2, '0') }).expect(
        200,
      );
    expect(await count()).toBe(0);
    const owner = await register('burst_limit');
    for (let i = 0; i < 6; i++) await issue('1990000200' + i, owner.session.token);
    await post('me/phone/code', { phone: '19900002007', password }, owner.session.token).expect(
      429,
    );
    expect(await count()).toBe(6);
    await db.query(
      `INSERT INTO identity.phone_challenges (id,number_mac,ip_mac,purpose,state_mac,created_at,expires_at,closed)
     SELECT gen_random_uuid(), 'test'||i, 'test'||i, 'bind','',$1::timestamptz-interval '23 hours',$1::timestamptz-interval '22 hours',true FROM generate_series(1,14) i`,
      [clock.now()],
    );
    clock.advance(601000);
    await post('me/phone/code', { phone: '19900002008', password }, owner.session.token).expect(
      429,
    );
    expect(await count()).toBe(20);
    clock.advance(3600000);
    await issue('19900002009', owner.session.token);
    expect(await count()).toBe(7);
  });
  it('解绑和重复解绑不返还账号小时额度，旧绑定码也不能再次使用', async () => {
    clock.advance(86400001);
    const owner = await register('still_limited');
    const token = owner.session.token;
    const first = await issue('19900003000', token);
    await post('me/phone/bind', first, token).expect(200);
    await post('me/phone/unbind', { password }, token).expect(200);
    for (let k = 1; k <= 5; k++) await issue('1990000300' + k, token);
    clock.advance(600001);
    await issue('19900003006', token);
    const proof = await issue('19900003007', token);
    await post('me/phone/code', { phone: '19900003008', password }, token).expect(429);
    await post('me/phone/unbind', { password }, token).expect(200);
    await post('me/phone/bind', proof, token).expect(400);
    await post('me/phone/code', { phone: '19900003008', password }, token).expect(429);
    const rows = await db.query('SELECT id FROM identity.phone_challenges WHERE user_id=$1', [
      owner.user.userId,
    ]);
    expect(rows.rowCount).toBe(8);
  });
  async function registration(phone: string) {
    secrets.add(phone);
    const sent = await post('auth/phone/register/code', { phone }).expect(200);
    const { challengeId, demoCode } = PhoneChallenge.parse(sent.body);
    expect(demoCode).toMatch(/^\d{6}$/);
    return { challengeId, code: demoCode!, phone, password, device };
  }
  const signUp = 'auth/phone/register';
  const userCount = async () =>
    Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM identity.users')).rows[0]!.n);
  it('全新手机号无需先注册微伴号，提交一次即创建、绑定和登录，之后用原号或短信进入同一账号', async () => {
    clock.advance(86400001);
    const before = await userCount();
    const body = await registration('19900004001');
    expect(await userCount()).toBe(before);
    await post('auth/phone/code', { phone: body.phone }).expect(429);
    await post('auth/phone/login', {
      phone: body.phone,
      challengeId: body.challengeId,
      code: body.code,
      device,
    }).expect(400);
    await post(signUp, { ...body, username: 'other_user' }).expect(400);
    await post(signUp, { ...body, role: 'admin' }).expect(400);
    await post(signUp, { ...body, password: 'short' }).expect(400);
    await post(signUp, { ...body, password: 'no-' + body.phone }).expect(422);
    await post(signUp, { ...body, device: { ...device, timeZone: 'no/such_zone' } }).expect(400);
    await post(signUp, { ...body, phone: '19900004000' }).expect(400);
    const results = await Promise.all(Array.from({ length: 6 }, () => post(signUp, body)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 400, 400, 400, 400, 400]);
    const a = AuthResponse.parse(results.find((r) => r.status === 201)!.body);
    secrets.add(a.session.token);
    expect(a.user).toMatchObject({ role: 'user', profileCompleted: false });
    expect(a.user.username).toMatch(/^wb_[a-f0-9]{16}$/);
    expect(JSON.stringify(a)).not.toContain(body.phone);
    expect(await userCount()).toBe(before + 1);
    await request(base)
      .get('/api/v1/me/phone')
      .set('Authorization', 'Bearer ' + a.session.token)
      .expect(200, { maskedPhone: '199****4001' });
    const regular = await post('auth/login', {
      username: a.user.username,
      password,
      device,
    }).expect(200);
    expect(AuthResponse.parse(regular.body).user.userId).toBe(a.user.userId);
    clock.advance(61000);
    const login = await issue(body.phone);
    await post(signUp, { ...login, device, password }).expect(400);
    expect(
      AuthResponse.parse((await post('auth/phone/login', { ...login, device }).expect(200)).body)
        .user.userId,
    ).toBe(a.user.userId);
    clock.advance(61000);
    const dupe = await registration(body.phone);
    const conflict = await post(signUp, { ...dupe, password: 'Another-safe-account-1' }).expect(
      409,
    );
    expect(conflict.body.error.message).toContain('手机号登录');
    expect(await userCount()).toBe(before + 1);
    await post('auth/login', { username: a.user.username, password, device }).expect(200);
  });
  it('注册时错误验证码、过期和重发均不能建号，未绑定号码走登录不会悄悄注册', async () => {
    clock.advance(86400001);
    const before = await userCount();
    const phone = '19900004002';
    const unbound = PhoneChallenge.parse(
      (await post('auth/phone/code', { phone }).expect(200)).body,
    );
    expect(unbound.demoCode).toBeUndefined();
    const expired = await registration(phone);
    const wrong = expired.code === '000000' ? '111111' : '000000';
    await post(signUp, { ...expired, code: wrong }).expect(400);
    clock.advance(300001);
    await post(signUp, expired).expect(400);
    const first = await registration(phone);
    clock.advance(61000);
    const last = await registration(phone);
    await post(signUp, first).expect(400);
    for (let i = 0; i < 5; i++)
      await post(signUp, { ...last, code: last.code === '111111' ? '222222' : '111111' }).expect(
        400,
      );
    await post(signUp, last).expect(400);
    expect(await userCount()).toBe(before);
  });
  it('申请注册后号码被已有账号绑定又解绑，旧注册凭证不能复活', async () => {
    clock.advance(86400001);
    const owner = await register('temporary_holder');
    const body = await registration('19900004003');
    const before = await userCount();
    clock.advance(61000);
    const proof = await issue(body.phone, owner.session.token);
    await post(signUp, { ...proof, password, device }).expect(400);
    await post('me/phone/bind', proof, owner.session.token).expect(200);
    await post('me/phone/unbind', { password }, owner.session.token).expect(200);
    await post(signUp, body).expect(400);
    expect(await userCount()).toBe(before);
  });
  it('手机号绑定写入失败时账号、会话和注册事件一起回滚，旧码不能重放', async () => {
    clock.advance(86400001);
    const body = await registration('19900004004');
    const before = await userCount();
    await db.query(
      "ALTER TABLE identity.phone_bindings ADD CONSTRAINT test_only_no_mask CHECK(masked_phone <> '199****4004')",
    );
    try {
      await post(signUp, body).expect(500);
      expect(await userCount()).toBe(before);
    } finally {
      await db.query('ALTER TABLE identity.phone_bindings DROP CONSTRAINT test_only_no_mask');
    }
    await post(signUp, body).expect(400);
    clock.advance(61000);
    await post(signUp, await registration(body.phone)).expect(201);
  });
  const passwordRoute = 'me/phone/password/',
    recoveryRoute = 'auth/phone/password/';
  async function passwordProof(phone: string, token?: string) {
    const route = token ? passwordRoute : recoveryRoute;
    const result = await post(route + 'code', { phone }, token).expect(200);
    expect(result.headers['cache-control']).toContain('no-store');
    const { challengeId, demoCode: code } = PhoneChallenge.parse(result.body);
    expect(code).toMatch(/^\d{6}$/);
    return { phone, challengeId, code: code! };
  }
  async function ticketFor(phone: string, token?: string) {
    const proof = await passwordProof(phone, token);
    const verified = await post(
      (token ? passwordRoute : recoveryRoute) + 'verify',
      proof,
      token,
    ).expect(200);
    expect(verified.body.ticket).toMatch(/^[a-f0-9]{64}$/);
    expect(verified.headers['cache-control']).toContain('no-store');
    secrets.add(verified.body.ticket);
    return {
      phone,
      challengeId: proof.challengeId,
      ticket: verified.body.ticket,
      password: 'Change-OK-test-72',
      confirmation: 'Change-OK-test-72',
    };
  }
  it('修改密码先验证本会话绑定手机，凭证只用一次，两次密码相同才提交并注销所有旧会话', async () => {
    clock.advance(86400001);
    const phone = '19900005101';
    const owner = AuthResponse.parse(
      (await post(signUp, await registration(phone)).expect(201)).body,
    );
    const token = owner.session.token;
    const login = async (pw: string) =>
      post('auth/login', { username: owner.user.username, password: pw, device });
    const other = AuthResponse.parse((await login(password)).body).session.token;
    clock.advance(61000);
    await post(passwordRoute + 'code', { phone: '19900005102' }, token).expect(400);
    await post(passwordRoute + 'code', { phone }).expect(401);
    const proof = await passwordProof(phone, token);
    await post(passwordRoute + 'verify', proof, other).expect(400);
    await post(recoveryRoute + 'verify', proof).expect(400);
    await post('me/phone/bind', proof, token).expect(400);
    await post('auth/phone/login', { ...proof, device }).expect(400);
    const verify = await post(passwordRoute + 'verify', proof, token).expect(200);
    await post(passwordRoute + 'verify', proof, token).expect(400);
    const { ticket } = verify.body;
    secrets.add(ticket);
    const fields = {
      phone,
      ticket,
      challengeId: proof.challengeId,
      password: 'Better-A-laptop-79',
      confirmation: 'Better-A-laptop-79',
    };
    secrets.add(fields.password);
    await post(recoveryRoute + 'reset', fields).expect(400);
    await post(passwordRoute + 'reset', fields, other).expect(400);
    await post(passwordRoute + 'reset', { ...fields, confirmation: 'x-not-same' }, token).expect(
      400,
    );
    await post(
      passwordRoute + 'reset',
      { ...fields, password, confirmation: password },
      token,
    ).expect(422);
    const outcomes = await Promise.all([
      post(passwordRoute + 'reset', fields, token),
      post(passwordRoute + 'reset', fields, token),
    ]);
    expect(outcomes.filter((r) => r.status === 204)).toHaveLength(1);
    for (const old of [other, token])
      await request(base)
        .get('/api/v1/me')
        .set('Authorization', 'Bearer ' + old)
        .expect(401);
    expect((await login(password)).status).toBe(401);
    const current = AuthResponse.parse((await login(fields.password)).body);
    expect(current.user.userId).toBe(owner.user.userId);
    await post(passwordRoute + 'reset', fields, current.session.token).expect(400);
    await request(base)
      .get('/api/v1/me/phone')
      .set('Authorization', 'Bearer ' + current.session.token)
      .expect(200, { maskedPhone: '199****5101' });
  });
  it('找回密码不会给陌生号发码，过期、更换绑定、重放和跨用途均失败', async () => {
    clock.advance(86400001);
    const phone = '19900005103';
    const empty = await post(recoveryRoute + 'code', { phone }).expect(200);
    expect(empty.body.demoCode).toBeUndefined();
    const owner = AuthResponse.parse(
      (await post(signUp, await registration(phone)).expect(201)).body,
    );
    const token = owner.session.token;
    clock.advance(61000);
    const expired = await ticketFor(phone);
    clock.advance(300001);
    await post(recoveryRoute + 'reset', expired).expect(400);
    const stale = await ticketFor(phone);
    await post('me/phone/unbind', { password }, token).expect(200);
    await post(recoveryRoute + 'reset', stale).expect(400);
    clock.advance(61000);
    const bind = await issue(phone, token);
    await post('me/phone/bind', bind, token).expect(200);
    await post(recoveryRoute + 'reset', stale).expect(400);
    clock.advance(61000);
    const valid = await ticketFor(phone);
    await post(passwordRoute + 'reset', valid, token).expect(400);
    await post(recoveryRoute + 'reset', valid).expect(204);
    await post(recoveryRoute + 'reset', valid).expect(400);
    const login = await post('auth/login', {
      username: owner.user.username,
      password: valid.password,
      device,
    }).expect(200);
    expect(AuthResponse.parse(login.body).user.userId).toBe(owner.user.userId);
  });
  it('真实短信通道对已绑定和未知号码的找回、登录及网关错误统一回执，只有真实发送占短信额度', async () => {
    clock.advance(86400001);
    const taken = '19900005960',
      empty = '19900005961';
    await post(signUp, await registration(taken)).expect(201);
    clock.advance(86400001);
    const channel = app.get(PhoneChannel);
    const state = vi
      .spyOn(channel, 'access')
      .mockReturnValue({ ...channel.access(), mode: 'aliyun' });
    const send = vi.spyOn(channel, 'send').mockImplementation(async () => undefined);
    try {
      for (const action of [recoveryRoute + 'code', 'auth/phone/code']) {
        for (const fail of [null, 'rate_limited', 'service_unavailable'] as const) {
          clock.advance(86400001);
          send.mockClear();
          if (fail) send.mockRejectedValueOnce(new AppError(fail, 'upstream'));
          const responses = await Promise.all(
            [taken, empty].map(async (phone) => {
              const one = await post(action, { phone }).expect(200);
              const again = await post(action, { phone }).expect(429);
              expect(again.body.error.code).toBe('rate_limited');
              await post('auth/phone/register/code', { phone }).expect(429);
              const { challengeId, ...rest } = one.body;
              expect(challengeId).toEqual(expect.any(String));
              return rest;
            }),
          );
          expect(responses[0]).toEqual(responses[1]);
          expect(responses[1]).toEqual({ resendAfterSeconds: 60, expiresInSeconds: 300 });
          expect(send).toHaveBeenCalledTimes(1);
          expect(
            (await db.query('SELECT count(*) AS n FROM identity.phone_challenges')).rows[0],
          ).toMatchObject({ n: '1' });
          expect(
            (await db.query('SELECT count(*) AS n FROM identity.phone_public_requests')).rows[0],
          ).toMatchObject({ n: '2' });
        }
      }
    } finally {
      state.mockRestore();
      send.mockRestore();
    }
  });
  it('找回和登录的公开回执不等待慢网关，失败不自动重发或提前允许验证', async () => {
    clock.advance(86400001);
    const phone = '19900005964';
    await post(signUp, await registration(phone)).expect(201);
    clock.advance(86400001);
    const channel = app.get(PhoneChannel);
    const access = vi
      .spyOn(channel, 'access')
      .mockReturnValue({ ...channel.access(), mode: 'aliyun' });
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = vi.spyOn(channel, 'send').mockImplementation(async () => {
      await delayed;
      throw new AppError('service_unavailable', 'synthetic');
    });
    const check = vi.spyOn(channel, 'check');
    try {
      const first = await post(recoveryRoute + 'code', { phone })
        .timeout(4000)
        .expect(200);
      await post(recoveryRoute + 'verify', {
        challengeId: first.body.challengeId,
        phone,
        code: '123456',
      }).expect(400);
      clock.advance(61000);
      await post('auth/phone/code', { phone }).timeout(4000).expect(200);
      expect(send).toHaveBeenCalledTimes(2);
      expect(check).not.toHaveBeenCalled();
    } finally {
      release();
      check.mockRestore();
      send.mockRestore();
      access.mockRestore();
    }
  });
  it('服务端拒绝额外参数、明文号码不写进数据库或日志', async () => {
    await post('auth/phone/code', { phone: '19900000004', environment: 'live' }).expect(400);
    const rows = (await db.query('select * from identity.phone_challenges')).rows;
    expect(rows.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(rows);
    for (const secret of secrets) {
      expect(capture.text).not.toContain(secret);
      expect(serialized).not.toContain(secret);
    }
  });
});
