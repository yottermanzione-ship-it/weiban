/**
 * 验收：发件箱——业务写入和事件写入在同一事务中，事务回滚则事件不发出；
 *       收件箱——同一事件重复投递只处理一次。
 */
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/clock.js';
import { Database } from '../src/platform/db/database.js';
import { newId } from '../src/platform/db/ids.js';
import { backoffMs, EventDispatcher, MAX_ATTEMPTS } from '../src/platform/events/dispatcher.js';
import { EventBus } from '../src/platform/events/event-bus.js';
import { EventInbox } from '../src/platform/events/inbox.js';
import { Outbox } from '../src/platform/events/outbox.js';
import { describeDb, requireTestDatabaseUrl, resetTestDatabase } from './support/db.js';
import { captureLogger } from './support/fixtures.js';

describeDb('事件发件箱与幂等收件箱（真实 PostgreSQL）', () => {
  let database: Database;
  const clock = new TestClock('2026-10-05T08:00:00.000Z');

  beforeAll(async () => {
    await resetTestDatabase();
    database = new Database({ url: requireTestDatabaseUrl() });
    // 模拟「业务模块自己的表」：测试专用 schema，与 platform 隔离
    await database.query('CREATE SCHEMA IF NOT EXISTS kernel_test');
    await database.query(
      'CREATE TABLE IF NOT EXISTS kernel_test.things (id uuid PRIMARY KEY, note text NOT NULL)',
    );
    await database.query(
      'CREATE TABLE IF NOT EXISTS kernel_test.effects (event_id uuid NOT NULL, consumer text NOT NULL)',
    );
  });

  beforeEach(async () => {
    await database.query('TRUNCATE platform.outbox, platform.event_inbox');
    await database.query('TRUNCATE kernel_test.things, kernel_test.effects');
    clock.set('2026-10-05T08:00:00.000Z');
  });

  afterAll(async () => {
    await database?.close();
  });

  function setup() {
    const bus = new EventBus();
    const inbox = new EventInbox(database, clock);
    const outbox = new Outbox(clock);
    const { logger } = captureLogger();
    const dispatcher = new EventDispatcher(database, bus, inbox, clock, logger, 1000);
    return { bus, inbox, outbox, dispatcher };
  }

  const payload = () => ({ userId: newId() });

  async function count(sql: string): Promise<number> {
    const { rows } = await database.query<{ n: string }>(sql);
    return Number(rows[0]?.n ?? 0);
  }

  it('事务提交：业务数据和事件一起落库，occurredAt 来自平台时钟', async () => {
    const { outbox } = setup();
    const event = await database.transaction(async (tx) => {
      await tx.query('INSERT INTO kernel_test.things (id, note) VALUES ($1, $2)', [newId(), 'a']);
      return outbox.publish(tx, 'identity.user_registered', 'identity', payload());
    });
    expect(event.occurredAt).toBe('2026-10-05T08:00:00.000Z');
    expect(await count('SELECT count(*) AS n FROM kernel_test.things')).toBe(1);
    expect(await count('SELECT count(*) AS n FROM platform.outbox')).toBe(1);
  });

  it('事务回滚：业务数据和事件都不存在，订阅者永远收不到', async () => {
    const { bus, outbox, dispatcher } = setup();
    let received = 0;
    bus.subscribe({
      consumer: 'test.on_user_registered',
      eventType: 'identity.user_registered',
      handle: async () => {
        received += 1;
      },
    });
    await expect(
      database.transaction(async (tx) => {
        await tx.query('INSERT INTO kernel_test.things (id, note) VALUES ($1, $2)', [newId(), 'a']);
        await outbox.publish(tx, 'identity.user_registered', 'identity', payload());
        throw new Error('业务后续步骤失败');
      }),
    ).rejects.toThrow('业务后续步骤失败');
    expect(await count('SELECT count(*) AS n FROM kernel_test.things')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM platform.outbox')).toBe(0);
    expect((await dispatcher.dispatchOnce()).claimed).toBe(0);
    expect(received).toBe(0);
  });

  it('不符合契约的事件写不进去（随事务回滚）', async () => {
    const { outbox } = setup();
    await expect(
      database.transaction((tx) =>
        outbox.publish(tx, 'identity.user_registered', 'identity', {
          userId: 'not-a-uuid',
        }),
      ),
    ).rejects.toThrow();
    expect(await count('SELECT count(*) AS n FROM platform.outbox')).toBe(0);
  });

  it('提交后的回调只在提交成功时执行', async () => {
    let called = 0;
    await database.transaction(async (tx) => {
      tx.afterCommit(() => {
        called += 1;
      });
    });
    await database
      .transaction(async (tx) => {
        tx.afterCommit(() => {
          called += 100;
        });
        throw new Error('回滚');
      })
      .catch(() => undefined);
    expect(called).toBe(1);
  });

  it('分发：每个订阅者收到一次，事件标记为已投递，再次分发不重复', async () => {
    const { bus, outbox, dispatcher } = setup();
    const seen: string[] = [];
    for (const consumer of ['test.on_a', 'test.on_b']) {
      bus.subscribe({
        consumer,
        eventType: 'identity.user_registered',
        handle: async (event, tx) => {
          seen.push(`${consumer}:${event.payload.userId}`);
          await tx.query('INSERT INTO kernel_test.effects (event_id, consumer) VALUES ($1, $2)', [
            event.eventId,
            consumer,
          ]);
        },
      });
    }
    const event = await database.transaction((tx) =>
      outbox.publish(tx, 'identity.user_registered', 'identity', payload()),
    );
    expect(await dispatcher.dispatchOnce()).toMatchObject({ claimed: 1, dispatched: 1 });
    expect(seen).toHaveLength(2);
    expect((await dispatcher.dispatchOnce()).claimed).toBe(0);
    expect(await count('SELECT count(*) AS n FROM kernel_test.effects')).toBe(2);
    expect(
      await count(
        `SELECT count(*) AS n FROM platform.outbox WHERE id = '${event.eventId}' AND dispatched_at IS NOT NULL`,
      ),
    ).toBe(1);
  });

  it('收件箱：同一事件重复投递，只处理一次', async () => {
    const { bus, inbox, outbox, dispatcher } = setup();
    let handled = 0;
    bus.subscribe({
      consumer: 'test.on_registered_once',
      eventType: 'identity.user_registered',
      handle: async (event, tx) => {
        handled += 1;
        await tx.query('INSERT INTO kernel_test.effects (event_id, consumer) VALUES ($1, $2)', [
          event.eventId,
          'once',
        ]);
      },
    });
    const event = await database.transaction((tx) =>
      outbox.publish(tx, 'identity.user_registered', 'identity', payload()),
    );
    await dispatcher.dispatchOnce();
    // 模拟「至少一次」造成的重投：把事件改回未投递，再分发两次
    await database.query(
      'UPDATE platform.outbox SET dispatched_at = NULL, locked_until = NULL WHERE id = $1',
      [event.eventId],
    );
    await dispatcher.dispatchOnce();
    await database.query(
      'UPDATE platform.outbox SET dispatched_at = NULL, locked_until = NULL WHERE id = $1',
      [event.eventId],
    );
    await dispatcher.dispatchOnce();
    expect(handled).toBe(1);
    expect(await count('SELECT count(*) AS n FROM kernel_test.effects')).toBe(1);

    // 直接调用 processOnce 也一样
    expect(await inbox.processOnce('test.on_registered_once', event.eventId, async () => {})).toBe(
      'duplicate',
    );
  });

  it('订阅者失败：它的写入回滚、不记已处理；按平台时钟退避后重试，成功的订阅者不重复', async () => {
    const { bus, outbox, dispatcher, inbox } = setup();
    const targetUser = newId();
    bus.subscribe({
      consumer: 'test.on_other_user',
      eventType: 'identity.user_registered',
      accepts: (event) => event.payload.userId !== targetUser,
      handle: async () => {
        throw new Error('不匹配的订阅应在事务前跳过');
      },
    });
    let okCalls = 0;
    let flakyCalls = 0;
    bus.subscribe({
      consumer: 'test.on_ok',
      eventType: 'identity.user_registered',
      accepts: (event) => event.payload.userId === targetUser,
      handle: async () => {
        okCalls += 1;
      },
    });
    bus.subscribe({
      consumer: 'test.on_flaky',
      eventType: 'identity.user_registered',
      handle: async (event, tx) => {
        flakyCalls += 1;
        await tx.query('INSERT INTO kernel_test.effects (event_id, consumer) VALUES ($1, $2)', [
          event.eventId,
          'flaky',
        ]);
        if (flakyCalls === 1) throw new Error('临时故障 sk-weiban-canary-shouldnotleak123');
      },
    });
    const event = await database.transaction((tx) =>
      outbox.publish(tx, 'identity.user_registered', 'identity', { userId: targetUser }),
    );

    expect(await dispatcher.dispatchOnce()).toMatchObject({ failed: 1 });
    expect(await inbox.hasProcessed('test.on_flaky', event.eventId)).toBe(false);
    expect(await count('SELECT count(*) AS n FROM kernel_test.effects')).toBe(0);
    const { rows } = await database.query<{ last_error: string }>(
      'SELECT last_error FROM platform.outbox WHERE id = $1',
      [event.eventId],
    );
    expect(rows[0]?.last_error).not.toContain('sk-weiban-canary');

    // 退避时间未到：不会领取
    expect((await dispatcher.dispatchOnce()).claimed).toBe(0);
    clock.advance(backoffMs(1));
    expect(await dispatcher.dispatchOnce()).toMatchObject({ dispatched: 1 });
    expect(await inbox.hasProcessed('test.on_other_user', event.eventId)).toBe(false);
    expect(okCalls).toBe(1);
    expect(flakyCalls).toBe(2);
    expect(await count('SELECT count(*) AS n FROM kernel_test.effects')).toBe(1);
  });

  it('一直失败：超过最大次数后放弃（dead），不再领取', async () => {
    const { bus, outbox, dispatcher } = setup();
    bus.subscribe({
      consumer: 'test.on_always_fail',
      eventType: 'identity.user_registered',
      handle: async () => {
        throw new Error('永久故障');
      },
    });
    const event = await database.transaction((tx) =>
      outbox.publish(tx, 'identity.user_registered', 'identity', payload()),
    );
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const summary = await dispatcher.dispatchOnce();
      expect(summary.claimed).toBe(1);
      clock.advance(backoffMs(attempt));
    }
    expect((await dispatcher.dispatchOnce()).claimed).toBe(0);
    expect(
      await count(
        `SELECT count(*) AS n FROM platform.outbox WHERE id = '${event.eventId}' AND dead_at IS NOT NULL`,
      ),
    ).toBe(1);
  });

  it('慢失败仍逐次退避，十次后脱敏留痕，人工复投不重复成功订阅', async () => {
    const { bus, outbox, dispatcher } = setup();
    let done = 0;
    let calls = 0;
    bus.subscribe({
      consumer: 'test.done',
      eventType: 'identity.user_registered',
      handle: async () => {
        done++;
      },
    });
    bus.subscribe({
      consumer: 'test.slow',
      eventType: 'identity.user_registered',
      handle: async () => {
        if (++calls <= MAX_ATTEMPTS) {
          clock.advance(61_000);
          throw new Error('慢失败 sk-weiban-canary-shouldnotleak123');
        }
      },
    });
    await database.transaction((tx) =>
      outbox.publish(tx, 'identity.user_registered', 'identity', payload()),
    );
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const summary = await dispatcher.dispatchOnce();
      expect(summary.claimed).toBe(1);
      expect(i === MAX_ATTEMPTS ? summary.dead : summary.failed).toBe(1);
      clock.advance(backoffMs(i) - 1);
      expect((await dispatcher.dispatchOnce()).claimed).toBe(0);
      clock.advance(1);
    }
    expect((await dispatcher.dispatchOnce()).claimed).toBe(0);
    const { rows } = await database.query(
      'SELECT attempts,dead_at,locked_until,last_error FROM platform.outbox',
    );
    expect(rows[0]).toEqual({
      attempts: MAX_ATTEMPTS,
      dead_at: expect.any(Date),
      locked_until: null,
      last_error: 'test.slow: 慢失败 [REDACTED]',
    });
    await database.query('UPDATE platform.outbox SET dead_at=NULL');
    expect((await dispatcher.dispatchOnce()).dispatched).toBe(1);
    expect(calls).toBe(MAX_ATTEMPTS + 1);
    expect(done).toBe(1);
  });

  it.each([true, false])('最后一次刚好到期只核对回执，不重复执行，成功=%s', async (success) => {
    const { bus, outbox, dispatcher, inbox } = setup();
    const event = await database.transaction((tx) =>
      outbox.publish(tx, 'identity.user_registered', 'identity', payload()),
    );
    await database.query('UPDATE platform.outbox SET attempts=$1', [MAX_ATTEMPTS - 1]);
    let calls = 0;
    bus.subscribe({
      consumer: 'test.boundary',
      eventType: 'identity.user_registered',
      handle: async () => {
        calls++;
        clock.advance(60_000);
        if (!success) throw new Error('到期失败');
      },
    });
    expect(await dispatcher.dispatchOnce()).toEqual({
      claimed: 1,
      dispatched: 0,
      failed: 0,
      dead: 0,
    });
    const next = await dispatcher.dispatchOnce();
    expect(success ? next.dispatched : next.dead).toBe(1);
    expect(await inbox.hasProcessed('test.boundary', event.eventId)).toBe(success);
    expect((await dispatcher.dispatchOnce()).claimed).toBe(0);
    expect(calls).toBe(1);
  });

  it('租约：被领取但进程崩溃的事件，租约过期后可被重新领取', async () => {
    const { outbox, dispatcher } = setup();
    await database.transaction((tx) =>
      outbox.publish(tx, 'identity.user_registered', 'identity', payload()),
    );
    // 模拟另一个进程领取后崩溃：只加了租约，没有处理完
    await database.query(`UPDATE platform.outbox SET locked_until = $1, attempts = 1`, [
      new Date(clock.nowMs() + 60_000),
    ]);
    expect((await dispatcher.dispatchOnce()).claimed).toBe(0);
    clock.advance(60_001);
    expect((await dispatcher.dispatchOnce()).claimed).toBe(1);
  });

  it.each([59_999, 60_000, 60_001])(
    '首次失败耗时 %i ms，无人接手时记录错误并完整退避',
    async (delay) => {
      const { outbox, bus, dispatcher } = setup();
      await database.transaction((tx) =>
        outbox.publish(tx, 'identity.user_registered', 'identity', payload()),
      );
      let calls = 0;
      bus.subscribe({
        consumer: 'test.edge',
        eventType: 'identity.user_registered',
        handle: async () => {
          if (++calls === 1) {
            clock.advance(delay);
            throw new Error('模拟迟到');
          }
        },
      });
      expect(await dispatcher.dispatchOnce()).toEqual({
        claimed: 1,
        dispatched: 0,
        failed: 1,
        dead: 0,
      });
      const { rows } = await database.query(
        'SELECT attempts,last_error,next_attempt_at,locked_until,dead_at,dispatched_at FROM platform.outbox',
      );
      expect(rows[0]).toEqual({
        attempts: 1,
        last_error: 'test.edge: 模拟迟到',
        next_attempt_at: new Date(clock.nowMs() + 1000),
        locked_until: null,
        dead_at: null,
        dispatched_at: null,
      });
      expect((await dispatcher.dispatchOnce()).claimed).toBe(0);
      clock.advance(999);
      expect((await dispatcher.dispatchOnce()).claimed).toBe(0);
      clock.advance(1);
      expect((await dispatcher.dispatchOnce()).dispatched).toBe(1);
      expect(calls).toBe(2);
    },
  );

  it.each(['完成', '放弃'])('租约到期时不直接回写%s，接手者核对回执', async (outcome) => {
    const { outbox, bus, dispatcher } = setup();
    const event = await database.transaction((tx) =>
      outbox.publish(tx, 'identity.user_registered', 'identity', payload()),
    );
    if (outcome === '放弃')
      await database.query('UPDATE platform.outbox SET attempts=$1 WHERE id=$2', [
        MAX_ATTEMPTS - 1,
        event.eventId,
      ]);
    bus.subscribe({
      consumer: 'test.expired',
      eventType: 'identity.user_registered',
      handle: async () => {
        clock.advance(60_000);
        if (outcome !== '完成') throw new Error('模拟迟到');
      },
    });
    expect(await dispatcher.dispatchOnce()).toEqual({
      claimed: 1,
      dispatched: 0,
      failed: 0,
      dead: 0,
    });
    const row = await database.query(
      'SELECT dispatched_at,dead_at,locked_until,last_error FROM platform.outbox WHERE id=$1',
      [event.eventId],
    );
    expect(row.rows[0]).toEqual({
      dispatched_at: null,
      dead_at: null,
      locked_until: clock.now(),
      last_error: null,
    });
    const next = await dispatcher.dispatchOnce();
    expect(outcome === '完成' ? next.dispatched : next.dead).toBe(1);
    expect((await dispatcher.dispatchOnce()).claimed).toBe(0);
  });

  it.each([60_000, 61_000])(
    'S14 租约回写保护：%i ms 时已被接手，旧 worker 不得覆盖新状态',
    async (delay) => {
      const { outbox } = setup();
      const event = await database.transaction((tx) =>
        outbox.publish(tx, 'identity.user_registered', 'identity', payload()),
      );
      let releaseA!: () => void;
      let startedA!: () => void;
      const readyA = new Promise<void>((resolve) => (startedA = resolve));
      const busA = new EventBus();
      busA.subscribe({
        consumer: 'test.s14_slow_a',
        eventType: 'identity.user_registered',
        handle: async () => {
          startedA();
          await new Promise<void>((resolve) => {
            releaseA = resolve;
          });
          throw new Error('slow worker A failed after lease expiry');
        },
      });
      const busB = new EventBus();
      busB.subscribe({
        consumer: 'test.s14_fast_b',
        eventType: 'identity.user_registered',
        handle: async () => undefined,
      });
      const inbox = new EventInbox(database, clock);
      const logA = captureLogger();
      const dispatcherA = new EventDispatcher(database, busA, inbox, clock, logA.logger, 1000);
      const dispatcherB = new EventDispatcher(
        database,
        busB,
        inbox,
        clock,
        captureLogger().logger,
        1000,
      );

      const pA = dispatcherA.dispatchOnce();
      await readyA;

      // 租约到点或超过期限后，Worker B 重新领取并成功完成
      clock.advance(delay);
      expect(await dispatcherB.dispatchOnce()).toEqual({
        claimed: 1,
        dispatched: 1,
        failed: 0,
        dead: 0,
      });

      // 迟到的 Worker A 失败回写不得覆盖 Worker B 已写好的 dispatched_at / last_error
      releaseA();
      expect(await pA).toEqual({ claimed: 1, dispatched: 0, failed: 0, dead: 0 });
      const { rows } = await database.query<{
        dispatched_at: Date | null;
        last_error: string | null;
        locked_until: Date | null;
      }>('SELECT dispatched_at, last_error, locked_until FROM platform.outbox WHERE id = $1', [
        event.eventId,
      ]);
      expect(rows[0]?.dispatched_at).not.toBeNull();
      expect(rows[0]?.last_error).toBeNull();
      expect(rows[0]?.locked_until).toBeNull();
    },
  );

  it('订阅者名必须唯一且符合格式', () => {
    const bus = new EventBus();
    const handle = async () => undefined;
    bus.subscribe({ consumer: 'x.on_y', eventType: 'identity.user_registered', handle });
    expect(() =>
      bus.subscribe({ consumer: 'x.on_y', eventType: 'identity.user_registered', handle }),
    ).toThrow(/重复/);
    expect(() =>
      bus.subscribe({ consumer: 'Bad Name', eventType: 'identity.user_registered', handle }),
    ).toThrow(/不合法/);
  });
});
