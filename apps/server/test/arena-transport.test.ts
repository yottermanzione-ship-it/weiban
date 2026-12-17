import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { fetchOfficialArenaDataset } from '../src/modules/model-access/testing.js';

const options = { pageIntervalMs: 0, transientRetryBackoffMs: [0], maxTransientRetries: 1 };

describe('Arena controlled egress', () => {
  it('uses a narrow CONNECT to the official host after a direct connection failure', async () => {
    const targets: string[] = [];
    const proxy = createServer();
    proxy.on('connect', (request, socket) => {
      targets.push(request.url ?? '');
      socket.end('HTTP/1.1 502 Proxy Unavailable\r\nContent-Length: 0\r\n\r\n');
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const address = proxy.address() as { port: number };
    const direct = vi.fn(async () => {
      throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
    });
    try {
      await expect(
        fetchOfficialArenaDataset(`http://127.0.0.1:${address.port}`, undefined, direct, options),
      ).rejects.toThrow(/第1页.*已重试1次/);
      expect(direct).toHaveBeenCalledTimes(1);
      expect(targets).toEqual(['datasets-server.huggingface.co:443']);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
  it('does not route TLS errors, redirects or malformed official data to the backup', async () => {
    const blackhole = 'http://127.0.0.1:1';
    const tlsError = vi.fn(async () => {
      throw new TypeError('fetch failed', { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } });
    });
    await expect(
      fetchOfficialArenaDataset(blackhole, undefined, tlsError, options),
    ).rejects.toThrow('UNABLE_TO_VERIFY_LEAF_SIGNATURE');
    expect(tlsError).toHaveBeenCalledTimes(2);
    const redirect = vi.fn(async () => Response.redirect('https://example.invalid/'));
    await expect(
      fetchOfficialArenaDataset(blackhole, undefined, redirect, options),
    ).rejects.toThrow('HTTP 302');
    expect(redirect).toHaveBeenCalledTimes(1);
    const invalid = vi.fn(async () => Response.json({ rows: [], num_rows_total: 42 }));
    await expect(fetchOfficialArenaDataset(blackhole, undefined, invalid, options)).rejects.toThrow(
      '版本缺失',
    );
    expect(invalid).toHaveBeenCalledTimes(1);
  });
  it('rejects unsupported proxy URLs without exposing credentials', async () => {
    const direct = vi.fn();
    await expect(
      fetchOfficialArenaDataset(
        'socks5://synthetic-user:synthetic-secret@localhost:1234',
        undefined,
        direct,
        options,
      ),
    ).rejects.toThrow(/^Arena 备用出站配置无效$/);
    expect(direct).not.toHaveBeenCalled();
  });
});
