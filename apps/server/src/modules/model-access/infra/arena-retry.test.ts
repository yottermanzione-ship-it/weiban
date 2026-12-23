import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArenaDatasetNotReadyError, fetchArenaDataset } from './arena-dataset.js';

function busy(retryAfter?: string, code = 'ResponseNotReady') {
  const headers = new Headers({ 'x-error-code': code });
  if (retryAfter !== undefined) headers.set('retry-after', retryAfter);
  return new Response('not ready', { status: 503, headers });
}
function ready(offset = 0, total = 1, revision = 'a'.repeat(40)) {
  return Response.json(
    {
      num_rows_total: total,
      partial: false,
      rows: Array.from({ length: Math.min(total - offset, 100) }, (_, i) => ({
        row_idx: offset + i,
        truncated_cells: [],
        row: {
          category: offset + i === total - 1 ? 'overall' : 'other',
          model_name: 'Example',
          rank: 1,
          organization: 'Test',
          rating: 10,
          rating_lower: 8,
          rating_upper: 12,
          vote_count: 20,
          leaderboard_publish_date: '2026-12-18',
        },
      })),
    },
    { headers: { 'x-revision': revision } },
  );
}

describe('Arena HTTP 503 retry policy', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T10:04:24Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for the Viewer to finish preparing the dataset beyond two attempts', async () => {
    const start = Date.now();
    const times: number[] = [];
    const fetcher = vi.fn(async () => {
      times.push(Date.now() - start);
      return times.length < 4 ? busy('10') : ready();
    });
    const pending = fetchArenaDataset(fetcher).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(times).toEqual([0, 10_000, 20_000, 30_000]);
    expect(await pending).toMatchObject({ totalRows: 1 });
  });
  it.each([
    '10',
    'Tue, 22 Dec 2026 10:04:34 GMT',
    'Tuesday, 22-Dec-26 10:04:34 GMT',
    'Tue Dec 22 10:04:34 2026',
  ])('also honors ordinary 503 Retry-After %s without extra attempts', async (retryAfter) => {
    const fetcher = vi.fn(async () => busy(retryAfter, 'Unavailable'));
    const pending = fetchArenaDataset(fetcher).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(9999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10001);
    expect(fetcher).toHaveBeenCalledTimes(3);
    const error = await pending;
    expect(error).toMatchObject({
      message: expect.stringMatching(/HTTP 503.*offset=0.*已重试2次/),
    });
    expect(error).not.toBeInstanceOf(ArenaDatasetNotReadyError);
  });
  it.each(['10', '0', undefined, 'Tue, 22 Dec 2026 10:04:23 GMT'])(
    'limits preparation polling for %s to six waits and cancels unread bodies',
    async (retryAfter) => {
      const cancel = vi.fn();
      const fetcher = vi.fn(
        async () =>
          new Response(new ReadableStream({ cancel }), {
            status: 503,
            headers: busy(retryAfter).headers,
          }),
      );
      const pending = fetchArenaDataset(fetcher).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(fetcher).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(1);
      const error = await pending;
      expect(error).toBeInstanceOf(ArenaDatasetNotReadyError);
      expect(error).toMatchObject({
        message: expect.stringMatching(/第1页.*offset=0.*已重试6次.*HTTP 503 ResponseNotReady/),
      });
      expect(fetcher).toHaveBeenCalledTimes(7);
      expect(cancel).toHaveBeenCalledTimes(7);
    },
  );
  it('honors the remaining wait budget across pages and never classifies a later failure as a first-page failure', async () => {
    const offsets: number[] = [];
    const fetcher = vi.fn(async (url: string) => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      offsets.push(offset);
      if (offset === 0 && offsets.length === 2) return ready(0, 101);
      return busy('30');
    });
    const pending = fetchArenaDataset(fetcher, { pageIntervalMs: 0 }).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(offsets).toEqual([0, 0, 100, 100]);
    const error = await pending;
    expect(error).toMatchObject({
      message: expect.stringMatching(/第2页.*offset=100.*已重试1次.*HTTP 503 ResponseNotReady/),
    });
    expect(error).not.toBeInstanceOf(ArenaDatasetNotReadyError);
  });
  it('still validates the revision on a retried second page', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(ready(0, 101))
      .mockResolvedValueOnce(busy('10'))
      .mockResolvedValueOnce(ready(100, 101, 'b'.repeat(40)));
    const pending = expect(fetchArenaDataset(fetcher, { pageIntervalMs: 0 })).rejects.toThrow(
      /版本发生变化.*offset=100/,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it.each(['61', 'Tue, 22 Dec 2026 10:05:25 GMT'])(
    'never shortens an overlong request %s',
    async (retryAfter) => {
      const fetcher = vi.fn(async () => busy(retryAfter));
      await expect(fetchArenaDataset(fetcher)).rejects.toBeInstanceOf(ArenaDatasetNotReadyError);
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );
  it.each([
    'Mon, 22 Dec 2026 10:04:34 GMT',
    'Tue, 22 Dec 2026 10:04:34 GMT, 99',
    '-1',
    '1.5',
    '1e2',
    '10, 120',
    'not a date with a secret',
    '9'.repeat(2000),
  ])('rejects unsafe header %# without echoing it or signaling a fallback', async (retryAfter) => {
    const fetcher = vi.fn(async () => busy(retryAfter));
    const error = await fetchArenaDataset(fetcher).catch((err: unknown) => err);
    expect(error).not.toBeInstanceOf(ArenaDatasetNotReadyError);
    expect(error).toMatchObject({
      message: expect.stringMatching(/Retry-After 无效.*offset=0.*HTTP 503/),
    });
    expect(String(error)).not.toContain(retryAfter);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('includes the completed request time in the sync deadline', async () => {
    const fetcher = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      return busy('10');
    });
    const pending = fetchArenaDataset(fetcher, { syncTimeoutMs: 11_000 }).catch(
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const error = await pending;
    expect(error).toMatchObject({
      message: expect.stringMatching(/同步超时.*已重试0次.*HTTP 503/),
    });
    expect(error).not.toBeInstanceOf(ArenaDatasetNotReadyError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('cancels a pending delay as soon as the overall deadline fires', async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
    try {
      const fetcher = vi.fn(async () => busy('10'));
      const pending = fetchArenaDataset(fetcher).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(500);
      controller.abort();
      const error = await pending;
      expect(error).toMatchObject({
        message: expect.stringMatching(/同步超时.*已重试0次.*HTTP 503/),
      });
      expect(error).not.toBeInstanceOf(ArenaDatasetNotReadyError);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      timeout.mockRestore();
    }
  });
  it('does not misclassify a different final failure or an untrusted error code', async () => {
    for (const final of [
      busy('10', 'ResponseNotReady-fake'),
      new Response('ResponseNotReady', { status: 502 }),
      new Response(null, { status: 403 }),
    ]) {
      const fetcher = vi.fn().mockResolvedValueOnce(busy('10')).mockResolvedValueOnce(final);
      const pending = fetchArenaDataset(fetcher, { maxTransientRetries: 1 }).catch(
        (err: unknown) => err,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      const error = await pending;
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ArenaDatasetNotReadyError);
      expect(String(error)).not.toContain('ResponseNotReady');
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  });
});
