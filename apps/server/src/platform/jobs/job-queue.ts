/**
 * pg-boss 任务队列封装（ADR-0003 第 6 项）：延迟执行、定时、重试都存在 PostgreSQL（pgboss schema），重启不丢。
 *
 *   // 1. 启动时登记处理函数（只在 worker / all 角色的进程里真正开始消费）
 *   await jobs.work('ai.generate_reply', async (job) => { ... });
 *   // 2. 投递任务；传入 tx 时与业务写入同一事务（事务回滚则任务不存在）
 *   await jobs.send('ai.generate_reply', { conversationId }, { tx, delayMs: 3000 });
 *   // 3. 定时任务（cron，T-023）：只在消费任务的进程登记；多个进程登记同一个名字只保留一份
 *   await jobs.schedule('billing.expire_holds', '* * * * *');
 *
 * 规则：
 * - 队列名「模块.动作」（engineering-standards.md 第 2 节），例如 `ai.generate_reply`；第一次使用时自动创建。
 * - 任务至少执行一次：处理函数要幂等，必要时用 EventInbox.processOnce(队列名, job.id, ...) 去重。
 * - 延迟时间用平台时钟计算（startAfter = clock.now() + delayMs）。
 * - 任务数据只放 ID，不放正文和密钥（任务数据会持久化）。
 */
import { PgBoss, type Db as IDatabase, type SendOptions } from 'pg-boss';
import type { Clock } from '../clock/clock.js';
import { DB_IDLE_IN_TRANSACTION_TIMEOUT_MS, type DbTx } from '../db/database.js';
import { runWithLogContext } from '../logging/log-context.js';
import type { Logger } from '../logging/logger.js';

export const JOB_QUEUE = Symbol('weiban.platform.job-queue');

const QUEUE_NAME = /^[a-z][a-z0-9_-]*\.[a-z0-9_]+$/;

export interface JobSendOptions {
  /** 与业务写入同一事务。 */
  tx?: DbTx;
  /** 多少毫秒后执行（按平台时钟计算）。与 startAfter 二选一。 */
  delayMs?: number;
  startAfter?: Date;
  /** 同一个 key 在排队中只保留一个（防重复投递）。 */
  singletonKey?: string;
  /** 失败重试次数（默认 pg-boss 的 2 次）。 */
  retryLimit?: number;
  retryDelaySeconds?: number;
  retryBackoff?: boolean;
}

export interface JobContext<T> {
  id: string;
  name: string;
  data: T;
}

export type JobHandler<T> = (job: JobContext<T>) => Promise<void>;

/** 少量对时延敏感的队列可单独提高轮询频率/并发；默认行为保持不变。 */
export interface JobWorkerOptions {
  pollingIntervalSeconds?: number;
  localConcurrency?: number;
}

type ScheduleOptions = {
  tz?: string;
  retryLimit?: number;
  /** Periodic maintenance may wait for pg-boss's 30-second backstop if a notification is missed. */
  notify?: boolean;
};

export interface JobQueueOptions {
  databaseUrl: string;
  clock: Clock;
  logger: Logger;
  /** 是否在本进程消费任务（APP_ROLE = worker / all）。为 false 时 work() 只登记不消费。 */
  consume: boolean;
  schema?: string;
  /** 仅供单元测试注入假 pg-boss 工厂；生产代码不传。 */
  createBoss?: () => PgBoss;
}

export interface JobQueueStatus {
  /** 底层 pg-boss 是否已连接（不等价于消费与定时任务全部登记就绪）。 */
  connected: boolean;
  /** 底层已连接且全部声明的 work/schedule 均已完成登记。 */
  ready: boolean;
  consume: boolean;
  expectedWorkers: number;
  registeredWorkers: number;
  expectedSchedules: number;
  registeredSchedules: number;
  /** 预期登记数与已登记数之差；就绪时必为 0。 */
  registrationGap: number;
  startAttempts: number;
  startFailures: number;
}

interface DeclaredWorker {
  name: string;
  handler: JobHandler<unknown>;
  options: JobWorkerOptions;
}

interface DeclaredSchedule {
  name: string;
  cron: string;
  options: ScheduleOptions;
}

export class JobQueue {
  private bossInstance: PgBoss;
  private bossConnected = false;
  private ready = false;
  private startInFlight: Promise<void> | null = null;
  private lifecycleGeneration = 0;
  private startAttempts = 0;
  private startFailures = 0;
  private readonly knownQueues = new Set<string>();
  private readonly statelyQueues = new Set<string>();
  private readonly declaredWorkers: DeclaredWorker[] = [];
  private readonly declaredSchedules: DeclaredSchedule[] = [];
  private readonly registeredWorkers = new Set<DeclaredWorker>();
  private readonly registeredSchedules = new Set<DeclaredSchedule>();

  constructor(private readonly options: JobQueueOptions) {
    this.bossInstance = this.createBoss();
  }

  private get registrationGap(): number {
    return (
      this.declaredWorkers.length -
      this.registeredWorkers.size +
      (this.declaredSchedules.length - this.registeredSchedules.size)
    );
  }

  /** 模块启动对账与就绪检查只能在底层连接且全部声明登记完成后视为就绪；实际消费仍由 APP_ROLE 决定。 */
  get isReady(): boolean {
    return this.ready && this.bossConnected && this.registrationGap === 0;
  }

  /** 当前进程队列连接与登记进度（监控与健康检查用）。 */
  get status(): JobQueueStatus {
    return {
      connected: this.bossConnected,
      ready: this.isReady,
      consume: this.options.consume,
      expectedWorkers: this.declaredWorkers.length,
      registeredWorkers: this.registeredWorkers.size,
      expectedSchedules: this.declaredSchedules.length,
      registeredSchedules: this.registeredSchedules.size,
      registrationGap: this.registrationGap,
      startAttempts: this.startAttempts,
      startFailures: this.startFailures,
    };
  }

  /** 底层 pg-boss 实例（测试与排查用；业务代码用本类的方法）。 */
  get boss(): PgBoss {
    return this.bossInstance;
  }

  private createBoss(): PgBoss {
    if (this.options.createBoss) return this.options.createBoss();
    const boss = new PgBoss({
      connectionString: this.options.databaseUrl,
      schema: this.options.schema ?? 'pgboss',
      application_name: 'weiban-jobs',
      max: 4,
      // T-20261104c：pg-boss 自己的连接也带 idle_in_transaction_session_timeout（与应用连接池同值；
      // pg-boss 加锁的维护事务本身就 SET LOCAL 30 秒）。不设会话级 lock_timeout：pg-boss 的加锁事务
      // 自己 SET LOCAL lock_timeout = 30s，其余语句用 SKIP LOCKED，全局 10 秒可能让建队列 / 分区 DDL 误失败。
      options: `-c idle_in_transaction_session_timeout=${DB_IDLE_IN_TRANSACTION_TIMEOUT_MS}`,
      // 只投递不消费的进程（APP_ROLE = web）不做维护和定时调度
      supervise: this.options.consume,
      schedule: this.options.consume,
      useListenNotify: this.options.consume,
    });
    boss.on('error', (error) => this.options.logger.error({ err: error }, 'pg-boss 出错'));
    boss.on('warning', ({ data }) => {
      if ('type' in data && data.type === 'listen_notify_unavailable')
        this.options.logger.warn(
          { code: 'jobs_notify_unavailable' },
          '任务通知连接不可用，继续轮询',
        );
    });
    return boss;
  }

  private async resetBoss(boss: PgBoss, graceful: boolean): Promise<void> {
    this.ready = false;
    this.bossConnected = false;
    this.knownQueues.clear();
    this.registeredWorkers.clear();
    this.registeredSchedules.clear();
    await boss
      .stop(graceful ? { graceful: true, timeout: 10_000 } : { graceful: false })
      .catch(() => undefined);
    if (this.bossInstance === boss) {
      this.bossInstance = this.createBoss();
    }
  }

  /**
   * 启动；失败（例如数据库暂时连不上或中途任一 work/schedule 登记失败）时停净底层实例并保留完整声明清单，
   * 抛出错误，下次调用 start() 会完整重新连接并登记，全部成功后才置 isReady=true。
   */
  async start(): Promise<void> {
    if (this.isReady) return;
    if (this.startInFlight) return this.startInFlight;
    const task = this.runStart();
    this.startInFlight = task;
    try {
      await task;
    } finally {
      if (this.startInFlight === task) this.startInFlight = null;
    }
  }

  private async runStart(): Promise<void> {
    const generation = this.lifecycleGeneration;
    this.startAttempts++;
    const boss = this.bossInstance;
    try {
      await boss.start();
      if (generation !== this.lifecycleGeneration) {
        await this.resetBoss(boss, false);
        return;
      }
      this.bossConnected = true;
      for (;;) {
        const nextWorker = this.declaredWorkers.find((w) => !this.registeredWorkers.has(w));
        if (nextWorker) {
          if (generation !== this.lifecycleGeneration) {
            await this.resetBoss(boss, false);
            return;
          }
          await this.startWorker(nextWorker.name, nextWorker.handler, nextWorker.options);
          this.registeredWorkers.add(nextWorker);
          continue;
        }
        const nextSchedule = this.declaredSchedules.find((s) => !this.registeredSchedules.has(s));
        if (nextSchedule) {
          if (generation !== this.lifecycleGeneration) {
            await this.resetBoss(boss, false);
            return;
          }
          await this.startSchedule(nextSchedule.name, nextSchedule.cron, nextSchedule.options);
          this.registeredSchedules.add(nextSchedule);
          continue;
        }
        break;
      }
      if (generation !== this.lifecycleGeneration) {
        await this.resetBoss(boss, false);
        return;
      }
      this.ready = true;
    } catch (error) {
      this.startFailures++;
      await this.resetBoss(boss, false);
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.lifecycleGeneration++;
    const pending = this.startInFlight;
    if (pending) {
      await pending.catch(() => undefined);
    }
    const boss = this.bossInstance;
    const wasConnected = this.bossConnected;
    this.ready = false;
    this.bossConnected = false;
    this.knownQueues.clear();
    this.registeredWorkers.clear();
    this.registeredSchedules.clear();
    if (!wasConnected) return;
    await boss.stop({ graceful: true, timeout: 10_000 });
    if (this.bossInstance === boss) {
      this.bossInstance = this.createBoss();
    }
  }

  /** 投递一个任务，返回任务 ID（singletonKey 去重命中时返回 null）。 */
  async send<T extends object>(
    name: string,
    data: T,
    options: JobSendOptions = {},
  ): Promise<string | null> {
    await this.ensureQueue(name);
    const sendOptions: SendOptions = {};
    const startAfter =
      options.startAfter ??
      (options.delayMs !== undefined
        ? new Date(this.options.clock.nowMs() + options.delayMs)
        : undefined);
    if (startAfter) sendOptions.startAfter = startAfter;
    if (options.singletonKey) sendOptions.singletonKey = options.singletonKey;
    if (options.retryLimit !== undefined) sendOptions.retryLimit = options.retryLimit;
    if (options.retryDelaySeconds !== undefined) sendOptions.retryDelay = options.retryDelaySeconds;
    if (options.retryBackoff !== undefined) sendOptions.retryBackoff = options.retryBackoff;
    if (options.tx) sendOptions.db = txAdapter(options.tx);
    return this.boss.send(name, data, sendOptions);
  }

  /**
   * The new queue has a database-enforced queued and active slot per business key.
   * Keep a follow-up behind an active worker. An immediate wake can advance a delayed
   * job, without replacing its saved retry payload or postponing an earlier wake.
   */
  async sendCoalesced<T extends object>(
    name: string,
    data: T,
    options: JobSendOptions & { singletonKey: string },
  ) {
    const queue = name + '_keyed';
    this.statelyQueues.add(queue);
    const send = () => this.send(queue, data, options);
    const inserted = await send();
    const now = this.options.clock.now();
    if (
      inserted ||
      (options.startAfter?.getTime() ?? now.getTime() + (options.delayMs ?? 0)) > now.getTime()
    )
      return inserted;
    const advanced = await this.boss.update(queue, undefined, {
      singletonKey: options.singletonKey,
      startAfter: now,
      ...(options.tx ? { db: txAdapter(options.tx) } : {}),
    });
    // The worker may claim the previously queued row between the insert and the update.
    return advanced.updated ? null : send();
  }

  async workCoalesced<T extends object>(
    name: string,
    handler: JobHandler<T>,
    keyOf: (data: T) => string,
    options: JobWorkerOptions = {},
  ) {
    const queue = name + '_keyed';
    this.statelyQueues.add(queue);
    await this.work(queue, handler, options);
    // pg-boss policies cannot be changed in place. Existing durable jobs drain into
    // the new queue, under exactly the same key as normal work and recovery.
    await this.work<T>(
      name,
      async (job) => {
        await this.sendCoalesced(name, job.data, { singletonKey: keyOf(job.data), retryLimit: 0 });
      },
      options,
    );
  }

  /** 登记处理函数。每次处理一个任务；抛错则按重试策略重试。 */
  async work<T>(
    name: string,
    handler: JobHandler<T>,
    options: JobWorkerOptions = {},
  ): Promise<void> {
    assertQueueName(name);
    if (
      options.pollingIntervalSeconds !== undefined &&
      (!Number.isFinite(options.pollingIntervalSeconds) ||
        options.pollingIntervalSeconds < 0.5 ||
        options.pollingIntervalSeconds > 60)
    )
      throw new Error('任务轮询间隔须为0.5～60秒');
    if (
      options.localConcurrency !== undefined &&
      (!Number.isInteger(options.localConcurrency) ||
        options.localConcurrency < 1 ||
        options.localConcurrency > 16)
    )
      throw new Error('任务本机并发须为1～16');
    if (!this.options.consume) return;
    const entry: DeclaredWorker = {
      name,
      handler: handler as JobHandler<unknown>,
      options: { ...options },
    };
    if (!this.ready) {
      this.declaredWorkers.push(entry);
      return;
    }
    await this.startWorker(entry.name, entry.handler, entry.options);
    this.declaredWorkers.push(entry);
    this.registeredWorkers.add(entry);
  }

  /**
   * 登记定时任务（cron 表达式，按 tz 时区解释，默认北京时间）。到点由 pg-boss 投递一个同名任务，
   * 处理函数仍用 work() 登记。只在消费任务的进程（APP_ROLE = worker / all）生效。
   * 注意：触发时刻由 pg-boss 按真实时间计算，不受平台时钟（TestClock）影响；处理函数里取「现在」仍用平台时钟。
   */
  async schedule(name: string, cron: string, options: ScheduleOptions = {}): Promise<void> {
    assertQueueName(name);
    if (!this.options.consume) return;
    const entry: DeclaredSchedule = { name, cron, options: { ...options } };
    if (!this.ready) {
      this.declaredSchedules.push(entry);
      return;
    }
    await this.startSchedule(entry.name, entry.cron, entry.options);
    this.declaredSchedules.push(entry);
    this.registeredSchedules.add(entry);
  }

  private async startSchedule(
    name: string,
    cron: string,
    { tz = 'Asia/Shanghai', notify, retryLimit }: ScheduleOptions,
  ): Promise<void> {
    await this.ensureQueue(name);
    // Upgrade existing queues as well as new ones. Other queues retain their configured poll cadence.
    if (notify !== undefined && (await this.boss.getQueue(name))?.notify !== notify)
      await this.boss.updateQueue(name, { notify });
    await this.boss.schedule(name, cron, null, {
      tz,
      ...(retryLimit === undefined ? {} : { retryLimit }),
    });
  }

  /** 按 ID 查任务（测试与排查用）。 */
  async findJob(name: string, id: string): Promise<{ id: string; state: string } | null> {
    await this.ensureQueue(name);
    const jobs = await this.boss.findJobs(name, { id });
    const job = jobs[0];
    return job ? { id: job.id, state: job.state } : null;
  }

  private async startWorker(
    name: string,
    handler: JobHandler<unknown>,
    options: JobWorkerOptions,
  ): Promise<void> {
    await this.ensureQueue(name);
    await this.boss.work(name, { batchSize: 1, ...options }, async (jobs) => {
      for (const job of jobs) {
        await runWithLogContext({ jobId: job.id }, () =>
          handler({ id: job.id, name: job.name, data: job.data }),
        );
      }
    });
  }

  private async ensureQueue(name: string): Promise<void> {
    assertQueueName(name);
    if (this.knownQueues.has(name)) return;
    if (!this.bossConnected) throw new Error('任务队列尚未启动（JobQueue.start）');
    const existing = await this.boss.getQueue(name);
    if (!existing) {
      try {
        await this.boss.createQueue(
          name,
          this.statelyQueues.has(name) ? { policy: 'stately' } : {},
        );
      } catch (error) {
        // 另一个进程可能同时创建了同名队列
        if (!(await this.boss.getQueue(name))) throw error;
      }
    }
    this.knownQueues.add(name);
  }
}

function assertQueueName(name: string): void {
  if (!QUEUE_NAME.test(name)) {
    throw new Error(`队列名 ${name} 不合法，应为「模块.动作」，例如 ai.generate_reply`);
  }
}

/** 让 pg-boss 在我们的事务连接上执行 SQL。 */
function txAdapter(tx: DbTx): IDatabase {
  return {
    executeSql: async (text, values) => {
      const result = await tx.query(text, values);
      return { rows: result.rows };
    },
  };
}
