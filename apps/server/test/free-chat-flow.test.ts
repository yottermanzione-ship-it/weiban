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
import { newId } from '../src/platform/index.js';
import { CatalogService } from '../src/modules/model-access/testing.js';
import { BillingAdminService, PriceService } from '../src/modules/billing/testing.js';
import { describeDb, resetTestDatabase } from './support/db.js';
import { FLOW_DEVICE, FLOW_MODEL, startFlowApp } from './support/server-flow-fixture.js';

describeDb('免费畅聊真实消息链路', () => {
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
