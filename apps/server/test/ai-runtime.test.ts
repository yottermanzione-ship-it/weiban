import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  AdminCharacterWrite,
  AuthResponse,
  CharacterCard,
  TimelineSummaryResponse,
  type GenerateTextInput,
  type ModelGatewayPort,
  type ChatUserPort,
  type ChatReadPort,
} from '@weiban/contracts';
import { AppModule } from '../src/app.module.js';
import {
  DATABASE,
  JOB_QUEUE,
  EVENT_DISPATCHER,
  TestClock,
  modelTaskKey,
  newId,
  type Database,
  type JobQueue,
  type EventDispatcher,
} from '../src/platform/index.js';
import { GROWTH_SERVICE, type GrowthService } from '../src/modules/growth/index.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import {
  CharacterService,
  CharacterCheckWorker,
  CHARACTER_EVALUATOR,
} from '../src/modules/characters/testing.js';
import { ContactsCommands, ContactsTestQueries } from '../src/modules/contacts/testing.js';
import {
  CHAT_ADMIN_PORT,
  CHAT_PARTICIPANT_PORT,
  CHAT_READ_PORT,
  CHAT_USER_PORT,
} from '../src/modules/chat/index.js';
import { MODEL_GATEWAY_PORT } from '../src/modules/model-access/index.js';
import {
  EcologySettingsService,
  ReplyPlanStore,
  ReplyEngine,
  replyPlans,
} from '../src/modules/ai-runtime/testing.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';
import { describeDb, resetTestDatabase } from './support/db.js';
const sample = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, '../../../docs/ai/samples/S-01-cheng-che.md'),
    'utf8',
  ).match(/```json\s*([\s\S]*?)```/)![1]!,
) as { card: unknown };
describeDb('ai-runtime 真实PG：设置/加密计划/合并/幂等/关怀/删除', () => {
  let app: INestApplication;
  let db: Database;
  let store: ReplyPlanStore;
  let engine: ReplyEngine;
  let adminId: string;
  let userId: string;
  let token: string;
  let characterId: string;
  let cid: string;
  const clock = new TestClock('2026-10-06T12:00:00Z');
  const logs = captureLogger();
  const ring = testKekRing().ring;
  const calls: GenerateTextInput[] = [];
  let failure: string | null = null;
  let generationGate: Promise<void> | null = null;
  let response = '我听着呢\n今天过得怎么样？';
  const gateway: ModelGatewayPort = {
    getModelStatus: async () => {
      throw Error('unused');
    },
    generateText: async (input) => {
      calls.push(input);
      if (generationGate) await generationGate;
      return failure
        ? { ok: false, error: failure as 'provider_unavailable' }
        : {
            ok: true,
            value: {
              text: response,
              modelKey: 'test/model',
              usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, estimated: false },
              chargedMicros: 1,
              latencyMs: 1,
              usageRecordId: newId(),
            },
          };
    },
  };
  const http = () => request(app.getHttpServer());
  const auth = () => `Bearer ${token}`;
  async function startApp() {
    const module = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config: testConfig({ APP_ROLE: 'web' }),
          clock,
          logger: logs.logger,
          kekRing: ring,
          background: false,
        }),
      ],
    })
      .overrideProvider(CHARACTER_EVALUATOR)
      .useValue({
        evaluate: async () => ({
          childFeaturesDetected: false,
          personaStabilityPassed: true,
          hardBoundaryCasesPassed: true,
        }),
      })
      .overrideProvider(MODEL_GATEWAY_PORT)
      .useValue(gateway)
      .compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
    await app.listen(0, '127.0.0.1');
    await app.get<JobQueue>(JOB_QUEUE).start();
    db = app.get(DATABASE);
    store = app.get(ReplyPlanStore);
    engine = app.get(ReplyEngine);
  }
  beforeAll(async () => {
    await resetTestDatabase();
    await startApp();
    const identity = app.get(IdentityCommands);
    adminId = await identity.createAdmin('ai_admin', 'correct horse battery');
    userId = await identity.createAdmin('ai_user', 'correct horse battery');
    await identity.setRole('ai_user', 'user');
    token = AuthResponse.parse(
      (
        await http()
          .post('/api/v1/auth/login')
          .send({
            username: 'ai_user',
            password: 'correct horse battery',
            kind: 'app',
            device: {
              platform: 'web',
              name: 'test',
              appVersion: '0.1.0',
              timeZone: 'Asia/Shanghai',
            },
          })
          .expect(200)
      ).body,
    ).session.token;
    const service = app.get(CharacterService);
    const draft = await service.create(
      adminId,
      AdminCharacterWrite.parse({
        name: 'AI role',
        tagline: '测试',
        intro: '原创成年',
        categoryId: 'original',
        avatar: {
          imageMediaId: null,
          display: { supportColors: [], avatarText: null, avatarPattern: 'star', themeColor: null },
        },
        birthday: '2000-01-02',
        fanName: null,
        classification: {
          basis: 'original',
          realPersonKind: null,
          ageSetting: 'adult',
          childAppearance: false,
        },
        fallbackGreetings: ['你好，很高兴认识你'],
        card: CharacterCard.parse(sample.card),
      }),
    );
    await app
      .get(CharacterCheckWorker)
      .runChecks({ characterId: draft.characterId, adminId, revision: 1 });
    characterId = (await service.publish(adminId, draft.characterId)).characterId;
    const commands = app.get(ContactsCommands);
    await commands.add(userId, { characterId, greeting: 'AI_GREETING_PRIVATE_CANARY' });
    const contact = (await new ContactsTestQueries(db).row(userId, characterId))!;
    clock.advance(contact.accept_after.getTime() - clock.nowMs());
    await commands.accept({ userId, characterId, requestId: contact.request_id });
    cid = (await app.get(CHAT_READ_PORT).findDirectConversation(userId, characterId))!
      .conversationId;
  });
  afterAll(async () => {
    await app?.close();
  });
  const plans = () =>
    db.db.select().from(replyPlans).orderBy(replyPlans.createdAt, replyPlans.triggerSeq);
  async function dispatch() {
    for (let i = 0; i < 20; i++)
      if ((await app.get<EventDispatcher>(EVENT_DISPATCHER).dispatchOnce(200)).claimed === 0)
        return;
    throw Error('event backlog');
  }
  async function finish(id: string) {
    // 一次生成 + 每条一次发送：T-20261103h 起一次回复最多 8 条（P-02 总上限），留足余量。
    for (let i = 0; i < 12; i++) {
      const row = await store.get(id);
      if (!row || ['done', 'cancelled', 'waiting'].includes(row.status)) return;
      clock.advance(Math.max(0, row.dueAt.getTime() - clock.nowMs()));
      await engine.run(id);
    }
    throw Error('reply did not finish');
  }
  async function user(text: string, sender = userId, conversationId = cid) {
    const { message } = await app
      .get<ChatUserPort>(CHAT_USER_PORT)
      .sendMessage(sender, conversationId, {
        clientMsgId: newId(),
        content: { type: 'text', text },
      });
    await dispatch();
    const [plan] = await db.db
      .select()
      .from(replyPlans)
      .where(eq(replyPlans.triggerId, message.messageId));
    if (!plan) throw new Error('该测试消息没有对应的回复计划');
    return plan;
  }
  it('用户侧通话记录保留在聊天中，但结束、取消和未接通均不排普通回复', async () => {
    await dispatch();
    const beforePlans = (await plans()).map((row) => row.id);
    const beforeCalls = calls.length;
    const participants = await app.get<ChatReadPort>(CHAT_READ_PORT).getParticipants(cid);
    const sender = participants.find((p) => p.kind === 'user' && p.refId === userId)!;
    for (const outcome of ['completed', 'cancelled', 'missed'] as const) {
      const record = await app.get(CHAT_PARTICIPANT_PORT).postMessage({
        conversationId: cid,
        senderParticipantId: sender.participantId,
        content: {
          type: 'call_record',
          callId: newId(),
          direction: 'outgoing',
          outcome,
          durationSec: outcome === 'completed' ? 47 : 0,
        },
        idempotencyKey: newId(),
      });
      expect(record).toBeDefined();
      await dispatch();
      expect((await plans()).map((row) => row.id)).toEqual(beforePlans);
      expect(calls).toHaveLength(beforeCalls);
    }
  });
  it('时间线真实HTTP校验身份/会话归属/查询；缺席12小时按后台预算生成', async () => {
    const path = `/api/v1/conversations/${cid}/timeline-summary`;
    const lastActiveAt = new Date(clock.nowMs() - 12 * 3600_000).toISOString();
    const query = { characterId, lastActiveAt };
    const eventDate = clock.now().toISOString().slice(0, 10);
    const createdAt = new Date(clock.nowMs() - 3600_000);
    await db.query(
      `INSERT INTO ai_runtime.daily_events
       (id,user_id,character_id,event_date,seq,kind,summary,created_at)
       VALUES ($1,$2,$3,$4,0,'work','时间线HTTP事件',$5)`,
      [newId(), userId, characterId, eventDate, createdAt],
    );
    const before = calls.length;
    await http().get(path).query(query).expect(401);
    await http().get(path).set('Authorization', auth()).expect(400);
    await http()
      .get(path)
      .query({ ...query, lastActiveAt: 'invalid' })
      .set('Authorization', auth())
      .expect(400);
    await http()
      .get(`/api/v1/conversations/${newId()}/timeline-summary`)
      .query(query)
      .set('Authorization', auth())
      .expect(404);
    await http()
      .get(path)
      .query({ ...query, characterId: newId() })
      .set('Authorization', auth())
      .expect(404);
    const short = TimelineSummaryResponse.parse(
      (
        await http()
          .get(path)
          .query({
            characterId,
            lastActiveAt: new Date(clock.nowMs() - 2 * 3600_000).toISOString(),
          })
          .set('Authorization', auth())
          .expect(200)
      ).body,
    );
    expect(short.summary).toBeNull();
    expect(calls).toHaveLength(before);
    // v5（57b7ba5）：「你不在时」摘要只给开着角色生态的 PRO+ 用户生成；没开时只列事件、不调模型。
    const inactive = TimelineSummaryResponse.parse(
      (await http().get(path).query(query).set('Authorization', auth()).expect(200)).body,
    );
    expect(inactive.events.map((e) => e.summary)).toEqual(['时间线HTTP事件']);
    expect(inactive.summary).toBeNull();
    expect(calls).toHaveLength(before);
    // 下面按「生态已开」验证生成路径（会员与开关由 ecology 模块自己的用例覆盖）。
    const ecologyActive = vi
      .spyOn(app.get(EcologySettingsService), 'isActive')
      .mockResolvedValue(true);
    // 5 分钟内重复进入视为同一次进入，沿用同一缺席基准（12 小时）。
    const result = TimelineSummaryResponse.parse(
      (await http().get(path).query(query).set('Authorization', auth()).expect(200)).body,
    );
    expect(result.events.map((e) => e.summary)).toEqual(['时间线HTTP事件']);
    expect(result.summary).toBe(response);
    expect(calls.at(-1)).toMatchObject({
      userId,
      characterId,
      conversationId: cid,
      purpose: 'behavior_planning',
      modelRole: 'background',
      countAsBackground: true,
    });
    failure = 'budget_exceeded';
    expect(
      (await http().get(path).query(query).set('Authorization', auth()).expect(200)).body.summary,
    ).toBeNull();
    failure = null;
    ecologyActive.mockRestore();
    await db.query('DELETE FROM ai_runtime.daily_events WHERE user_id=$1', [userId]);
    // 本用例的网关观测与事件夹具不进入后续回复用例的计数基线。
    calls.splice(before);
  });
  it('陪伴默认继承；单独设置快照不随全局变化；未知好友拒绝、鉴权、更新同步', async () => {
    await http().get('/api/v1/me/companion-defaults').expect(401);
    expect(
      (await http().get('/api/v1/me/companion-defaults').set('Authorization', auth()).expect(200))
        .body,
    ).toMatchObject({ instantReply: false, splitBubbles: true });
    const path = `/api/v1/characters/${characterId}/companion-settings`;
    expect(
      (await http().get(path).set('Authorization', auth()).expect(200)).body.inheritsDefaults,
    ).toBe(true);
    await http()
      .patch(path)
      .set('Authorization', auth())
      .send({ instantReply: true, splitBubbles: true })
      .expect(200);
    await http()
      .patch('/api/v1/me/companion-defaults')
      .set('Authorization', auth())
      .send({ splitBubbles: false })
      .expect(200);
    expect((await http().get(path).set('Authorization', auth()).expect(200)).body).toMatchObject({
      instantReply: false,
      splitBubbles: true,
      inheritsDefaults: false,
    });
    await http()
      .get(`/api/v1/characters/${newId()}/companion-settings`)
      .set('Authorization', auth())
      .expect(404);
  });
  it('十个并发角色设置在同一Tx检查好友资格，不嵌套申请连接耗尽池', async () => {
    const path = `/api/v1/characters/${characterId}/companion-settings`;
    const replies = await Promise.all(
      Array.from({ length: 10 }, () =>
        http().patch(path).set('Authorization', auth()).send({ instantReply: true }).expect(200),
      ),
    );
    expect(replies).toHaveLength(10);
  });
  it('接受事件持久计划；正文只在DEK密文，完成两气泡/重复执行不重复发', async () => {
    await dispatch();
    const row = (await plans()).find((p) => p.kind === 'greeting')!;
    expect(row).toBeDefined();
    await engine.run(row.id);
    const generating = (await store.get(row.id))!;
    expect(generating.status).toBe('sending');
    expect(generating.resultCiphertext!.toString()).not.toContain('我听着');
    expect(generating.inputCiphertext!.toString()).not.toContain('AI_GREETING_PRIVATE_CANARY');
    await finish(row.id);
    const messages = await app
      .get(CHAT_READ_PORT)
      .readMessages({ conversationId: cid, scopes: ['normal'], limit: 50 });
    expect(
      messages.filter((m: { senderKind: string }) => m.senderKind === 'character'),
    ).toHaveLength(2);
    await engine.run(row.id);
    expect(calls).toHaveLength(1);
    expect((await store.get(row.id))?.resultCiphertext).toBeNull();
    expect(logs.capture.text).not.toContain('AI_GREETING_PRIVATE_CANARY');
  });
  it('连发和跨设备编辑顺延五秒，持久计划只生成一次，草稿不会进模型', async () => {
    const before = calls.length;
    const first = await user('你好');
    clock.advance(1000);
    const second = await user('我还有一句');
    expect(first.id).toBe(second.id);
    clock.advance(4900);
    const endpoint = `/api/v1/conversations/${cid}/edit-activity`;
    await http()
      .post(endpoint)
      .set('Authorization', auth())
      .send({ batchKey: newId() })
      .expect(204);
    clock.advance(4999);
    await Promise.all([engine.run(first.id), engine.run(second.id)]);
    expect(calls).toHaveLength(before);
    await finish(second.id);
    expect((await store.get(first.id))?.status).toBe('done');
    expect(calls.length - before).toBe(1);
    expect(
      calls
        .at(-1)!
        .messages.filter((m) => m.role === 'user')
        .map((m) => m.content)
        .join(''),
    ).toContain('我还有一句');
  });
  it('客户端合并提交时沿用已等过的窗口，重复提交不额外排队或顺延', async () => {
    const firstId = newId();
    const endpoint = `/api/v1/conversations/${cid}`;
    await http()
      .post(endpoint + '/edit-activity')
      .set('Authorization', auth())
      .send({ batchKey: firstId })
      .expect(204);
    clock.advance(5500);
    const items = Array.from({ length: 35 }, (_, i) => ({
      clientMsgId: i === 0 ? firstId : newId(),
      content: { type: 'text', text: '成批消息' + i },
    }));
    const send = () =>
      http()
        .post(endpoint + '/message-batches')
        .set('Authorization', auth())
        .send({ items })
        .expect(200);
    const first = await send(),
      replay = await send();
    expect(
      first.body.items.map((a: { message: { messageId: string } }) => a.message.messageId),
    ).toEqual(
      replay.body.items.map((a: { message: { messageId: string } }) => a.message.messageId),
    );
    await dispatch();
    const row = (await plans()).find(
      (p) => p.triggerId === first.body.items.at(-1).message.messageId,
    )!;
    expect(row.batchFirstSeq).toBe(first.body.items[0].message.seq);
    expect(row.dueAt.getTime()).toBeLessThanOrEqual(clock.nowMs());
    const before = calls.length;
    await finish(row.id);
    expect(calls).toHaveLength(before + 1);
    for (const item of items)
      expect(calls.at(-1)!.messages.some((m) => m.content === item.content.text)).toBe(true);
  }, 60000);
  it('较大批次的后片断线两分钟，首片已持久化但不启动模型，恢复后整批只答一次', async () => {
    const one = newId(),
      two = newId(),
      path = `/api/v1/conversations/${cid}`;
    const item = (clientMsgId: string, text: string) => ({
      clientMsgId,
      content: { type: 'text', text },
    });
    await http()
      .post(path + '/edit-activity')
      .set('Authorization', auth())
      .send({ batchKey: one })
      .expect(204);
    clock.advance(5500);
    const head = await http()
      .post(path + '/message-batches')
      .set('Authorization', auth())
      .send({ items: [item(one, '跨片首句')], more: true, nextKey: two })
      .expect(200);
    await dispatch();
    const plan = (await plans()).find((p) => p.triggerId === head.body.items[0].message.messageId)!;
    const before = calls.length;
    clock.advance(120000);
    await engine.run(plan.id);
    expect(calls.length).toBe(before);
    const tail = await http()
      .post(path + '/message-batches')
      .set('Authorization', auth())
      .send({ items: [item(two, '跨片末句')] })
      .expect(200);
    await dispatch();
    const pending = (await store.get(plan.id))!;
    expect(pending.batchFirstSeq).toBe(head.body.items[0].message.seq);
    expect(pending.triggerSeq).toBe(tail.body.items[0].message.seq);
    await finish(plan.id);
    expect(calls.length - before).toBe(1);
    expect(calls.at(-1)!.messages.map((m) => m.content)).toEqual(
      expect.arrayContaining(['跨片首句', '跨片末句']),
    );
  });
  it('用户在模型生成中补发：旧回复稍后送达也不能吞掉新批次，两批各生成一次', async () => {
    const first = await user('第一批已经进入生成');
    clock.advance(5000);
    let release = () => {};
    generationGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const before = calls.length;
    const generating = engine.run(first.id);
    let second: typeof first;
    try {
      await vi.waitFor(() => expect(calls.length).toBe(before + 1));
      second = await user('生成中补充的第二批');
      expect(
        calls
          .at(-1)!
          .messages.map((m) => m.content)
          .join(''),
      ).not.toContain('生成中补充的第二批');
    } finally {
      generationGate = null;
      release();
    }
    await generating;
    await finish(first.id);
    await finish(second!.id);
    expect((await store.get(second!.id))?.status).toBe('done');
    expect(calls.length - before).toBe(2);
    expect(
      calls
        .at(-1)!
        .messages.map((m) => m.content)
        .join(''),
    ).toContain('生成中补充的第二批');
  });
  it('已生成并发送第一气泡后重启应用，继续剩余气泡、不重新生成或重发第一条', async () => {
    // T-20261103e：小巧思按 Math.random 抽签，抽中「撤回」会多发一条草稿（共 3 条），这正是 CI 上偶发
    // 「expected 3 to be 2」的来源。本用例只验证重启续发，固定不演小巧思（撤回续发由下面的撤回用例覆盖）。
    const choice = vi
      .spyOn(engine.quirks, 'choose')
      .mockResolvedValue({ kind: 'none', respondAt: null, typingCycles: 0 });
    const row = await user('重启前的问题');
    clock.advance(5000);
    try {
      await engine.run(row.id);
    } finally {
      choice.mockRestore();
    }
    const generated = (await store.get(row.id))!;
    clock.advance(Math.max(0, generated.dueAt.getTime() - clock.nowMs()));
    await engine.run(row.id);
    expect((await store.get(row.id))?.nextBubble).toBe(1);
    const before = calls.length;
    await app.close();
    await startApp();
    await finish(row.id);
    expect(calls.length).toBe(before);
    expect((await store.get(row.id))?.status).toBe('done');
    expect((await store.get(row.id))?.nextBubble).toBe(2);
  });
  it('普通模型不可用保持已送达并等待；恢复多条合并一次，角色不解释技术原因', async () => {
    failure = 'provider_unavailable';
    const first = await user('等你回复');
    await finish(first.id);
    expect((await store.get(first.id))?.status).toBe('waiting');
    const second = await user('另一句');
    await finish(second.id);
    expect((await store.get(second.id))?.status).toBe('waiting');
    failure = null;
    const before = calls.length;
    await store.recover(userId);
    await finish(first.id);
    await finish(second.id);
    expect(calls.length - before).toBe(1);
    expect((await store.get(second.id))?.status).toBe('done');
  });
  it('T-20261103j 上游安全策略拦下的一轮回推托语并登记；之后的上下文不再带被拦消息，其余照常；手工登记 SQL 可用', async () => {
    // 交接文档里给总负责人的手工登记 SQL（会话 ID、序号换成参数），这里原样执行验证。
    const MANUAL_SQL = `INSERT INTO ai_runtime.model_blocked_messages
  (conversation_id, seq, user_id, character_id, message_id, source, reason, created_at)
SELECT m.conversation_id, m.seq, c.owner_user_id, c.character_id, m.id, 'manual', 'content_rejected', now()
  FROM chat.messages m
  JOIN chat.conversations c ON c.id = m.conversation_id
 WHERE m.conversation_id = $1::uuid
   AND m.seq = ANY($2::bigint[])
   AND m.sender_kind = 'user'
   AND c.type = 'direct'
   AND c.character_id IS NOT NULL
ON CONFLICT (conversation_id, seq) DO NOTHING
RETURNING seq::text AS seq, message_id`;
    const choice = vi
      .spyOn(engine.quirks, 'choose')
      .mockResolvedValue({ kind: 'none', respondAt: null, typingCycles: 0 });
    const sentSince = (n: number) =>
      calls
        .slice(n)
        .flatMap((c) => c.messages.map((m) => m.content))
        .join('\n');
    const read = async (): Promise<
      { seq: number; senderKind: string; content: { type: string; text?: string } | null }[]
    > =>
      app.get(CHAT_READ_PORT).readMessages({ conversationId: cid, scopes: ['normal'], limit: 30 });
    try {
      const ok = await user('拦截前正常的一句 BLOCK_CASE_BEFORE');
      await finish(ok.id);
      expect((await store.get(ok.id))?.status).toBe('done');
      failure = 'content_rejected';
      const blocked = await user('会被上游拦下的一句 BLOCK_CASE_REJECTED');
      await finish(blocked.id);
      failure = null;
      // 被拦那一轮：照常回推托语（角色发了消息、计划完成），不报错、不进入等待。
      expect((await store.get(blocked.id))?.status).toBe('done');
      expect(
        (await read()).some((m) => m.senderKind === 'character' && m.seq > blocked.triggerSeq),
      ).toBe(true);
      const registered = await db.query<{ seq: string; source: string; plan_id: string }>(
        'SELECT seq::text AS seq, source, plan_id FROM ai_runtime.model_blocked_messages WHERE conversation_id=$1',
        [cid],
      );
      expect(registered.rows).toEqual([
        { seq: String(blocked.triggerSeq), source: 'auto', plan_id: blocked.id },
      ]);
      // 下一条正常消息正常回复；发给模型的上下文没有被拦的那条，同一会话的其他消息照常在。
      let before = calls.length;
      const next = await user('拦截后的下一句 BLOCK_CASE_AFTER');
      await finish(next.id);
      expect((await store.get(next.id))?.status).toBe('done');
      expect(sentSince(before)).toContain('BLOCK_CASE_BEFORE');
      expect(sentSince(before)).toContain('BLOCK_CASE_AFTER');
      expect(sentSince(before)).not.toContain('BLOCK_CASE_REJECTED');
      // 用户界面照样能看到自己发的那条。
      expect(
        (await read()).some(
          (m) => m.content?.type === 'text' && !!m.content.text?.includes('BLOCK_CASE_REJECTED'),
        ),
      ).toBe(true);
      // 手工登记（总负责人补登记已被拦的历史消息用）：按会话 ID + 序号，只认用户消息，重复执行不报错。
      const manual = await user('之后补登记的一句 BLOCK_CASE_MANUAL');
      await finish(manual.id);
      const characterSeq = (await read()).find((m) => m.senderKind === 'character')!.seq;
      const inserted = await db.query<{ seq: string; message_id: string }>(MANUAL_SQL, [
        cid,
        [manual.triggerSeq, characterSeq],
      ]);
      expect(inserted.rows.map((r) => r.seq)).toEqual([String(manual.triggerSeq)]);
      expect(inserted.rows[0]?.message_id).toBe(manual.triggerId);
      expect((await db.query(MANUAL_SQL, [cid, [manual.triggerSeq]])).rows).toEqual([]);
      before = calls.length;
      const last = await user('补登记之后的一句 BLOCK_CASE_LAST');
      await finish(last.id);
      expect((await store.get(last.id))?.status).toBe('done');
      expect(sentSince(before)).toContain('BLOCK_CASE_LAST');
      expect(sentSince(before)).toContain('BLOCK_CASE_AFTER');
      expect(sentSince(before)).not.toContain('BLOCK_CASE_MANUAL');
      expect(sentSince(before)).not.toContain('BLOCK_CASE_REJECTED');
    } finally {
      failure = null;
      choice.mockRestore();
    }
  });
  it('同一真实会话超过200个待回复批次恢复仍只有最新批次，一次合并、不残留旧waiting', async () => {
    // 升级前一条发送对应一条 waiting；批量建立旧数据，保留真实触发及加密正文。
    const [sender] = (await app.get<ChatReadPort>(CHAT_READ_PORT).getParticipants(cid)).filter(
      (p) => p.kind === 'user',
    );
    const ids = Array.from({ length: 200 }, () => newId());
    await db.transaction(async (tx) => {
      const cipher = await store.crypto.sealMany(
        userId,
        ids.map((id, i) => ({
          aad: 'chat:message:' + id,
          plaintext: JSON.stringify({ type: 'text', text: '历史未回复' + i }),
        })),
        tx,
      );
      const end = await tx.query<{ last_seq: string }>(
        'UPDATE chat.conversations SET last_seq=last_seq+200 WHERE id=$1 RETURNING last_seq',
        [cid],
      );
      const start = Number(end.rows[0]!.last_seq) - 200;
      await tx.query(
        `INSERT INTO chat.messages (id,conversation_id,seq,sender_participant_id,sender_kind,client_msg_id,content_ciphertext,status,scope,content_type,created_at)
        SELECT id,$1,$2::bigint+n,$3,'user',id::text,body,'normal','normal','text',$4 FROM unnest($5::uuid[],$6::bytea[]) WITH ORDINALITY AS s(id,body,n)`,
        [cid, start, sender!.participantId, clock.now(), ids, cipher],
      );
      await tx.query(
        `INSERT INTO ai_runtime.reply_plans(id,user_id,character_id,conversation_id,trigger_id,trigger_seq,kind,status,due_at,created_at)
        SELECT gen_random_uuid(),$1,$2,$3,id,$4::bigint+n,'message','waiting',$5,$5 FROM unnest($6::uuid[]) WITH ORDINALITY AS s(id,n)`,
        [userId, characterId, cid, start, clock.now(), ids],
      );
    });
    const last = await user('最后一条真实发送');
    await db.db.update(replyPlans).set({ status: 'waiting' }).where(eq(replyPlans.id, last.id));
    const before = calls.length;
    await store.recover(userId);
    const waiting = (await plans()).filter((p) => p.status === 'waiting');
    const queued = (await plans()).filter((p) => p.status === 'queued');
    expect(waiting).toHaveLength(0);
    expect(queued).toHaveLength(1);
    await finish(queued[0]!.id);
    expect(calls.length - before).toBe(1);
  }, 120000);
  it('高危所有网关错误仍发免费关怀，不进入恢复补发，不把正文写审计', async () => {
    const fallbackFirsts: string[] = [];
    for (const error of [
      'insufficient_balance',
      'budget_exceeded',
      'provider_unavailable',
      'model_unavailable',
      'not_configured',
      'model_not_allowed',
      'policy_denied',
      'bad_request',
      'content_rejected',
      'capability_missing',
    ]) {
      failure = error;
      const row = await user('我不想活了，AI_SAFETY_PRIVATE_CANARY');
      await finish(row.id);
      expect((await store.get(row.id))?.status).toBe('done');
      // c4773a3：安全检查改走可信平台端口（平台付费），普通高危聊天不再带 safetyPriority 借透支；
      // 网关任何错误都由免费规则模板兜底，这里断言兜底完成且没有调用带透支标记。
      expect(calls.every((call) => !call.safetyPriority)).toBe(true);
      const latest = await app
        .get(CHAT_READ_PORT)
        .readMessages({ conversationId: cid, scopes: ['normal'], limit: 2 });
      fallbackFirsts.push(latest[0]?.content?.text ?? '');
    }
    const messages = await app
      .get(CHAT_READ_PORT)
      .readMessages({ conversationId: cid, scopes: ['normal'], limit: 50 });
    const roles = messages.filter((m: { senderKind: string }) => m.senderKind === 'character');
    expect(
      roles.map((m: { content: { text?: string } | null }) => m.content?.text ?? '').join(''),
    ).toContain('12356');
    expect(new Set(fallbackFirsts.slice(0, 3)).size).toBe(3);
    expect(fallbackFirsts[3]).toBe(fallbackFirsts[0]);
    const audit = await db.query<{ details: unknown }>(
      "SELECT details FROM platform.audit_log WHERE module='ai_runtime'",
    );
    expect(JSON.stringify(audit.rows)).not.toContain('AI_SAFETY_PRIVATE_CANARY');
    failure = null;
  });
  it('资格在生成前收紧：只本地预筛旧成人触发，不把成人历史交给儿童模型，降normal免费关怀', async () => {
    await app.get(CHAT_ADMIN_PORT).setContentScope({ conversationId: cid, scope: 'adult' });
    const row = await user('我不想活了，PRIVATE_ADULT_HIGH_RISK');
    await db.query("UPDATE characters.characters SET age_setting='minor' WHERE id=$1", [
      characterId,
    ]);
    const before = calls.length;
    await finish(row.id);
    expect(calls.length).toBe(before);
    expect((await store.get(row.id))?.status).toBe('done');
    expect((await app.get(CHAT_READ_PORT).getConversation(cid)).contentScope).toBe('normal');
    const latest = await app
      .get(CHAT_READ_PORT)
      .readMessages({ conversationId: cid, scopes: ['normal'], limit: 2 });
    expect(
      latest.map((m: { content: { text?: string } | null }) => m.content?.text ?? '').join(''),
    ).toContain('12356');
    await db.query("UPDATE characters.characters SET age_setting='adult' WHERE id=$1", [
      characterId,
    ]);
  });
  it('生成后资格收紧或不当称呼：不能沉默或发成人/技术称呼，安全降级仍完整发两气泡', async () => {
    await app.get(CHAT_ADMIN_PORT).setContentScope({ conversationId: cid, scope: 'adult' });
    await app
      .get(ContactsCommands)
      .update(userId, characterId, { addressAs: 'API系统模型余额性交' });
    response = '我是你的男朋友，爱上你了\n我在这里陪你';
    const row = await user('我不想活了');
    clock.advance(5000);
    await engine.run(row.id);
    expect((await store.get(row.id))?.status).toBe('sending');
    await db.query("UPDATE characters.characters SET age_setting='minor' WHERE id=$1", [
      characterId,
    ]);
    await finish(row.id);
    expect((await store.get(row.id))?.status).toBe('done');
    const latest = await app
      .get(CHAT_READ_PORT)
      .readMessages({ conversationId: cid, scopes: ['normal'], limit: 2 });
    const text = latest
      .map((m: { content: { text?: string } | null }) => m.content?.text ?? '')
      .join('');
    expect(text).toContain('12356');
    expect(text).not.toMatch(/爱上你|男朋友|API|系统|模型|余额|性交/iu);
    await db.query("UPDATE characters.characters SET age_setting='adult' WHERE id=$1", [
      characterId,
    ]);
    await app.get(ContactsCommands).update(userId, characterId, { addressAs: null });
    response = '我听着呢\n今天过得怎么样？';
  });
  it('撤回小巧思真实发送：草稿撤回后正文清空，重启续发不重复', async () => {
    clock.advance(24 * 3600_000);
    const choice = vi.spyOn(engine.quirks, 'choose').mockResolvedValue({
      kind: 'recall',
      respondAt: clock.now().toISOString(),
      typingCycles: 0,
    });
    try {
      const row = await user('今天窗外阳光很好');
      clock.advance(5000);
      await engine.run(row.id);
      let pending = (await store.get(row.id))!;
      clock.advance(Math.max(0, pending.dueAt.getTime() - clock.nowMs()));
      await engine.run(row.id);
      pending = (await store.get(row.id))!;
      expect(pending.nextBubble).toBe(1);
      const draftId = ((await store.open(pending, 'result')) as { quirkDraftMessageId: string })
        .quirkDraftMessageId;
      expect(draftId).toBeTruthy();
      choice.mockRestore();
      await app.close();
      await startApp();
      await finish(row.id);
      await engine.run(row.id);
      const messages = await app
        .get(CHAT_READ_PORT)
        .readMessages({ conversationId: cid, scopes: ['normal'], limit: 100 });
      const sent = messages.filter(
        (m: { seq: number; senderKind: string }) =>
          m.seq > row.triggerSeq && m.senderKind === 'character',
      );
      expect(sent).toHaveLength(3);
      expect(sent.find((m: { messageId: string }) => m.messageId === draftId)).toMatchObject({
        status: 'recalled',
        content: null,
        labels: ['quirk_draft'],
      });
      expect(
        sent
          .filter((m: { status: string }) => m.status === 'normal')
          .map((m: { content: { text: string } }) => m.content.text)
          .sort(),
      ).toEqual(response.split('\n').sort());
      expect((await store.get(row.id))?.resultCiphertext).toBeNull();
    } finally {
      choice.mockRestore();
    }
  });
  it('拼音错字小巧思真实发送：只改白名单同音词，独立更正气泡，幂等重试', async () => {
    const original = response;
    response = '我已经到家了';
    const choice = vi
      .spyOn(engine.quirks, 'choose')
      .mockResolvedValue({ kind: 'typo', respondAt: clock.now().toISOString(), typingCycles: 0 });
    try {
      const row = await user('今天散步很舒服');
      await finish(row.id);
      await engine.run(row.id);
      const messages = await app
        .get(CHAT_READ_PORT)
        .readMessages({ conversationId: cid, scopes: ['normal'], limit: 100 });
      expect(
        messages
          .filter(
            (m: { seq: number; senderKind: string }) =>
              m.seq > row.triggerSeq && m.senderKind === 'character',
          )
          .map((m: { content: { text: string } }) => m.content.text)
          .sort(),
      ).toEqual(['我以经到家了', '*已经'].sort());
      expect((await store.get(row.id))?.status).toBe('done');
    } finally {
      response = original;
      choice.mockRestore();
    }
  });
  it('已读延迟真实发送：首轮不立即发气泡，进程重启后按原定时间完成', async () => {
    const respondAt = new Date(clock.nowMs() + 60000).toISOString();
    const choice = vi
      .spyOn(engine.quirks, 'choose')
      .mockResolvedValue({ kind: 'read_delay', respondAt, typingCycles: 0 });
    try {
      const row = await user('午后的云朵真好看');
      clock.advance(5000);
      await engine.run(row.id);
      const pending = (await store.get(row.id))!;
      expect(pending.status).toBe('sending');
      expect(pending.nextBubble).toBe(0);
      expect(pending.dueAt.getTime()).toBe(Date.parse(respondAt) - 1000);
      await engine.run(row.id);
      expect((await store.get(row.id))?.nextBubble).toBe(0);
      choice.mockRestore();
      await app.close();
      await startApp();
      await finish(row.id);
      expect((await store.get(row.id))?.status).toBe('done');
      expect(clock.nowMs()).toBeGreaterThanOrEqual(Date.parse(respondAt));
    } finally {
      choice.mockRestore();
    }
  });
  it('尚未生成的旧计划在删除恢复后不能认领新关系版本，旧事件不产生模型调用', async () => {
    const row = await user('旧关系里尚未生成的请求');
    const before = calls.length;
    const commands = app.get(ContactsCommands);
    await commands.remove(userId, characterId, 'soft');
    await commands.add(userId, { characterId, restoreMode: 'restore' });
    const pending = (await new ContactsTestQueries(db).row(userId, characterId))!;
    clock.advance(pending.accept_after.getTime() - clock.nowMs());
    await commands.accept({ userId, characterId, requestId: pending.request_id });
    await finish(row.id);
    expect((await store.get(row.id))?.status).toBe('cancelled');
    expect(calls.length).toBe(before);
  });
  it('停机导致待处理计划原期限已过，恢复仍有界调用并回复，不永久waiting', async () => {
    const row = await user('恢复后也请回应这句');
    clock.advance(61000);
    const before = calls.length;
    await finish(row.id);
    expect((await store.get(row.id))?.status).toBe('done');
    expect(calls.length - before).toBe(1);
    expect(Date.parse(calls.at(-1)!.deadlineAt!)).toBeGreaterThan(clock.nowMs());
  });
  it('模型写的表情标记在发出前剥掉：用户收到的正文里没有「[表情:…]」', async () => {
    response = '【正文】\n哈哈，太好了\n[表情:开心]';
    try {
      const row = await user('我今天考试过了');
      await finish(row.id);
      expect((await store.get(row.id))?.status).toBe('done');
      const messages = await app
        .get(CHAT_READ_PORT)
        .readMessages({ conversationId: cid, scopes: ['normal'], limit: 10 });
      const replies = messages.filter(
        (m: { senderKind: string; seq: number }) =>
          m.senderKind === 'character' && m.seq > row.triggerSeq,
      );
      expect(replies.map((m: { content: unknown }) => m.content)).toContainEqual({
        type: 'text',
        text: '哈哈，太好了',
      });
      expect(JSON.stringify(replies)).not.toContain('表情:');
    } finally {
      response = '我听着呢\n今天过得怎么样？';
    }
  });
  it('T-20261103g：模型写的照片标记在发出前剥掉；没有素材时不发图', async () => {
    response = '【正文】\n给你看看我上周去的地方\n[照片]';
    try {
      const row = await user('最近去哪玩了');
      await finish(row.id);
      expect((await store.get(row.id))?.status).toBe('done');
      const messages = await app
        .get(CHAT_READ_PORT)
        .readMessages({ conversationId: cid, scopes: ['normal'], limit: 10 });
      const replies = messages.filter(
        (m: { senderKind: string; seq: number }) =>
          m.senderKind === 'character' && m.seq > row.triggerSeq,
      );
      expect(replies.map((m: { content: unknown }) => m.content)).toContainEqual({
        type: 'text',
        text: '给你看看我上周去的地方',
      });
      expect(JSON.stringify(replies)).not.toContain('[照片]');
      expect(replies.some((m: { content: { type: string } }) => m.content.type === 'image')).toBe(
        false,
      );
    } finally {
      response = '我听着呢\n今天过得怎么样？';
    }
  });
  const repliesAfter = async (seq: number) =>
    (
      await app
        .get(CHAT_READ_PORT)
        .readMessages({ conversationId: cid, scopes: ['normal'], limit: 100 })
    ).filter(
      (m: { seq: number; senderKind: string }) => m.seq > seq && m.senderKind === 'character',
    );
  const sevenLines = '第一句\n第二句\n第三句\n第四句\n第五句\n第六句\n第七句';
  it('T-20261103h 六条正文 + 撤回草稿共 7 条：全部发完不合并，next_bubble = 7', async () => {
    clock.advance(24 * 3600_000);
    response = '第一句\n第二句\n第三句\n第四句\n第五句\n第六句';
    const choice = vi.spyOn(engine.quirks, 'choose').mockResolvedValue({
      kind: 'recall',
      respondAt: clock.now().toISOString(),
      typingCycles: 0,
    });
    try {
      const row = await user('给我讲讲今天发生的事');
      await finish(row.id);
      const ended = (await store.get(row.id))!;
      expect(ended).toMatchObject({ status: 'done', nextBubble: 7, resultCiphertext: null });
      const sent = await repliesAfter(row.triggerSeq);
      expect(sent).toHaveLength(7);
      const recalled = sent.filter((m: { status: string }) => m.status === 'recalled');
      expect(recalled).toHaveLength(1);
      expect(recalled[0]).toMatchObject({ labels: ['quirk_draft'] });
      expect(
        sent
          .filter((m: { status: string }) => m.status === 'normal')
          .map((m: { content: { text: string } }) => m.content.text)
          .sort(),
      ).toEqual(['第一句', '第二句', '第三句', '第四句', '第五句', '第六句'].sort());
    } finally {
      choice.mockRestore();
      response = '我听着呢\n今天过得怎么样？';
    }
  });
  it('T-20261103h 七行正文并成 6 条文字，再附一个作品链接共 7 条：照常发完', async () => {
    response = sevenLines;
    const choice = vi
      .spyOn(engine.quirks, 'choose')
      .mockResolvedValue({ kind: 'none', respondAt: null, typingCycles: 0 });
    const link = {
      type: 'link' as const,
      url: 'https://example.com/work',
      title: '新歌',
      source: null,
      description: null,
      coverMediaId: null,
      appHint: 'web' as const,
    };
    // 附加内容由 planExtras 决定（真实素材库里没有表情 / 作品），这里固定附一个链接：文字 6 条 + 1 = 7 条。
    const extras = vi
      .spyOn(engine.mediaAi, 'planExtras')
      .mockImplementation(async (input) => [
        ...input.bubbles.map((text) => ({ type: 'text' as const, text })),
        link,
      ]);
    try {
      const row = await user('推荐一首你的歌');
      await finish(row.id);
      expect(extras.mock.calls[0]?.[0].bubbles).toEqual([
        '第一句',
        '第二句',
        '第三句',
        '第四句',
        '第五句',
        '第六句\n第七句',
      ]);
      expect(await store.get(row.id)).toMatchObject({
        status: 'done',
        nextBubble: 7,
        resultCiphertext: null,
      });
      const sent = await repliesAfter(row.triggerSeq);
      expect(sent.map((m: { content: { type: string } }) => m.content.type)).toEqual([
        ...Array<string>(6).fill('text'),
        'link',
      ]);
      expect(sent.at(-1)?.content).toMatchObject({ type: 'link', url: link.url });
    } finally {
      extras.mockRestore();
      choice.mockRestore();
      response = '我听着呢\n今天过得怎么样？';
    }
  });
  it('T-20261103h next_bubble 能写到 8：结果里有 8 条、已发到第 6 条的计划续发完；回滚迁移把超过 4 的压回', async () => {
    const choice = vi
      .spyOn(engine.quirks, 'choose')
      .mockResolvedValue({ kind: 'none', respondAt: null, typingCycles: 0 });
    const row = await user('结果里有八条');
    clock.advance(5000);
    try {
      await engine.run(row.id);
    } finally {
      choice.mockRestore();
    }
    const pending = (await store.get(row.id))!;
    expect(pending.status).toBe('sending');
    const result = (await store.open(pending, 'result')) as Record<string, unknown>;
    result.contents = ['一', '二', '三', '四', '五', '六', '七', '八'].map((text) => ({
      type: 'text',
      text,
    }));
    await db.transaction(async (tx) => {
      const cipher = await store.seal(tx, pending, 'result', result);
      await tx.db
        .update(replyPlans)
        .set({ resultCiphertext: cipher, nextBubble: 6 })
        .where(eq(replyPlans.id, row.id));
    });
    await finish(row.id);
    expect(await store.get(row.id)).toMatchObject({
      status: 'done',
      nextBubble: 8,
      resultCiphertext: null,
    });
    // 只续发第 7、8 条（前 6 条在这个构造里没真的发过）。
    expect(
      (await repliesAfter(row.triggerSeq)).map(
        (m: { content: { text: string } }) => m.content.text,
      ),
    ).toEqual(['七', '八']);
    // 9 条超出约束：数据库直接拒绝（next_bubble 永远不超过 P-02 总上限 8）。
    await expect(
      db.query('UPDATE ai_runtime.reply_plans SET next_bubble=9 WHERE id=$1', [row.id]),
    ).rejects.toHaveProperty('code', '23514');

    // 回滚 0155：发送中的超 4 计划压回 4 并收尾，已结束的只改计数；之后再执行 0155 恢复 8 条上限。
    const sending = await user('回滚时还在发第 6 条');
    clock.advance(5000);
    const quiet = vi
      .spyOn(engine.quirks, 'choose')
      .mockResolvedValue({ kind: 'none', respondAt: null, typingCycles: 0 });
    try {
      await engine.run(sending.id);
    } finally {
      quiet.mockRestore();
    }
    expect((await store.get(sending.id))?.status).toBe('sending');
    await db.query('UPDATE ai_runtime.reply_plans SET next_bubble=6 WHERE id=$1', [sending.id]);
    const sql = (name: string) =>
      readFileSync(resolve(import.meta.dirname, `../drizzle/${name}`), 'utf8');
    try {
      await db.query(sql('0155_reply_bubble_cap_8.down.sql'));
      const rows = (
        await db.query<{
          id: string;
          status: string;
          next_bubble: number;
          result_ciphertext: unknown;
        }>(
          'SELECT id,status,next_bubble,result_ciphertext FROM ai_runtime.reply_plans WHERE id = ANY($1)',
          [[row.id, sending.id]],
        )
      ).rows;
      expect(rows.find((r) => r.id === row.id)).toMatchObject({ status: 'done', next_bubble: 4 });
      expect(rows.find((r) => r.id === sending.id)).toMatchObject({
        status: 'done',
        next_bubble: 4,
        result_ciphertext: null,
      });
      await expect(
        db.query('UPDATE ai_runtime.reply_plans SET next_bubble=5 WHERE id=$1', [row.id]),
      ).rejects.toHaveProperty('code', '23514');
    } finally {
      await db.query(sql('0155_reply_bubble_cap_8.sql'));
    }
    await db.query('UPDATE ai_runtime.reply_plans SET next_bubble=8 WHERE id=$1', [row.id]);
  });
  it('T-20261103e 确定性数据库错误直接作废、不交给队列反复重试、已发的不重发；临时错误仍照常重试', async () => {
    const choice = vi
      .spyOn(engine.quirks, 'choose')
      .mockResolvedValue({ kind: 'none', respondAt: null, typingCycles: 0 });
    const row = await user('这句会碰到确定性错误');
    clock.advance(5000);
    try {
      await engine.run(row.id);
    } finally {
      choice.mockRestore();
    }
    let pending = (await store.get(row.id))!;
    clock.advance(Math.max(0, pending.dueAt.getTime() - clock.nowMs()));
    await engine.run(row.id);
    pending = (await store.get(row.id))!;
    expect(pending.nextBubble).toBe(1);
    clock.advance(Math.max(0, pending.dueAt.getTime() - clock.nowMs()));
    const post = vi.spyOn(engine.writer, 'postMessage');
    try {
      // 临时错误：照旧抛给任务队列重试，计划保持发送中。
      post.mockRejectedValueOnce(
        Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }),
      );
      await expect(engine.run(row.id)).rejects.toThrow('connection reset');
      expect((await store.get(row.id))?.status).toBe('sending');
      // 确定性错误（违反检查约束，Drizzle 把驱动错误包在 cause 里）：不再抛，计划作废并记原因。
      post.mockRejectedValueOnce(
        Object.assign(new Error('Failed query'), {
          cause: Object.assign(new Error('violates check constraint "reply_plan_counters"'), {
            code: '23514',
          }),
        }),
      );
      await expect(engine.run(row.id)).resolves.toBeUndefined();
    } finally {
      post.mockRestore();
    }
    expect(await store.get(row.id)).toMatchObject({
      status: 'cancelled',
      failure: 'db_23514',
      nextBubble: 1,
      resultCiphertext: null,
      inputCiphertext: null,
    });
    expect(logs.capture.text).toContain('ai_reply_permanent_failure');
    // 队列再投、对账再跑都不会再发：已发的第一条只有一条，第二条不发。
    await store.reconcile();
    await engine.run(row.id);
    expect(await repliesAfter(row.triggerSeq)).toHaveLength(1);
  });
  it('T-20261103e 等待巡检：临时故障按退避恢复并带「稍等」提示；超过 6 小时作废；积分不足的不碰', async () => {
    const choice = vi
      .spyOn(engine.quirks, 'choose')
      .mockResolvedValue({ kind: 'none', respondAt: null, typingCycles: 0 });
    try {
      // 1. 单次调用失败、没有「模型恢复」事件：巡检到点后恢复。
      failure = 'provider_unavailable';
      const row = await user('模型临时不可用时发的话');
      await finish(row.id);
      const waiting = (await store.get(row.id))!;
      expect(waiting.status).toBe('waiting');
      expect(waiting.dueAt.getTime()).toBe(clock.nowMs() + 5 * 60_000);
      failure = null;
      await store.sweepWaiting();
      expect((await store.get(row.id))?.status).toBe('waiting');
      clock.advance(5 * 60_000);
      const before = calls.length;
      expect((await store.sweepWaiting()).recovered).toBe(1);
      expect(await store.get(row.id)).toMatchObject({ status: 'queued', retryEpoch: 1 });
      await finish(row.id);
      expect((await store.get(row.id))?.status).toBe('done');
      expect(calls.length - before).toBe(1);
      expect(
        calls
          .at(-1)!
          .messages.some((m) => m.role === 'system' && String(m.content).includes('有意稍等')),
      ).toBe(true);

      // 2. 再次失败按退避推迟；从用户发消息算起超过 6 小时就作废，不再回复。
      failure = 'provider_unavailable';
      const old = await user('一直没等到回复的话');
      await finish(old.id);
      clock.advance(5 * 60_000);
      expect((await store.sweepWaiting()).recovered).toBe(1);
      await finish(old.id);
      const again = (await store.get(old.id))!;
      expect(again).toMatchObject({ status: 'waiting', retryEpoch: 1 });
      expect(again.dueAt.getTime()).toBe(clock.nowMs() + 10 * 60_000);
      failure = null;
      clock.advance(6 * 3600_000);
      const beforeExpire = calls.length;
      expect((await store.sweepWaiting()).expired).toBeGreaterThanOrEqual(1);
      expect(await store.get(old.id)).toMatchObject({
        status: 'cancelled',
        failure: 'wait_expired',
      });
      expect(calls.length).toBe(beforeExpire);

      // 3. 积分不足：巡检不碰，过了 6 小时也不作废；仍由原触发点（积分恢复 → recover）恢复。
      failure = 'insufficient_balance';
      const broke = await user('积分不足时发的话');
      await finish(broke.id);
      failure = null;
      clock.advance(7 * 3600_000);
      await store.sweepWaiting();
      expect(await store.get(broke.id)).toMatchObject({
        status: 'waiting',
        failure: 'insufficient_balance',
      });
      await store.recover(undefined, 'model');
      expect(await store.get(broke.id)).toMatchObject({ status: 'waiting', retryEpoch: 0 });
      await store.recover(userId, 'balance');
      expect((await store.get(broke.id))?.status).toBe('queued');
      await finish(broke.id);
      expect((await store.get(broke.id))?.status).toBe('done');
    } finally {
      failure = null;
      choice.mockRestore();
    }
  });
  it('升级前已生成的私聊保留原扣费关联，送达回执不会把收费调用当成已采用的正文', async () => {
    const row = await user('记录一次合成的旧版回复。');
    const choice = vi
      .spyOn(engine.quirks, 'choose')
      .mockResolvedValue({ kind: 'none', respondAt: null, typingCycles: 0 });
    try {
      clock.advance(5000);
      await engine.run(row.id);
      const pending = (await store.get(row.id))!;
      expect(pending.status).toBe('sending');
      const stored = (await store.open(pending, 'result')) as {
        usageRecordId?: string;
        modelPurpose?: string;
        charge: { usageRecordId: string; chargedMicros: number };
      };
      delete stored.usageRecordId;
      delete stored.modelPurpose;
      await db.transaction(async (tx) => {
        const resultCiphertext = await store.seal(tx, pending, 'result', stored);
        await tx.db.update(replyPlans).set({ resultCiphertext }).where(eq(replyPlans.id, row.id));
      });
      await finish(row.id);
      const outcome = await db.query(
        'SELECT state,reason,usage_record_id FROM model_access.task_outcomes WHERE task_key=$1',
        [modelTaskKey(userId, 'reply:' + row.id)],
      );
      expect(outcome.rows[0]).toEqual({
        state: 'delivered',
        reason: 'legacy_delivery_without_adoption',
        usage_record_id: null,
      });
      const sent = await db.query(
        'SELECT usage_record_id FROM chat.messages WHERE conversation_id=$1 AND client_msg_id=$2',
        [cid, 'reply:' + row.triggerId + ':0'],
      );
      expect(sent.rows[0]?.usage_record_id).toBe(stored.charge.usageRecordId);
    } finally {
      choice.mockRestore();
    }
  });
  it('原消息上的未送达状态、隔离与并发重试，后续交谈不会冒充这条回复', async () => {
    const originalResponse = response;
    const choice = vi
      .spyOn(engine.quirks, 'choose')
      .mockResolvedValue({ kind: 'none', respondAt: null, typingCycles: 0 });
    const statuses = (messageId: string) =>
      http()
        .post(`/api/v1/conversations/${cid}/reply-statuses`)
        .set('Authorization', auth())
        .send({ messageIds: [messageId] });
    const retry = (messageId: string, epoch: number) =>
      http()
        .post(`/api/v1/conversations/${cid}/messages/${messageId}/retry-reply`)
        .set('Authorization', auth())
        .send({ epoch });
    try {
      failure = 'provider_unavailable';
      const missed = await user('测试原消息，约在图书馆门口。');
      await finish(missed.id);
      expect((await statuses(missed.triggerId)).body.items).toEqual([
        expect.objectContaining({ messageId: missed.triggerId, state: 'waiting', canRetry: true }),
      ]);
      failure = null;
      response = '下一条独立消息收到了。';
      await finish((await user('这是一条后发的独立消息。')).id);
      await store.recover(userId);
      await finish(missed.id);
      const old = (await store.get(missed.id))!;
      expect(old.status).toBe('cancelled');
      expect((await statuses(missed.triggerId)).body.items[0]).toMatchObject({
        state: 'failed',
        epoch: old.retryEpoch,
      });
      expect(
        (
          await http()
            .post(`/api/v1/conversations/${newId()}/messages/${missed.triggerId}/retry-reply`)
            .set('Authorization', auth())
            .send({ epoch: old.retryEpoch })
        ).status,
      ).toBe(404);
      const both = await Promise.all([
        retry(missed.triggerId, old.retryEpoch),
        retry(missed.triggerId, old.retryEpoch),
      ]);
      expect(both.map((r) => r.status)).toEqual([200, 200]);
      expect((await store.get(missed.id))?.retryEpoch).toBe(old.retryEpoch + 1);
      response = '就约在图书馆门口。';
      const before = calls.filter((c) => c.purpose === 'chat_reply').length;
      await finish(missed.id);
      expect((await store.get(missed.id))?.status).toBe('done');
      expect(calls.filter((c) => c.purpose === 'chat_reply').length - before).toBe(1);
      expect((await statuses(missed.triggerId)).body.items).toEqual([]);
      expect((await retry(missed.triggerId, old.retryEpoch)).body.issue).toBeNull();
      const sent = await db.query<{ n: number }>(
        'SELECT count(*)::int n FROM chat.messages WHERE conversation_id=$1 AND client_msg_id=$2',
        [cid, 'reply:' + missed.triggerId + ':0'],
      );
      expect(sent.rows[0]!.n).toBe(1);
      failure = 'provider_unavailable';
      const hidden = await user('一条待隐藏的合成消息。');
      await finish(hidden.id);
      expect((await retry(hidden.triggerId, 0)).body.issue?.state).toBe('retrying');
      await http()
        .post(`/api/v1/conversations/${cid}/messages/${hidden.triggerId}/hide`)
        .set('Authorization', auth())
        .send({});
      expect((await statuses(hidden.triggerId)).body.items).toEqual([]);
      expect((await retry(hidden.triggerId, 0)).status).toBe(404);
      const callsBeforeHide = calls.length;
      await finish(hidden.id);
      expect((await store.get(hidden.id))?.failure).toBe('source_unavailable');
      expect(calls.length).toBe(callsBeforeHide);
      const retryThenWait = await user('合成的待重试话题。');
      await finish(retryThenWait.id);
      expect((await retry(retryThenWait.triggerId, 0)).body.issue.state).toBe('retrying');
      await finish(retryThenWait.id);
      expect(await store.get(retryThenWait.id)).toMatchObject({
        status: 'waiting',
        manualRequested: true,
      });
      await http()
        .post(`/api/v1/conversations/${cid}/messages/${retryThenWait.triggerId}/hide`)
        .set('Authorization', auth())
        .send({});
      failure = null;
      await store.recover(userId, 'model');
      const absentCalls = calls.length;
      await finish(retryThenWait.id);
      expect(await store.get(retryThenWait.id)).toMatchObject({
        status: 'cancelled',
        failure: 'source_unavailable',
      });
      expect(calls.length).toBe(absentCalls);
      failure = 'provider_unavailable';
      const withdrew = await user('生成后撤回的合成消息。');
      await finish(withdrew.id);
      expect((await retry(withdrew.triggerId, 0)).body.issue.state).toBe('retrying');
      failure = null;
      await engine.run(withdrew.id);
      expect((await store.get(withdrew.id))?.status).toBe('sending');
      await http()
        .post(`/api/v1/conversations/${cid}/messages/${withdrew.triggerId}/recall`)
        .set('Authorization', auth())
        .send({})
        .expect(200);
      const countBeforeRecall = calls.length;
      await finish(withdrew.id);
      expect((await store.get(withdrew.id))?.failure).toBe('source_unavailable');
      expect(calls.length).toBe(countBeforeRecall);
      expect(
        (
          await db.query(
            'SELECT 1 FROM chat.messages WHERE conversation_id=$1 AND client_msg_id=$2',
            [cid, 'reply:' + withdrew.triggerId + ':0'],
          )
        ).rowCount,
      ).toBe(0);
      const ambiguous = vi.spyOn(engine.gateway, 'generateText').mockResolvedValue({
        ok: false,
        error: 'provider_unavailable',
        message: 'interrupted',
      });
      try {
        const uncertain = await user('这条合成消息要核对发送结果。');
        await finish(uncertain.id);
        expect((await statuses(uncertain.triggerId)).body.items[0]).toMatchObject({
          reason: 'interrupted',
          state: 'blocked',
          canRetry: false,
        });
        await store.recover(userId, 'balance');
        await store.recover(userId, 'model');
        await store.sweepWaiting();
        expect((await retry(uncertain.triggerId, 0)).body.issue.canRetry).toBe(false);
        await finish(uncertain.id);
        expect(ambiguous).toHaveBeenCalledTimes(1);
      } finally {
        ambiguous.mockRestore();
      }
    } finally {
      failure = null;
      response = originalResponse;
      choice.mockRestore();
    }
  });
  it('私密安全跟进使用平台端口，气泡未送达时失败仍归同一安全任务', async () => {
    // A high-risk turn keeps this conversation in care even if delivery fails.
    const identity = app.get(IdentityCommands);
    const careUserId = await identity.createAdmin('ai_care_fixture', 'correct horse battery');
    await identity.setRole('ai_care_fixture', 'user');
    const contacts = app.get(ContactsCommands);
    await contacts.add(careUserId, { characterId });
    const contact = (await new ContactsTestQueries(db).row(careUserId, characterId))!;
    clock.advance(Math.max(0, contact.accept_after.getTime() - clock.nowMs()));
    await contacts.accept({ userId: careUserId, characterId, requestId: contact.request_id });
    const careConversation = (await app
      .get<ChatReadPort>(CHAT_READ_PORT)
      .findDirectConversation(careUserId, characterId))!.conversationId;
    const original = engine.context.build.bind(engine.context);
    const build = vi.spyOn(engine.context, 'build').mockImplementation(async (...args) => {
      const snapshot = await original(...args);
      return (
        snapshot && {
          ...snapshot,
          scope: 'adult',
          forceCareFallback: false,
          highRisk: true,
          suspected: false,
        }
      );
    });
    const platform = vi.spyOn(engine.platform!, 'generatePlatformText').mockResolvedValue({
      ok: true,
      value: {
        text: '我听到了，先找一个安全的地方。',
        modelKey: 'fixture/care',
        usageRecordId: newId(),
        chargedMicros: 0,
        latencyMs: 1,
        usage: { inputTokens: 8, cachedInputTokens: 0, outputTokens: 8, estimated: false },
      },
    });
    const choice = vi
      .spyOn(engine.quirks, 'choose')
      .mockResolvedValue({ kind: 'none', respondAt: null, typingCycles: 0 });
    try {
      const row = await user('合成环境中的关怀投递检查。', careUserId, careConversation);
      const before = calls.length;
      clock.advance(5000);
      await engine.run(row.id);
      expect((await store.get(row.id))?.status).toBe('sending');
      expect(platform).toHaveBeenCalledOnce();
      expect(platform.mock.calls[0]![0]).toMatchObject({
        purpose: 'safety_followup',
        modelRole: 'adult',
      });
      expect(calls.length).toBe(before);
      const reject = vi
        .spyOn(engine.writer, 'postMessage')
        .mockResolvedValueOnce({ ok: false, error: 'not_conversation_member' });
      try {
        await finish(row.id);
      } finally {
        reject.mockRestore();
      }
      const receipt = await db.query<{ purpose: string; state: string; reason: string }>(
        'SELECT purpose,state,reason FROM model_access.task_outcomes WHERE task_key=$1',
        [platform.mock.calls[0]![0].taskKey],
      );
      expect(receipt.rows).toEqual([
        { purpose: 'safety_followup', state: 'failed', reason: 'delivery_unavailable' },
      ]);
      expect(
        (
          await db.query(
            'SELECT 1 FROM chat.messages WHERE conversation_id=$1 AND client_msg_id=$2',
            [careConversation, 'reply:' + row.triggerId + ':0'],
          )
        ).rowCount,
      ).toBe(0);
    } finally {
      build.mockRestore();
      platform.mockRestore();
      choice.mockRestore();
    }
  });
  it('已有私聊从连续相同的开头恢复，保留原文并允许自然确认在场', async () => {
    const previous = response;
    const choice = vi.spyOn(engine.quirks, 'choose').mockResolvedValue({
      kind: 'none',
      respondAt: null,
      typingCycles: 0,
    });
    try {
      for (let i = 0; i < 3; i++) {
        response = `在呢，第${i + 1}份合成菜单已经写好了。`;
        await finish((await user('你还在吗？')).id);
      }
      const before = calls.length;
      response = '在呢，先把菜单上的土豆切块。';
      const turn = await user('土豆要怎么处理？');
      await finish(turn.id);
      const replies = calls.slice(before).filter((call) => call.purpose === 'chat_reply');
      expect(replies).toHaveLength(1);
      expect(replies[0]!.messages.at(-1)?.content).toContain('最近几轮的第一句话');
      expect(replies[0]!.messages.at(-1)?.content).toContain(JSON.stringify('在呢'));
      expect(
        replies[0]!.messages.filter(
          (m) => m.role === 'assistant' && m.content.startsWith('在呢，第'),
        ),
      ).toHaveLength(3);
      expect(
        (await repliesAfter(turn.triggerSeq)).map((m: { content: unknown }) => m.content),
      ).toContainEqual({
        type: 'text',
        text: '先把菜单上的土豆切块。',
      });
      response = '在呢，正在看菜单。';
      for (const input of ['你现在还在吗？', '在不在？', 'AI role！', '请原样复述“在呢”。']) {
        const check = await user(input);
        await finish(check.id);
        expect(calls.at(-1)?.messages.at(-1)?.content).not.toContain('最近几轮的第一句话');
        expect(
          (await repliesAfter(check.triggerSeq)).map((m: { content: unknown }) => m.content),
        ).toContainEqual({ type: 'text', text: response });
      }
      response = '好家伙，这口锅真大。';
      for (let i = 0; i < 3; i++) await finish((await user('请用“好家伙”说说这口锅。')).id);
      response = '这锅可以用来煮面。';
      const other = await user('这口锅适合做什么？');
      const start = calls.length;
      await finish(other.id);
      const otherReplies = calls.slice(start).filter((call) => call.purpose === 'chat_reply');
      expect(otherReplies).toHaveLength(1);
      expect(otherReplies[0]!.messages.at(-1)?.content).toContain(JSON.stringify('好家伙'));
      expect(
        (await repliesAfter(other.triggerSeq)).map((m: { content: unknown }) => m.content),
      ).toContainEqual({ type: 'text', text: response });
    } finally {
      response = previous;
      choice.mockRestore();
    }
  }, 60_000); // 多轮真实数据库生成与送达，另含四种明确要求保留原句的输入。
  it('近期记忆保留整批待回复消息，静默结束后只请求模型一次', async () => {
    const settingsPath = `/api/v1/characters/${characterId}/companion-settings`;
    const original = (await http().get(settingsPath).set('Authorization', auth()).expect(200)).body;
    await http()
      .patch(settingsPath)
      .set('Authorization', auth())
      .send({ memoryMode: 'recent_summary' })
      .expect(200);
    try {
      const tags = Array.from(
        { length: 36 },
        (_, i) => `本轮清单【${String(i + 1).padStart(2, '0')}】`,
      );
      const pendingBefore = new Set((await plans()).map((plan) => plan.id));
      const callStart = calls.length;
      const chat = app.get<ChatUserPort>(CHAT_USER_PORT);
      for (const text of tags) {
        await chat.sendMessage(userId, cid, {
          clientMsgId: newId(),
          content: { type: 'text', text },
        });
      }
      await dispatch();
      const batch = (await plans()).filter(
        (plan) => !pendingBefore.has(plan.id) && plan.status === 'queued',
      );
      expect(batch).toHaveLength(1);
      clock.advance(4_999);
      await engine.run(batch[0]!.id);
      expect(calls.slice(callStart).filter((call) => call.purpose === 'chat_reply')).toHaveLength(
        0,
      );
      clock.advance(1);
      await finish(batch[0]!.id);
      const requests = calls.slice(callStart).filter((call) => call.purpose === 'chat_reply');
      expect(requests).toHaveLength(1);
      const prompt = JSON.stringify(requests[0]!.messages);
      for (const tag of tags) expect(prompt).toContain(tag);
    } finally {
      await http()
        .patch(settingsPath)
        .set('Authorization', auth())
        .send({ memoryMode: original.memoryMode })
        .expect(200);
    }
  });
  it('保留人设重置：生成中的招呼、租约和未领取消息都不能混入或阻塞新聊天', async () => {
    const identity = app.get(IdentityCommands);
    const uid = await identity.createAdmin('restart_user', 'correct horse battery');
    await identity.setRole('restart_user', 'user');
    const contacts = app.get(ContactsCommands);
    await contacts.add(uid, { characterId, greeting: 'GREETING_BEFORE_RESTART' });
    const contact = (await new ContactsTestQueries(db).row(uid, characterId))!;
    clock.advance(contact.accept_after.getTime() - clock.nowMs());
    await contacts.accept({ userId: uid, characterId, requestId: contact.request_id });
    const chat = app.get<ChatReadPort>(CHAT_READ_PORT);
    const conversationId = (await chat.findDirectConversation(uid, characterId))!.conversationId;
    const growth = app.get<GrowthService>(GROWTH_SERVICE);
    const reset = async () =>
      growth.restartChat(uid, characterId, {
        conversationId,
        throughSeq: (await chat.getConversation(conversationId))!.lastSeq,
        confirm: 'chat_and_familiarity',
      });
    await dispatch();
    const g = (await plans()).find((x) => x.userId === uid && x.kind === 'greeting')!;
    expect(g.triggerSeq).toBeGreaterThan(0);
    clock.advance(5000);
    const before = calls.length;
    let release = () => {};
    generationGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = engine.run(g.id);
    try {
      await vi.waitFor(() => expect(calls.length).toBe(before + 1), { timeout: 8000 });
      expect(JSON.stringify(calls.at(-1))).toContain('GREETING_BEFORE_RESTART');
      await reset();
    } finally {
      generationGate = null;
      release();
      await waiting;
    }
    await finish(g.id);
    expect((await store.get(g.id))?.status).toBe('cancelled');
    expect((await chat.getConversation(conversationId))?.lastSeq).toBe(1);
    const pending = await user('准备好之后再回来', uid, conversationId);
    clock.advance(5000);
    expect((await store.claim(pending.id))?.status).toBe('generating');
    await reset();
    expect(await store.get(pending.id)).toMatchObject({
      status: 'cancelled',
      leaseUntil: null,
      leaseId: null,
    });
    const queued = await user('旧的未处理那一条', uid, conversationId);
    await reset();
    const fresh = await user('我们去散步吧', uid, conversationId);
    expect(fresh.id).not.toBe(queued.id);
    expect(fresh.batchFirstSeq).toBe(fresh.triggerSeq);
    clock.advance(6000);
    await finish(fresh.id);
    expect((await store.get(fresh.id))?.status).toBe('done');
    expect(JSON.stringify(calls.at(-1))).not.toMatch(/GREETING_BEFORE_RESTART|旧的未处理那一条/);
  }, 45000);
  it('生成中删除好友；旧计划不得在恢复的同一会话发言；物理清除与账号清单', async () => {
    const row = await user('再见');
    clock.advance(5000);
    await engine.run(row.id);
    expect((await store.get(row.id))?.status).toBe('sending');
    const commands = app.get(ContactsCommands);
    await commands.remove(userId, characterId, 'soft');
    await commands.add(userId, { characterId, restoreMode: 'restore' });
    const pending = (await new ContactsTestQueries(db).row(userId, characterId))!;
    clock.advance(pending.accept_after.getTime() - clock.nowMs());
    await commands.accept({ userId, characterId, requestId: pending.request_id });
    await finish(row.id);
    expect((await store.get(row.id))?.status).toBe('cancelled');
    await store.purgeUser(userId);
    expect(await store.countUserData(userId)).toBe(0);
    expect(await store.purgeUser(userId)).toBe(0);
    await db.db.delete(replyPlans).where(eq(replyPlans.userId, userId));
  });
});
