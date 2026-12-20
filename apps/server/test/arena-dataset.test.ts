import { describe, expect, it, vi } from 'vitest';
import {
  fetchArenaDataset,
  bestArenaRanks,
  normalizeArenaName,
  relativeRanks,
  suggestArenaNames,
} from '../src/modules/model-access/testing.js';

const raw = (index: number, category = 'other') => ({
  model_name: `Example Model ${index}`,
  organization: 'Example',
  rank: index + 1,
  rating: 1500,
  rating_lower: 1490,
  rating_upper: 1510,
  vote_count: 100,
  category,
  leaderboard_publish_date: '2026-10-20',
});
function page(offset: number, total: number, make = raw) {
  return {
    num_rows_total: total,
    num_rows_per_page: 100,
    partial: false,
    rows: Array.from({ length: Math.min(100, total - offset) }, (_, i) => ({
      row_idx: offset + i,
      row: make(offset + i),
      truncated_cells: [],
    })),
  };
}
function fixture(total = 201) {
  return vi.fn(async (url: string) => {
    const offset = Number(new URL(url).searchParams.get('offset'));
    return viewerPage(
      page(offset, total, (index) => raw(index, index === 200 ? 'overall' : 'other')),
    );
  });
}
function viewerPage(body: unknown, init?: ResponseInit) {
  return Response.json(body, init ?? { headers: { 'x-revision': 'a'.repeat(40) } });
}
const noDelay = { pageIntervalMs: 0 };

describe('official Dataset Viewer adapter', () => {
  it('fetches the complete split before filtering overall, including a final short page', async () => {
    const fetcher = fixture();
    const result = await fetchArenaDataset(fetcher, noDelay);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(result.totalRows).toBe(201);
    expect(result.publishedAt).toBe('2026-10-20');
    expect(result.entries).toEqual([
      {
        name: 'Example Model 200',
        rank: 201,
        organization: 'Example',
        rating: 1500,
        ratingLower: 1490,
        ratingUpper: 1510,
        voteCount: 100,
        publishedAt: '2026-10-20',
      },
    ]);
    expect(result.sourceUrl).toBe('https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset');
    const init = fetcher.mock.calls[0];
    expect(init?.[0]).toContain('config=text_style_control&split=latest');
  });
  it('reuses only a validated identical official revision and row count', async () => {
    const revision = 'a'.repeat(40);
    const read = vi.fn(async (url: string) => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      return viewerPage(
        page(offset, 101, (i) => raw(i, i === 100 ? 'overall' : 'other')),
        { headers: { 'x-revision': revision } },
      );
    });
    expect(await fetchArenaDataset(read, noDelay, { revision, totalRows: 101 })).toBe('unchanged');
    expect(read).toHaveBeenCalledTimes(1);
    for (const old of [
      { revision: 'b'.repeat(40), totalRows: 101 },
      { revision, totalRows: 100 },
    ]) {
      read.mockClear();
      expect(await fetchArenaDataset(read, noDelay, old)).toMatchObject({
        revision,
        totalRows: 101,
        entries: [{ name: 'Example Model 100' }],
      });
      expect(read).toHaveBeenCalledTimes(2);
    }
    await expect(
      fetchArenaDataset(
        async () =>
          viewerPage({ ...page(0, 101), partial: true }, { headers: { 'x-revision': revision } }),
        noDelay,
        { revision, totalRows: 101 },
      ),
    ).rejects.toThrow('分页不完整');
  });
  it('does not stop after finding overall in the first page', async () => {
    const fetcher = vi.fn(async (url: string) => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      return viewerPage(page(offset, 101, (i) => raw(i, i === 0 ? 'overall' : 'other')));
    });
    expect((await fetchArenaDataset(fetcher, noDelay)).entries).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each(['partial', 'short', 'gap', 'truncated', 'changedTotal'])(
    'rejects %s pages atomically',
    async (failure) => {
      const fetcher = vi.fn(async (url: string) => {
        const offset = Number(new URL(url).searchParams.get('offset'));
        const value = page(offset, 101, (i) => raw(i, 'overall'));
        if (offset === 100) {
          if (failure === 'partial') value.partial = true;
          if (failure === 'short') value.rows = [];
          if (failure === 'gap') value.rows[0]!.row_idx = 99;
          if (failure === 'truncated')
            (value.rows[0]!.truncated_cells as unknown[]) = ['model_name'];
          if (failure === 'changedTotal') value.num_rows_total = 102;
        }
        return viewerPage(value);
      });
      await expect(fetchArenaDataset(fetcher, noDelay)).rejects.toThrow();
    },
  );
  it('rejects a dataset revision change even if the row count stays constant', async () => {
    const fetcher = vi.fn(async (url: string) => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      return viewerPage(
        page(offset, 101, (i) => raw(i, 'overall')),
        { headers: { 'x-revision': offset ? 'b'.repeat(40) : 'a'.repeat(40) } },
      );
    });
    await expect(fetchArenaDataset(fetcher, noDelay)).rejects.toThrow('版本');
  });
  it('requires an official revision on every successful page', async () => {
    await expect(fetchArenaDataset(async () => Response.json(page(0, 1)), noDelay)).rejects.toThrow(
      '版本缺失',
    );
  });
  it('rejects a mixed date on a non-overall page', async () => {
    const fetcher = async (url: string) => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      return viewerPage(
        page(offset, 101, (index) => ({
          ...raw(index, index === 0 ? 'overall' : 'other'),
          leaderboard_publish_date: offset ? '2026-10-19' : '2026-10-20',
        })),
      );
    };
    await expect(fetchArenaDataset(fetcher, noDelay)).rejects.toThrow('混合发布日期');
  });
  it('rejects 429 without retrying or returning partial entries', async () => {
    const fetcher = vi.fn(async () => new Response('limited', { status: 429 }));
    await expect(
      fetchArenaDataset(fetcher, { ...noDelay, maxRateLimitRetries: 0 }),
    ).rejects.toThrow('限流');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('uses bounded Retry-After backoff before retrying a throttled page', async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(
          new Response('limited', { status: 429, headers: { 'Retry-After': '0' } }),
        )
        .mockResolvedValueOnce(viewerPage(page(0, 1, (i) => raw(i, 'overall'))));
      const pending = fetchArenaDataset(fetcher, noDelay);
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await pending).entries).toHaveLength(1);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it('rejects a Retry-After exceeding the bounded refresh budget', async () => {
    const fetcher = vi.fn(
      async () => new Response('limited', { status: 429, headers: { 'Retry-After': '3600' } }),
    );
    await expect(fetchArenaDataset(fetcher, noDelay)).rejects.toThrow('限流');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([502, 503, 504])('bounds HTTP %i retries to 2s and 5s backoff', async (status) => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn(async () => new Response('transient', { status }));
      const pending = expect(fetchArenaDataset(fetcher, noDelay)).rejects.toThrow(`HTTP ${status}`);
      await vi.advanceTimersByTimeAsync(7_000);
      await pending;
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
  it('recovers from one transient HTTP 502 without changing the response', async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(new Response('transient', { status: 502 }))
        .mockResolvedValueOnce(viewerPage(page(0, 1, (i) => raw(i, 'overall'))));
      const pending = fetchArenaDataset(fetcher, noDelay);
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await pending).entries).toHaveLength(1);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it('does not retry other HTTP errors', async () => {
    const fetcher = vi.fn(async () => new Response('bad', { status: 403 }));
    await expect(fetchArenaDataset(fetcher, noDelay)).rejects.toThrow('HTTP 403');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('retries a page whose fetch throws (connection reset) and recovers', async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }))
      .mockResolvedValueOnce(viewerPage(page(0, 1, (i) => raw(i, 'overall'))));
    const result = await fetchArenaDataset(fetcher, {
      ...noDelay,
      transientRetryBackoffMs: [0, 0],
    });
    expect(result.entries).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('retries HTTP 500 like other 5xx and recovers', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response('boom', { status: 500 }))
      .mockResolvedValueOnce(viewerPage(page(0, 1, (i) => raw(i, 'overall'))));
    const result = await fetchArenaDataset(fetcher, {
      ...noDelay,
      transientRetryBackoffMs: [0, 0],
    });
    expect(result.entries).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('bounds fetch-throw retries and records the failing page in the error', async () => {
    const fetcher = vi.fn(async () => {
      throw new TypeError('socket hangup; synthetic secret', { cause: { code: 'ECONNRESET' } });
    });
    await expect(
      fetchArenaDataset(fetcher, { ...noDelay, transientRetryBackoffMs: [0, 0] }),
    ).rejects.toThrow(/连接失败.*offset=0.*ECONNRESET/);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('bounds HTTP 500 retries and records the failing page in the error', async () => {
    const fetcher = vi.fn(async () => new Response('boom', { status: 500 }));
    await expect(
      fetchArenaDataset(fetcher, { ...noDelay, transientRetryBackoffMs: [0, 0] }),
    ).rejects.toThrow(/HTTP 500.*offset=0.*已重试2次/);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('records the failing page offset for invalid pages', async () => {
    const fetcher = vi.fn(async (url: string) => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      const value = page(offset, 201, (i) => raw(i, 'overall'));
      if (offset === 100) value.rows = [];
      return viewerPage(value);
    });
    await expect(fetchArenaDataset(fetcher, noDelay)).rejects.toThrow('offset=100');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('bounds a stalled page using an abort signal', async () => {
    const fetcher = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        }),
    );
    await expect(
      fetchArenaDataset(fetcher, {
        ...noDelay,
        pageTimeoutMs: 10,
        transientRetryBackoffMs: [0, 0],
      }),
    ).rejects.toThrow('超时');
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('rejects an oversized response', async () => {
    await expect(
      fetchArenaDataset(
        async () =>
          new Response('x'.repeat(2_000_001), { headers: { 'x-revision': 'a'.repeat(40) } }),
        noDelay,
      ),
    ).rejects.toThrow('过大');
  });
  it('keeps official same-name rows with distinct ranks and uses the best rank for matching', async () => {
    const sameName = page(0, 2, (i) => ({
      ...raw(i, 'overall'),
      model_name: 'Same Official Model',
      rank: i ? 110 : 116,
      vote_count: i ? 562 : 41_107,
    }));
    const result = await fetchArenaDataset(async () => viewerPage(sameName), noDelay);
    expect(result.entries.map(({ rank, voteCount }) => [rank, voteCount])).toEqual([
      [110, 562],
      [116, 41_107],
    ]);
    expect(bestArenaRanks(result.entries).get(normalizeArenaName('Same Official Model'))).toBe(110);
  });
  it('rejects missing overall, invalid numeric fields, mixed dates, and duplicate model/rank records', async () => {
    await expect(fetchArenaDataset(async () => viewerPage(page(0, 1)), noDelay)).rejects.toThrow(
      'overall',
    );
    for (const row of [
      { ...raw(0, 'overall'), rating: null },
      { ...raw(0, 'overall'), vote_count: -1 },
      { ...raw(0, 'overall'), rating_lower: 1600 },
      { ...raw(0, 'overall'), leaderboard_publish_date: '2026-02-30' },
    ]) {
      await expect(
        fetchArenaDataset(
          async () =>
            viewerPage({ ...page(0, 1), rows: [{ row_idx: 0, row, truncated_cells: [] }] }),
          noDelay,
        ),
      ).rejects.toThrow();
    }
    const mixed = page(0, 2, (i) => ({
      ...raw(i, 'overall'),
      leaderboard_publish_date: i ? '2026-10-21' : '2026-10-20',
    }));
    await expect(fetchArenaDataset(async () => viewerPage(mixed), noDelay)).rejects.toThrow('混合');
    const duplicate = page(0, 2, () => raw(0, 'overall'));
    await expect(fetchArenaDataset(async () => viewerPage(duplicate), noDelay)).rejects.toThrow(
      '重复',
    );
  });
});

describe('precise Arena matching and relative ranking', () => {
  it('folds explicit thinking levels and selects the best rank regardless of input order', () => {
    const entries = [
      { name: 'Gemini 4 Argon (High)', rank: 1 },
      { name: 'Gemini 4 Argon (Low)', rank: 40 },
      { name: 'Gemini 4 Argon (Medium)', rank: 5 },
    ];
    expect(bestArenaRanks(entries).get(normalizeArenaName('Gemini 4 Argon'))).toBe(1);
    expect(bestArenaRanks([...entries].reverse()).get(normalizeArenaName('Gemini 4 Argon'))).toBe(
      1,
    );
    expect(entries).toHaveLength(3); // Matching must not discard raw source variants.
    expect(normalizeArenaName(' Model-X-thinking-high ')).toBe('model x');
    expect(normalizeArenaName('Model-X (reasoning: low)')).toBe('model x');
  });
  it('matches upstream ids to Arena display names without a manual mapping field', () => {
    expect(normalizeArenaName('gemini-4-argon-high')).toBe(
      normalizeArenaName('Gemini 4 Argon (High)'),
    );
    expect(normalizeArenaName('gpt-6.1-sol-max')).toBe(normalizeArenaName('GPT-6.1 Sol (Max)'));
    expect(normalizeArenaName('claude-opus-5.5-xhigh')).toBe(
      normalizeArenaName('Claude Opus 5.5 (xHigh)'),
    );
    // Dated / different versions stay separate; the admin can map an exception manually.
    expect(normalizeArenaName('deepseek-v4.1-flash-max')).not.toBe(
      normalizeArenaName('DeepSeek-V4.1-Flash-20260910 (Max)'),
    );
  });
  it('suggests likely Arena names for manual correction without auto-applying', () => {
    const entries = [
      { name: 'MiMo-V2.6-Pro', rank: 27 },
      { name: 'DeepSeek-V4.1-Flash-20260910 (Max)', rank: 36 },
      { name: 'GPT-6.1 Sol (Max)', rank: 28 },
    ];
    expect(suggestArenaNames('MiMo V2.6 Flash', entries, 3)[0]?.name).toBe('MiMo-V2.6-Pro');
    expect(suggestArenaNames('DeepSeek V4.1 Flash', entries, 3)[0]?.name).toBe(
      'DeepSeek-V4.1-Flash-20260910 (Max)',
    );
    expect(suggestArenaNames('私密模型', entries, 3)).toEqual([]);
  });
  it('folds explicit effort and thinking budget while preserving date/version tokens', () => {
    expect(normalizeArenaName('Claude Opus 4.5 (High, 32K, 20251101)')).toBe(
      'claude opus 4.5 (20251101)',
    );
    expect(normalizeArenaName('Claude Opus 4.1 (Thinking 16K, 20250805)')).toBe(
      'claude opus 4.1 (20250805)',
    );
    expect(normalizeArenaName('Grok 4.20 Beta (Reasoning, 0309)')).toBe('grok 4.20 beta (0309)');
    expect(normalizeArenaName('Gemini 2.5 Flash-Lite Preview (Non-Thinking, 09-2025)')).toBe(
      'gemini 2.5 flash lite preview (09 2025)',
    );
    expect(normalizeArenaName('Qwen3-235B-A22B-Thinking (2507)')).toBe('qwen3 235b a22b (2507)');
    expect(normalizeArenaName('Grok 4 Fast (Non-Reasoning)')).toBe(
      normalizeArenaName('Grok 4 Fast (Reasoning)'),
    );
    expect(normalizeArenaName('Model (32K)')).toBe('model (32k)');
    expect(normalizeArenaName('Model (High, 20260101)')).not.toBe(
      normalizeArenaName('Model (High, 20260102)'),
    );
  });
  it('does not mix different versions, Pro, Flash, dates, or unrelated suffixes', () => {
    for (const other of [
      'Gemini 4 Flash',
      'Gemini 4 Pro',
      'Gemini 3',
      'Gemini 4-20261020',
      'Gemini 4 (Preview)',
    ])
      expect(normalizeArenaName(other)).not.toBe(normalizeArenaName('Gemini 4'));
    expect(
      bestArenaRanks([{ name: 'Gemini 4 Pro (High)', rank: 1 }]).get(
        normalizeArenaName('Gemini 4 Flash'),
      ),
    ).toBeUndefined();
  });
  it('ranks only the configured visible set continuously and excludes unknown rows', () => {
    expect([
      ...relativeRanks([
        { key: 'known-b', rank: 70 },
        { key: 'missing', rank: null },
        { key: 'known-a', rank: 2 },
      ]),
    ]).toEqual([
      ['known-a', 1],
      ['known-b', 2],
    ]);
  });
});

it('preserves an empty organization supplied by the real official dataset without inventing one', async () => {
  const row = {
    ...raw(0, 'overall'),
    model_name: 'Trinity Large Preview',
    organization: '',
    rank: 191,
    rating: 1378.6057840901972,
    rating_lower: 1374.348359039513,
    rating_upper: 1382.8632091408813,
    vote_count: 31261,
  };
  const response = { ...page(0, 1), rows: [{ row_idx: 0, row, truncated_cells: [] }] };
  const result = await fetchArenaDataset(async () => viewerPage(response), noDelay);
  expect(result.entries[0]).toMatchObject({
    name: 'Trinity Large Preview',
    organization: '',
    rank: 191,
  });
  await expect(
    fetchArenaDataset(
      async () =>
        viewerPage({
          ...response,
          rows: [{ row_idx: 0, row: { ...row, organization: null }, truncated_cells: [] }],
        }),
      noDelay,
    ),
  ).rejects.toThrow('organization');
});
