/** 与安卓JUnit读取同一份JSON文件；期望不由被测引擎生成。 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { emptyClientSyncState, ProtocolVector, type ClientSyncEffect } from '@weiban/contracts';
import { SyncEngine } from '../src/sync-engine.js';
const directory = fileURLToPath(new URL('../../contracts/test-vectors/', import.meta.url));
const files = readdirSync(directory)
  .filter((file) => file.endsWith('.json'))
  .sort();
if (files.length === 0) throw new Error('协议向量缺失');
for (const file of files) {
  const vector = ProtocolVector.parse(JSON.parse(readFileSync(`${directory}/${file}`, 'utf8')));
  test(`协议向量 ${vector.id}：${vector.description}`, () => {
    let engine = new SyncEngine(vector.initialState);
    const effects: ClientSyncEffect[] = [];
    for (const step of vector.steps) {
      const before = engine.state;
      if (step.expectError) {
        expect(() => engine.apply(step.operation)).toThrow();
        expect(engine.state).toEqual(before);
      } else if (step.operation.type === 'restart') {
        engine = new SyncEngine(JSON.parse(JSON.stringify(engine.state)));
      } else engine.apply(step.operation);
      if (step.expectState) expect(engine.state).toEqual(step.expectState);
      effects.push(...engine.drainEffects());
    }
    expect(engine.state).toEqual(vector.expected.state);
    expect(effects).toEqual(vector.expected.effects);
  });
}

test('较大批次分成有界 HTTP 请求，告诉服务器下一片的首个原消息编号', () => {
  const engine = new SyncEngine({ ...emptyClientSyncState(), initialized: true });
  const id = crypto.randomUUID(),
    ids = Array.from({ length: 101 }, () => crypto.randomUUID());
  engine.apply({ type: 'reconnect', latestUpdateSeq: 0, now: 0 });
  ids.forEach((clientMsgId, i) =>
    engine.apply({
      type: 'enqueue',
      conversationId: id,
      now: 0,
      body: { clientMsgId, quietBatch: true, content: { type: 'text', text: '消息' + i } },
    }),
  );
  expect(engine.drainEffects()).toEqual([]);
  engine.apply({ type: 'tick', now: 5000 });
  const [batch] = engine.drainEffects();
  expect(batch).toMatchObject({ type: 'send-batch', more: true, nextKey: ids[100] });
  if (batch?.type !== 'send-batch') throw Error('expected a physical message batch');
  expect(batch.items.map((item) => item.clientMsgId)).toEqual(ids.slice(0, 100));
});

test.each(['failure', 'offline', 'restart'])(
  '网页发件箱 %s 后等待用户决定，读同步可继续',
  (path) => {
    let engine = new SyncEngine({ ...emptyClientSyncState(), initialized: true }, false);
    const conversationId = crypto.randomUUID();
    const clientMsgId = crypto.randomUUID();
    engine.apply({ type: 'reconnect', latestUpdateSeq: 0, now: 0 });
    engine.apply({
      type: 'enqueue',
      conversationId,
      now: 0,
      body: { clientMsgId, content: { type: 'text', text: '合成消息' } },
    });
    expect(engine.drainEffects()).toMatchObject([{ type: 'send' }]);
    if (path === 'restart') engine = new SyncEngine(engine.state, false);
    else if (path === 'offline') engine.apply({ type: 'offline' });
    else
      engine.apply({ type: 'send.failed', conversationId, clientMsgId, httpStatus: null, now: 1 });
    engine.apply({ type: 'reconnect', latestUpdateSeq: 1, now: 60_000 });
    expect(engine.drainEffects()).toMatchObject([{ type: 'updates' }]);
    engine.apply({
      type: 'updates.page',
      page: { items: [], hasMore: false, latestUpdateSeq: 0 },
      now: 60_000,
    });
    expect(engine.state.outbox[0]?.state).toBe('failed');
    engine.apply({ type: 'tick', now: 120_000 });
    expect(engine.drainEffects()).toEqual([]);
    engine.apply({ type: 'retry', conversationId, clientMsgId, now: 120_000 });
    expect(engine.drainEffects()).toMatchObject([{ type: 'send', body: { clientMsgId } }]);
  },
);
