import 'reflect-metadata';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuthResponse, PhoneChallenge } from '@weiban/contracts';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/main.js';
import { DATABASE, TestClock, type Database } from '../src/platform/index.js';
import { NestPinoLogger } from '../src/platform/logging/nest-logger.js';
import { describeDb, resetTestDatabase } from './support/db.js';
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
  it('仅允许本人确认密码，限制重发，绑定后只显示尾号，禁止跨用途和重复验证', async () => {
    const phone = '19900000001';
    const status = await request(base).get('/api/v1/auth/phone/status').expect(200);
    expect(status.body).toEqual({ mode: 'demo', environment: 'test', signature: null });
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
    const proof = await issue(phone);
    await post('auth/phone/login', { ...proof, device }).expect(401);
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
    const user = await register('phone_burst');
    const phone = '19900000003';
    secrets.add(phone);
    const attempts = await Promise.all(
      Array.from({ length: 9 }, () => post('auth/phone/code', { phone })),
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
