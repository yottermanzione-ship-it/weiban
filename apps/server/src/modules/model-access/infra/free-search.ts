import { SystemClock } from '../../../platform/index.js';
import { WebSearchHit } from '@weiban/contracts';
import { z } from 'zod';
import { FREE_GATEWAY_BASE } from '../domain/free-route.js';
import { privateSearchText, publicWebUrl } from '../domain/web-search.js';
import { readSearchJson, type SearchRequestGate } from './deepseek-tools.js';
import { upstreamRequest } from './free-transport.js';
import type { SearchHit } from './media-adapter.js';

const clock = new SystemClock();
const engines = ['parallel-search', 'keenable-search'] as const;
export type PoolEngine = (typeof engines)[number];
const envelope = z.object({ engine: z.enum(engines), results: z.array(z.unknown()).max(50) });
const row = z.object({
  url: z.string().max(2000),
  title: z.string().trim().min(1),
  content: z.string().optional(),
  snippet: z.string().optional(),
  published_date: z.string().nullable().optional(),
});
type Search = {
  query: string;
  maxResults: number;
  needContent?: boolean;
  deadlineAt?: string;
  news?: boolean;
};
type Send = typeof upstreamRequest;

/** 仅检索已通过业务校验的短查询。两家串行，成功就停，保留原搜索服务的超时余量。 */
export async function preferredSearch(
  input: Search,
  apiKey: string,
  allow: SearchRequestGate,
  accept: (hit: SearchHit) => boolean,
  send: Send = upstreamRequest,
): Promise<{ hits: SearchHit[]; engine: PoolEngine } | null> {
  const query = [...input.query.trim()].slice(0, 128).join('');
  if (
    !query ||
    privateSearchText(input.query) ||
    !Number.isInteger(input.maxResults) ||
    input.maxResults < 1
  )
    return null;
  const count = Math.min(10, input.maxResults);
  const end = Math.min(
    clock.nowMs() + 6500,
    input.deadlineAt ? Date.parse(input.deadlineAt) - 1300 : Infinity,
  );
  for (const engine of engines) {
    if (!Number.isFinite(end) || end - clock.nowMs() < 300) return null;
    try {
      if (!(await allow('search'))) return null;
      const left = end - clock.nowMs();
      if (left < 300) return null;
      const response = await send(FREE_GATEWAY_BASE, '/search', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.min(left, 3200)),
        body: JSON.stringify({
          query,
          engine,
          max_results: count,
          include_answer: false,
          topic: input.news ? 'news' : 'general',
        }),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        if ([401, 403].includes(response.status)) return null;
        continue;
      }
      const parsed = envelope.safeParse(await readSearchJson(response));
      if (!parsed.success || parsed.data.engine !== engine) continue;
      const hits: SearchHit[] = [];
      const seen = new Set<string>();
      for (const raw of parsed.data.results) {
        const hit = row.safeParse(raw);
        if (!hit.success) continue;
        const data = hit.data;
        const url = publicWebUrl(data.url);
        if (!url || seen.has(url) || privateSearchText(url)) continue;
        const content = (data.content || data.snippet || '').trim();
        if (input.needContent && !content) continue;
        const item = WebSearchHit.safeParse({
          url,
          title: data.title.slice(0, 300),
          snippet: content.slice(0, 1000),
          ...(input.needContent ? { content: content.slice(0, 20000) } : {}),
          source: new URL(url).hostname.slice(0, 200),
          publishedAt: data.published_date?.slice(0, 40) ?? null,
        });
        if (!item.success || !accept(item.data)) continue;
        seen.add(url);
        hits.push(item.data);
        if (hits.length >= count) break;
      }
      if (hits.length) return { hits, engine };
    } catch {
      /* 无回显，密钥、原始查询和供应商正文不进入日志。 */
    }
  }
  return null;
}
