import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { ChatAdminPort, ChatReadPort } from '@weiban/contracts';
import { AppModule } from '../src/app.module.js';
import { DATABASE, newId, TestClock, type Database } from '../src/platform/index.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import { CHAT_ADMIN_PORT, CHAT_READ_PORT, CHAT_USER_PORT } from '../src/modules/chat/index.js';
import type { ChatUserService } from '../src/modules/chat/testing.js';
import { UpdateLogService } from '../src/modules/realtime/testing.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';
import { describeDb, resetTestDatabase } from './support/db.js';

const text = (value: string) => ({
  clientMsgId: newId(),
  content: { type: 'text' as const, text: value },
});

describeDb('聊天合批的事务和同步', () => {
  let app: INestApplication;
  let db: Database;
  let sender: ChatUserService;
  let updates: UpdateLogService;
  let owner: string;
  const create = async () => {
    const admin = app.get<ChatAdminPort>(CHAT_ADMIN_PORT);
    const conversation = await db.transaction((tx) =>
      admin.ensureDirectConversation(tx, {
        userId: owner,
        characterId: newId(),
        restoreHistory: true,
      }),
    );
    return conversation.conversationId;
  };
  const outbox = async (id: string) =>
    (
      await db.query(
        "SELECT event FROM platform.outbox WHERE event_type='chat.message_created' AND event->'payload'->>'conversationId'=$1",
        [id],
      )
    ).rowCount;

  beforeAll(async () => {
    await resetTestDatabase();
    const module = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config: testConfig(),
          clock: new TestClock('2026-12-16T12:00:00Z'),
          logger: captureLogger().logger,
          kekRing: testKekRing().ring,
          background: false,
        }),
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
    db = app.get(DATABASE);
    sender = app.get(CHAT_USER_PORT);
    updates = app.get(UpdateLogService);
    const commands = app.get(IdentityCommands);
    owner = await commands.createAdmin('chat_batch_user', 'correct horse battery');
    await commands.setRole('chat_batch_user', 'user');
  });
  afterAll(async () => {
    await app?.close();
  });

  it.each([1, 5, 20])('%i 条消息只读取一轮发送上下文，保留每条中间同步和 ACK', async (size) => {
    const id = await create();
    const before = await updates.getState(owner);
    const items = Array.from({ length: size }, (_, i) => text('气泡 ' + (i + 1)));
    const query = vi.spyOn(pg.Client.prototype, 'query');
    const statements: string[] = [];
    const result = await sender.persistMessages(owner, id, items).finally(() => {
      const client = query.mock.contexts[query.mock.calls.findIndex(([q]) => q === 'BEGIN')];
      query.mock.calls.forEach(([q], i) => {
        if (query.mock.contexts[i] !== client) return;
        const sql = typeof q === 'string' ? q : (q as { text: string }).text;
        statements.push(sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ').trim());
      });
      query.mockRestore();
    });
    expect(statements[0]).toBe('begin');
    expect(statements.at(-1)).toBe('commit');
    expect(result.items.map((a) => a.clientMsgId)).toEqual(items.map((i) => i.clientMsgId));
    const sync = await updates.getUpdates(owner, { since: before.latestUpdateSeq, limit: 500 });
    expect(sync.items).toHaveLength(size * 2);
    for (const [i, ack] of result.items.entries()) {
      expect(ack.message.seq).toBe(i + 1);
      expect(sync.items[2 * i]).toMatchObject({
        type: 'message.created',
        updateSeq: before.latestUpdateSeq + 2 * i + 1,
        data: { message: ack.message },
      });
      expect(sync.items[2 * i + 1]).toMatchObject({
        type: 'conversation.updated',
        updateSeq: before.latestUpdateSeq + 2 * i + 2,
        data: {
          conversation: {
            conversationId: id,
            lastSeq: i + 1,
            unreadCount: 0,
            lastMessage: {
              messageId: ack.message.messageId,
              seq: i + 1,
              text: items[i]!.content.text,
            },
          },
        },
      });
    }
    expect(await outbox(id)).toBe(size);
    expect(statements.filter((s) => s.includes(' from chat.participants '))).toHaveLength(1);
    expect(
      statements.filter(
        (s) => s.includes(' from chat.hidden_messages ') && s.includes('inner join'),
      ),
    ).toHaveLength(1);
    expect(statements.filter((s) => s.includes(' from identity.users '))).toHaveLength(1);
    expect(
      statements.filter((s) => s.includes(' from chat.messages ') && s.includes('client_msg_id')),
    ).toHaveLength(1);
    expect(
      statements.filter((s) => s.includes('pg_advisory_xact_lock') && s.includes('realtime:')),
    ).toHaveLength(1);
  });

  it('拍一拍用大写 UUID 查找本会话成员，保留原始 ID，不能跨会话', async () => {
    const id = await create();
    const { rows } = await db.query<{ id: string }>(
      "SELECT id FROM chat.participants WHERE conversation_id=$1 AND kind='character'",
      [id],
    );
    const content = { type: 'nudge' as const, targetParticipantId: rows[0]!.id.toUpperCase() };
    const item = { clientMsgId: newId(), content };
    const ack = await sender.sendMessage(owner, id, item);
    expect(ack.message.content).toEqual({ ...content, targetKind: 'character' });
    expect(await sender.sendMessage(owner, id, item)).toEqual(ack);
    await expect(sender.sendMessage(owner, await create(), item)).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('旧键重放、新旧混合、批内重复、隐藏和中途失败不产生额外消息、同步或发件箱事件', async () => {
    const id = await create();
    const reader = app.get<ChatReadPort>(CHAT_READ_PORT);
    const a = text('原文');
    const b = text('第二条');
    const c = text('第三条');
    const first = await sender.persistMessages(owner, id, [a]);
    const state = await updates.getState(owner);
    expect(await sender.persistMessages(owner, id, [a])).toEqual(first);
    expect(await updates.getState(owner)).toEqual(state);
    await sender.hide(owner, id, first.items[0]!.message.messageId);
    const start = await updates.getState(owner);
    const mixed = await sender.persistMessages(owner, id, [
      a,
      b,
      { ...c, clientMsgId: b.clientMsgId },
      c,
    ]);
    expect(mixed.items.map((a) => a.message.seq)).toEqual([1, 2, 2, 3]);
    expect(mixed.items[0]!.message.content).toBeNull();
    expect(mixed.items[2]).toEqual(mixed.items[1]);
    expect((await updates.getState(owner)).latestUpdateSeq).toBe(start.latestUpdateSeq + 4);
    const before = await updates.getState(owner);
    const snapshot = await reader.getConversation(id);
    const d = text('回滚测试');
    await expect(
      sender.persistMessages(owner, id, [d, { ...text('引用不存在'), quoteMessageId: newId() }]),
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect(await reader.getConversation(id)).toEqual(snapshot);
    expect(await updates.getState(owner)).toEqual(before);
    expect(await outbox(id)).toBe(3);
    expect((await sender.persistMessages(owner, id, [d])).items[0]!.message.seq).toBe(4);
  });
});
