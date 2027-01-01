import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  EcologySettings,
  type ChatReadPort,
  type ChatParticipantPort,
  type ChatUserPort,
  type ModelGatewayPort,
} from '@weiban/contracts';
import {
  CompanionSettingsService,
  EcologySettingsService,
  MemoryService,
  ReplyContext,
} from '../src/modules/ai-runtime/testing.js';
import { BillingAdminService, FreeChatPool } from '../src/modules/billing/index.js';
import {
  CHAT_PARTICIPANT_PORT,
  CHAT_READ_PORT,
  CHAT_USER_PORT,
} from '../src/modules/chat/index.js';
import { ContactsCommands } from '../src/modules/contacts/testing.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import { MembershipService } from '../src/modules/identity/testing.js';
import { MODEL_GATEWAY_PORT } from '../src/modules/model-access/index.js';
import { JOB_QUEUE, type JobQueue } from '../src/platform/index.js';
import { describeDb } from './support/db.js';
import { makeIsolatedApp } from './support/isolated-app.js';

describeDb('免费图文单聊与独立服务', () => {
  let qa: Awaited<ReturnType<typeof makeIsolatedApp>>;
  let admin: string;
  const generateText = vi.fn<ModelGatewayPort['generateText']>(async () => ({
    ok: false,
    error: 'provider_unavailable',
  }));
  beforeAll(async () => {
    qa = await makeIsolatedApp([{ token: MODEL_GATEWAY_PORT, value: { generateText } }]);
    // 本文件手动驱动摘要与记忆任务。避免独立的队列轮询器与手动执行同时领取同一任务。
    vi.spyOn(qa.app.get<JobQueue>(JOB_QUEUE), 'sendCoalesced').mockResolvedValue(null);
    admin = await qa.app.get(IdentityCommands).createAdmin('eco_free_admin', randomUUID());
    await qa.app.get(FreeChatPool).configure(admin, {
      enabled: true,
      modelKeys: ['weiban/v1-free'],
      dailyLimit: 0,
    });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await qa?.close();
  });

  async function fixture(username: string) {
    const owner = await qa.user(username);
    await qa.app.get(BillingAdminService).adjust(admin, owner.id, {
      direction: 'grant',
      amountMicros: 5000000,
      reason: '确认收款',
      idempotencyKey: randomUUID(),
    });
    await qa.db.transaction((tx) =>
      qa.app
        .get(MembershipService)
        .extendProPlus({ userId: owner.id, months: 1, operatorUserId: admin }, tx),
    );
    const add = async (name: string) => {
      const result = await qa.http(owner.token, '/characters/custom', 'POST', {
        name,
        description:
          '这是完全虚构的成年角色，喜欢散步和看书，平常表达直接，喜欢和朋友分享读过的故事，经常在公园里观察不同的树木和鸟类。',
        classification: {
          basis: 'original',
          realPersonKind: null,
          ageSetting: 'adult',
          childAppearance: false,
        },
      });
      expect(result.status, JSON.stringify(result.data)).toBe(200);
      const id = result.data.characterId as string;
      const contacts = qa.app.get(ContactsCommands);
      await contacts.add(owner.id, { characterId: id });
      const { rows } = await qa.db.query<{ request_id: string; accept_after: Date }>(
        'SELECT request_id,accept_after FROM contacts.contacts WHERE user_id=$1 AND character_id=$2',
        [owner.id, id],
      );
      qa.clock.set(rows[0]!.accept_after.toISOString());
      await contacts.accept({ userId: owner.id, characterId: id, requestId: rows[0]!.request_id });
      return id;
    };
    const first = await add('合成松树');
    const second = await add('合成竹林');
    const update = (body: unknown) => qa.http(owner.token, '/me/ecology', 'PATCH', body);
    const toggle = (id: string, enabled: boolean) =>
      qa.http(owner.token, '/me/ecology/characters/' + id, 'PUT', { enabled });
    const settings = async () =>
      EcologySettings.parse((await qa.http(owner.token, '/me/ecology')).data);
    return {
      userId: owner.id,
      token: owner.token,
      first,
      second,
      update,
      toggle,
      settings,
      pool: qa.app.get(FreeChatPool),
      eco: qa.app.get(EcologySettingsService),
    };
  }

  it('有资格的用户选择免费后仍可主动开启生态，只改开关不收费', async () => {
    const { userId, token, first, second, update, toggle, settings, pool, eco } =
      await fixture('eco_free_mix');
    const balance = async () =>
      (
        await qa.db.query<{ balance_micros: string }>(
          'SELECT balance_micros FROM billing.accounts WHERE user_id=$1',
          [userId],
        )
      ).rows[0]!.balance_micros;
    const before = await balance();
    const generalStatus = await qa.http(token, '/model/status');
    expect(generalStatus.status).toBe(200);
    await pool.choose(userId, true);
    expect(await qa.http(token, '/model/status')).toEqual(generalStatus);
    expect((await qa.http(token, '/model/scenarios')).data.needsSetup).toBe(true);
    expect((await settings()).enabled).toBe(false);
    expect(await eco.isActive(userId, first, 'message')).toBe(false);
    expect((await update({ enabled: true, introSeen: true })).status).toBe(200);
    expect(await eco.isActive(userId, first, 'message')).toBe(true);
    expect((await toggle(first, false)).status).toBe(200);
    expect(await eco.isActive(userId, first, 'message')).toBe(false);
    await pool.choose(userId, false);
    await pool.choose(userId, true, first);
    expect((await toggle(first, true)).status).toBe(200);
    expect(await eco.isActive(userId, first, 'message')).toBe(true);
    expect(await eco.isActive(userId, second, 'message')).toBe(true);
    expect(await pool.choice(userId, first)).toMatchObject({
      selected: true,
      globalSelected: false,
    });
    expect(await pool.choice(userId, second)).toMatchObject({ selected: false });
    expect(await balance()).toBe(before);
    expect((await update({ enabled: false })).status).toBe(200);
    expect(await eco.isActive(userId, first, 'message')).toBe(false);
  });

  it('旧客户端连发超过近期窗口也不申请付费摘要，保留近期内容与当轮，原文仍在', async () => {
    const { userId, first: characterId, pool } = await fixture('eco_free_history');
    const chat = qa.app.get<ChatUserPort>(CHAT_USER_PORT);
    const reader = qa.app.get<ChatReadPort>(CHAT_READ_PORT);
    const conversationId = (await reader.findDirectConversation(userId, characterId))!
      .conversationId;
    await qa.app
      .get(CompanionSettingsService)
      .update(userId, characterId, { memoryMode: 'recent_summary' });
    await pool.choose(userId, true, characterId);
    const send = async (text: string) =>
      (
        await chat.sendMessage(userId, conversationId, {
          clientMsgId: randomUUID(),
          content: { type: 'text', text },
        })
      ).message;
    const original = await send('旧消息松林散步');
    for (let i = 1; i <= 33; i++) await send('林场笔记第' + i + '篇');
    const current = await send('请记住我喜欢雪松');
    const events = await qa.db.query<{ marked: string }>(
      "SELECT event->'payload'->>'freeChatOnly' AS marked FROM platform.outbox WHERE event->'payload'->>'messageId'=$1 AND event->>'type'='chat.message_created'",
      [current.messageId],
    );
    expect(events.rows).toEqual([{ marked: 'true' }]);
    const summary = vi.spyOn(qa.app.get(MemoryService).chatSummaries!, 'request');
    try {
      const snapshot = await qa.app.get(ReplyContext).build({
        userId,
        characterId,
        conversationId,
        triggerId: current.messageId,
        triggerSeq: current.seq,
        createdAt: qa.clock.now(),
        retryEpoch: 0,
        kind: 'message',
        freeChat: true,
      });
      const text = JSON.stringify(snapshot?.messages);
      expect(text).toContain('林场笔记第33篇');
      expect(text).toContain('请记住我喜欢雪松');
      expect(text).not.toContain('旧消息松林散步');
      expect(summary).not.toHaveBeenCalled();
      expect(await reader.getMessage(original.messageId, ['normal'])).toMatchObject({
        content: { text: '旧消息松林散步' },
      });
      await pool.choose(userId, false, characterId);
      const paid = await send('现在改回普通模型，请记住我喜欢小溪');
      expect([
        ...(await pool.freeSourceSeqs(userId, conversationId, [
          original.seq,
          current.seq,
          paid.seq,
        ])),
      ]).toEqual([original.seq, current.seq]);
      const memory = qa.app.get(MemoryService);
      const epoch = await memory.contacts.getActiveContactEpoch(userId, characterId);
      const job = { userId, characterId, conversationId, epoch: epoch!.version };
      await qa.db.transaction((tx) => memory.observe(tx, job, true, false, paid.seq, true));
      generateText.mockClear();
      await memory.extract(job);
      const calls = generateText.mock.calls.filter(([input]) => input.purpose === 'memory');
      expect(calls).toHaveLength(1);
      const source = JSON.stringify(calls[0]![0].messages);
      expect(source).toContain('请记住我喜欢小溪');
      expect(source).not.toContain('请记住我喜欢雪松');
      expect(source).not.toContain('林场笔记');
    } finally {
      summary.mockRestore();
    }
  }, 30000);

  it('17 轮免费问答切回普通不补扣摘要，延迟回复、旧版和跨页都按实际来源识别', async () => {
    const { userId, first: characterId, pool } = await fixture('qa_billed_mixed');
    const chat = qa.app.get<ChatUserPort>(CHAT_USER_PORT);
    const reader = qa.app.get<ChatReadPort>(CHAT_READ_PORT);
    const writer = qa.app.get<ChatParticipantPort>(CHAT_PARTICIPANT_PORT);
    const memory = qa.app.get(MemoryService);
    const context = qa.app.get(ReplyContext);
    const convo = (await reader.findDirectConversation(userId, characterId))!;
    const conversationId = convo.conversationId;
    const senderParticipantId = convo.participants.find(
      (p) => p.kind === 'character',
    )!.participantId;
    await qa.app
      .get(CompanionSettingsService)
      .update(userId, characterId, { memoryMode: 'recent_summary' });
    const ask = async (text: string) =>
      (
        await chat.sendMessage(userId, conversationId, {
          clientMsgId: randomUUID(),
          content: { type: 'text', text },
        })
      ).message;
    const reply = async (id: string, n: number, text: string) => {
      const posted = await writer.postMessage({
        conversationId,
        senderParticipantId,
        content: { type: 'text', text },
        freeChatOnly: true,
        idempotencyKey: 'reply:' + id + ':' + n,
      });
      if (!posted.ok) throw Error(posted.error);
      return posted.value;
    };
    await pool.choose(userId, true, characterId);
    let last = await ask('免费提问第1次');
    await reply(last.messageId, 0, '免费回答1');
    for (let i = 2; i <= 17; i++) {
      last = await ask('免费提问第' + i + '次');
      await reply(last.messageId, 0, '免费回答' + i);
    }
    // 模拟升级前无列值的旧版对话，以及分页后单独取出的第二个气泡。
    const old = await reply(last.messageId, 1, '免费回答第十七次的第二句');
    await qa.db.query('UPDATE chat.messages SET free_chat_only=NULL WHERE conversation_id=$1', [
      conversationId,
    ]);
    const scoped = {
      conversationId,
      scopes: ['normal' as const],
      memorySourcesForUserId: userId,
      limit: 1,
    };
    expect((await reader.readMessages(scoped))[0]).toMatchObject({
      messageId: old.messageId,
      freeChatOnly: true,
    });
    expect(
      (await reader.readMessages({ ...scoped, memorySourcesForUserId: randomUUID() }))[0],
    ).not.toHaveProperty('freeChatOnly');
    await pool.choose(userId, false, characterId);
    const trigger = await ask('普通聊天从这里开始');
    const summaries = memory.chatSummaries!;
    const request = vi.spyOn(summaries, 'request');
    generateText.mockClear();
    try {
      const snapshot = await context.build({
        userId,
        characterId,
        conversationId,
        triggerId: trigger.messageId,
        triggerSeq: trigger.seq,
        createdAt: qa.clock.now(),
        kind: 'message',
        retryEpoch: 0,
      });
      expect(snapshot?.freeHistory).toBe(true);
      expect(JSON.stringify(snapshot?.messages)).toContain('免费回答第十七次的第二句');
      expect(request).not.toHaveBeenCalled();
      const late = await reply(last.messageId, 2, '我记住了免费延迟回复');
      expect((await reader.readMessages(scoped))[0]).toMatchObject({
        messageId: late.messageId,
        freeChatOnly: true,
      });
      expect(await reader.getMessage(late.messageId, ['normal'])).not.toHaveProperty(
        'freeChatOnly',
      );
      const recent = await memory.recentContext(userId, characterId, 'normal');
      await summaries.request(recent.parent, 'normal', old.seq, [], 0, 'recent_summary');
      const task = await qa.db.query<{ id: string }>(
        "SELECT id FROM ai_runtime.chat_summary_states WHERE parent_id=$1 AND memory_mode='recent_summary'",
        [recent.parent.id],
      );
      await summaries.run(task.rows[0]!.id);
      expect(generateText).not.toHaveBeenCalled();
      expect((await memory.recentContext(userId, characterId, 'normal')).rawFromSeq).toBe(
        recent.rawFromSeq,
      );
      const state = await qa.db.query<{ target: string; covered: string; version: number }>(
        'SELECT target_seq AS target,covered_seq AS covered,version FROM ai_runtime.chat_summary_states WHERE id=$1',
        [task.rows[0]!.id],
      );
      expect(state.rows[0]!.target).toEqual(state.rows[0]!.covered);
      expect(state.rows[0]!.version).toBe(0);
      const paid = await ask('请记住我喜欢金鱼');
      const epoch = await memory.contacts.getActiveContactEpoch(userId, characterId);
      const job = { userId, characterId, conversationId, epoch: epoch!.version };
      await qa.db.transaction((tx) => memory.observe(tx, job, true, false, paid.seq, true));
      await memory.extract(job);
      const requests = generateText.mock.calls.filter(([input]) => input.purpose === 'memory');
      expect(requests).toHaveLength(1);
      const prompt = JSON.stringify(requests[0]![0].messages);
      expect(prompt).toContain('请记住我喜欢金鱼');
      expect(prompt).not.toContain('免费延迟回复');
      expect(prompt).not.toContain('免费回答');
      expect(prompt).not.toContain('免费提问');
      // 非免费旧文仍可以正常整理，已迟到的免费气泡不能混进请求。
      generateText.mockClear();
      await summaries.request(recent.parent, 'normal', paid.seq, [], 0, 'recent_summary');
      await summaries.run(task.rows[0]!.id);
      expect(generateText.mock.calls.map(([i]) => i.meta?.promptTemplateVersion)).toEqual([
        'chat-summary-v3',
      ]);
      const mixed = JSON.stringify(generateText.mock.calls[0]![0].messages);
      expect(mixed).toContain('普通聊天从这里开始');
      expect(mixed).toContain('请记住我喜欢金鱼');
      expect(mixed).not.toContain('免费提问');
      expect(mixed).not.toContain('免费回答');
      expect(mixed).not.toContain('免费延迟回复');
    } finally {
      request.mockRestore();
    }
  }, 30000);
});
