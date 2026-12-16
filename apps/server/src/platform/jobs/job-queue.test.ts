import type { PgBoss } from 'pg-boss';
import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { TestClock } from '../clock/clock.js';
import { loadConfig } from '../config/config.js';
import type { EnvelopeCrypto } from '../crypto/envelope.js';
import type { Database } from '../db/database.js';
import { HealthController } from '../http/health.controller.js';
import { createLogger } from '../logging/logger.js';
import { JobQueue } from './job-queue.js';

interface FakeBossInstance {
  id: number;
  started: boolean;
  stopped: Array<{ graceful?: boolean; timeout?: number } | undefined>;
  queues: Map<string, { notify?: boolean }>;
  workers: string[];
  schedules: Array<{ name: string; cron: string; tz?: string }>;
  boss: PgBoss;
}

interface FailureScript {
  failStartOnce?: boolean;
  failWorkOnce?: string;
  failCreateQueueOnce?: string;
  failScheduleOnce?: string;
  onWork?: (name: string, instance: FakeBossInstance) => void | Promise<void>;
  onSchedule?: (name: string, instance: FakeBossInstance) => void | Promise<void>;
}

function createBossHarness(script: FailureScript = {}) {
  const instances: FakeBossInstance[] = [];
  const remaining = {
    start: script.failStartOnce ?? false,
    work: script.failWorkOnce ?? null,
    createQueue: script.failCreateQueueOnce ?? null,
    schedule: script.failScheduleOnce ?? null,
  };

  const createBoss = (): PgBoss => {
    const inst: FakeBossInstance = {
      id: instances.length + 1,
      started: false,
      stopped: [],
      queues: new Map(),
      workers: [],
      schedules: [],
      boss: undefined as unknown as PgBoss,
    };

    const fake = {
      on: vi.fn(),
      start: vi.fn(async () => {
        if (remaining.start) {
          remaining.start = false;
          throw new Error('synthetic boss.start failure');
        }
        inst.started = true;
        return fake;
      }),
      stop: vi.fn(async (opts?: { graceful?: boolean; timeout?: number }) => {
        inst.stopped.push(opts);
        inst.started = false;
      }),
      getQueue: vi.fn(async (name: string) => inst.queues.get(name) ?? null),
      createQueue: vi.fn(async (name: string) => {
        if (remaining.createQueue === name) {
          remaining.createQueue = null;
          throw new Error(`synthetic createQueue failure: ${name}`);
        }
        inst.queues.set(name, { notify: false });
      }),
      updateQueue: vi.fn(async (name: string, opts: { notify?: boolean }) => {
        inst.queues.set(name, { ...(inst.queues.get(name) ?? {}), ...opts });
      }),
      work: vi.fn(async (name: string) => {
        if (script.onWork) await script.onWork(name, inst);
        if (remaining.work === name) {
          remaining.work = null;
          throw new Error(`synthetic work failure: ${name}`);
        }
        inst.workers.push(name);
        return `worker-${inst.id}-${name}`;
      }),
      schedule: vi.fn(
        async (name: string, cron: string, _data: unknown, opts?: { tz?: string }) => {
          if (script.onSchedule) await script.onSchedule(name, inst);
          if (remaining.schedule === name) {
            remaining.schedule = null;
            throw new Error(`synthetic schedule failure: ${name}`);
          }
          inst.schedules.push({ name, cron, tz: opts?.tz });
        },
      ),
    };

    inst.boss = fake as unknown as PgBoss;
    instances.push(inst);
    return inst.boss;
  };

  return { instances, createBoss };
}

function makeQueue(createBoss: () => PgBoss, consume = true) {
  return new JobQueue({
    databaseUrl: 'postgres://weiban:test@127.0.0.1:5432/weiban_test',
    clock: new TestClock('2026-12-16T00:00:00.000Z'),
    logger: createLogger({ level: 'silent' }),
    consume,
    createBoss,
  });
}

async function declareThree(jobs: JobQueue) {
  for (const name of ['mod.alpha', 'mod.beta', 'mod.gamma']) {
    await jobs.work(name, async () => {});
    await jobs.schedule(name, '*/5 * * * *');
  }
}

describe('JobQueue 启动就绪与部分失败恢复（S01）', () => {
  it('区分底层已连接与全量登记就绪：全部 work 与 schedule 完成后才置 isReady=true', async () => {
    const snapshots: Array<{ stage: string; connected: boolean; ready: boolean; gap: number }> = [];
    const holder: { jobs?: JobQueue } = {};
    const harness = createBossHarness({
      onWork: (name) => {
        snapshots.push({
          stage: `work:${name}`,
          connected: holder.jobs!.status.connected,
          ready: holder.jobs!.isReady,
          gap: holder.jobs!.status.registrationGap,
        });
      },
      onSchedule: (name) => {
        snapshots.push({
          stage: `schedule:${name}`,
          connected: holder.jobs!.status.connected,
          ready: holder.jobs!.isReady,
          gap: holder.jobs!.status.registrationGap,
        });
      },
    });
    const jobs = makeQueue(harness.createBoss);
    holder.jobs = jobs;
    await declareThree(jobs);

    expect(jobs.isReady).toBe(false);
    expect(jobs.status).toMatchObject({
      connected: false,
      ready: false,
      expectedWorkers: 3,
      registeredWorkers: 0,
      expectedSchedules: 3,
      registeredSchedules: 0,
      registrationGap: 6,
    });

    await jobs.start();

    expect(snapshots).toHaveLength(6);
    for (const snap of snapshots) {
      expect(snap.connected).toBe(true);
      expect(snap.ready).toBe(false);
      expect(snap.gap).toBeGreaterThan(0);
    }
    expect(jobs.isReady).toBe(true);
    expect(jobs.status).toMatchObject({
      connected: true,
      ready: true,
      expectedWorkers: 3,
      registeredWorkers: 3,
      expectedSchedules: 3,
      registeredSchedules: 3,
      registrationGap: 0,
      startAttempts: 1,
      startFailures: 0,
    });
    expect(harness.instances).toHaveLength(1);
    expect(harness.instances[0]!.workers).toEqual(['mod.alpha', 'mod.beta', 'mod.gamma']);
    expect(harness.instances[0]!.schedules.map((s) => s.name)).toEqual([
      'mod.alpha',
      'mod.beta',
      'mod.gamma',
    ]);
  });

  it.each([
    ['第 1 项', 'mod.alpha'],
    ['中间项', 'mod.beta'],
    ['末项', 'mod.gamma'],
  ])(
    'work %s（%s）登记瞬时失败时不标就绪、停净旧实例，重试后全量恢复 3/3',
    async (_label, failing) => {
      const harness = createBossHarness({ failWorkOnce: failing });
      const jobs = makeQueue(harness.createBoss);
      await declareThree(jobs);

      await expect(jobs.start()).rejects.toThrow(`synthetic work failure: ${failing}`);
      expect(jobs.isReady).toBe(false);
      expect(jobs.status).toMatchObject({
        connected: false,
        ready: false,
        expectedWorkers: 3,
        registeredWorkers: 0,
        expectedSchedules: 3,
        registeredSchedules: 0,
        registrationGap: 6,
        startAttempts: 1,
        startFailures: 1,
      });
      expect(harness.instances[0]!.stopped).toEqual([{ graceful: false }]);
      expect(harness.instances).toHaveLength(2);

      await jobs.start();
      expect(jobs.isReady).toBe(true);
      expect(jobs.status).toMatchObject({
        connected: true,
        ready: true,
        expectedWorkers: 3,
        registeredWorkers: 3,
        expectedSchedules: 3,
        registeredSchedules: 3,
        registrationGap: 0,
        startAttempts: 2,
        startFailures: 1,
      });
      expect(harness.instances[1]!.workers).toEqual(['mod.alpha', 'mod.beta', 'mod.gamma']);
      expect(harness.instances[1]!.schedules.map((s) => s.name)).toEqual([
        'mod.alpha',
        'mod.beta',
        'mod.gamma',
      ]);
    },
  );

  it.each([
    ['第 1 项', 'mod.alpha'],
    ['中间项', 'mod.beta'],
    ['末项', 'mod.gamma'],
  ])(
    'schedule %s（%s）登记瞬时失败时不标就绪、停净旧实例，重试后全量恢复 3/3',
    async (_label, failing) => {
      const harness = createBossHarness({ failScheduleOnce: failing });
      const jobs = makeQueue(harness.createBoss);
      await declareThree(jobs);

      await expect(jobs.start()).rejects.toThrow(`synthetic schedule failure: ${failing}`);
      expect(jobs.isReady).toBe(false);
      expect(jobs.status.connected).toBe(false);
      expect(jobs.status.registrationGap).toBe(6);
      expect(harness.instances[0]!.stopped).toEqual([{ graceful: false }]);

      await jobs.start();
      expect(jobs.isReady).toBe(true);
      expect(jobs.status.registrationGap).toBe(0);
      expect(harness.instances[1]!.workers).toEqual(['mod.alpha', 'mod.beta', 'mod.gamma']);
      expect(harness.instances[1]!.schedules.map((s) => s.name)).toEqual([
        'mod.alpha',
        'mod.beta',
        'mod.gamma',
      ]);
    },
  );

  it('底层 boss.start 与 createQueue 瞬时失败均可重试完整恢复', async () => {
    const harness = createBossHarness({
      failStartOnce: true,
      failCreateQueueOnce: 'mod.beta',
    });
    const jobs = makeQueue(harness.createBoss);
    await declareThree(jobs);

    await expect(jobs.start()).rejects.toThrow('synthetic boss.start failure');
    expect(jobs.isReady).toBe(false);

    await expect(jobs.start()).rejects.toThrow('synthetic createQueue failure: mod.beta');
    expect(jobs.isReady).toBe(false);
    expect(jobs.status.startFailures).toBe(2);

    await jobs.start();
    expect(jobs.isReady).toBe(true);
    expect(jobs.status.registrationGap).toBe(0);
    expect(harness.instances[2]!.workers).toEqual(['mod.alpha', 'mod.beta', 'mod.gamma']);
    expect(harness.instances[2]!.schedules.map((s) => s.name)).toEqual([
      'mod.alpha',
      'mod.beta',
      'mod.gamma',
    ]);
  });

  it('重复 start（串行与并发）保持幂等，不重复建实例或重复登记', async () => {
    let releaseFirstWork!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirstWork = resolve;
    });
    const harness = createBossHarness({
      onWork: async (name) => {
        if (name === 'mod.alpha') await gate;
      },
    });
    const jobs = makeQueue(harness.createBoss);
    await declareThree(jobs);

    const p1 = jobs.start();
    const p2 = jobs.start();
    releaseFirstWork();
    await Promise.all([p1, p2]);
    await jobs.start();

    expect(harness.instances).toHaveLength(1);
    expect(jobs.status.startAttempts).toBe(1);
    expect(harness.instances[0]!.workers).toEqual(['mod.alpha', 'mod.beta', 'mod.gamma']);
    expect(harness.instances[0]!.schedules).toHaveLength(3);
  });

  it('stop 正确重置就绪状态并支持二次 stop 与再次 start 完整恢复', async () => {
    const harness = createBossHarness();
    const jobs = makeQueue(harness.createBoss);
    await declareThree(jobs);

    await jobs.start();
    expect(jobs.isReady).toBe(true);

    await jobs.stop();
    expect(jobs.isReady).toBe(false);
    expect(jobs.status).toMatchObject({
      connected: false,
      ready: false,
      expectedWorkers: 3,
      registeredWorkers: 0,
      expectedSchedules: 3,
      registeredSchedules: 0,
      registrationGap: 6,
    });
    expect(harness.instances[0]!.stopped).toEqual([{ graceful: true, timeout: 10_000 }]);

    // 幂等二次 stop
    await jobs.stop();
    expect(harness.instances[0]!.stopped).toHaveLength(1);

    // stop 后再次 start 仍完整恢复全部已声明的消费者和定时任务
    await jobs.start();
    expect(jobs.isReady).toBe(true);
    expect(jobs.status.registrationGap).toBe(0);
    expect(harness.instances[1]!.workers).toEqual(['mod.alpha', 'mod.beta', 'mod.gamma']);
    expect(harness.instances[1]!.schedules.map((s) => s.name)).toEqual([
      'mod.alpha',
      'mod.beta',
      'mod.gamma',
    ]);
  });

  it('start 进行中被 stop 中断时不会滞留就绪态', async () => {
    let enteredWork!: () => void;
    let releaseWork!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredWork = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseWork = resolve;
    });
    const harness = createBossHarness({
      onWork: async (name) => {
        if (name === 'mod.alpha') {
          enteredWork();
          await gate;
        }
      },
    });
    const jobs = makeQueue(harness.createBoss);
    await declareThree(jobs);

    const starting = jobs.start();
    await entered;
    const stopping = jobs.stop();
    releaseWork();
    await Promise.all([starting, stopping]);

    expect(jobs.isReady).toBe(false);
    expect(jobs.status.connected).toBe(false);
    expect(jobs.status.registeredWorkers).toBe(0);
    expect(harness.instances[0]!.stopped).toEqual([{ graceful: false }]);
  });

  it('consume=false（web 角色）不登记 work/schedule，底层连接后即就绪', async () => {
    const harness = createBossHarness();
    const jobs = makeQueue(harness.createBoss, false);
    await declareThree(jobs);

    expect(jobs.status.expectedWorkers).toBe(0);
    expect(jobs.status.expectedSchedules).toBe(0);
    await jobs.start();
    expect(jobs.isReady).toBe(true);
    expect(jobs.status.registrationGap).toBe(0);
    expect(harness.instances[0]!.workers).toEqual([]);
    expect(harness.instances[0]!.schedules).toEqual([]);
  });

  it('HealthController 在后台启用且队列未全量就绪时返回 503 degraded 并暴露差额，恢复后返回 200 ok', async () => {
    const harness = createBossHarness({ failWorkOnce: 'mod.beta' });
    const jobs = makeQueue(harness.createBoss);
    await declareThree(jobs);

    const db = { ping: vi.fn(async () => ({ ok: true as const })) } as unknown as Database;
    const crypto = { isAvailable: () => true } as unknown as EnvelopeCrypto;
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://weiban:test@127.0.0.1:5432/weiban_test',
    });
    const controller = new HealthController(
      db,
      crypto,
      new TestClock('2026-12-16T00:00:00.000Z'),
      config,
      createLogger({ level: 'silent' }),
      jobs,
      true,
    );

    const makeRes = () => {
      let code = 200;
      const res = {
        status(next: number) {
          code = next;
          return res;
        },
      } as unknown as Response;
      return { res, getCode: () => code };
    };

    await expect(jobs.start()).rejects.toThrow('synthetic work failure: mod.beta');
    const r1 = makeRes();
    const report1 = await controller.health(r1.res);
    expect(r1.getCode()).toBe(503);
    expect(report1.status).toBe('degraded');
    expect(report1.checks.jobs).toMatchObject({
      enabled: true,
      ready: false,
      registrationGap: 6,
      startFailures: 1,
    });

    await jobs.start();
    const r2 = makeRes();
    const report2 = await controller.health(r2.res);
    expect(r2.getCode()).toBe(200);
    expect(report2.status).toBe('ok');
    expect(report2.checks.jobs).toMatchObject({
      enabled: true,
      ready: true,
      registrationGap: 0,
    });

    const bgDisabled = new HealthController(
      db,
      crypto,
      new TestClock('2026-12-16T00:00:00.000Z'),
      config,
      createLogger({ level: 'silent' }),
      makeQueue(createBossHarness().createBoss),
      false,
    );
    const r3 = makeRes();
    const report3 = await bgDisabled.health(r3.res);
    expect(r3.getCode()).toBe(200);
    expect(report3.status).toBe('ok');
    expect(report3.checks.jobs.enabled).toBe(false);
  });
});
