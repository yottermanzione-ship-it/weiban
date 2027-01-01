import 'reflect-metadata';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { AuthResponse } from '@weiban/contracts';
import { DATABASE, type Database, newId } from '../src/platform/index.js';
import {
  CatalogService,
  freeTransport,
  UpstreamService,
} from '../src/modules/model-access/testing.js';
import {
  BillingAdminService,
  PriceService,
  MembershipOrderService,
} from '../src/modules/billing/testing.js';
import { describeDb, resetTestDatabase } from './support/db.js';
import { FLOW_DEVICE, startFlowApp } from './support/server-flow-fixture.js';

describeDb('仅管理中心的线路准备和资格核对', () => {
  it('只允许管理员确认一次，不更改余额和原模型配置，密钥只进指定的模型列表检查', async () => {
    await resetTestDatabase();
    const { app, adminId, adminToken, upstream } = await startFlowApp();
    const key = 'freellmapi-' + newId();
    const root = '/api/v1/admin/model/free-chat';
    const stub = vi
      .spyOn(freeTransport, 'upstreamRequest')
      .mockResolvedValue(Response.json({ data: [] }));
    try {
      const http = request(app.getHttpServer());
      const who = AuthResponse.parse(
        (
          await http
            .post('/api/v1/auth/register')
            .send({
              username: 'account_draft',
              password: 'sample-synthetic-24',
              device: FLOW_DEVICE,
            })
            .expect(201)
        ).body,
      );
      const user = 'Bearer ' + who.session.token;
      const actor = 'Bearer ' + adminToken;
      const uid = who.user.userId;
      const db = app.get<Database>(DATABASE);
      await http.get(root + '/binding').expect(401);
      await http
        .get(root + '/reviews')
        .set('Authorization', user)
        .expect(403);
      await http
        .post(root + '/binding')
        .set('Authorization', user)
        .send({ apiKey: key })
        .expect(403);
      const publicStatus = async () =>
        (await http.get('/api/v1/model/free-chat').set('Authorization', user).expect(200)).body;
      expect(await publicStatus()).toMatchObject({ state: 'closed' });
      await http
        .post(root + '/binding')
        .set('Authorization', actor)
        .send({ apiKey: key, baseUrl: 'https://example.org' })
        .expect(400);
      expect(stub).not.toHaveBeenCalled();
      const prev = await app.get(PriceService).activeAdminTable();
      const register = (apiKey: string, preparedRevision?: string) =>
        http
          .post(root + '/binding')
          .set('Authorization', actor)
          .send({ apiKey, preparedRevision });
      const stamp = async () =>
        (
          await http
            .get(root + '/binding')
            .set('Authorization', actor)
            .expect(200)
        ).body.preparedRevision as string | undefined;
      expect(await stamp()).toBeUndefined();
      const first = await register(key).expect(200);
      const a = await stamp();
      const b = await stamp();
      expect(a).toMatch(/^[a-f0-9]{64}$/u);
      expect(first.body).toEqual({ configured: true, verified: true, preparedRevision: a });
      expect(b).toBe(a);
      const second = await register('freellmapi-' + newId(), b).expect(200);
      const current = await stamp();
      expect(second.body).toEqual({ configured: true, verified: true, preparedRevision: current });
      expect(current).toMatch(/^[a-f0-9]{64}$/u);
      expect(current).not.toBe(a);
      // 旧页或丢失版本的换钥操作都不能覆盖刚保存的线路，也不应发起探测。
      await register(key, a).expect(409);
      await register(key).expect(409);
      await register(key, 'wrong').expect(400);
      expect(await stamp()).toBe(current);
      expect(stub).toHaveBeenCalledTimes(2);
      expect(
        stub.mock.calls.every(
          ([base, path, init]) =>
            base === 'https://free.weiban.internal/v1' &&
            path === '/models' &&
            init.method === 'GET',
        ),
      ).toBe(true);
      const candidates = (await app.get(UpstreamService).list()).filter(
        (item) => item.provider === 'freellmapi',
      );
      expect(candidates).toHaveLength(1);
      expect(candidates[0]!.enabled).toBe(false);
      const uidLine = candidates[0]!.upstreamId;
      const sink = vi.fn(async () => true);
      await expect(app.get(UpstreamService).withApiKey(uidLine, sink)).rejects.toMatchObject({
        code: 'forbidden',
      });
      expect(sink).not.toHaveBeenCalled();
      const catalog = app.get(CatalogService);
      await expect(
        catalog.upsert(adminId, 'probe/test', {
          modelKey: 'probe/test',
          displayName: '不可关联',
          vendorName: '测试',
          enabled: false,
          upstreamId: uidLine,
          upstreamModelId: 'test',
          capabilities: [],
          tags: [],
          defaultFor: [],
          sortOrder: 0,
          leaderboardRank: null,
        }),
      ).rejects.toMatchObject({ code: 'bad_request' });
      const primary = (await catalog.adminList())[0]!;
      await expect(
        catalog.replaceRoutes(adminId, primary.modelKey, [
          { upstreamId: uidLine, upstreamModelId: 'test', enabled: true, priority: 1, weight: 100 },
        ]),
      ).rejects.toThrow();
      expect(stub).toHaveBeenCalledTimes(2);
      await expect(
        app.get(UpstreamService).update(adminId, candidates[0]!.upstreamId, { enabled: true }),
      ).rejects.toThrow();
      await expect(
        app
          .get(UpstreamService)
          .update(adminId, candidates[0]!.upstreamId, { baseUrl: 'https://example.org' }),
      ).rejects.toThrow();
      expect(await app.get(PriceService).activeAdminTable()).toEqual(prev);
      expect(
        (
          await db.query(
            "SELECT 1 FROM model_access.model_catalog WHERE model_key='weiban/v1-free'",
          )
        ).rowCount,
      ).toBe(0);
      const add = (reason: string) =>
        app.get(BillingAdminService).adjust(adminId, uid, {
          direction: 'grant',
          amountMicros: 4920000,
          reason,
          idempotencyKey: newId(),
        });
      await add('赠送');
      await add('旧账查收');
      await app.get(MembershipOrderService).createOrder(adminId, {
        userId: uid,
        clientOrderId: newId(),
        planId: 'month',
        note: '活动赠送一个月',
      });
      const tiny = await app.get(MembershipOrderService).createOrder(adminId, {
        userId: uid,
        clientOrderId: newId(),
        planId: 'quarter',
        note: '实收 1 元',
      });
      const pending = async () =>
        (
          await http
            .get(root + '/reviews')
            .set('Authorization', actor)
            .expect(200)
        ).body.items as { entryId: string; userId: string; recordedFen: number }[];
      expect((await pending()).some((r) => r.entryId === tiny.order.orderId)).toBe(true);
      const result = await http
        .put(root + '/reviews')
        .set('Authorization', actor)
        .send({ entryId: tiny.order.orderId, confirmedFen: 100 })
        .expect(200);
      expect(result.body.eligible).toBe(false);
      for (const value of ['实收一元', '实收壹元', '实收 1 元']) {
        await add(value);
        const amounts = (await pending()).filter((r) => r.userId === uid);
        expect(amounts).toHaveLength(2);
        await http
          .put(root + '/reviews')
          .set('Authorization', actor)
          .send({ entryId: amounts[1]!.entryId, confirmedFen: 100 })
          .expect(200, { eligible: false });
      }
      const found = (await pending()).filter((r) => r.userId === uid);
      expect(found).toHaveLength(1);
      expect(found[0]!).toMatchObject({ recordedFen: 492, kind: 'recharge' });
      const balance = async () =>
        (await db.query('SELECT balance_micros FROM billing.accounts WHERE user_id=$1', [uid]))
          .rows;
      const before = await balance();
      const confirm = (auth: string, confirmedFen: number) =>
        http
          .put(root + '/reviews')
          .set('Authorization', auth)
          .send({ entryId: found[0]!.entryId, confirmedFen });
      await confirm(user, 500).expect(403);
      await confirm(actor, 501).expect(400);
      const replies = await Promise.all([
        confirm(actor, 500).expect(200),
        confirm(actor, 500).expect(200),
      ]);
      expect(replies.map((r) => r.body.eligible)).toEqual([true, true]);
      expect(await balance()).toEqual(before);
      await confirm(actor, 0).expect(409);
      await add('另一次旧账查收');
      const beforeActivation = await balance();
      expect((await pending()).filter((r) => r.userId === uid)).toHaveLength(0);
      const overview = async () =>
        (await http.get(root).set('Authorization', actor).expect(200)).body;
      const prepared = (await overview()).preparedRevision;
      expect(prepared).toMatch(/^[a-f0-9]{64}$/u);
      expect((await publicStatus()).preparedRevision).toBeUndefined();
      const activate = (preparedRevision: string, who = actor) =>
        http
          .post(root + '/activate')
          .set('Authorization', who)
          .send({ preparedRevision });
      await activate(prepared, user).expect(403);
      await activate('other').expect(409);
      expect(stub).toHaveBeenCalledTimes(2);
      stub.mockResolvedValueOnce(Response.json({}, { status: 401 }));
      await activate(prepared).expect(422);
      expect((await overview()).preparedRevision).toBe(prepared);
      expect(await app.get(PriceService).activeAdminTable()).toEqual(prev);
      expect(await publicStatus()).toMatchObject({ state: 'closed' });
      const replacement = 'freellmapi-' + newId();
      const rebind = () =>
        http
          .post(root + '/binding')
          .set('Authorization', actor)
          .send({ apiKey: replacement, preparedRevision: prepared });
      stub.mockImplementationOnce(async () => {
        await rebind().expect(200);
        return Response.json({ data: [] });
      });
      await activate(prepared).expect(409);
      const after = await overview();
      expect(after.preparedRevision).not.toBe(prepared);
      const probes = stub.mock.calls.length;
      await register(key, prepared).expect(409);
      expect(stub).toHaveBeenCalledTimes(probes);
      expect((await overview()).preparedRevision).toBe(after.preparedRevision);
      expect(after.settings.enabled).toBe(false);
      await activate(prepared).expect(409);
      expect(await app.get(PriceService).activeAdminTable()).toEqual(prev);
      const ok = await activate(after.preparedRevision).expect(200);
      expect(ok.body.settings).toEqual({
        enabled: true,
        modelKeys: ['weiban/v1-free'],
        dailyLimit: 0,
      });
      expect((await overview()).preparedRevision).toBeUndefined();
      expect(JSON.stringify(ok.body)).not.toContain(replacement);
      expect(await app.get(UpstreamService).withFreeSearchKey(async (k) => k === replacement)).toBe(
        true,
      );
      expect(await publicStatus()).toMatchObject({ state: 'ready' });
      expect((await publicStatus()).activeRevision).toBeUndefined();
      const revisionA = (await overview()).activeRevision;
      const revisionB = (await overview()).activeRevision;
      expect(revisionA).toMatch(/^[a-f0-9]{64}$/u);
      expect(revisionA).toBe(revisionB);
      expect(revisionA).toBe(ok.body.activeRevision);
      const rotate = (apiKey: string, activeRevision?: string) =>
        http
          .post(root + '/provision')
          .set('Authorization', actor)
          .send({ apiKey, activeRevision });
      const n = stub.mock.calls.length;
      const nextKey = 'freellmapi-' + newId();
      await rotate(key).expect(409);
      await rotate(key, 'bad').expect(400);
      expect(stub).toHaveBeenCalledTimes(n);
      const newRevision = (await rotate(nextKey, revisionB).expect(200)).body.activeRevision;
      expect(newRevision).not.toBe(revisionA);
      await rotate(key, revisionA).expect(409);
      await rotate(key).expect(409);
      expect(stub).toHaveBeenCalledTimes(n + 1);
      expect((await overview()).activeRevision).toBe(newRevision);
      expect(await app.get(UpstreamService).withFreeSearchKey(async (k) => k === nextKey)).toBe(
        true,
      );
      const paused = (
        await http
          .put(root)
          .set('Authorization', actor)
          .send({ ...ok.body.settings, enabled: false })
          .expect(200)
      ).body;
      expect(paused.activeRevision).toBe(newRevision);
      const rotated = (await rotate(replacement, paused.activeRevision).expect(200)).body;
      expect(rotated.settings.enabled).toBe(false);
      expect((await publicStatus()).state).toBe('closed');
      await http.put(root).set('Authorization', actor).send(ok.body.settings).expect(200);
      await rebind().expect(409);
      await activate(after.preparedRevision).expect(409);
      expect(
        (await app.get(UpstreamService).list()).filter((s) => s.provider === 'freellmapi'),
      ).toMatchObject([{ upstreamId: uidLine, enabled: true }]);
      expect(await balance()).toEqual(beforeActivation);
      expect(
        stub.mock.calls.every(
          ([base, path, init]) =>
            base === 'https://free.weiban.internal/v1' &&
            path === '/models' &&
            init.method === 'GET',
        ),
      ).toBe(true);
      expect(
        (
          await db.query('SELECT 1 FROM platform.audit_log WHERE details::text LIKE $1', [
            '%' + key + '%',
          ])
        ).rowCount,
      ).toBe(0);
    } finally {
      stub.mockRestore();
      await app.close();
      await upstream.close();
    }
  }, 90000);
});
