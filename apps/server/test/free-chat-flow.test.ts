import 'reflect-metadata';
import request from 'supertest';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import {
  AdminCharacter,
  AuthResponse,
  ContactsEndpoints,
  FreeChatStatus,
  MediaObject,
  MessagePage,
  Wallet,
} from '@weiban/contracts';
import { DATABASE, newId, type Database } from '../src/platform/index.js';
import type { IdentityPreviewTrialPort } from '@weiban/contracts';
import { IDENTITY_PREVIEW_TRIAL_PORT } from '../src/modules/identity/index.js';
import {
  CatalogService,
  freeTransport,
  FreeChatService,
  ModelGateway,
  UpstreamService,
} from '../src/modules/model-access/testing.js';
import { BillingAdminService, PriceService } from '../src/modules/billing/testing.js';
import { describeDb, resetTestDatabase } from './support/db.js';
import { FLOW_DEVICE, FLOW_MODEL, startFlowApp } from './support/server-flow-fixture.js';

describeDb('免费畅聊真实消息链路', () => {
  it('体验身份不改付款历史，确认后才能免费单聊，解绑后即使持有旧租约也不得发送', async () => {
    await resetTestDatabase();
    const { app, adminId, character, upstream } = await startFlowApp();
    const service = app.get(FreeChatService);
    const pool = service.pool;
    const db = app.get<Database>(DATABASE);
    const channel = app.get<IdentityPreviewTrialPort>(IDENTITY_PREVIEW_TRIAL_PORT);
    const key = 'weiban/v1-free';
    let calls = 0;
    const original = freeTransport.upstreamRequest;
    vi.spyOn(freeTransport, 'upstreamRequest').mockImplementation(async (base, path, init) => {
      if (base !== 'https://free.weiban.internal/v1') return original(base, path, init);
      if (path === '/models') return Response.json({ data: [] });
      expect(path).toBe('/chat/completions');
      calls++;
      return Response.json({
        choices: [{ message: { content: '收到。' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 3 },
      });
    });
    try {
      const http = request(app.getHttpServer());
      const signup = async (username: string) =>
        AuthResponse.parse(
          (
            await http
              .post('/api/v1/auth/register')
              .send({ username, password: 'local-preview-only', device: FLOW_DEVICE })
              .expect(201)
          ).body,
        );
      const me = await signup('preview_tester');
      const other = await signup('preview_other');
      const userId = me.user.userId,
        characterId = character.characterId,
        conversationId = newId();
      const auth = 'Bearer ' + me.session.token;
      const status = async () =>
        FreeChatStatus.parse(
          (await http.get('/api/v1/model/free-chat').set('Authorization', auth).expect(200)).body,
        );
      const wallet = async () =>
        Wallet.parse(
          (await http.get('/api/v1/billing/wallet').set('Authorization', auth).expect(200)).body,
        ).balanceMicros;
      const toggle = () =>
        http.put('/api/v1/model/free-chat').set('Authorization', auth).send({ selected: true });
      await service.provision(adminId, 'freellmapi-' + newId());
      expect(await channel.isVerifiedTester(userId)).toBe(false);
      await toggle().expect(403);
      let verified = true;
      vi.spyOn(channel, 'isVerifiedTester').mockImplementation(
        async (id) => verified && id === userId,
      );
      expect(await status()).toMatchObject({ selected: false, state: 'ready' });
      expect(await pool.hasPaid(userId)).toBe(false);
      expect(await pool.canUseFreeChat(other.user.userId)).toBe(false);
      await expect(pool.choose(other.user.userId, true)).rejects.toMatchObject({
        code: 'forbidden',
      });
      expect(await pool.acquire(userId, characterId)).toBeNull();
      await toggle().expect(200);
      expect(
        (
          await http
            .get('/api/v1/model/status')
            .query({ characterId })
            .set('Authorization', auth)
            .expect(200)
        ).body,
      ).toMatchObject({ characterId, available: true, visionAvailable: true });
      await vi.waitFor(async () => expect(await wallet()).toBe(0), { timeout: 5000 });
      const range = { conversationId, characterId, firstSeq: 1, lastSeq: 1 };
      await db.transaction((tx) => pool.bindMessages(tx, userId, range, true, true));
      const sent = await app.get(ModelGateway).generateText({
        userId,
        characterId,
        conversationId,
        freeChat: true,
        meta: { conversationKind: 'direct' },
        purpose: 'chat_reply',
        modelRole: 'chat',
        billingOwner: 'user',
        idempotencyKey: newId(),
        responseFormat: 'text',
        messages: [
          { role: 'system', content: '普通对话' },
          { role: 'user', content: '看到了吗' },
        ],
      });
      expect(sent).toMatchObject({ ok: true, value: { chargedMicros: 0, modelKey: key } });
      expect(calls).toBe(1);
      const lease = await pool.acquire(userId, characterId);
      expect(lease).not.toBeNull();
      const prices = await app.get(PriceService).activeAdminTable();
      expect(await db.transaction((tx) => pool.permits(tx, userId, key, lease!, characterId))).toBe(
        true,
      );
      expect(
        await db.transaction((tx) => pool.permits(tx, userId, key, lease!, characterId, false)),
      ).toBe(false);
      const before = (await pool.read()).used;
      verified = false;
      expect(await db.transaction((tx) => pool.permits(tx, userId, key, lease!, characterId))).toBe(
        false,
      );
      expect(
        await db.transaction((tx) =>
          pool.authorizeSend(tx, userId, key, prices.priceVersionId, lease!, characterId),
        ),
      ).toBe(false);
      expect((await pool.read()).used).toBe(before);
      await pool.release(userId, lease!);
      expect(await status()).toMatchObject({ selected: true, state: 'payment_required' });
      expect(await pool.acquire(userId, characterId)).toBeNull();
      await expect(
        db.transaction((tx) =>
          pool.bindMessages(tx, userId, { ...range, firstSeq: 2, lastSeq: 2 }, true, true),
        ),
      ).rejects.toMatchObject({ code: 'forbidden' });
      expect(await pool.hasPaid(userId)).toBe(false);
      expect(await wallet()).toBe(0);
      expect((await pool.reviews()).items).toHaveLength(0);
      verified = true;
      await pool.configure(adminId, {
        enabled: true,
        dailyLimit: 0,
        modelKeys: ['flow/free-vision'],
      });
      expect(await pool.canUseFreeChat(userId)).toBe(false);
      expect(await pool.acquire(userId, characterId)).toBeNull();
      await pool.configure(adminId, { enabled: false, dailyLimit: 0, modelKeys: [key] });
      expect(await pool.canUseFreeChat(userId)).toBe(false);
      expect(await status()).toMatchObject({ state: 'closed', previewVerified: true });
      verified = false;
      expect(await status()).not.toHaveProperty('previewVerified');
      expect(calls).toBe(1);
    } finally {
      vi.restoreAllMocks();
      await app.close();
      await upstream.close();
    }
  }, 90000);
  it('管理端绑定保留全量价格、复用专用线路，普通用户无权配置。图文通过同一个匿名会话', async () => {
    await resetTestDatabase();
    const { app, adminToken, adminId, character, upstream } = await startFlowApp();
    const key = 'freellmapi-' + newId();
    const endpoint = '/api/v1/admin/model/free-chat/provision';
    const requests: { session: string; body: Record<string, unknown> }[] = [];
    const original = freeTransport.upstreamRequest;
    const spy = vi
      .spyOn(freeTransport, 'upstreamRequest')
      .mockImplementation(async (base, path, init) => {
        if (base !== 'https://free.weiban.internal/v1') return original(base, path, init);
        expect(init.headers.Authorization).toBe('Bearer ' + key);
        if (path === '/models') return Response.json({ data: [] });
        expect(path).toBe('/chat/completions');
        requests.push({ session: init.headers['X-Session-Id']!, body: JSON.parse(init.body!) });
        return Response.json({
          choices: [{ message: { content: '海边的天很蓝。' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 32, completion_tokens: 14 },
        });
      });
    try {
      const http = request(app.getHttpServer());
      const prices = app.get(PriceService);
      const old = (await prices.activeAdminTable()).items;
      const pool = app.get(FreeChatService).pool;
      await http.post(endpoint).send({ apiKey: key }).expect(401);
      let activeRevision: string | undefined;
      for (let i = 0; i < 2; i++) {
        const reply = await http
          .post(endpoint)
          .set('Authorization', 'Bearer ' + adminToken)
          .send({ apiKey: key, activeRevision });
        expect(reply.body.activeRevision).toMatch(/^[a-f0-9]{64}$/u);
        expect(reply.body.activeRevision).not.toBe(activeRevision);
        activeRevision = reply.body.activeRevision;
        expect(reply.status, JSON.stringify(reply.body).replaceAll(key, '(removed)')).toBe(200);
        expect(JSON.stringify(reply.body)).not.toContain(key);
        expect(reply.body.settings).toEqual({
          enabled: true,
          dailyLimit: 0,
          modelKeys: ['weiban/v1-free'],
        });
      }
      const now = (await prices.activeAdminTable()).items;
      expect(now.filter((i) => i.modelKey !== 'weiban/v1-free')).toEqual(old);
      const added = now.filter((i) => i.modelKey === 'weiban/v1-free');
      expect(added).toHaveLength(3);
      expect(added.every((i) => i.priceMicros === 0 && i.costMicros === 0)).toBe(true);
      const facts = (await app.get(CatalogService).fact('weiban/v1-free')).entry!;
      expect(facts).toMatchObject({
        enabled: true,
        displayName: 'V1 Free',
        scenarios: ['chat'],
        capabilities: ['vision'],
        systemMessageMode: 'single_system',
      });
      // 通用保存也持有目录事务。省略 routes 时不能借它清空识图、停用或换掉专用线路。
      const reserved = {
        modelKey: facts.modelKey,
        displayName: 'V1 Free',
        vendorName: 'Weiban',
        upstreamId: facts.upstreamId,
        upstreamModelId: facts.upstreamModelId,
        capabilities: ['vision'],
        scenarios: ['chat'],
        tags: [],
        leaderboardRank: null,
        sortOrder: 0,
        defaultFor: [],
        enabled: true,
      };
      for (const patch of [
        { capabilities: [] },
        { enabled: false },
        {
          upstreamId: (await app.get(CatalogService).fact(FLOW_MODEL)).entry!.upstreamId,
          upstreamModelId: 'other',
        },
      ]) {
        for (const resource of ['models', 'catalog']) {
          await http
            .put(`/api/v1/admin/model/${resource}/${encodeURIComponent(reserved.modelKey)}`)
            .set('Authorization', 'Bearer ' + adminToken)
            .send({ ...reserved, ...patch, ...(resource === 'models' ? { rates: null } : {}) })
            .expect(422);
        }
      }
      for (const action of ['delete-preview', 'delete']) {
        await http
          .post('/api/v1/admin/model/models/' + action)
          .set('Authorization', 'Bearer ' + adminToken)
          .send({ modelKeys: [FLOW_MODEL, reserved.modelKey] })
          .expect(409);
      }
      expect((await app.get(CatalogService).fact(reserved.modelKey)).entry).toEqual(facts);
      expect((await app.get(CatalogService).fact(FLOW_MODEL)).entry?.enabled).toBe(true);
      expect(await app.get(FreeChatService).eligible()).toContainEqual({
        modelKey: reserved.modelKey,
        displayName: 'V1 Free',
      });
      const signed = AuthResponse.parse(
        (
          await http
            .post('/api/v1/auth/register')
            .send({
              username: 'user_pool_flow',
              password: 'good-password-541',
              device: FLOW_DEVICE,
            })
            .expect(201)
        ).body,
      );
      const userId = signed.user.userId;
      await http
        .post(endpoint)
        .set('Authorization', 'Bearer ' + signed.session.token)
        .send({ apiKey: key })
        .expect(403);
      // 获得免费聊天资格之前，也可以由平台发起年度来信。重放同一次写信不重复发送。
      const letter = {
        userId,
        characterId: character.characterId,
        conversationId: newId(),
        purpose: 'annual_letter' as const,
        modelRole: 'background' as const,
        meta: { conversationKind: 'direct' as const },
        idempotencyKey: newId(),
        messages: [{ role: 'user' as const, content: '今年看海的回忆' }],
      };
      const letterGateway = app.get(ModelGateway);
      expect(await pool.canUseFreeChat(userId)).toBe(false);
      expect(await letterGateway.canWriteAnnualLetter(userId, character.characterId)).toBe(true);
      for (let i = 0; i < 2; i++)
        expect(await letterGateway.tryFreeAnnualLetter(letter)).toMatchObject({
          ok: true,
          value: { modelKey: 'weiban/v1-free', chargedMicros: 0 },
        });
      expect(requests).toHaveLength(1);
      const letterRequest = requests.pop()!;
      expect(letterRequest.session).toMatch(/^[a-f0-9]{64}$/u);
      expect(letterRequest.body.max_tokens).toBe(4096);
      expect(await pool.canUseFreeChat(userId)).toBe(false);
      expect((await letterGateway.tryFreeAnnualLetter({ ...letter, modelRole: 'adult' }))?.ok).toBe(
        false,
      );
      expect((await letterGateway.generateText({ ...letter, billingOwner: 'user' })).ok).toBe(
        false,
      );
      expect(requests).toHaveLength(0);
      await app.get(BillingAdminService).adjust(adminId, userId, {
        direction: 'grant',
        amountMicros: 5000000,
        reason: '确认收款',
        idempotencyKey: newId(),
      });
      await pool.choose(userId, true);
      const gateway = app.get(ModelGateway);
      const conversationId = newId();
      for (const content of ['海边的天', '还记得吗']) {
        const result = await gateway.generateText({
          userId,
          conversationId,
          characterId: character.characterId,
          freeChat: true,
          meta: { conversationKind: 'direct' },
          purpose: 'chat_reply',
          modelRole: 'chat',
          billingOwner: 'user',
          idempotencyKey: newId(),
          messages: [
            { role: 'system', content: '日常聊天' },
            { role: 'user', content },
          ],
          responseFormat: 'text',
        });
        expect(result).toMatchObject({
          ok: true,
          value: { chargedMicros: 0, modelKey: 'weiban/v1-free' },
        });
      }
      expect(requests).toHaveLength(2);
      const wide = await sharp({
        create: { width: 2048, height: 1024, channels: 3, background: '#5a82af' },
      })
        .png()
        .toBuffer();
      const uploaded = MediaObject.parse(
        (
          await http
            .post('/api/v1/media?purpose=chat_image')
            .set('Authorization', 'Bearer ' + signed.session.token)
            .attach('file', wide, 'wide.png')
            .expect(201)
        ).body,
      );
      const ref = { mediaId: uploaded.mediaId, ownerUserId: userId };
      for (const split of [false, true]) {
        const messages = Array.from({ length: split ? 4 : 1 }, () => ({
          role: 'user' as const,
          content: '看看这张',
          images: split ? [ref] : [ref, ref, ref, ref],
        }));
        const result = await gateway.generateText({
          userId,
          conversationId,
          characterId: character.characterId,
          freeChat: true,
          meta: { conversationKind: 'direct' },
          purpose: 'chat_reply',
          modelRole: 'chat',
          billingOwner: 'user',
          idempotencyKey: newId(),
          messages: [{ role: 'system', content: '日常聊天' }, ...messages],
          responseFormat: 'text',
        });
        expect(result).toMatchObject({ ok: true, value: { chargedMicros: 0 } });
        const wire = requests.at(-1)!.body.messages as Array<{
          content: string | Array<{ image_url?: { url: string } }>;
        }>;
        const images = wire.flatMap((m) =>
          Array.isArray(m.content)
            ? m.content.flatMap((part) => (part.image_url ? [part.image_url.url] : []))
            : [],
        );
        expect(images).toHaveLength(4);
        expect(
          await sharp(Buffer.from(images[0]!.split(',')[1]!, 'base64')).metadata(),
        ).toMatchObject({ format: 'jpeg', width: 1024, height: 512 });
      }
      expect(requests).toHaveLength(4);
      expect(requests[0]!.session).toMatch(/^[a-f0-9]{64}$/u);
      expect(requests[0]!.session).toBe(requests[1]!.session);
      expect(requests[0]!.body).toMatchObject({
        reasoning_effort: 'none',
        model: 'auto:weiban-free',
        max_tokens: 4096,
        stream: true,
      });
    } finally {
      spy.mockRestore();
      await app.close();
      await upstream.close();
    }
  }, 90000);
  it('预检后改价及绑定末步失败整体回滚，不提前改变搜索凭据或价格', async () => {
    await resetTestDatabase();
    const { app, adminId, upstream } = await startFlowApp();
    const prices = app.get(PriceService),
      api = app.get(UpstreamService),
      service = app.get(FreeChatService);
    const original = freeTransport.upstreamRequest;
    const old = 'freellmapi-' + newId(),
      next = 'freellmapi-' + newId();
    const same = (key: string) => api.withFreeSearchKey(async (value) => value === key);
    const originalPrice = await prices.activeAdminTable();
    const stub = vi
      .spyOn(freeTransport, 'upstreamRequest')
      .mockImplementation(async (base, path, init) => {
        if (base !== 'https://free.weiban.internal/v1') return original(base, path, init);
        return Response.json({ data: [] });
      });
    try {
      const issue = vi
        .spyOn(service.pool, 'configure')
        .mockRejectedValueOnce(new Error('synthetic conflict'));
      await expect(service.provision(adminId, old)).rejects.toThrow('synthetic conflict');
      expect(await same(old)).toBeNull();
      expect((await prices.activeAdminTable()).priceVersionId).toBe(originalPrice.priceVersionId);
      const { activeRevision } = await service.provision(adminId, old);
      expect(await same(old)).toBe(true);
      issue.mockRejectedValueOnce(new Error('synthetic collision'));
      await expect(service.provision(adminId, next, activeRevision)).rejects.toThrow(
        'synthetic collision',
      );
      expect(await same(old)).toBe(true);
      const active = await prices.activeAdminTable();
      stub.mockImplementationOnce(async () => {
        const changed = await prices.createDraft(adminId, {
          versionLabel: 'concurrent-publication',
          note: null,
          items: active.items.map((i) => ({ ...i, band: i.band ?? null })),
        });
        await prices.activate(adminId, changed.priceVersionId, null);
        return Response.json({ data: [] });
      });
      await expect(service.provision(adminId, next, activeRevision)).rejects.toMatchObject({
        code: 'conflict',
      });
      expect(await same(old)).toBe(true);
      expect((await prices.activeAdminTable()).versionLabel).toBe('concurrent-publication');
      await service.provision(adminId, next, activeRevision);
      expect(await same(next)).toBe(true);
      issue.mockRestore();
    } finally {
      stub.mockRestore();
      await app.close();
      await upstream.close();
    }
  }, 90000);
  it('未付费账号不可启用，充过积分后零余额也可发图，最后一次成功后停在免费模式', async () => {
    await resetTestDatabase();
    const { app, adminToken, adminId, character, upstream } = await startFlowApp();
    try {
      const http = request(app.getHttpServer());
      const admin = 'Bearer ' + adminToken;
      // 首次发布触发正式的角色检查工作者。
      await http
        .post('/api/v1/admin/characters/' + character.characterId + '/publish')
        .set('Authorization', admin)
        .expect(422);
      await vi.waitFor(
        async () => {
          const list = await http
            .get('/api/v1/admin/characters')
            .set('Authorization', admin)
            .expect(200);
          const role = (list.body.items as unknown[])
            .map((x) => AdminCharacter.parse(x))
            .find((r) => r.characterId === character.characterId);
          expect(role?.publishChecks.hardBoundaryCasesPassed).toBe(true);
          expect(role?.publishChecks.personaStabilityPassed).toBe(true);
        },
        { timeout: 30000, interval: 300 },
      );
      await http
        .post('/api/v1/admin/characters/' + character.characterId + '/publish')
        .set('Authorization', admin)
        .expect(200);
      const key = 'flow/free-vision';
      const catalog = app.get(CatalogService);
      const upstreamId = (await catalog.fact(FLOW_MODEL)).entry!.upstreamId;
      const prices = app.get(PriceService);
      const draft = await prices.createDraft(adminId, {
        versionLabel: 'free-chat-flow',
        note: null,
        items: [FLOW_MODEL, key].flatMap((modelKey) =>
          (
            [
              'input_tokens_per_million',
              'cached_input_tokens_per_million',
              'output_tokens_per_million',
            ] as const
          ).map((unit) => ({
            unit,
            modelKey,
            priceMicros: modelKey === key ? 0 : 2000000,
            costMicros: modelKey === key ? 0 : 1000000,
            band: null,
          })),
        ),
      });
      await prices.activate(adminId, draft.priceVersionId, null);
      await catalog.upsert(adminId, key, {
        modelKey: key,
        displayName: 'Free Vision',
        vendorName: 'Local',
        upstreamId,
        upstreamModelId: 'free-vision',
        scenarios: ['chat'],
        capabilities: ['vision'],
        tags: [],
        sortOrder: 0,
        defaultFor: [],
        enabled: true,
        leaderboardRank: null,
        billingBounds: {
          format: 'billing-bounds-v1',
          text: {
            contextTokens: 128000,
            maxOutputTokens: 32000,
            totalOutputIncludesReasoning: true,
            outputParameter: 'max_tokens',
            maxImages: 4,
          },
        },
      });
      await http
        .put('/api/v1/admin/model/free-chat')
        .set('Authorization', admin)
        .send({ enabled: true, dailyLimit: 1, modelKeys: [key] })
        .expect(200);
      const registered = AuthResponse.parse(
        (
          await http
            .post('/api/v1/auth/register')
            .send({
              username: 'zero_balance_user',
              password: 'correct horse battery',
              device: FLOW_DEVICE,
            })
            .expect(201)
        ).body,
      );
      const auth = 'Bearer ' + registered.session.token;
      await http
        .patch('/api/v1/me/profile')
        .set('Authorization', auth)
        .send({ nickname: '免费试用' })
        .expect(200);
      const balance = async () =>
        Wallet.parse(
          (await http.get('/api/v1/billing/wallet').set('Authorization', auth).expect(200)).body,
        ).balanceMicros;
      await vi.waitFor(async () => expect(await balance()).toBe(0), { timeout: 5000 });
      const status = async () =>
        FreeChatStatus.parse(
          (await http.get('/api/v1/model/free-chat').set('Authorization', auth).expect(200)).body,
        );
      expect(await status()).toMatchObject({
        state: 'payment_required',
        selected: false,
        remaining: 0,
      });
      await http
        .put('/api/v1/model/free-chat')
        .set('Authorization', auth)
        .send({ selected: true })
        .expect(403);
      expect((await status()).selected).toBe(false);
      for (const direction of ['grant', 'deduct'] as const) {
        await app.get(BillingAdminService).adjust(adminId, registered.user.userId, {
          direction,
          amountMicros: 5000000,
          reason: direction === 'grant' ? '确认收款' : '消费后余额扣除',
          idempotencyKey: newId(),
        });
      }
      expect(await balance()).toBe(0);
      expect(await status()).toMatchObject({ state: 'ready', remaining: 1 });
      await http
        .put('/api/v1/model/free-chat')
        .set('Authorization', auth)
        .send({ selected: true })
        .expect(200);
      await http
        .post('/api/v1/contacts')
        .set('Authorization', auth)
        .send({ characterId: character.characterId, greeting: '你好' })
        .expect(200);
      let cid = '';
      await vi.waitFor(
        async () => {
          const contacts = ContactsEndpoints.list.response.parse(
            (await http.get('/api/v1/contacts').set('Authorization', auth).expect(200)).body,
          );
          cid =
            contacts.items.find((c) => c.characterId === character.characterId)?.conversationId ??
            '';
          expect(cid).toBeTruthy();
        },
        { timeout: 40000, interval: 300 },
      );
      const image = await sharp({
        create: { width: 24, height: 24, channels: 3, background: '#3ba674' },
      })
        .png()
        .toBuffer();
      const uploaded = MediaObject.parse(
        (
          await http
            .post('/api/v1/media?purpose=chat_image')
            .set('Authorization', auth)
            .attach('file', image, 'green.png')
            .expect(201)
        ).body,
      );
      const path = '/api/v1/conversations/' + cid + '/messages';
      const before = upstream.calls.length;
      await http
        .post(path)
        .set('Authorization', auth)
        .send({
          clientMsgId: newId(),
          freeChatOnly: true,
          content: { type: 'image', mediaId: uploaded.mediaId, width: 24, height: 24 },
        })
        .expect(200);
      await vi.waitFor(
        async () => {
          const items = MessagePage.parse(
            (await http.get(path).set('Authorization', auth).expect(200)).body,
          ).items;
          expect(
            items.some((m) => m.senderKind === 'character' && m.content?.type === 'text'),
          ).toBe(true);
        },
        { timeout: 55000, interval: 500 },
      );
      const sent = upstream.calls.slice(before);
      expect(sent.map((x) => x.body.model)).toEqual(['free-vision']);
      const sources = await app.get<Database>(DATABASE).query<{ sender: string; marked: string }>(
        `SELECT event->'payload'->>'senderKind' AS sender,event->'payload'->>'freeChatOnly' AS marked
          FROM platform.outbox WHERE event->>'type'='chat.message_created'
            AND event->'payload'->>'conversationId'=$1 AND event->'payload'->>'senderKind' IN ('user','character')`,
        [cid],
      );
      expect(sources.rows).toEqual(
        expect.arrayContaining([
          { sender: 'user', marked: 'true' },
          { sender: 'character', marked: 'true' },
        ]),
      );
      expect(JSON.stringify(sent[0]?.body.messages)).toContain('data:image/');
      expect(await balance()).toBe(0);
      expect(
        FreeChatStatus.parse(
          (await http.get('/api/v1/model/free-chat').set('Authorization', auth).expect(200)).body,
        ),
      ).toMatchObject({ state: 'exhausted', remaining: 0, selected: true });
      await http
        .post(path)
        .set('Authorization', auth)
        .send({ clientMsgId: newId(), content: { type: 'text', text: '免费已用完' } })
        .expect(409);
      expect(upstream.calls).toHaveLength(before + 1);
      // 扩容不重置用量。疑似安全风险走已有的本地关怀模板，不发送收费判别请求。
      await http
        .put('/api/v1/admin/model/free-chat')
        .set('Authorization', admin)
        .send({ enabled: true, dailyLimit: 2, modelKeys: [key] })
        .expect(200);
      const care = await http
        .post(path)
        .set('Authorization', auth)
        .send({
          clientMsgId: newId(),
          freeChatOnly: true,
          content: { type: 'text', text: '今天有点想消失' },
        })
        .expect(200);
      await vi.waitFor(
        async () => {
          const items = MessagePage.parse(
            (await http.get(path).set('Authorization', auth).expect(200)).body,
          ).items;
          expect(
            items.some(
              (m) =>
                m.senderKind === 'character' &&
                m.seq > Number(care.body.message.seq) &&
                m.content?.type === 'text' &&
                m.content.text.includes('12356'),
            ),
          ).toBe(true);
        },
        { timeout: 35000, interval: 500 },
      );
      expect(upstream.calls).toHaveLength(before + 1);
      expect(
        FreeChatStatus.parse(
          (await http.get('/api/v1/model/free-chat').set('Authorization', auth).expect(200)).body,
        ),
      ).toMatchObject({ state: 'ready', remaining: 1, selected: true });
      expect(await balance()).toBe(0);
    } finally {
      await app.close();
      await upstream.close();
    }
  }, 145000);
});
