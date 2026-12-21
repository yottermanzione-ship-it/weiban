import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { fetchArenaDataset } from '../src/modules/model-access/testing.js';

const options = { pageIntervalMs: 0, transientRetryBackoffMs: [0], maxTransientRetries: 1 };

const revision = 'b'.repeat(40);
async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
function page(offset: number, total: number) {
  return {
    num_rows_total: total,
    partial: false,
    rows: Array.from({ length: Math.min(100, total - offset) }, (_, i) => ({
      row_idx: i + offset,
      truncated_cells: [],
      row: {
        model_name: `Fixture Model ${i + offset}`,
        rank: i + offset + 1,
        organization: 'Synthetic',
        rating: 100,
        rating_lower: 90,
        rating_upper: 110,
        vote_count: 7,
        leaderboard_publish_date: '2026-12-15',
        category: 'overall',
      },
    })),
  };
}

describe('Arena Dataset Viewer transport', () => {
  it('rejects TLS errors, redirects or malformed official data without retrying', async () => {
    const tlsError = vi.fn(async () => {
      throw new TypeError('fetch failed', { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } });
    });
    await expect(fetchArenaDataset(tlsError, options)).rejects.toThrow(
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    );
    expect(tlsError).toHaveBeenCalledTimes(1);
    const redirect = vi.fn(async () => Response.redirect('https://example.invalid/'));
    await expect(fetchArenaDataset(redirect, options)).rejects.toThrow('HTTP 302');
    expect(redirect).toHaveBeenCalledTimes(1);
    const invalid = vi.fn(async () => Response.json({ rows: [], num_rows_total: 42 }));
    await expect(fetchArenaDataset(invalid, options)).rejects.toThrow('版本缺失');
    expect(invalid).toHaveBeenCalledTimes(1);
  });
  it.each([0, 100])(
    'retries the affected page after a real HTTP 200 body stall at offset %i',
    async (stallOffset) => {
      const directOffsets: number[] = [];

      const upstream = createServer((req, res) => {
        const offset = Number(new URL(req.url!, 'http://localhost').searchParams.get('offset'));
        directOffsets.push(offset);
        res.writeHead(200, { 'content-type': 'application/json', 'x-revision': revision });
        if (offset === stallOffset) res.write('{"num_rows_total":');
        else res.end(JSON.stringify(page(offset, 101)));
      });
      const upstreamUrl = await listen(upstream);
      try {
        await expect(
          fetchArenaDataset((url, init) => fetch(upstreamUrl + new URL(url).search, init), {
            ...options,
            pageTimeoutMs: 500,
          }),
        ).rejects.toThrow(new RegExp(`offset=${stallOffset}.*已重试1次`));
        expect(directOffsets).toEqual(stallOffset === 0 ? [0, 0] : [0, 100, 100]);
      } finally {
        await close(upstream);
      }
    },
  );

  it('retries a cut body on the same page', async () => {
    const offsets: number[] = [];
    const upstream = createServer((req, res) => {
      const offset = Number(new URL(req.url!, 'http://localhost').searchParams.get('offset'));
      offsets.push(offset);
      res.writeHead(200, { 'content-type': 'application/json', 'x-revision': revision });
      if (offset === 100 && offsets.length === 2) {
        res.write('{"num_rows_total":', () => res.socket?.destroy());
      } else res.end(JSON.stringify(page(offset, 101)));
    });
    const upstreamUrl = await listen(upstream);
    try {
      const result = await fetchArenaDataset(
        (url, init) => fetch(upstreamUrl + new URL(url).search, init),
        options,
      );
      expect(result).toMatchObject({ totalRows: 101, revision, publishedAt: '2026-12-15' });
      expect(offsets).toEqual([0, 100, 100]);
    } finally {
      await close(upstream);
    }
  });

  it('stops on the total deadline, even after the server sent HTTP 200', async () => {
    let directCalls = 0;

    const upstream = createServer((_req, res) => {
      directCalls++;
      res.writeHead(200, { 'content-type': 'application/json', 'x-revision': revision });
      res.write('{"num_rows_total":');
    });
    const upstreamUrl = await listen(upstream);
    try {
      await expect(
        fetchArenaDataset((_url, init) => fetch(upstreamUrl, init), {
          ...options,
          syncTimeoutMs: 500,
          pageTimeoutMs: 5_000,
        }),
      ).rejects.toThrow(/同步超时.*已重试0次.*正文读取超时/);
      expect(directCalls).toBe(1);
    } finally {
      await close(upstream);
    }
  });

  it('rejects corrupt HTTP content encoding without a network retry', async () => {
    const upstream = createServer((_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip', 'x-revision': revision });
      res.end('invalid gzip body');
    });
    const upstreamUrl = await listen(upstream);
    const direct = vi.fn(async (_url: string, init: RequestInit) => fetch(upstreamUrl, init));
    try {
      await expect(fetchArenaDataset(direct, options)).rejects.toThrow('Z_DATA_ERROR');
      expect(direct).toHaveBeenCalledOnce();
    } finally {
      await close(upstream);
    }
  });

  it.each([
    [
      'JSON',
      () => new Response('{bad JSON}', { headers: { 'x-revision': revision } }),
      '不是有效 JSON',
    ],
    [
      'oversize',
      () => new Response('x'.repeat(2_000_001), { headers: { 'x-revision': revision } }),
      '过大',
    ],
    [
      'row index',
      () =>
        Response.json(
          { ...page(0, 1), rows: [{ ...page(0, 1).rows[0], row_idx: 1 }] },
          { headers: { 'x-revision': revision } },
        ),
      '行号缺失',
    ],
    [
      'date',
      () => {
        const body = page(0, 1);
        body.rows[0]!.row.leaderboard_publish_date = 'invalid';
        return Response.json(body, { headers: { 'x-revision': revision } });
      },
      '发布日期无效',
    ],
    [
      'invalid UTF-8 in model name',
      () => {
        const body = new TextEncoder().encode(JSON.stringify(page(0, 1)));
        body[body.indexOf('F'.charCodeAt(0))] = 255;
        return new Response(body, { headers: { 'x-revision': revision } });
      },
      'ERR_ENCODING_INVALID_ENCODED_DATA',
    ],
    ['partial HTTP success', () => new Response(null, { status: 206 }), 'HTTP 206'],
    ['missing revision', () => Response.json(page(0, 1)), '版本缺失'],
  ])('does not retry on %s', async (_case, make, error) => {
    const direct = vi.fn(async () => make());
    await expect(fetchArenaDataset(direct, options)).rejects.toThrow(error);
    expect(direct).toHaveBeenCalledOnce();
  });
});
