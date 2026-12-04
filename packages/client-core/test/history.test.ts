import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { ProtocolVector, type Message } from '@weiban/contracts';
import { SyncEngine } from '../src/index.js';
const vector = ProtocolVector.parse(
  JSON.parse(
    readFileSync(
      new URL('../../contracts/test-vectors/recall-before-history.json', import.meta.url),
      'utf8',
    ),
  ),
);
const cid = vector.initialState.conversations[0]!.conversationId;
const op = vector.steps[2]!.operation;
if (op.type !== 'update' || op.update.type !== 'message.created')
  throw new Error('shared fixture changed');
const original: Message = op.update.data.message;
it('用户加载历史不会复活先到的撤回；历史越界失败保持状态', () => {
  const engine = new SyncEngine(vector.initialState);
  engine.apply(vector.steps[0]!.operation);
  engine.history(cid, 3, { items: [original], hasMore: false });
  expect(engine.state.messages[0]!.status).toBe('recalled');
  expect(engine.state.messages[0]!.content).toBeNull();
  const before = engine.state;
  expect(() => engine.history(cid, 1, { items: [original], hasMore: false })).toThrow(
    '历史消息越界',
  );
  expect(engine.state).toEqual(before);
});
it('历史扫描的隐藏负记录删除旧缓存正文与引用，不等待更新日志补齐', () => {
  const engine = new SyncEngine(vector.initialState);
  engine.history(cid, 3, { items: [original], hasMore: false });
  engine.history(cid, 3, {
    items: [],
    hasMore: false,
    coverage: {
      fromSeq: 1,
      throughSeq: 1,
      excludedRanges: [{ fromSeq: 1, throughSeq: 1, reason: 'hidden' }],
    },
  });
  expect(engine.state.messages).toEqual([]);
  expect(engine.state.excluded).toHaveLength(1);
});
it('整页合并保留逐条更新的顺序、撤回引用和已确认选择', () => {
  const update = vector.steps[3]!.operation;
  if (update.type !== 'update' || update.update.type !== 'message.created')
    throw new Error('shared fixture changed');
  const quoted = update.update.data.message;
  const chosen = { ...quoted, actionChoice: { actionId: 'first', chosenAt: quoted.createdAt } };
  const recalled = { ...original, status: 'recalled' as const, content: null };
  const sameSeq = { ...chosen, messageId: cid };
  const page = [recalled, chosen, sameSeq, quoted, original];

  const sequential = new SyncEngine(vector.initialState);
  for (const item of page) sequential.history(cid, 3, { items: [item], hasMore: false });

  const batch = new SyncEngine(vector.initialState);
  batch.history(cid, 3, { items: page, hasMore: false });
  expect(batch.state).toEqual(sequential.state);
  expect(batch.state.messages.map((item) => item.messageId)).toEqual([
    original.messageId,
    sameSeq.messageId,
    quoted.messageId,
  ]);
  expect(batch.state.messages[0]!.status).toBe('recalled');
  expect(batch.state.messages[2]!.quote?.preview).toBeNull();
  expect(batch.state.messages[2]!.actionChoice).toEqual(chosen.actionChoice);

  const rollback = new SyncEngine(vector.initialState);
  expect(() =>
    rollback.history(cid, 4, {
      items: page,
      hasMore: false,
      coverage: { fromSeq: 1, throughSeq: 3, excludedRanges: [] },
    }),
  ).toThrow('扫描范围包含未解释的缺消息');
  expect(rollback.state).toEqual(new SyncEngine(vector.initialState).state);
});
it('清空HTTP确认不改更新游标，重启后的迟到历史仍不能复活正文', () => {
  const engine = new SyncEngine(vector.initialState);
  engine.history(cid, 3, { items: [original], hasMore: false });
  engine.clearHistory(cid, 1);
  expect(engine.state.lastUpdateSeq).toBe(0);
  expect(engine.state.messages).toEqual([]);
  const restarted = new SyncEngine(JSON.parse(JSON.stringify(engine.state)));
  restarted.history(cid, 3, { items: [original], hasMore: false });
  expect(restarted.state.messages).toEqual([]);
  expect(restarted.state.conversations[0]!.state.clearedThroughSeq).toBe(1);
  const before = restarted.state;
  expect(() => restarted.clearHistory(cid, -1)).toThrow();
  expect(restarted.state).toEqual(before);
});
it('清空HTTP确认不会被之前启动的快照或旧会话更新覆盖', () => {
  const engine = new SyncEngine(vector.initialState);
  engine.apply({ type: 'cursor.expired' });
  engine.apply({ type: 'rebuild.state', latestUpdateSeq: 0 });
  engine.clearHistory(cid, 1);
  engine.apply({
    type: 'snapshot',
    startSeq: 0,
    snapshot: {
      conversations: vector.initialState.conversations,
      messages: [original],
      contacts: [],
      settings: {},
      coverages: [],
    },
  });
  expect(engine.state.messages).toEqual([]);
  const first = vector.steps[0]!.operation;
  if (first.type !== 'update') throw new Error('shared fixture changed');
  engine.apply({
    type: 'update',
    update: {
      ...first.update,
      type: 'conversation.updated',
      data: { conversation: vector.initialState.conversations[0] },
    },
  });
  expect(engine.state.conversations[0]!.state.clearedThroughSeq).toBe(1);
  expect(engine.state.conversations[0]!.lastMessage).toBeNull();
  expect(engine.state.messages).toEqual([]);
});
