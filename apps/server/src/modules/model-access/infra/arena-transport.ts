import { Agent, request } from 'node:https';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import {
  ARENA_DATASET_URL,
  fetchArenaDataset,
  type ArenaDataset,
  type DatasetFetch,
  type VerifiedArenaRevision,
} from './arena-dataset.js';

function proxyAgent(value: string): Agent {
  try {
    const proxy = new URL(value);
    if (
      !['http:', 'https:'].includes(proxy.protocol) ||
      proxy.pathname !== '/' ||
      proxy.href.includes('?') ||
      proxy.href.includes('#')
    )
      throw new Error();
    return new Agent({
      proxyEnv: { HTTPS_PROXY: proxy.href },
      keepAlive: true,
      maxSockets: 1,
    });
  } catch {
    throw new Error('Arena 备用出站配置无效');
  }
}

function readViaProxy(agent: Agent, url: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        agent,
        method: 'GET',
        signal: init.signal ?? undefined,
        headers: Object.fromEntries(new Headers(init.headers)),
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value !== undefined)
            headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        }
        if ([204, 205, 304].includes(status)) {
          res.resume();
          resolve(new Response(null, { status, headers }));
          return;
        }
        resolve(
          new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }),
        );
      },
    );
    req.once('error', reject);
    req.end();
  });
}

export async function fetchOfficialArenaDataset(
  proxyUrl?: string,
  verified?: VerifiedArenaRevision,
  direct: DatasetFetch = fetch,
  options: Parameters<typeof fetchArenaDataset>[1] = {},
): Promise<ArenaDataset | 'unchanged'> {
  const agent = proxyUrl ? proxyAgent(proxyUrl) : null;
  let backup: Agent | null = null;
  const fetchPage: DatasetFetch = async (url, init) => {
    if (
      !url.startsWith(ARENA_DATASET_URL) ||
      !/^&offset=\d+&length=100$/.test(url.slice(ARENA_DATASET_URL.length))
    )
      throw new Error('Arena 请求地址无效');
    return backup ? readViaProxy(backup, url, init) : direct(url, init);
  };
  try {
    return await fetchArenaDataset(
      fetchPage,
      {
        ...options,
        onTransientRetry: () => {
          backup = agent;
        },
      },
      verified,
    );
  } finally {
    agent?.destroy();
  }
}
