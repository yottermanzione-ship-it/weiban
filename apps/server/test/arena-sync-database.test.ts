import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  CatalogService,
  LeaderboardService,
  fetchArenaDataset,
  REFRESH_LEADERBOARD_JOB,
  type ArenaDataset,
  type LeaderboardSnapshot,
} from '../src/modules/model-access/testing.js';
import { AuditLog, Database, JobQueue, TestClock, createLogger } from '../src/platform/index.js';
import { describeDb, requireTestDatabaseUrl, resetTestDatabase, withClient } from './support/db.js';

const dataset: ArenaDataset = {
  entries: [
    {
      name: 'Synthetic Model',
      rank: 1,
      organization: 'Test',
      rating: 100,
      ratingLower: 90,
      ratingUpper: 110,
      voteCount: 20,
      publishedAt: '2026-11-05',
    },
  ],
  publishedAt: '2026-11-05',
  sourceUrl: 'https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset',
  revision: 'a'.repeat(40),
  totalRows: 1,
};
const old: LeaderboardSnapshot = {
  fetchedAt: '2026-11-04T00:00:00Z',
  method: 'fetch',
  sourceUrl: dataset.sourceUrl,
  entries: [{ name: 'Old Synthetic Model', rank: 1 }],
  publishedAt: '2026-11-04',
  totalRows: 1,
  previousEntries: [],
  lastAttemptAt: '2026-11-04T00:00:00Z',
  lastError: null,
};

describeDb('Arena refresh with real database transactions', () => {
  let db: Database;
  let clock: TestClock;
  let catalog: CatalogService;
  beforeAll(async () => {
    await resetTestDatabase();
    db = new Database({ url: requireTestDatabaseUrl(), poolMax: 3 });
    catalog = Object.assign(Object.create(CatalogService.prototype), { database: db });
  });
  afterAll(async () => {
    await db?.close();
  });
  beforeEach(async () => {
    clock = new TestClock('2026-11-05T12:00:00Z');
    await db.query('DELETE FROM model_access.settings');
    await db.query('DELETE FROM platform.audit_log');
    await db.query('INSERT INTO model_access.settings(key,value,updated_at) VALUES ($1,$2,$3)', [
      'leaderboard_snapshot',
      JSON.stringify(old),
      clock.now(),
    ]);
  });
  function service(fetcher: () => Promise<ArenaDataset | 'unchanged'>, jobs = {} as JobQueue) {
    return new LeaderboardService(db, clock, new AuditLog(db, clock), jobs, catalog, fetcher);
  }
  function deferredFetch() {
    let finish!: (value: ArenaDataset) => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fetcher = vi.fn(
      () =>
        new Promise<ArenaDataset>((resolve) => {
          finish = resolve;
          started();
        }),
    );
    return { fetcher, entered, finish: () => finish(dataset) };
  }
  it('does not hold an idle transaction while waiting for the external dataset', async () => {
    const fetch = deferredFetch();
    const refresh = service(fetch.fetcher).refresh(null);
    try {
      await fetch.entered;
      const idle = await withClient(
        async (client) =>
          (
            await client.query<{ count: number }>(
              "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND application_name='weiban-server' AND state='idle in transaction'",
            )
          ).rows[0]!.count,
      );
      expect(idle).toBe(0);
    } finally {
      fetch.finish();
      await refresh;
    }
    expect((await catalog.leaderboardSnapshot())?.entries).toEqual(dataset.entries);
  });

  it('can refresh and import with a single connection because reads share the transaction', async () => {
    const single = new Database({ url: requireTestDatabaseUrl(), poolMax: 1 });
    const scopedCatalog: CatalogService = Object.assign(Object.create(CatalogService.prototype), {
      database: single,
    });
    const refresh = new LeaderboardService(
      single,
      clock,
      new AuditLog(single, clock),
      {} as never,
      scopedCatalog,
      async () => dataset,
    );
    try {
      await refresh.refresh(null);
      expect((await scopedCatalog.leaderboardSnapshot())?.entries).toEqual(dataset.entries);
      await refresh.importText(
        '00000000-0000-4000-8000-000000000001',
        'rank,model\n1,Imported Model',
      );
      expect((await scopedCatalog.leaderboardSnapshot())?.method).toBe('paste');
    } finally {
      await single.close();
    }
  });

  it('excludes another instance and manual import for the entire external fetch', async () => {
    const fetch = deferredFetch();
    const refresh = service(fetch.fetcher).refresh(null);
    const otherFetch = vi.fn(async () => dataset);
    try {
      await fetch.entered;
      await expect(service(otherFetch).refresh(null)).rejects.toThrow('正在刷新');
      await expect(
        service(otherFetch).importText(
          '00000000-0000-4000-8000-000000000001',
          'rank,model\n1,Imported Model',
        ),
      ).rejects.toThrow('正在刷新');
      expect(otherFetch).not.toHaveBeenCalled();
    } finally {
      fetch.finish();
      await refresh;
    }
    expect((await catalog.leaderboardSnapshot())?.entries).toEqual(dataset.entries);
  });

  it('fences a late worker after another instance takes over an expired lease', async () => {
    const first = deferredFetch();
    const second = deferredFetch();
    const oldRefresh = service(first.fetcher).refresh(null);
    await first.entered;
    clock.advance(11 * 60_000);
    const newRefresh = service(second.fetcher).refresh(null);
    try {
      await second.entered;
      first.finish();
      await expect(oldRefresh).rejects.toThrow('已过期');
      // 旧任务的清理不得删除新任务的租约。
      await expect(service(async () => dataset).refresh(null)).rejects.toThrow('正在刷新');
    } finally {
      first.finish();
      second.finish();
      await oldRefresh.catch(() => undefined);
      await newRefresh;
    }
    expect((await catalog.leaderboardSnapshot())?.entries).toEqual(dataset.entries);
    const audit = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM platform.audit_log',
    );
    expect(audit.rows[0]?.count).toBe(1);
  });

  it('does not overwrite manual import when the old fetch returns after lease expiry', async () => {
    const fetch = deferredFetch();
    const refresh = service(fetch.fetcher).refresh(null);
    try {
      await fetch.entered;
      clock.advance(11 * 60_000);
      await service(async () => dataset).importText(
        '00000000-0000-4000-8000-000000000001',
        'rank,model\n1,Imported Model',
      );
      fetch.finish();
      await expect(refresh).rejects.toThrow('已过期');
    } finally {
      fetch.finish();
      await refresh.catch(() => undefined);
    }
    expect(await catalog.leaderboardSnapshot()).toMatchObject({
      method: 'paste',
      entries: [{ name: 'Imported Model', rank: 1 }],
    });
  });

  it('reads a historical import and preserves it when the official first page times out', async () => {
    const legacy = {
      ...old,
      method: 'paste',
      publishedAt: null,
      entries: [{ name: 'Imported Model', rank: 3 }],
    };
    await db.query('UPDATE model_access.settings SET value = $1 WHERE key = $2', [
      JSON.stringify(legacy),
      'leaderboard_snapshot',
    ]);
    expect((await catalog.arenaRanks()).rankOf('Imported Model')).toBe(3);
    const legacyStatus = await service(async () => dataset).status();
    expect(legacyStatus.snapshot).toMatchObject({ method: 'paste', entries: 1 });
    await expect(
      service(async () => {
        throw new Error('Arena 第1页连接超时');
      }).refresh(null),
    ).rejects.toThrow('同步失败');
    expect(await catalog.leaderboardSnapshot()).toMatchObject({
      ...legacy,
      lastAttemptAt: clock.now().toISOString(),
      lastError: 'Arena 第1页连接超时',
    });
    clock.advance(60_001);
    await expect(service(async () => dataset).refresh(null)).resolves.toBeDefined();
    expect(await catalog.leaderboardSnapshot()).toMatchObject({
      method: 'fetch',
      entries: dataset.entries,
      previousEntries: [],
    });
  });

  it('persists failure and cooldown while retaining the complete last valid snapshot', async () => {
    await expect(
      service(async () => {
        throw new Error('Synthetic provider timeout');
      }).refresh(null),
    ).rejects.toThrow('同步失败');
    expect(await catalog.leaderboardSnapshot()).toMatchObject({
      ...old,
      lastAttemptAt: clock.now().toISOString(),
      lastError: 'Synthetic provider timeout',
    });
    const fetcher = vi.fn(async () => dataset);
    await expect(service(fetcher).refresh(null)).rejects.toThrow('冷却期');
    expect(fetcher).not.toHaveBeenCalled();
    clock.advance(60_001);
    await service(fetcher).refresh(null);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await catalog.leaderboardSnapshot()).toMatchObject({
      entries: dataset.entries,
      lastError: null,
    });
  });

  it('marks the real queued job failed after a first-page timeout and commits the diagnostic', async () => {
    const jobs = new JobQueue({
      databaseUrl: requireTestDatabaseUrl(),
      clock,
      logger: createLogger({ level: 'silent' }),
      consume: true,
    });
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const signal = init.signal!;
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      throw new Error('unreachable');
    });
    const leaderboard = service(
      () =>
        fetchArenaDataset(fetcher, {
          pageTimeoutMs: 10,
          transientRetryBackoffMs: [0],
        }),
      jobs,
    );
    await leaderboard.onModuleInit();
    await jobs.start();
    try {
      const job = (await jobs.send(REFRESH_LEADERBOARD_JOB, {}, { retryLimit: 0 }))!;
      await vi.waitFor(
        async () => {
          expect((await jobs.findJob(REFRESH_LEADERBOARD_JOB, job))?.state).toBe('failed');
        },
        { timeout: 10_000, interval: 150 },
      );
      expect(fetcher).toHaveBeenCalledTimes(3);
      const status = await leaderboard.status();
      expect(status.lastError).toMatch(/第1页.*已重试2次.*请求超时/);
      expect(status.snapshot?.fetchedAt).toBe(old.fetchedAt);
      const schedule = await db.query<{ retry: string; cron: string; timezone: string }>(
        "SELECT options->>'retryLimit' AS retry, cron, timezone FROM pgboss.schedule WHERE name=$1",
        [REFRESH_LEADERBOARD_JOB],
      );
      expect(schedule.rows[0]).toMatchObject({
        retry: '0',
        cron: '20 */6 * * *',
        timezone: 'Asia/Shanghai',
      });
    } finally {
      await jobs.stop();
    }
  }, 25_000);

  it('retains the last official snapshot with a specific diagnostic after bounded body retries', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"rows":'));
            },
          }),
          { headers: { 'x-revision': 'c'.repeat(40) } },
        ),
    );
    const leaderboard = service(() =>
      fetchArenaDataset(fetcher, {
        pageTimeoutMs: 20,
        transientRetryBackoffMs: [0],
      }),
    );
    // The real HTTP tests cover socket aborts; this stream also checks cancellation when an adapter ignores the signal.
    const keepAlive = setTimeout(() => {}, 1_000);
    try {
      await expect(leaderboard.refresh(null)).rejects.toThrow('同步失败');
    } finally {
      clearTimeout(keepAlive);
    }
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(await leaderboard.status()).toMatchObject({
      lastError: expect.stringMatching(/第1页.*已重试2次.*正文读取超时/),
      snapshot: { fetchedAt: old.fetchedAt, publishedAt: old.publishedAt },
    });
    expect((await catalog.leaderboardSnapshot())?.entries).toEqual(old.entries);
  });

  it('retains the snapshot on a missing page, distinguishes success, identical payload and stale data', async () => {
    const raw = (index: number) => ({
      row_idx: index,
      truncated_cells: [],
      row: {
        model_name: 'Synthetic Model',
        rank: 1,
        organization: 'Test',
        rating: 100,
        rating_lower: 90,
        rating_upper: 110,
        vote_count: 20,
        leaderboard_publish_date: '2026-11-05',
        category: 'overall',
      },
    });
    const pageFetch = async (url: string) => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      return Response.json(
        {
          rows: offset === 0 ? Array.from({ length: 100 }, (_, i) => raw(i)) : [],
          num_rows_total: 101,
          partial: false,
        },
        { headers: { 'x-revision': 'b'.repeat(40) } },
      );
    };
    const failed = service(() => fetchArenaDataset(pageFetch, { pageIntervalMs: 0 }));
    await expect(failed.refresh(null)).rejects.toThrow('同步失败');
    expect(await failed.status()).toMatchObject({
      lastError: expect.stringContaining('offset=100'),
      snapshot: { fetchedAt: old.fetchedAt, publishedAt: old.publishedAt },
    });
    clock.advance(60_001);
    const updated = service(async () => dataset);
    await expect(updated.refresh(null)).resolves.toBeDefined();
    const afterUpdate = await updated.status();
    expect(afterUpdate).toMatchObject({ lastError: null });
    clock.advance(60_001);
    const unchanged = service(async () => ({ ...dataset, revision: 'b'.repeat(40) }));
    await expect(unchanged.refresh(null)).resolves.toBeDefined();
    expect(await unchanged.status()).toMatchObject({
      lastError: null,
      snapshot: afterUpdate.snapshot,
    });
    expect((await catalog.leaderboardSnapshot())?.revision).toBe('b'.repeat(40));
    clock.advance(60_001);
    const stale = service(async () => ({ ...dataset, publishedAt: '2026-11-04' }));
    await expect(stale.refresh(null)).rejects.toThrow('同步失败');
    expect(await stale.status()).toMatchObject({
      lastError: expect.stringContaining('早于'),
      snapshot: afterUpdate.snapshot,
    });
    const audit = await db.query<{ outcome: string }>(
      "SELECT details->>'outcome' AS outcome FROM platform.audit_log WHERE action='leaderboard.refreshed' ORDER BY occurred_at",
    );
    expect(audit.rows.map(({ outcome }) => outcome)).toEqual([
      'failed',
      'updated',
      'unchanged',
      'failed',
    ]);
  });
});
