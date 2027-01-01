import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  EcologySettings,
  Events,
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
  ReplyPlanStore,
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
import {
  ENVELOPE_CRYPTO,
  EVENT_BUS,
  JOB_QUEUE,
  type EnvelopeCrypto,
  type EventBus,
  type JobQueue,
} from '../src/platform/index.js';
import { describeDb } from './support/db.js';
import { makeIsolatedApp } from './support/isolated-app.js';
import { fixtureMemoryUsage } from './support/memory-usage.js';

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

  it('旧连发中仅首句免费，合并回复及迟到气泡不凑收费摘要和记忆，后一批普通回复照常计入', async () => {
    const { userId, first: characterId, pool } = await fixture('qa_mixed_legacy');
    const reader = qa.app.get<ChatReadPort>(CHAT_READ_PORT);
    const writer = qa.app.get<ChatParticipantPort>(CHAT_PARTICIPANT_PORT);
    const chat = qa.app.get<ChatUserPort>(CHAT_USER_PORT);
    const plans = qa.app.get(ReplyPlanStore);
    const memory = qa.app.get(MemoryService);
    const { conversationId, participants } = (await reader.findDirectConversation(
      userId,
      characterId,
    ))!;
    const senderParticipantId = participants.find((p) => p.kind === 'character')!.participantId;
    const ask = async (text: string, enqueue = false) => {
      const { message } = await chat.sendMessage(userId, conversationId, {
        clientMsgId: randomUUID(),
        content: { type: 'text', text },
      });
      if (enqueue)
        await qa.db.transaction((tx) =>
          plans.enqueue(tx, {
            userId,
            characterId,
            conversationId,
            triggerId: message.messageId,
            triggerSeq: message.seq,
            triggeredAt: message.createdAt,
            kind: 'message',
          }),
        );
      return message;
    };
    const reply = async (id: string, n: number, text: string, freeChatOnly?: boolean) => {
      const posted = await writer.postMessage({
        conversationId,
        senderParticipantId,
        content: { type: 'text', text },
        ...(freeChatOnly === undefined ? {} : { freeChatOnly }),
        idempotencyKey: 'reply:' + id + ':' + n,
      });
      if (!posted.ok) throw Error(posted.error);
      return posted.value;
    };
    await qa.app
      .get(CompanionSettingsService)
      .update(userId, characterId, { memoryMode: 'recent_summary' });
    await pool.choose(userId, true, characterId);
    const start = await ask('合并前先选了免费', true);
    await pool.choose(userId, false, characterId);
    const end = await ask('最后一句切到普通', true);
    const batch = await qa.db.transaction((tx) =>
      plans.replyBatches(tx, userId, characterId, conversationId, [end.messageId]),
    );
    expect(batch.get(end.messageId)).toEqual({ firstSeq: start.seq, lastSeq: end.seq });
    const first = await reply(end.messageId, 0, '旧版合并的免费回复');
    await qa.db.query(
      "UPDATE ai_runtime.reply_plans SET status='done' WHERE conversation_id=$1 AND trigger_id=$2",
      [conversationId, end.messageId],
    );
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
      messageId: first.messageId,
      freeChatOnly: true,
    });
    const inspect = (id: string) => reader.getMessage(id, ['normal'], undefined, userId);
    expect(await inspect(end.messageId)).not.toHaveProperty('freeChatOnly');
    expect(
      await reader.getMessage(first.messageId, ['normal'], undefined, randomUUID()),
    ).not.toHaveProperty('freeChatOnly');
    // 1 条普通末句 + 14 对普通问答 + 两条普通气泡 = 31，错算一次就会触发第 32 条摘要。
    for (let i = 0; i < 14; i++) {
      const paid = await ask('普通提问' + i);
      await reply(paid.messageId, 0, '普通回答' + i, false);
    }
    await reply(end.messageId, 1, '明确记为普通的气泡', false);
    const known = await reply(end.messageId, 2, '普通补充', false);
    expect(await inspect(known.messageId)).not.toHaveProperty('freeChatOnly');
    const current = await ask('下一次普通提问', true);
    const request = vi.spyOn(memory.chatSummaries!, 'request');
    const observe = vi.spyOn(memory, 'observe');
    try {
      const snapshot = await qa.app.get(ReplyContext).build({
        userId,
        characterId,
        conversationId,
        triggerId: current.messageId,
        triggerSeq: current.seq,
        createdAt: qa.clock.now(),
        kind: 'message',
        retryEpoch: 0,
      });
      expect(snapshot).toBeTruthy();
      expect(request).not.toHaveBeenCalled();
      const late = await reply(end.messageId, 3, '我会记住免费批次里的巧合');
      expect(await inspect(late.messageId)).toMatchObject({ freeChatOnly: true });
      const handle = async (id: string) => {
        const { rows } = await qa.db.query<{ event: unknown }>(
          "SELECT event FROM platform.outbox WHERE event->'payload'->>'messageId'=$1 AND event->>'type'='chat.message_created'",
          [id],
        );
        const event = Events.MessageCreated.parse(rows[0]!.event);
        const subscriber = qa.app
          .get<EventBus>(EVENT_BUS)
          .subscribersOf(event.type)
          .find((s) => s.consumer === 'ai.memory_on_message')!;
        expect(subscriber.accepts?.(event)).toBe(true);
        await qa.db.transaction((tx) => subscriber.handle(event, tx));
      };
      await handle(late.messageId);
      expect(observe).not.toHaveBeenCalled();
      const regular = await reply(current.messageId, 0, '我会记住普通批次里的故事');
      expect(await inspect(regular.messageId)).not.toHaveProperty('freeChatOnly');
      await handle(regular.messageId);
      expect(observe).toHaveBeenCalledOnce();
      // 旧计划的批次起点缺失时也不能直接当作单句普通回复。
      await qa.db.query(
        'UPDATE ai_runtime.reply_plans SET batch_first_seq=NULL WHERE conversation_id=$1 AND trigger_id=$2',
        [conversationId, end.messageId],
      );
      expect(await inspect(late.messageId)).toMatchObject({ freeChatOnly: true });
      expect(await inspect(regular.messageId)).not.toHaveProperty('freeChatOnly');
    } finally {
      request.mockRestore();
      observe.mockRestore();
    }
  }, 30000);

  it('全免费旧目标超过一页且末尾跨范围时保留原文，后续普通内容仍可整理', async () => {
    const { userId, first: characterId, pool } = await fixture('qa_free_pages');
    const chat = qa.app.get<ChatUserPort>(CHAT_USER_PORT);
    const reader = qa.app.get<ChatReadPort>(CHAT_READ_PORT);
    const memory = qa.app.get(MemoryService);
    const { conversationId } = (await reader.findDirectConversation(userId, characterId))!;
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
    await pool.choose(userId, true, characterId);
    for (let i = 0; i < 81; i++) await ask('跨页免费内容' + i);
    const last = await ask('跨页免费内容末句');
    const summaries = memory.chatSummaries!;
    const recent = await memory.recentContext(userId, characterId, 'normal');
    // 模拟其他范围已占用末尾的序号，普通范围读完时仍未到公共上界。
    await summaries.request(recent.parent, 'normal', last.seq + 1, [], 0, 'recent_summary');
    const state = await qa.db.query<{ id: string }>(
      "SELECT id FROM ai_runtime.chat_summary_states WHERE parent_id=$1 AND memory_mode='recent_summary'",
      [recent.parent.id],
    );
    const id = state.rows[0]!.id;
    generateText.mockClear();
    await summaries.run(id);
    expect(generateText).not.toHaveBeenCalled();
    const result = await qa.db.query<{ cancelled: boolean }>(
      'SELECT target_seq=covered_seq AND version=0 AS cancelled FROM ai_runtime.chat_summary_states WHERE id=$1',
      [id],
    );
    expect(result.rows[0]!.cancelled).toBe(true);
    expect((await memory.recentContext(userId, characterId, 'normal')).rawFromSeq).toBe(
      recent.rawFromSeq,
    );
    await pool.choose(userId, false, characterId);
    const paid = await ask('跨页以后的普通内容');
    await summaries.request(recent.parent, 'normal', paid.seq, [], 0, 'recent_summary');
    await summaries.run(id);
    expect(generateText).toHaveBeenCalledOnce();
    const prompt = JSON.stringify(generateText.mock.calls[0]![0].messages);
    expect(prompt).toContain('跨页以后的普通内容');
    expect(prompt).not.toContain('跨页免费内容');
  }, 30000);

  it('旧免费消息达到 5000 条扫描上限不写空版本，跨范围继续扫描，合并进来的普通消息单独整理', async () => {
    const { userId, first: characterId, pool } = await fixture('qa_free_scan');
    const reader = qa.app.get<ChatReadPort>(CHAT_READ_PORT);
    const { conversationId, participants } = (await reader.findDirectConversation(
      userId,
      characterId,
    ))!;
    const sender = participants.find((p) => p.kind === 'user')!.participantId;
    const memory = qa.app.get(MemoryService);
    const summaries = memory.chatSummaries!;
    await qa.app
      .get(CompanionSettingsService)
      .update(userId, characterId, { memoryMode: 'recent_summary' });
    await pool.choose(userId, true, characterId);
    // 一次写入真实加密的旧记录。第 5001、5003 个序号属于另一范围。
    const ids = Array.from({ length: 5003 }, () => randomUUID());
    const sealed = await qa.app.get<EnvelopeCrypto>(ENVELOPE_CRYPTO).sealMany(
      userId,
      ids.map((id) => ({
        aad: 'chat:message:' + id,
        plaintext: JSON.stringify({ type: 'text', text: '保留免费长对话' }),
      })),
    );
    const floor = await qa.db.transaction(async (tx) => {
      const { rows } = await tx.query<{ start: number }>(
        'UPDATE chat.conversations SET last_seq=last_seq+$2 WHERE id=$1 RETURNING (last_seq-$2)::int AS start',
        [conversationId, ids.length],
      );
      const start = rows[0]!.start;
      await tx.query(
        `INSERT INTO chat.messages(id,conversation_id,seq,sender_participant_id,sender_kind,client_msg_id,scope,content_type,content_ciphertext,created_at)
         SELECT mid,$1,$3::bigint+n,$2,'user',mid::text,CASE WHEN n IN (5001,5003) THEN 'adult' ELSE 'normal' END,'text',body,$6
         FROM unnest($4::uuid[],$5::bytea[]) WITH ORDINALITY t(mid,body,n)`,
        [conversationId, sender, start, ids, sealed, qa.clock.now()],
      );
      await tx.query(
        `INSERT INTO billing.free_chat_sources(user_id,conversation_id,first_seq,last_seq)
        SELECT $1,$2,seq,seq FROM chat.messages WHERE conversation_id=$2 AND seq>$3 AND scope='normal'`,
        [userId, conversationId, start],
      );
      return start;
    });
    const recent = await memory.recentContext(userId, characterId, 'normal');
    const request = (target: number) =>
      summaries.request(recent.parent, 'normal', target, [], floor, 'recent_summary');
    const state = async () =>
      (
        await qa.db.query<{
          id: string;
          covered: number;
          target: number;
          version: number;
          scan: number | null;
        }>(
          "SELECT id,covered_seq::int AS covered,target_seq::int AS target,version,free_scan_seq::int AS scan FROM ai_runtime.chat_summary_states WHERE parent_id=$1 AND memory_mode='recent_summary' AND scope='normal'",
          [recent.parent.id],
        )
      ).rows[0]!;
    generateText.mockClear();
    await request(floor + 4999);
    const { id } = await state();
    await summaries.run(id);
    expect(await state()).toMatchObject({ covered: floor, target: floor, version: 0 });
    for (const end of [5001, 5003]) {
      await request(floor + end);
      await summaries.run(id);
      expect(await state()).toMatchObject({
        covered: floor,
        target: floor + end,
        version: 0,
        scan: floor + 5000,
      });
      expect((await memory.recentContext(userId, characterId, 'normal')).rawFromSeq).toBe(
        recent.rawFromSeq,
      );
      await summaries.run(id);
      expect(await state()).toMatchObject({
        covered: floor,
        target: floor,
        version: 0,
        scan: null,
      });
    }
    expect(generateText).not.toHaveBeenCalled();
    await request(floor + 5001);
    await summaries.run(id);
    await pool.choose(userId, false, characterId);
    const { message } = await qa.app
      .get<ChatUserPort>(CHAT_USER_PORT)
      .sendMessage(userId, conversationId, {
        clientMsgId: randomUUID(),
        content: {
          type: 'text',
          text: '长对话末尾新付费内容，今天在公园散步时发现小路两侧的松树已经长出新芽。',
        },
      });
    await request(message.seq);
    generateText.mockImplementationOnce(async (input) => {
      const source = JSON.parse(input.messages[1]!.content) as { messages: { id: string }[] };
      return {
        ok: true,
        value: {
          text: JSON.stringify({
            items: [{ text: '松树发芽', sourceIds: source.messages.map((m) => m.id) }],
          }),
          modelKey: 'test/model',
          usage: { inputTokens: 40, cachedInputTokens: 0, outputTokens: 5, estimated: false },
          chargedMicros: 1,
          latencyMs: 1,
          usageRecordId: await fixtureMemoryUsage(qa.db, qa.clock, input),
        },
      };
    });
    await summaries.run(id);
    expect(await state()).toMatchObject({
      covered: message.seq,
      target: message.seq,
      version: 1,
      scan: null,
    });
    await summaries.run(id);
    expect(generateText).toHaveBeenCalledOnce();
    const prompt = JSON.stringify(generateText.mock.calls[0]![0].messages);
    expect(prompt).toContain('长对话末尾新付费内容');
    expect(prompt).not.toContain('保留免费长对话');
  }, 60000);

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
