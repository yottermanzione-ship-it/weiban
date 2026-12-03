import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import {
  OFFICIAL_REF_ID,
  ProtocolVector,
  type ClientPendingSend,
  type Conversation,
} from '@weiban/contracts';
import { removeRetiredOfficialChats } from '../src/sync-state.js';

test('离线状态按身份清理客服，保留同名聊天、待发送消息和连续同步序号', () => {
  const vector = ProtocolVector.parse(
    JSON.parse(
      readFileSync(
        new URL('../../contracts/test-vectors/expired-snapshot-live.json', import.meta.url),
        'utf8',
      ),
    ),
  );
  const state = vector.initialState!;
  const kept = state.conversations[0]!;
  kept.title = '小V同学';
  const at = kept.createdAt;
  const id = '11111111-1111-4111-8111-111111111111';
  const retired: Conversation = {
    ...kept,
    conversationId: id,
    participants: kept.participants.map((p) =>
      p.kind === 'character' ? { ...p, kind: 'official', refId: OFFICIAL_REF_ID } : p,
    ),
  };
  state.conversations.push(retired);
  const queued: ClientPendingSend = {
    conversationId: id,
    body: {
      clientMsgId: '11111111-1111-4111-8111-222222222222',
      content: { type: 'text', text: '待发送' },
    },
    state: 'pending',
    failures: 0,
    retryAt: 0,
  };
  const other = {
    ...queued,
    conversationId: kept.conversationId,
    body: { ...queued.body, clientMsgId: '11111111-1111-4111-8111-333333333333' },
  };
  state.outbox = [queued, other];
  const last = state.messages[0]!;
  const removedMessage = {
    ...last,
    conversationId: id,
    messageId: '11111111-1111-4111-8111-444444444444',
  };
  state.messages.push(removedMessage);
  state.recalled = [{ messageId: removedMessage.messageId, recalledAt: at }];
  state.scannedThrough[id] = 3;
  state.pendingUpdates = [
    { type: 'conversation.created', data: { conversation: retired }, occurredAt: at, updateSeq: 6 },
    { type: 'message.created', data: { message: removedMessage }, occurredAt: at, updateSeq: 7 },
    { type: 'conversation.updated', data: { conversation: kept }, occurredAt: at, updateSeq: 8 },
  ];
  const seq = state.lastUpdateSeq;
  expect([...removeRetiredOfficialChats(state)]).toEqual([id]);
  expect(state.conversations).toEqual([kept]);
  expect(state.messages).toEqual([last]);
  expect(state.recalled).toEqual([]);
  expect(state.outbox).toEqual([other]);
  expect(state.scannedThrough[id]).toBeUndefined();
  expect(state.pendingUpdates.map((x) => [x.updateSeq, x.type])).toEqual([
    [6, 'conversation.removed'],
    [7, 'conversation.removed'],
    [8, 'conversation.updated'],
  ]);
  expect(state.lastUpdateSeq).toBe(seq);
  expect(removeRetiredOfficialChats(state).size).toBe(0);
});
