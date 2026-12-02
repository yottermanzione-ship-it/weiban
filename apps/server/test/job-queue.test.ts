/**
 * pg-boss 封装：与业务写入同一事务投递（回滚则任务不存在）、延迟按平台时钟计算、队列名校验。
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { TestClock } from '../src/platform/clock/clock.js';
import { Database } from '../src/platform/db/database.js';
import { JobQueue } from '../src/platform/jobs/job-queue.js';
import { describeDb, requireTestDatabaseUrl, resetTestDatabase } from './support/db.js';
import { captureLogger } from './support/fixtures.js';

describeDb('pg-boss 任务队列（真实 PostgreSQL）', () => {
  let database: Database;
  let jobs: JobQueue;
  const clock = new TestClock('2030-01-01T00:00:00.000Z');

  beforeAll(async () => {
    await resetTestDatabase();
    const url = requireTestDatabaseUrl();
    database = new Database({ url });
    jobs = new JobQueue({
      databaseUrl: url,
      clock,
      logger: captureLogger().logger,
      consume: false,
    });
    await jobs.start();
  }, 120_000);

  afterAll(async () => {
    await jobs?.stop();
    await database?.close();
  });

  it('事务提交后任务存在；事务回滚则任务不存在', async () => {
    const committed = await database.transaction((tx) =>
      jobs.send('test.do_thing', { id: 'a' }, { tx }),
    );
    expect(committed).toBeTruthy();
    expect(await jobs.findJob('test.do_thing', committed as string)).toMatchObject({
      state: 'created',
    });

    let rolledBackId: string | null = null;
    await database
      .transaction(async (tx) => {
        rolledBackId = await jobs.send('test.do_thing', { id: 'b' }, { tx });
        throw new Error('业务失败');
      })
      .catch(() => undefined);
    expect(rolledBackId).toBeTruthy();
    expect(await jobs.findJob('test.do_thing', rolledBackId as unknown as string)).toBeNull();
  });

  it('延迟时间按平台时钟计算（测试里固定到 2030 年）', async () => {
    const id = await jobs.send('test.later', { id: 'c' }, { delayMs: 5_000 });
    const [job] = await jobs.boss.findJobs<{ id: string }>('test.later', { id: id as string });
    expect(job?.startAfter.toISOString()).toBe('2030-01-01T00:00:05.000Z');
  });

  it('高频队列真实消费四项并发任务，其他队列默认配置不改变', async () => {
    const fast = new JobQueue({
      databaseUrl: requireTestDatabaseUrl(),
      clock,
      logger: captureLogger().logger,
      consume: true,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Set<string>();
    const finished = new Set<string>();
    try {
      await fast.work<{ id: string }>(
        'test.fast',
        async (job) => {
          started.add(job.data.id);
          await gate;
          finished.add(job.data.id);
        },
        { pollingIntervalSeconds: 0.5, localConcurrency: 4 },
      );
      await fast.start();
      for (let i = 0; i < 4; i++) await fast.send('test.fast', { id: String(i) });
      await vi.waitFor(
        () => {
          expect(started.size).toBe(4);
        },
        { timeout: 5000, interval: 50 },
      );
      release();
      await vi.waitFor(
        () => {
          expect(finished.size).toBe(4);
        },
        { timeout: 5000, interval: 50 },
      );
    } finally {
      release();
      await fast.stop();
    }
  });
  it('旧维护队列可启用通知，两名消费者仅领取一次；监听断线时持久任务仍可找回', async () => {
    const name = 'test.notify_maintenance';
    const schema = 'notify_test_' + randomUUID().slice(0, 8);
    const options = {
      databaseUrl: requireTestDatabaseUrl(),
      schema,
      clock,
      logger: captureLogger().logger,
    };
    const worker = new JobQueue({ ...options, consume: true });
    const competing = new JobQueue({ ...options, consume: true });
    const sender = new JobQueue({ ...options, consume: false });
    const previous = new JobQueue({ ...options, consume: false });
    const delivered: string[] = [];
    const handle = async (job: { data: { id: string } }) => void delivered.push(job.data.id);
    try {
      await previous.start();
      await previous.boss.createQueue(name);
      expect((await previous.boss.getQueue(name))?.notify).toBe(false);
      await worker.schedule(name, '0 2 29 2 *', { tz: 'UTC', notify: true });
      await worker.start();
      const listener = (
        await database.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name='weiban-jobs' AND query=$1`,
          [`LISTEN "pgboss_${createHash('sha224').update(schema).digest('hex').slice(0, 24)}"`],
        )
      ).rows[0];
      expect(listener).toBeDefined();
      expect((await worker.boss.getQueue(name))?.notify).toBe(true);
      expect(await worker.boss.getSchedules(name)).toEqual([
        expect.objectContaining({ cron: '0 2 29 2 *', timezone: 'UTC' }),
      ]);
      await worker.schedule('test.unspecified', '23 4 29 2 *');
      expect((await worker.boss.getQueue('test.unspecified'))?.notify).toBe(false);
      await competing.start();
      await sender.start();
      await worker.work(name, handle, { pollingIntervalSeconds: 10 });
      await competing.work(name, handle, { pollingIntervalSeconds: 10 });
      await expect(
        database.transaction(async (tx) => {
          await sender.send(name, { id: 'rolled_back' }, { tx });
          throw new Error('synthetic rollback');
        }),
      ).rejects.toThrow('synthetic rollback');
      await database.transaction((tx) => sender.send(name, { id: 'committed' }, { tx }));
      await vi.waitFor(() => expect(delivered).toEqual(['committed']), {
        timeout: 5000,
        interval: 25,
      });
      await competing.stop();

      // Terminate only this fixture's dedicated listener, then create work in the reconnect gap.
      await database.transaction(async (tx) => {
        const disconnected = await tx.query<{ closed: boolean }>(
          `SELECT pg_terminate_backend(pid,2000) AS closed FROM pg_stat_activity WHERE pid=$1 AND datname=current_database() AND application_name='weiban-jobs'`,
          [listener!.pid],
        );
        expect(disconnected.rows).toEqual([{ closed: true }]);
        await sender.send(name, { id: 'during_disconnect' }, { tx });
      });
      await vi.waitFor(() => expect(delivered).toEqual(['committed', 'during_disconnect']), {
        timeout: 8000,
        interval: 50,
      });
    } finally {
      await sender.stop();
      await competing.stop();
      await worker.stop();
      await previous.stop();
    }
  }, 30_000);

  it('遗漏通知、延迟任务和原生失败重试均会被维护队列的兜底轮询领取', async () => {
    const options = {
      databaseUrl: requireTestDatabaseUrl(),
      clock,
      logger: captureLogger().logger,
    };
    const worker = new JobQueue({ ...options, consume: true });
    const delayed = 'test.notify_due';
    const retry = 'test.notify_retry';
    const legacy = 'test.notify_legacy_cache';
    let deliveredAt = 0;
    let attempts = 0;
    let oldSenderDelivered = false;
    try {
      // The running producer's pre-upgrade queue cache still has notify=false.
      await expect(
        database.transaction(async (tx) => {
          await jobs.send(legacy, { id: 'warm-cache' }, { tx });
          throw new Error('warm producer cache only');
        }),
      ).rejects.toThrow('warm producer cache only');
      await worker.start();
      for (const name of [delayed, retry, legacy])
        await worker.schedule(name, '0 2 29 2 *', { notify: true });
      await worker.work(delayed, async () => {
        deliveredAt = Date.now();
      });
      await worker.work(legacy, async () => {
        oldSenderDelivered = true;
      });
      await worker.work(retry, async () => {
        attempts++;
        if (attempts === 1) throw new Error('synthetic first attempt');
      });
      const due = new Date(Date.now() + 1000);
      await worker.send(delayed, { id: 'later' }, { startAfter: due });
      await worker.send(retry, { id: 'again' }, { retryLimit: 1, retryDelaySeconds: 1 });
      await vi.waitFor(() => expect(attempts).toBe(1), { timeout: 5000, interval: 50 });
      await jobs.send(legacy, { id: 'old_sender' });
      await vi.waitFor(
        () => {
          expect(deliveredAt).toBeGreaterThanOrEqual(due.getTime());
          expect(attempts).toBe(2);
          expect(oldSenderDelivered).toBe(true);
        },
        { timeout: 36_000, interval: 100 },
      );
    } finally {
      await worker.stop();
    }
  }, 46_000);
  it('监听连接建立失败时保留原来的轮询速度', async () => {
    const worker = new JobQueue({
      databaseUrl: requireTestDatabaseUrl(),
      clock,
      logger: captureLogger().logger,
      consume: true,
    });
    const unavailable = vi
      .spyOn(worker.boss.getDb(), 'listen')
      .mockRejectedValueOnce(new Error('synthetic listener unavailable'));
    const name = 'test.no_listener';
    let consumed = false;
    try {
      await worker.start();
      await worker.schedule(name, '0 2 29 2 *', { notify: true });
      await worker.work(
        name,
        async () => {
          consumed = true;
        },
        { pollingIntervalSeconds: 0.5 },
      );
      await worker.send(name, { id: 'due_soon' }, { startAfter: new Date(Date.now() + 250) });
      await vi.waitFor(() => expect(consumed).toBe(true), { timeout: 3000, interval: 50 });
      expect(unavailable).toHaveBeenCalledOnce();
    } finally {
      await worker.stop();
      unavailable.mockRestore();
    }
  });
  it('轮询与本机并发配置拒绝非法/无穷值', async () => {
    for (const pollingIntervalSeconds of [0, -1, 61, Infinity, NaN])
      await expect(
        jobs.work('test.invalid', async () => {}, { pollingIntervalSeconds }),
      ).rejects.toThrow('轮询间隔');
    for (const localConcurrency of [0, -1, 17, 1.5, NaN])
      await expect(jobs.work('test.invalid', async () => {}, { localConcurrency })).rejects.toThrow(
        '本机并发',
      );
  });
  it('队列名必须是「模块.动作」', async () => {
    await expect(jobs.send('BadName', {})).rejects.toThrow(/队列名/);
  });
  it('pg-boss 自己的连接带 idle_in_transaction_session_timeout = 30s，不设会话级 lock_timeout（T-20261104c）', async () => {
    const { rows } = await jobs.boss.getDb().executeSql(
      `SELECT current_setting('idle_in_transaction_session_timeout') AS idle,
                current_setting('lock_timeout') AS lock`,
    );
    expect(rows[0]).toEqual({ idle: '30s', lock: '0' });
  });
});
