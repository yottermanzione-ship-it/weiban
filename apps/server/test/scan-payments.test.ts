import 'reflect-metadata';
import { generateKeyPairSync, sign, randomUUID, createHash, randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import sharp from 'sharp';
import {
  AuthResponse,
  ScanOrder,
  ScanMonitorEndpoints,
  pointsToMicros,
  type ScanMonitorReport,
} from '@weiban/contracts';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/main.js';
import {
  ScanPaymentService,
  monitorSigningText,
  BillingTestQueries,
  BillingLifecycle,
  MembershipOrderService,
} from '../src/modules/billing/testing.js';
import { FreeChatPool } from '../src/modules/billing/index.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import { DATABASE, TestClock, type Database } from '../src/platform/index.js';
import { NestPinoLogger } from '../src/platform/logging/nest-logger.js';
import { describeDb, resetTestDatabase, withClient } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';

describeDb('扫码支付：真实数据库、设备签名、并发与用户隔离', () => {
  let app: INestApplication, service: ScanPaymentService, database: Database, q: BillingTestQueries;
  let url = '',
    adminId = '',
    adminToken = '',
    deviceId = '',
    image = '';
  const clock = new TestClock('2026-11-08T08:00:00.000Z');
  const { logger, capture } = captureLogger('warn');
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const device = {
    platform: 'web',
    name: 'Synthetic payment test',
    appVersion: '7.6',
    timeZone: 'Asia/Shanghai',
  };
  let counter = 0,
    ip = 0;
  const http = () => request(url);
  const address = () => `10.77.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`;
  async function user() {
    const body = (
      await http()
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', address())
        .send({ username: `scan_${++counter}`, password: 'synthetic-password-only', device })
        .expect(201)
    ).body;
    const auth = AuthResponse.parse(body);
    return { id: auth.user.userId, token: auth.session.token };
  }
  async function signed(event: ScanMonitorReport['event']) {
    const input: ScanMonitorReport = {
      deviceId,
      requestTime: clock.now().toISOString(),
      event,
      signature: '',
    };
    input.signature = sign(
      'sha256',
      Buffer.from(monitorSigningText(input)),
      keys.privateKey,
    ).toString('base64');
    return input;
  }
  const heartbeat = async () =>
    service.report(await signed({ type: 'heartbeat', listenerConnected: true, queued: 0 }));
  async function receipt(
    order: ScanOrder,
    overrides: Partial<Extract<ScanMonitorReport['event'], { type: 'receipt' }>> = {},
  ) {
    return signed({
      type: 'receipt',
      eventId: createHash('sha256').update(randomUUID()).digest('hex'),
      channel: order.channel,
      amountFen: order.amountFen,
      observedAt: clock.now().toISOString(),
      postedAt: clock.now().toISOString(),
      ...overrides,
    });
  }
  async function order(
    userId: string,
    amountFen = 2000 + counter * 100,
    channel: 'wechat' | 'alipay' = 'wechat',
  ) {
    return service.create(userId, {
      clientOrderId: randomUUID(),
      channel,
      purchase: { kind: 'recharge', amountFen },
    });
  }
  beforeAll(async () => {
    await resetTestDatabase();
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
    database = app.get(DATABASE);
    service = app.get(ScanPaymentService);
    q = new BillingTestQueries(database);
    await app.get(IdentityCommands).createAdmin('scan_admin', 'synthetic-admin-password');
    const auth = AuthResponse.parse(
      (
        await http()
          .post('/api/v1/auth/login')
          .set('X-Forwarded-For', address())
          .send({
            username: 'scan_admin',
            password: 'synthetic-admin-password',
            device,
            kind: 'admin',
          })
          .expect(200)
      ).body,
    );
    adminId = auth.user.userId;
    adminToken = auth.session.token;
    expect((await service.options()).enabled).toBe(false);
    const pair = await service.pairCode(adminId, '合成监控');
    deviceId = pair.deviceId;
    const signature = sign(
      'sha256',
      Buffer.from(`wb-pay-pair-v1|${deviceId}|${pair.pairCode}|${publicKey}`),
      keys.privateKey,
    ).toString('base64');
    const pairInput = { deviceId, pairCode: pair.pairCode, publicKey, signature };
    expect(
      (await http().post(ScanMonitorEndpoints.pair.path).send(pairInput).expect(201)).body,
    ).toMatchObject({ active: true });
    expect((await service.devices()).find((d) => d.id === deviceId)?.active).toBe(true);
    await service.pair(pairInput); // response lost, same proof safely retries
    expect(capture.text).not.toContain(pair.pairCode);
    await heartbeat();
    image =
      'data:image/png;base64,' +
      (
        await sharp(randomBytes(200 * 200 * 3), { raw: { width: 200, height: 200, channels: 3 } })
          .png()
          .toBuffer()
      ).toString('base64');
    expect(image.length).toBeGreaterThan(100_000);
    await http()
      .put('/api/v1/admin/scan-payments/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: true, cutoverConfirmed: true, wechatQr: image, alipayQr: image })
      .expect(200);
  }, 120_000);
  afterAll(async () => {
    await app?.close();
  });

  it('首次设置自动启用，重复申请复用，换机和停用不会被配对重放覆盖', async () => {
    const first = await service.pairCode(adminId, '新手机');
    const again = await service.pairCode(adminId, '新手机');
    expect(first.deviceId).toBe(again.deviceId);
    const pairKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pub = pairKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const input = (p: typeof first) => ({
      deviceId: p.deviceId,
      pairCode: p.pairCode,
      publicKey: pub,
      signature: sign(
        'sha256',
        Buffer.from(`wb-pay-pair-v1|${p.deviceId}|${p.pairCode}|${pub}`),
        pairKeys.privateKey,
      ).toString('base64'),
    });
    await expect(service.pair(input(first))).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(await service.pair(input(again))).toMatchObject({ active: false });
    expect((await service.devices()).filter((d) => d.active).map((d) => d.id)).toEqual([deviceId]);
    await service.activate(adminId, again.deviceId, true);
    await service.activate(adminId, again.deviceId, false);
    expect(await service.pair(input(again))).toMatchObject({ active: false });
    expect((await service.devices()).filter((d) => d.active)).toHaveLength(0);
    await service.activate(adminId, deviceId, true);
    await heartbeat();
  });

  it('只有管理会话能配置、生成配对码；普通用户不能伪造已付款或看别人订单', async () => {
    const a = await user(),
      b = await user(),
      o = await order(a.id);
    await http()
      .get('/api/v1/admin/scan-payments/settings')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(403);
    await http()
      .post('/api/v1/admin/scan-payments/devices')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ name: 'fake' })
      .expect(403);
    await http()
      .get(`/api/v1/billing/scan/orders/${o.id}`)
      .set('Authorization', `Bearer ${b.token}`)
      .expect(404);
    await http()
      .post('/api/v1/billing/scan/orders')
      .set('Authorization', `Bearer ${b.token}`)
      .send({
        clientOrderId: randomUUID(),
        channel: 'wechat',
        purchase: { kind: 'recharge', amountFen: 500, points: 999999 },
      })
      .expect(400);
    await expect(
      service.create(b.id, {
        clientOrderId: randomUUID(),
        channel: 'wechat',
        purchase: { kind: 'recharge', amountFen: 500 },
      }),
    ).resolves.toMatchObject({ points: 500 });
    await service.get(a.id, o.id, true);
  });
  it('微信/支付宝均可到账；一分等于一积分；重复并发上报只记一笔', async () => {
    for (const channel of ['wechat', 'alipay'] as const) {
      const u = await user(),
        o = await order(u.id, 3000, channel),
        event = await receipt(o);
      const results = await Promise.all([
        service.report(event),
        service.report(event),
        service.report(event),
      ]);
      expect(
        results.every(
          (r) => r.status === 'matched' && 'purchaseKind' in r && r.purchaseKind === 'recharge',
        ),
      ).toBe(true);
      const detail = (await service.receipts({ limit: 100 })).items.find(
        (r) => r.orderId === o.id,
      )!;
      expect(detail).toMatchObject({
        purchaseKind: 'recharge',
        purchaseTitle: '积分充值',
        postedAt: clock.now().toISOString(),
      });
      expect((await service.get(u.id, o.id)).status).toBe('paid');
      const entries = (await q.ledgerOf(u.id)).filter((e) => e.purpose === 'scan_recharge');
      expect(entries).toHaveLength(1);
      expect(Number(entries[0]!.amount_micros)).toBe(o.amountFen * 10000);
      await http()
        .get('/api/v1/billing/wallet')
        .set('Authorization', `Bearer ${u.token}`)
        .expect(200)
        .expect(({ body }) => {
          expect(body.hasRecharged).toBe(true);
        });
      expect(Number((await q.account(u.id))?.bonus_balance_micros)).toBe(0);
      await expect(service.get(u.id, o.id, true)).resolves.toMatchObject({ status: 'paid' });
    }
  });
  it('有金额的可疑通知会显示在后台；即使同渠道同金额有订单也不自动入账，签名防止移除核对标记', async () => {
    for (const reviewReason of [
      'notice_uncertain',
      'notice_multiple_amounts',
      'notice_summary',
    ] as const) {
      await heartbeat();
      const u = await user(),
        o = await order(u.id, 12345, 'alipay');
      const input = await receipt(o, { reviewReason });
      expect(monitorSigningText(input)).toMatch(/^wb-pay-v2\|/);
      const tampered = structuredClone(input);
      if (tampered.event.type === 'receipt') delete tampered.event.reviewReason;
      await http().post(ScanMonitorEndpoints.report.path).send(tampered).expect(401);
      const first = await http().post(ScanMonitorEndpoints.report.path).send(input).expect(201);
      expect(first.body).toMatchObject({ ok: true, status: 'review', purchaseKind: null });
      await http().post(ScanMonitorEndpoints.report.path).send(input).expect(201);
      expect((await service.get(u.id, o.id)).status).toBe('pending');
      expect((await q.ledgerOf(u.id)).filter((e) => e.purpose === 'scan_recharge')).toHaveLength(0);
      const listed = (
        await http()
          .get('/api/v1/admin/scan-payments/receipts?limit=100')
          .set('Authorization', `Bearer ${adminToken}`)
          .expect(200)
      ).body;
      const matches = listed.items.filter(
        (r: { eventId: string }) => r.eventId === (input.event as { eventId: string }).eventId,
      );
      expect(matches).toHaveLength(1);
      expect(matches[0]).toMatchObject({
        channel: 'alipay',
        amountFen: o.amountFen,
        status: 'review',
        reason: reviewReason,
        orderId: null,
      });
      expect(JSON.stringify(listed)).not.toContain('noticeText');
    }
  });
  it('待核对原文单独签名上报，管理员可查看和关联，入账前原因保留', async () => {
    await heartbeat();
    const payer = await user();
    const expected = await order(payer.id, 853, 'alipay');
    await order((await user()).id, 853, 'wechat');
    const input = await receipt(expected, { reviewReason: 'notice_summary' });
    if (input.event.type !== 'receipt') throw new Error('Expected receipt');
    const eventId = input.event.eventId;
    const base = '/api/v1/admin/scan-payments/receipts';
    const auth = `Bearer ${adminToken}`;
    await expect(service.report(input)).resolves.toMatchObject({
      status: 'review',
      requestNotice: true,
    });
    const original = '支付宝商家服务\n收款8.53元\n累计收款17.06元';
    const notice = await signed({ type: 'notice', eventId, noticeText: original });
    await http()
      .post(ScanMonitorEndpoints.report.path)
      .send({ ...notice, event: { ...notice.event, noticeText: '替换后的通知' } })
      .expect(401);

    const list = (
      await http()
        .get(base + '?status=review')
        .set('Authorization', auth)
        .expect(200)
    ).body;
    const row = list.items.find((item: { eventId: string }) => item.eventId === eventId);
    const path = `${base}/${row.id}`;
    await http().get(path).set('Authorization', `Bearer ${payer.token}`).expect(403);
    const before = (await http().get(path).set('Authorization', auth).expect(200)).body;
    expect(before.noticeText).toBeNull();
    expect(before.candidates.items.map((candidate: ScanOrder) => candidate.id)).toContain(
      expected.id,
    );
    expect(
      before.candidates.items.every(
        (candidate: ScanOrder) => candidate.channel === 'alipay' && candidate.amountFen === 853,
      ),
    ).toBe(true);
    expect(before.candidates.items[0]).not.toHaveProperty('qr');

    await http()
      .post(`${path}/resolve`)
      .set('Authorization', auth)
      .send({ orderId: expected.id, reason: '管理员确认关联入账' })
      .expect(201);
    // The monitor may finish uploading after the admin has already processed the receipt.
    await http().post(ScanMonitorEndpoints.report.path).send(notice).expect(201);
    await http().post(ScanMonitorEndpoints.report.path).send(notice).expect(201);
    const stored = await withClient(
      async (client) =>
        (
          await client.query('SELECT notice_ciphertext FROM billing.scan_receipts WHERE id = $1', [
            row.id,
          ])
        ).rows[0].notice_ciphertext as Buffer,
    );
    expect(stored).toBeInstanceOf(Buffer);
    expect(stored.includes(Buffer.from(original))).toBe(false);
    const after = await http().get(path).set('Authorization', auth).expect(200);
    expect(after.headers['cache-control']).toBe('no-store');
    expect(after.body).toMatchObject({
      receipt: { status: 'matched', reason: 'manual', reviewReason: 'notice_summary' },
      noticeText: original,
      linkedOrder: { id: expected.id },
      candidates: { items: [], nextCursor: null },
    });
    expect(
      (await http().get(base).set('Authorization', auth).expect(200)).body.items,
    ).not.toContainEqual(expect.objectContaining({ noticeText: original }));
    await app.get(BillingLifecycle).purgeUser(payer.id);
    await http().post(ScanMonitorEndpoints.report.path).send(notice).expect(201);
    expect((await http().get(path).set('Authorization', auth).expect(200)).body).toMatchObject({
      noticeText: null,
      linkedOrder: { id: expected.id, userId: null },
    });
    const automatic = await receipt(await order((await user()).id, 947));
    const autoResult = await service.report(automatic);
    expect(autoResult).toMatchObject({ status: 'matched' });
    expect(autoResult).not.toHaveProperty('requestNotice');
    if (automatic.event.type !== 'receipt') throw new Error('Expected automatic receipt');
    await http()
      .post(ScanMonitorEndpoints.report.path)
      .send(
        await signed({ type: 'notice', eventId: automatic.event.eventId, noticeText: original }),
      )
      .expect(404);
  });
  it('仅正在付款的同渠道订单占用金额；并发减零头，取消后释放原金额', async () => {
    const users = await Promise.all([user(), user(), user()]);
    const result = await Promise.all(users.map((u) => order(u.id, 6000)));
    expect(new Set(result.map((o) => o.amountFen)).size).toBe(3);
    expect(result.map((o) => o.points).sort()).toEqual([5998, 5999, 6000]);
    await service.get(users[0]!.id, result[0]!.id, true);
    const retry = await order(users[0]!.id, 6000);
    expect(retry.amountFen).toBe(result[0]!.amountFen);
    const lowTierUsers = await Promise.all([user(), user()]);
    const lowTier = await Promise.all(lowTierUsers.map((u) => order(u.id, 500, 'alipay')));
    expect(lowTier.map((o) => o.amountFen).sort()).toEqual([499, 500]);
    expect(lowTier.map((o) => o.points)).toEqual([500, 500]);
  });
  it('同一用户的微信充值不会阻止支付宝会员，但同渠道仍只能有一笔待付款订单', async () => {
    const u = await user();
    const recharge = await order(u.id, 4321, 'wechat');
    const member = await service.create(u.id, {
      clientOrderId: randomUUID(),
      channel: 'alipay',
      purchase: { kind: 'membership', planId: 'month' },
    });
    expect(member.kind).toBe('membership');
    expect(member.id).not.toBe(recharge.id);
    expect(member.amountFen).toBe(member.baseFen);
    await expect(order(u.id, 5432, 'wechat')).rejects.toMatchObject({ code: 'conflict' });
    expect(await service.report(await receipt(recharge))).toMatchObject({
      purchaseKind: 'recharge',
    });
    expect(await service.report(await receipt(member))).toMatchObject({
      purchaseKind: 'membership',
    });
    expect((await q.ledgerOf(u.id)).filter((e) => e.purpose === 'scan_recharge')).toHaveLength(1);
    expect(
      (await app.get(MembershipOrderService).listOrders({ userId: u.id, limit: 10 })).items,
    ).toHaveLength(1);
  });
  it('已付、取消和过期历史不减价；旧通知即使换事件编号也不能给新订单入账', async () => {
    const u = await user(),
      amount = 8765;
    const first = await order(u.id, amount, 'alipay');
    const old = await receipt(first);
    await service.report(old);
    clock.advance(10_000);
    await heartbeat();
    const second = await order(u.id, amount, 'alipay');
    expect(second.amountFen).toBe(amount);
    if (old.event.type !== 'receipt') throw Error('fixture');
    const replay = await signed({
      ...old.event,
      eventId: createHash('sha256').update(randomUUID()).digest('hex'),
    });
    expect((await service.report(replay)).status).toBe('review');
    expect((await service.get(u.id, second.id)).status).toBe('pending');
    await service.get(u.id, second.id, true);
    const third = await order(u.id, amount, 'alipay');
    expect(third.amountFen).toBe(amount);
    clock.advance(16 * 60_000);
    await heartbeat();
    const fourth = await order(u.id, amount, 'alipay');
    expect(fourth.amountFen).toBe(amount);
    expect((await q.ledgerOf(u.id)).filter((e) => e.purpose === 'scan_recharge')).toHaveLength(1);
  });
  it('会员也只在真实撞金额时减零头，权益保持快照；历史订单不占金额', async () => {
    const a = await user(),
      b = await user(),
      c = await user();
    const member = (id: string) =>
      service.create(id, {
        clientOrderId: randomUUID(),
        channel: 'wechat',
        purchase: { kind: 'membership', planId: 'month' },
      });
    const first = await member(a.id),
      second = await member(b.id);
    expect(first.amountFen).toBe(first.baseFen);
    expect(second.amountFen).toBe(first.amountFen - 1);
    expect(second.points).toBe(first.points);
    await service.get(a.id, first.id, true);
    const next = await member(c.id);
    expect(next.amountFen).toBe(next.baseFen);
    expect((await service.report(await receipt(second))).status).toBe('matched');
    expect(
      (await app.get(MembershipOrderService).listOrders({ userId: b.id, limit: 10 })).items[0],
    ).toMatchObject({
      priceFen: second.amountFen,
      bonusPoints: second.points,
    });
    await service.get(c.id, next.id, true);
  });
  it('请求响应丢失后重试取回同一订单，不接受同编号换购买内容', async () => {
    const u = await user(),
      input = {
        clientOrderId: randomUUID(),
        channel: 'alipay' as const,
        purchase: { kind: 'recharge' as const, amountFen: 8888 },
      };
    const first = await service.create(u.id, input);
    expect((await service.create(u.id, input)).id).toBe(first.id);
    await expect(
      service.create(u.id, { ...input, purchase: { kind: 'recharge', amountFen: 8889 } }),
    ).rejects.toMatchObject({ code: 'conflict' });
  });
  it('设备签名绑定渠道、金额、时刻，禁用设备不能上报', async () => {
    const u = await user(),
      o = await order(u.id),
      input = await receipt(o);
    const tampered = { ...input, event: { ...input.event, amountFen: 1 } } as ScanMonitorReport;
    await expect(service.report(tampered)).rejects.toMatchObject({ code: 'unauthenticated' });
    await service.activate(adminId, deviceId, false);
    await expect(service.report(input)).rejects.toMatchObject({ code: 'unauthenticated' });
    await service.activate(adminId, deviceId, true);
    await heartbeat();
    await service.report(input);
  });
  it('迟到补报、无匹配及不同金额保留核对，不自动给最新买家入账', async () => {
    const u = await user(),
      o = await order(u.id);
    const oldTime = new Date(clock.now().getTime() - 10 * 60_000).toISOString();
    const event = await receipt(o, { observedAt: oldTime, postedAt: oldTime });
    expect((await service.report(event)).status).toBe('review');
    expect((await service.get(u.id, o.id)).status).toBe('pending');
    const r = (await service.receipts({ limit: 100 })).items.find(
      (r) => r.eventId === (event.event as { eventId: string }).eventId,
    )!;
    expect(r.reason).toBe('delayed_or_clock');
    const resolved = await service.resolve(adminId, r.id, o.id, '合成账单与订单已核对');
    expect(resolved.status).toBe('matched');
    await service.resolve(adminId, r.id, o.id, '响应丢失安全重试');
    expect((await q.ledgerOf(u.id)).filter((e) => e.purpose === 'scan_recharge')).toHaveLength(1);
    const wrong = await receipt(o, { amountFen: o.amountFen + 7 });
    await service.report(wrong);
    const unmatched = (await service.receipts({ limit: 100 })).items.find(
      (r) => r.eventId === (wrong.event as { eventId: string }).eventId,
    )!;
    expect(unmatched.status).toBe('review');
    await expect(
      service.resolve(adminId, unmatched.id, o.id, '金额不符必须拒绝'),
    ).rejects.toMatchObject({ code: 'conflict' });
  });
  it('锁等待中手机时钟快一秒，服务器先收到的旧收款不能匹配稍后才建的同额订单', async () => {
    clock.advance(16 * 60_000);
    await heartbeat();
    const first = await user(),
      next = await user();
    const old = await order(first.id, 500, 'wechat');
    await service.get(first.id, old.id, true);
    const received = clock.now();
    const deviceTime = new Date(+received + 1000).toISOString();
    const input = await receipt(old, { postedAt: deviceTime, observedAt: deviceTime });
    const result = await withClient(async (client) => {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('billing:scan-payments',0))",
      );
      const waitFor = async (count: number) => {
        await expect
          .poll(
            async () => {
              const locks =
                await client.query(`SELECT count(*)::int waiting FROM pg_locks blocked JOIN pg_locks held
            ON held.locktype='advisory' AND blocked.locktype=held.locktype
            AND held.classid=blocked.classid AND held.objid=blocked.objid AND held.objsubid=blocked.objsubid
            AND held.database=blocked.database
            WHERE held.pid=pg_backend_pid() AND held.granted AND NOT blocked.granted`);
              return locks.rows[0].waiting;
            },
            { timeout: 8000, interval: 25 },
          )
          .toBe(count);
      };
      try {
        const claim = order(next.id, 500, 'wechat');
        await waitFor(1);
        const arrival = service.report(input);
        await waitFor(2);
        clock.advance(500);
        await client.query('COMMIT');
        const [created, notice] = await Promise.all([claim, arrival]);
        return { created, notice };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
    expect(result.created.amountFen).toBe(500);
    expect(Date.parse(result.created.createdAt)).toBe(+received + 500);
    expect(result.notice.status).toBe('review');
    expect((await service.get(next.id, result.created.id)).status).toBe('pending');
    expect((await q.ledgerOf(next.id)).filter((e) => e.purpose === 'scan_recharge')).toHaveLength(
      0,
    );
    expect((await service.report(input)).status).toBe('review');
    clock.advance(2000);
    expect((await service.report(await receipt(result.created))).status).toBe('matched');
    expect((await q.ledgerOf(next.id)).filter((e) => e.purpose === 'scan_recharge')).toHaveLength(
      1,
    );
  });
  it('取消与过期订单不自动履约', async () => {
    const u = await user(),
      o = await order(u.id);
    await service.get(u.id, o.id, true);
    expect((await service.report(await receipt(o))).status).toBe('review');
    const u2 = await user(),
      o2 = await order(u2.id);
    clock.advance(16 * 60_000);
    await heartbeat();
    expect((await service.report(await receipt(o2))).status).toBe('review');
    expect((await service.get(u2.id, o2.id)).status).toBe('expired');
    expect((await q.ledgerOf(u2.id)).filter((e) => e.purpose === 'scan_recharge')).toHaveLength(0);
  });
  it('会员按快照开通，月季年首次价独立，重复同档才按原价', async () => {
    const u = await user();
    const first = await service.create(u.id, {
      clientOrderId: randomUUID(),
      channel: 'wechat',
      purchase: { kind: 'membership', planId: 'month' },
    });
    expect(first.baseFen).toBe(1290);
    const svc = app.get(MembershipOrderService),
      original = await svc.getSettings();
    await svc.updateSettings(adminId, {
      ...original,
      plans: original.plans.map((p) => ({ ...p, bonusPoints: 1 })),
    });
    await service.report(await receipt(first));
    await svc.updateSettings(adminId, original);
    expect(Number((await q.account(u.id))?.bonus_balance_micros)).toBe(3000 * 10000);
    expect((await svc.offer(u.id)).firstPurchaseAvailableByPlan).toEqual({
      month: false,
      quarter: true,
      year: true,
    });
    const second = await service.create(u.id, {
      clientOrderId: randomUUID(),
      channel: 'alipay',
      purchase: { kind: 'membership', planId: 'quarter' },
    });
    expect(second.baseFen).toBe(3990);
    await service.report(await receipt(second));
    const third = await service.create(u.id, {
      clientOrderId: randomUUID(),
      channel: 'wechat',
      purchase: { kind: 'membership', planId: 'year' },
    });
    expect(third.baseFen).toBe(15990);
    await service.report(await receipt(third));
    const repeat = await service.create(u.id, {
      clientOrderId: randomUUID(),
      channel: 'alipay',
      purchase: { kind: 'membership', planId: 'quarter' },
    });
    expect(repeat.baseFen).toBe(5800);
    await service.report(await receipt(repeat));
    const rows = (await svc.listOrders({ userId: u.id, limit: 10 })).items;
    expect(rows).toHaveLength(4);
    expect(rows.filter((r) => r.firstPurchase)).toHaveLength(3);
    const initial = rows.find((r) => r.planId === 'month')!,
      renewal = rows.find((r) => r.planId === 'quarter' && r.firstPurchase)!;
    expect(renewal.startsAt).toBe(initial.endsAt);
    expect(renewal.bonusPoints).toBe(9000);
    expect((await svc.offer(u.id)).firstPurchaseAvailableByPlan).toEqual({
      month: false,
      quarter: false,
      year: false,
    });
  });
  it('三档会员按实际赠分及首购价结算，首购用完按原价，两种渠道共用资格', async () => {
    const settings = app.get(MembershipOrderService),
      before = await settings.getSettings();
    const bonuses = { month: 2000, quarter: 6000, year: 24000 };
    try {
      await settings.updateSettings(adminId, {
        ...before,
        plans: before.plans.map((p) => ({ ...p, bonusPoints: bonuses[p.planId] })),
      });
      const u = await user();
      for (const [planId, first, regular] of [
        ['month', 1290, 2000],
        ['quarter', 3990, 5800],
        ['year', 15990, 19800],
      ] as const) {
        for (const [channel, expected] of [
          ['alipay', first],
          ['wechat', regular],
        ] as const) {
          const buy = () =>
            service.create(u.id, {
              clientOrderId: randomUUID(),
              channel,
              purchase: { kind: 'membership', planId },
            });
          if (planId === 'year' && channel === 'wechat') {
            await expect(buy()).rejects.toThrow('创建订单过于频繁');
            clock.advance(16 * 60_000);
            await heartbeat();
          }
          const o = await buy();
          expect(o).toMatchObject({ baseFen: expected, points: bonuses[planId] });
          const input = await receipt(o);
          expect((await service.report(input)).status).toBe('matched');
          await service.report(input);
          expect((await settings.offer(u.id)).firstPurchaseAvailableByPlan?.[planId]).toBe(false);
          expect(await app.get(FreeChatPool).hasPaid(u.id)).toBe(true);
        }
      }
      expect((await settings.listOrders({ userId: u.id, limit: 10 })).items).toHaveLength(6);
      expect(Number((await q.account(u.id))?.bonus_balance_micros)).toBe(64000 * 10000);
    } finally {
      await settings.updateSettings(adminId, before);
    }
  });
  it('人工会员仅认明确收款，未付和赠送排除，缺证据只核对一次', async () => {
    const pool = app.get(FreeChatPool);
    for (const note of [
      '赠送',
      '活动赠送一个月',
      '未付款',
      '赠送月卡',
      '已收款',
      '实收 1 元',
      null,
    ]) {
      const u = await user();
      const { order: m } = await app.get(MembershipOrderService).createOrder(adminId, {
        clientOrderId: randomUUID(),
        userId: u.id,
        planId: 'month',
        ...(note === null ? {} : { note }),
      });
      expect(await pool.hasPaid(u.id), note ?? '缺少收款依据').toBe(note === '已收款');
      const pending = (await pool.reviews()).items.find((i) => i.userId === u.id);
      if (note === '实收 1 元') {
        expect(pending?.entryId).toBe(m.orderId);
        expect(await pool.review(adminId, m.orderId, 100)).toEqual({ eligible: false });
        expect(await pool.hasPaid(u.id)).toBe(false);
      } else if (note === null) {
        expect(pending?.entryId).toBe(m.orderId);
        expect(await pool.review(adminId, pending!.entryId, 500)).toEqual({ eligible: true });
        expect((await pool.reviews()).items.some((i) => i.userId === u.id)).toBe(false);
      } else expect(pending).toBeUndefined();
    }
  });
  it('会员优惠被后台开通占用时不重复优惠，保留到账待核对', async () => {
    const u = await user(),
      o = await service.create(u.id, {
        clientOrderId: randomUUID(),
        channel: 'alipay',
        purchase: { kind: 'membership', planId: 'month' },
      });
    await app
      .get(MembershipOrderService)
      .createOrder(adminId, { clientOrderId: randomUUID(), userId: u.id, planId: 'month' });
    expect((await service.report(await receipt(o))).status).toBe('review');
    expect((await service.get(u.id, o.id)).status).toBe('review');
  });
  it('迁移前首次价订单保留，三档并发各一次且重复同订单不重发积分', async () => {
    const u = await user(),
      orders = app.get(MembershipOrderService);
    const legacy = await orders.createOrder(adminId, {
      userId: u.id,
      clientOrderId: randomUUID(),
      planId: 'month',
    });
    await database.query(
      "UPDATE billing.membership_orders SET first_purchase_campaign='legacy' WHERE id=$1",
      [legacy.order.orderId],
    );
    expect((await orders.offer(u.id)).firstPurchaseAvailableByPlan).toEqual({
      month: true,
      quarter: true,
      year: true,
    });
    const monthKey = randomUUID();
    const current = await Promise.all(
      (['month', 'month', 'quarter', 'year'] as const).map((planId) =>
        orders.createOrder(adminId, {
          userId: u.id,
          clientOrderId: planId === 'month' ? monthKey : randomUUID(),
          planId,
        }),
      ),
    );
    expect(current.every((result) => result.order.firstPurchase)).toBe(true);
    expect(current[0]!.order.orderId).toBe(current[1]!.order.orderId);
    expect((await orders.offer(u.id)).firstPurchaseAvailableByPlan).toEqual({
      month: false,
      quarter: false,
      year: false,
    });
    const history = await orders.listOrders({ userId: u.id, limit: 10 });
    expect(history.items).toHaveLength(4);
    expect(history.items.find((item) => item.orderId === legacy.order.orderId)).toEqual(
      legacy.order,
    );
    expect(
      (await q.ledgerOf(u.id)).filter((entry) => entry.purpose === 'membership_bonus'),
    ).toHaveLength(4);
  });
  it('迁移前的待付快照按原报价兑现且不占用迁移后的同档首次价', async () => {
    const u = await user();
    const old = await service.create(u.id, {
      clientOrderId: randomUUID(),
      channel: 'wechat',
      purchase: { kind: 'membership', planId: 'month' },
    });
    await database.query(
      "UPDATE billing.scan_orders SET snapshot=snapshot-'firstPurchaseCampaign' WHERE id=$1",
      [old.id],
    );
    expect((await service.report(await receipt(old))).status).toBe('matched');
    expect(
      (await app.get(MembershipOrderService).offer(u.id)).firstPurchaseAvailableByPlan,
    ).toEqual({
      month: true,
      quarter: true,
      year: true,
    });
    const current = await service.create(u.id, {
      clientOrderId: randomUUID(),
      channel: 'alipay',
      purchase: { kind: 'membership', planId: 'month' },
    });
    expect(current.baseFen).toBe(1290);
    expect((await service.report(await receipt(current))).status).toBe('matched');
    const rows = (await app.get(MembershipOrderService).listOrders({ userId: u.id, limit: 10 }))
      .items;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.firstPurchase)).toBe(true);
  });
  it('写流水失败整笔回滚，设备重试后只入账一次', async () => {
    const u = await user(),
      o = await order(u.id),
      event = await receipt(o);
    await withClient((c) =>
      c.query(
        `CREATE FUNCTION billing.scan_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.purpose='scan_recharge' THEN RAISE EXCEPTION 'synthetic failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER scan_test_fail BEFORE INSERT ON billing.ledger_entries FOR EACH ROW EXECUTE FUNCTION billing.scan_test_fail()`,
      ),
    );
    try {
      await expect(service.report(event)).rejects.toMatchObject({
        cause: { message: 'synthetic failure' },
      });
    } finally {
      await withClient((c) =>
        c.query(
          'DROP TRIGGER scan_test_fail ON billing.ledger_entries; DROP FUNCTION billing.scan_test_fail()',
        ),
      );
    }
    expect((await service.get(u.id, o.id)).status).toBe('pending');
    expect((await service.report(event)).status).toBe('matched');
    expect((await q.ledgerOf(u.id)).filter((e) => e.purpose === 'scan_recharge')).toHaveLength(1);
  });
  it('注销中的账号不入账；清除账号后保留无身份金额隔离记录', async () => {
    const u = await user(),
      o = await order(u.id),
      event = await receipt(o);
    await withClient((c) =>
      c.query("UPDATE identity.users SET status='deleting' WHERE id=$1", [u.id]),
    );
    expect((await service.report(event)).status).toBe('review');
    await app.get(BillingLifecycle).purgeUser(u.id);
    expect(await app.get(BillingLifecycle).countUserData(u.id)).toBe(0);
    const tombstone = (await service.list(null, { limit: 100 })).items.find((r) => r.id === o.id)!;
    expect(tombstone.userId).toBeNull();
    expect(tombstone.qr).toBe('');
    expect((await service.report(event)).status).toBe('review');
    expect(await q.account(u.id)).toBeNull();
  });
  it('心跳过期或监听断开不接受新订单，但已有真实到账保留供核对', async () => {
    const u = await user();
    clock.advance(3 * 60_000);
    expect((await service.options()).monitorOnline).toBe(false);
    await expect(order(u.id)).rejects.toMatchObject({ code: 'conflict' });
    await heartbeat();
    await service.report(await signed({ type: 'heartbeat', listenerConnected: false, queued: 0 }));
    await expect(order(u.id)).rejects.toMatchObject({ code: 'conflict' });
    await heartbeat();
  });
  it('重复事件改金额必须冲突；原账目保持不变', async () => {
    const u = await user(),
      o = await order(u.id),
      event = await receipt(o);
    await service.report(event);
    const sameEvent = event.event as Extract<ScanMonitorReport['event'], { type: 'receipt' }>;
    await expect(
      service.report(await signed({ ...sameEvent, amountFen: o.amountFen + 1 })),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect((await q.ledgerOf(u.id)).filter((e) => e.purpose === 'scan_recharge')).toHaveLength(1);
  });
  it('旧接口固定关闭标志仍兼容旧客户端，新扫码渠道独立启用', async () => {
    const u = await user();
    expect(
      (
        await http()
          .get('/api/v1/me/membership/offer')
          .set('Authorization', `Bearer ${u.token}`)
          .expect(200)
      ).body.paymentEnabled,
    ).toBe(false);
    expect((await service.options()).enabled).toBe(true);
    await http()
      .get('/api/v1/admin/scan-payments/receipts')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(capture.text).not.toContain('BEGIN PRIVATE KEY');
  });
  it('手机漏报可由管理员核实账单入账，重复编号与错误金额不能重复发权益', async () => {
    const u = await user(),
      o = await order(u.id);
    const input = {
      orderId: o.id,
      amountFen: o.amountFen,
      receiptReference: 'SYNTHETIC_BANK_123456',
      reason: '合成账单核对，非真实付款',
    };
    await http()
      .post('/api/v1/admin/scan-payments/manual-receipts')
      .set('Authorization', `Bearer ${u.token}`)
      .send(input)
      .expect(403);
    await expect(
      service.manualReceipt(adminId, { ...input, amountFen: o.amountFen + 1 }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect((await service.manualReceipt(adminId, input)).status).toBe('matched');
    expect(
      (
        await service.manualReceipt(adminId, {
          ...input,
          receiptReference: input.receiptReference.toLowerCase(),
        })
      ).status,
    ).toBe('matched');
    expect((await q.ledgerOf(u.id)).filter((e) => e.purpose === 'scan_recharge')).toHaveLength(1);
    const other = await user(),
      otherOrder = await order(other.id);
    await expect(
      service.manualReceipt(adminId, {
        ...input,
        orderId: otherOrder.id,
        amountFen: otherOrder.amountFen,
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
    const { rows } = await database.query<{ found: boolean }>(
      "SELECT EXISTS(SELECT 1 FROM billing.scan_receipts WHERE event_id LIKE '%SYNTHETIC_BANK%') AS found",
    );
    expect(rows[0]!.found).toBe(false);
  });

  it('5 元档逐分降至 4.90 再上探到 5.10，每个订单按展示的承诺入账，迟到通知不挪用', async () => {
    clock.advance(16 * 60_000);
    await heartbeat();
    const amounts = [
      500, 499, 498, 497, 496, 495, 494, 493, 492, 491, 490, 501, 502, 503, 504, 505, 506, 507, 508,
      509, 510,
    ];
    const buyers = [];
    for (let i = 0; i < 22; i++) buyers.push(await user());
    const first: ScanOrder[] = [];
    for (let i = 0; i < amounts.length; i++) {
      const created = await order(buyers[i]!.id, 500, 'alipay');
      expect(created).toMatchObject({
        baseFen: 500,
        amountFen: amounts[i],
        points: Math.max(500, amounts[i]!),
        status: 'pending',
      });
      first.push(created);
    }
    const extra = buyers[21]!;
    await expect(order(extra.id, 500, 'alipay')).rejects.toMatchObject({ code: 'conflict' });
    await expect(order(extra.id, 501, 'alipay')).rejects.toMatchObject({ code: 'conflict' });
    expect((await service.list(extra.id, { limit: 10 })).items).toHaveLength(0);
    // A different payment channel has independent capacity.
    const parallel = await Promise.allSettled(buyers.map((b) => order(b.id, 500, 'wechat')));
    const accepted = parallel.flatMap((p) => (p.status === 'fulfilled' ? [p.value] : []));
    expect(accepted.map((o) => o.amountFen).sort((a, b) => a - b)).toEqual(
      [...amounts].sort((a, b) => a - b),
    );
    expect(parallel.filter((p) => p.status === 'rejected')).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ code: 'conflict' }) }),
    ]);
    expect(accepted.every((o) => o.points === Math.max(500, o.amountFen))).toBe(true);
    const old = await receipt(first[0]!);
    await service.get(buyers[0]!.id, first[0]!.id, true);
    clock.advance(1000);
    const claim = {
      clientOrderId: randomUUID(),
      channel: 'alipay' as const,
      purchase: { kind: 'recharge' as const, amountFen: 500 },
    };
    const [newOrder, duplicate] = await Promise.all([
      service.create(extra.id, claim),
      service.create(extra.id, claim),
    ]);
    expect(newOrder.amountFen).toBe(500);
    expect(duplicate.id).toBe(newOrder.id);
    expect((await service.report(old)).status).toBe('review');
    const beforeCreate = new Date(clock.nowMs() - 750).toISOString();
    for (const invalid of [{ observedAt: beforeCreate }, { postedAt: beforeCreate }]) {
      expect((await service.report(await receipt(newOrder, invalid))).status).toBe('review');
    }
    expect((await service.get(extra.id, newOrder.id)).status).toBe('pending');
    for (let i = 1; i < first.length; i++) {
      const o = first[i]!;
      const input = await receipt(o);
      const [a, b] = await Promise.all([service.report(input), service.report(input)]);
      expect([a.status, b.status]).toEqual(['matched', 'matched']);
      const postings = (await q.ledgerOf(buyers[i]!.id)).filter(
        (e) => e.purpose === 'scan_recharge',
      );
      expect(postings).toHaveLength(1);
      expect(Number(postings[0]!.amount_micros)).toBe(pointsToMicros(Math.max(500, o.amountFen)));
      expect((await service.get(buyers[i]!.id, o.id)).status).toBe('paid');
      expect(await app.get(FreeChatPool).hasPaid(buyers[i]!.id)).toBe(true);
      const paid = await database.query<{ fen: string }>(
        'SELECT sum(paid_fen)::text AS fen FROM billing.free_chat_payments WHERE user_id=$1',
        [buyers[i]!.id],
      );
      expect(Number(paid.rows[0]!.fen)).toBe(Math.max(500, o.amountFen));
    }
    clock.advance(16 * 60_000);
    await heartbeat();
    const regular = await order(extra.id, 500, 'alipay');
    expect(regular.amountFen).toBe(500);
    const lower = await order(buyers[0]!.id, 500, 'alipay');
    expect(lower).toMatchObject({ amountFen: 499, points: 500 });
    await service.get(buyers[0]!.id, lower.id, true);
    const custom1 = await order(buyers[1]!.id, 501, 'alipay');
    expect(custom1.amountFen).toBe(501);
    const custom2 = await order(buyers[2]!.id, 501, 'alipay');
    expect(custom2).toMatchObject({ amountFen: 499, points: 500 });
    clock.advance(15 * 60_000 - 1000);
    await heartbeat();
    expect(
      (await service.report(await receipt(regular, { postedAt: regular.expiresAt }))).status,
    ).toBe('review');
    expect((await service.get(extra.id, regular.id)).status).toBe('pending');
  }, 90000);
});
