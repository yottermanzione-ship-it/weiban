import { describe, expect, it, vi } from 'vitest';
import { Events } from '@weiban/contracts';
import { TestClock } from '../clock/clock.js';
import type { Database, DbTx } from '../db/database.js';
import type { Logger } from '../logging/logger.js';
import { EventBus } from './event-bus.js';
import { EventDispatcher, MAX_ATTEMPTS } from './dispatcher.js';
import type { EventInbox } from './inbox.js';

interface OutboxRow {
  id: string;
  event: Record<string, unknown>;
  attempts: number;
  created_at: Date;
  next_attempt_at: Date;
  locked_until: Date | null;
  last_error: string | null;
  dispatched_at: Date | null;
  dead_at: Date | null;
}

const EVENT_ID = '0199f0a0-0000-7000-8000-000000009001';
const USER_ID = '0199f0a0-0000-7000-8000-000000009002';

function makeValidEvent(eventId = EVENT_ID) {
  return Events.DomainEvent.parse({
    eventId,
    type: 'identity.user_registered',
    version: 1,
    producer: 'identity',
    occurredAt: '2026-12-16T08:00:00.000Z',
    payload: { userId: USER_ID },
  });
}

function makeFakeOutboxDb(rows: OutboxRow[]) {
  const byId = new Map(rows.map((r) => [r.id, r]));

  const query = vi.fn(async (sqlText: string, params: unknown[] = []) => {
    // 领取 SQL
    if (sqlText.includes('SET locked_until = $2, attempts = o.attempts + 1')) {
      const now = params[0] as Date;
      const leaseUntil = params[1] as Date;
      const limit = params[2] as number;
      const eligible = [...byId.values()]
        .filter(
          (r) =>
            r.dispatched_at === null &&
            r.dead_at === null &&
            r.next_attempt_at.getTime() <= now.getTime() &&
            (r.locked_until === null || r.locked_until.getTime() <= now.getTime()),
        )
        .sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id))
        .slice(0, limit);
      const claimed = eligible.map((r) => {
        r.locked_until = new Date(leaseUntil.getTime());
        r.attempts += 1;
        return {
          id: r.id,
          event: r.event,
          attempts: r.attempts,
          created_at: r.created_at,
          locked_until: new Date(r.locked_until.getTime()),
        };
      });
      return { rows: claimed, rowCount: claimed.length };
    }

    const leaseMatches = (
      r: OutboxRow | undefined,
      expectedAttempts: number,
      expectedLease: Date,
    ) =>
      !!r &&
      r.attempts === expectedAttempts &&
      r.locked_until !== null &&
      r.locked_until.getTime() === expectedLease.getTime() &&
      r.dispatched_at === null &&
      r.dead_at === null;

    // 完成回写
    if (sqlText.includes('SET dispatched_at = $2, locked_until = NULL, last_error = NULL')) {
      const r = byId.get(params[0] as string);
      if (!leaseMatches(r, params[2] as number, params[3] as Date)) {
        return { rows: [], rowCount: 0 };
      }
      r!.dispatched_at = params[1] as Date;
      r!.locked_until = null;
      r!.last_error = null;
      return { rows: [], rowCount: 1 };
    }

    // 失败退避回写
    if (sqlText.includes('SET next_attempt_at = $2, locked_until = NULL, last_error = $3')) {
      const r = byId.get(params[0] as string);
      if (!leaseMatches(r, params[3] as number, params[4] as Date)) {
        return { rows: [], rowCount: 0 };
      }
      r!.next_attempt_at = params[1] as Date;
      r!.locked_until = null;
      r!.last_error = params[2] as string;
      return { rows: [], rowCount: 1 };
    }

    // 放弃（dead）回写
    if (sqlText.includes('SET dead_at = $2, locked_until = NULL, last_error = $3')) {
      const r = byId.get(params[0] as string);
      if (!leaseMatches(r, params[3] as number, params[4] as Date)) {
        return { rows: [], rowCount: 0 };
      }
      r!.dead_at = params[1] as Date;
      r!.locked_until = null;
      r!.last_error = params[2] as string;
      return { rows: [], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  });

  return {
    database: { query } as unknown as Database,
    rowsById: byId,
    query,
  };
}

function makeInbox(): EventInbox {
  return {
    processOnce: async (_consumer: string, _eventId: string, fn: (tx: DbTx) => Promise<void>) => {
      await fn({} as DbTx);
      return 'processed' as const;
    },
  } as unknown as EventInbox;
}

describe('S14：EventDispatcher 发件箱租约回写保护', () => {
  it('旧 worker 超时 65 秒后迟到完成回写，被租约条件拦截，不覆盖新 worker 已重领的租约状态', async () => {
    const clock = new TestClock('2026-12-16T08:00:00.000Z');
    const row: OutboxRow = {
      id: EVENT_ID,
      event: makeValidEvent(),
      attempts: 0,
      created_at: clock.now(),
      next_attempt_at: clock.now(),
      locked_until: null,
      last_error: null,
      dispatched_at: null,
      dead_at: null,
    };
    const { database, rowsById } = makeFakeOutboxDb([row]);
    const warnA = vi.fn();
    const loggerA = { warn: warnA, error: vi.fn(), info: vi.fn() } as unknown as Logger;
    const loggerB = { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as unknown as Logger;

    let releaseWorkerA!: () => void;
    let workerAClaimed!: () => void;
    const workerAReady = new Promise<void>((resolve) => (workerAClaimed = resolve));
    const busA = new EventBus();
    busA.subscribe({
      consumer: 'test.slow_a',
      eventType: 'identity.user_registered',
      handle: async () => {
        workerAClaimed();
        await new Promise<void>((resolve) => {
          releaseWorkerA = resolve;
        });
      },
    });

    let releaseWorkerB!: () => void;
    let workerBClaimed!: () => void;
    const workerBReady = new Promise<void>((resolve) => (workerBClaimed = resolve));
    const busB = new EventBus();
    busB.subscribe({
      consumer: 'test.fresh_b',
      eventType: 'identity.user_registered',
      handle: async () => {
        workerBClaimed();
        await new Promise<void>((resolve) => {
          releaseWorkerB = resolve;
        });
      },
    });

    const workerA = new EventDispatcher(database, busA, makeInbox(), clock, loggerA, 500);
    const workerB = new EventDispatcher(database, busB, makeInbox(), clock, loggerB, 500);

    // Worker A 领取事件（attempts = 1, locked_until = t0 + 60s）
    const pA = workerA.dispatchOnce(10);
    await workerAReady;
    expect(rowsById.get(EVENT_ID)?.attempts).toBe(1);

    // 时钟拨快 65 秒（超过 60 秒租约），Worker B 重领（attempts = 2, locked_until = t0 + 125s）
    clock.advance(65_000);
    const pB = workerB.dispatchOnce(10);
    await workerBReady;
    const leaseB = rowsById.get(EVENT_ID)!.locked_until!;
    expect(rowsById.get(EVENT_ID)?.attempts).toBe(2);

    // 迟到的 Worker A 此时完成并尝试回写 dispatched_at：必须被租约条件拦截
    releaseWorkerA();
    const summaryA = await pA;
    expect(summaryA).toEqual({ claimed: 1, dispatched: 0, failed: 0, dead: 0 });
    expect(warnA).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: EVENT_ID, attempts: 1 }),
      '发件箱事件租约已失效，跳过完成回写',
    );
    // Worker B 的在途租约完好无损，未被清空或提前置 dispatched_at
    expect(rowsById.get(EVENT_ID)?.dispatched_at).toBeNull();
    expect(rowsById.get(EVENT_ID)?.locked_until?.getTime()).toBe(leaseB.getTime());

    // Worker B 正常完成，成功落库 dispatched_at
    releaseWorkerB();
    const summaryB = await pB;
    expect(summaryB).toEqual({ claimed: 1, dispatched: 1, failed: 0, dead: 0 });
    expect(rowsById.get(EVENT_ID)?.dispatched_at).not.toBeNull();
    expect(rowsById.get(EVENT_ID)?.locked_until).toBeNull();
  });

  it('旧 worker 超时后迟到失败回写与迟到 dead 回写，不覆盖新 worker 已完成/重试状态', async () => {
    const clock = new TestClock('2026-12-16T08:00:00.000Z');
    const row: OutboxRow = {
      id: EVENT_ID,
      event: makeValidEvent(),
      attempts: MAX_ATTEMPTS - 2, // Worker A 领取后 attempts = MAX_ATTEMPTS - 1（走失败回写）
      created_at: clock.now(),
      next_attempt_at: clock.now(),
      locked_until: null,
      last_error: null,
      dispatched_at: null,
      dead_at: null,
    };
    const { database, rowsById } = makeFakeOutboxDb([row]);
    const warnA = vi.fn();
    const loggerA = { warn: warnA, error: vi.fn(), info: vi.fn() } as unknown as Logger;
    const loggerB = { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as unknown as Logger;

    let failWorkerA!: () => void;
    let workerAStarted!: () => void;
    const workerAReady = new Promise<void>((resolve) => (workerAStarted = resolve));
    const busA = new EventBus();
    busA.subscribe({
      consumer: 'test.slow_fail_a',
      eventType: 'identity.user_registered',
      handle: async () => {
        workerAStarted();
        await new Promise<void>((resolve) => {
          failWorkerA = resolve;
        });
        throw new Error('slow worker A timeout');
      },
    });

    const busB = new EventBus();
    busB.subscribe({
      consumer: 'test.ok_b',
      eventType: 'identity.user_registered',
      handle: async () => undefined,
    });

    const workerA = new EventDispatcher(database, busA, makeInbox(), clock, loggerA, 500);
    const workerB = new EventDispatcher(database, busB, makeInbox(), clock, loggerB, 500);

    const pA = workerA.dispatchOnce(10);
    await workerAReady;

    // 超过 60s 后 Worker B 重领并成功完成
    clock.advance(61_000);
    expect(await workerB.dispatchOnce(10)).toEqual({
      claimed: 1,
      dispatched: 1,
      failed: 0,
      dead: 0,
    });
    const dispatchedAtB = rowsById.get(EVENT_ID)!.dispatched_at!;
    expect(dispatchedAtB).not.toBeNull();

    // 迟到的 Worker A 失败并尝试写回 next_attempt_at / last_error：被租约条件拦截
    failWorkerA();
    expect(await pA).toEqual({ claimed: 1, dispatched: 0, failed: 0, dead: 0 });
    expect(rowsById.get(EVENT_ID)?.dispatched_at).toEqual(dispatchedAtB);
    expect(rowsById.get(EVENT_ID)?.last_error).toBeNull();
    expect(warnA).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: EVENT_ID, attempts: MAX_ATTEMPTS - 1 }),
      '发件箱事件租约已失效，跳过失败回写',
    );

    // 再验证 attempts >= MAX_ATTEMPTS 时迟到 dead 回写同样被拦截
    const deadRow: OutboxRow = {
      id: '0199f0a0-0000-7000-8000-000000009099',
      event: makeValidEvent('0199f0a0-0000-7000-8000-000000009099'),
      attempts: MAX_ATTEMPTS - 1, // Worker A 领取后达到 MAX_ATTEMPTS
      created_at: clock.now(),
      next_attempt_at: clock.now(),
      locked_until: null,
      last_error: null,
      dispatched_at: null,
      dead_at: null,
    };
    const deadDb = makeFakeOutboxDb([deadRow]);
    let failDeadA!: () => void;
    let deadAStarted!: () => void;
    const deadAReady = new Promise<void>((resolve) => (deadAStarted = resolve));
    const busDeadA = new EventBus();
    busDeadA.subscribe({
      consumer: 'test.dead_a',
      eventType: 'identity.user_registered',
      handle: async () => {
        deadAStarted();
        await new Promise<void>((resolve) => {
          failDeadA = resolve;
        });
        throw new Error('slow final fail');
      },
    });
    const warnDead = vi.fn();
    const dispDeadA = new EventDispatcher(
      deadDb.database,
      busDeadA,
      makeInbox(),
      clock,
      { warn: warnDead, error: vi.fn(), info: vi.fn() } as unknown as Logger,
      500,
    );
    const dispDeadB = new EventDispatcher(deadDb.database, busB, makeInbox(), clock, loggerB, 500);
    const pDeadA = dispDeadA.dispatchOnce(10);
    await deadAReady;
    clock.advance(61_000);
    expect(await dispDeadB.dispatchOnce(10)).toEqual({
      claimed: 1,
      dispatched: 1,
      failed: 0,
      dead: 0,
    });
    failDeadA();
    expect(await pDeadA).toEqual({ claimed: 1, dispatched: 0, failed: 0, dead: 0 });
    expect(deadDb.rowsById.get(deadRow.id)?.dead_at).toBeNull();
    expect(deadDb.rowsById.get(deadRow.id)?.dispatched_at).not.toBeNull();
    expect(warnDead).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: deadRow.id, attempts: MAX_ATTEMPTS }),
      '发件箱事件租约已失效，跳过放弃回写',
    );
  });
});
