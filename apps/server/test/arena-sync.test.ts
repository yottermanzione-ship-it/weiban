import { describe, expect, it, vi } from 'vitest';
import {
  LeaderboardService,
  REFRESH_LEADERBOARD_JOB,
} from '../src/modules/model-access/testing.js';
import type { LeaderboardSnapshot } from '../src/modules/model-access/testing.js';
import type { ArenaDataset } from '../src/modules/model-access/testing.js';

const dataset: ArenaDataset = {
  entries: [
    {
      name: 'Model (High)',
      rank: 7,
      organization: 'Org',
      rating: 1500,
      ratingLower: 1490,
      ratingUpper: 1510,
      voteCount: 20,
      publishedAt: '2026-10-20',
    },
  ],
  publishedAt: '2026-10-20',
  sourceUrl: 'https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset',
  totalRows: 11066,
};
function harness(
  fetcher: (verified?: {
    revision: string;
    totalRows: number;
  }) => Promise<ArenaDataset | 'unchanged'>,
  initial: LeaderboardSnapshot | null = null,
) {
  let snapshot = initial;
  let locked = true;
  let lease: unknown = null;
  const saved: LeaderboardSnapshot[] = [];
  const tx = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked }] };
      if (sql.startsWith('SELECT value')) return { rows: lease ? [{ value: lease }] : [] };
      if (sql.includes('INSERT INTO model_access.settings'))
        lease = JSON.parse(String(values?.[1]));
      return { rows: [] };
    }),
    db: {
      insert: () => ({
        values: (row: { value: LeaderboardSnapshot }) => ({
          onConflictDoUpdate: async () => {
            snapshot = row.value;
            saved.push(row.value);
          },
        }),
      }),
    },
  };
  const database = {
    transaction: async <T>(work: (t: typeof tx) => Promise<T>) => work(tx),
    query: async () => {
      lease = null;
      return { rows: [] };
    },
  };
  const clock = {
    now: () => new Date('2026-10-22T10:00:00Z'),
    nowMs: () => Date.parse('2026-10-22T10:00:00Z'),
  };
  const jobs = {
    send: vi.fn(async () => 'queued-job'),
    work: vi.fn(async (_name: string, _handler: unknown) => undefined),
    schedule: vi.fn(async () => undefined),
  };
  const catalog = {
    leaderboardSnapshot: async () => snapshot,
    leaderboardSource: async () => ({
      label: 'Arena',
      url: 'https://arena.ai/leaderboard/chat/text',
      asOf: null,
    }),
  };
  const service = new LeaderboardService(
    database as never,
    clock as never,
    { record: vi.fn(async () => undefined) } as never,
    jobs as never,
    catalog as never,
    fetcher,
  );
  vi.spyOn(service, 'status').mockResolvedValue({} as never);
  return {
    service,
    saved,
    jobs,
    setLocked: (value: boolean) => {
      locked = value;
    },
  };
}
const old: LeaderboardSnapshot = {
  fetchedAt: '2026-10-21T10:00:00Z',
  method: 'fetch',
  sourceUrl: dataset.sourceUrl,
  entries: [{ name: 'Old Model', rank: 1 }],
  publishedAt: '2026-10-19',
  totalRows: 10000,
  previousEntries: [],
  lastAttemptAt: '2026-10-21T10:00:00Z',
  lastError: null,
};

describe('Arena snapshot refresh coordinator', () => {
  it('registers the existing job on a six-hour schedule', async () => {
    const h = harness(async () => dataset);
    await h.service.onModuleInit();
    expect(h.jobs.schedule).toHaveBeenCalledWith(REFRESH_LEADERBOARD_JOB, '20 */6 * * *', {
      tz: 'Asia/Shanghai',
      retryLimit: 0,
    });
  });
  it('keeps the entire last valid snapshot on rate-limit/network failure', async () => {
    const h = harness(async () => {
      throw new Error('HTTP 429');
    }, old);
    await expect(h.service.refresh()).rejects.toThrow('同步失败');
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0]).toMatchObject({
      entries: old.entries,
      fetchedAt: old.fetchedAt,
      publishedAt: old.publishedAt,
      sourceUrl: old.sourceUrl,
      totalRows: old.totalRows,
      lastError: 'HTTP 429',
      lastOutcome: 'failed',
      lastAttemptAt: '2026-10-22T10:00:00.000Z',
    });
  });
  it('records a successful revision check without replacing history or publication time', async () => {
    const verified = {
      ...old,
      revision: 'a'.repeat(40),
      previousEntries: [{ name: 'Earlier', rank: 2 }],
      lastError: 'temporary',
    };
    const fetcher = vi.fn(async () => 'unchanged' as const);
    const h = harness(fetcher, verified);
    await h.service.refresh();
    expect(fetcher).toHaveBeenCalledWith({
      revision: verified.revision,
      totalRows: verified.totalRows,
    });
    expect(h.saved[0]).toEqual({
      ...verified,
      lastAttemptAt: '2026-10-22T10:00:00.000Z',
      lastError: null,
      lastOutcome: 'unchanged',
    });
  });
  it('merges concurrent scheduled refreshes into one request', async () => {
    let finish!: (value: ArenaDataset) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<ArenaDataset>((resolve) => {
          finish = resolve;
        }),
    );
    const h = harness(fetcher, old);
    const first = h.service.refresh();
    const second = h.service.refresh();
    expect(second).toBe(first);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    finish(dataset);
    await first;
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0]?.entries).toEqual(dataset.entries);
    expect(h.saved[0]?.previousEntries).toEqual(old.entries);
  });
  it('does not fetch or overwrite when another instance owns the advisory lock', async () => {
    const fetcher = vi.fn(async () => dataset);
    const h = harness(fetcher, old);
    h.setLocked(false);
    await expect(h.service.refresh()).resolves.toBe('skipped');
    expect(fetcher).not.toHaveBeenCalled();
    expect(h.saved).toHaveLength(0);
  });
  it('respects the refresh cooldown including after failures', async () => {
    const fetcher = vi.fn(async () => dataset);
    const h = harness(fetcher, { ...old, lastAttemptAt: '2026-10-22T09:59:30Z', lastError: '429' });
    await expect(h.service.refresh()).rejects.toThrow('冷却期');
    expect(fetcher).not.toHaveBeenCalled();
    expect(h.saved).toHaveLength(0);
  });
  it('rejects a stale official publication without destroying a newer snapshot', async () => {
    const h = harness(async () => dataset, { ...old, publishedAt: '2026-10-21' });
    await expect(h.service.refresh()).rejects.toThrow('同步失败');
    expect(h.saved[0]?.publishedAt).toBe('2026-10-21');
    expect(h.saved[0]?.entries).toEqual(old.entries);
    expect(h.saved[0]?.lastError).toContain('早于');
  });
});

it('lets the queue worker observe a failed sync after persisting the snapshot state', async () => {
  const h = harness(async () => {
    throw new Error('first page timeout');
  }, old);
  await h.service.onModuleInit();
  const handler = h.jobs.work.mock.calls[0]?.[1] as unknown as (job: {
    data: { adminId?: string } | null;
  }) => Promise<void>;
  await handler({ data: { adminId: 'old-manual-job' } });
  expect(h.saved).toHaveLength(0);
  await expect(handler({ data: null })).rejects.toThrow('同步失败');
  expect(h.saved[0]).toMatchObject({ lastOutcome: 'failed', fetchedAt: old.fetchedAt });
});
