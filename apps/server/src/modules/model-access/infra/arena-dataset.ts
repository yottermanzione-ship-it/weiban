/** Official Dataset Viewer adapter. Never scrape HTML or follow configured URLs. */
import { SystemClock, type Clock } from '../../../platform/index.js';
export const ARENA_DATASET_URL =
  'https://datasets-server.huggingface.co/rows?dataset=lmarena-ai%2Fleaderboard-dataset&config=text_style_control&split=latest';
export const ARENA_DATASET_SOURCE =
  'https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset';
const PAGE_SIZE = 100;
const MAX_ROWS = 100_000;
const MAX_PAGE_BYTES = 2_000_000;
const PAGE_TIMEOUT_MS = 20_000;
const SYNC_TIMEOUT_MS = 480_000;
const VIEWER_WAIT_BUDGET_MS = 60_000;
const VIEWER_POLL_INTERVAL_MS = 10_000;

/** 首屏仍在生成，且当前同步已不能继续等待。其他故障不能触发此分类。 */
export class ArenaDatasetNotReadyError extends Error {
  override name = 'ArenaDatasetNotReadyError';
}

/** 只接受十进制秒或 HTTP 日期。Date.parse 单独使用还会把负数、小数等当成日期。 */
function retryAfter503(value: string | null, nowMs: number): number | null {
  if (value === null) return 0;
  if (value.length > 64) return null;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  // RFC 9110 §5.6.7：两种旧式日期也按 UTC 解读，归一后再回读核对日期和星期。
  const rfc850 =
    /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(
      value,
    );
  const asctime =
    /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ( [1-9]|[1-3]\d) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(value);
  if (rfc850) {
    const [, day, date, month, shortYear, time] = rfc850;
    const cutoff = new Date(nowMs);
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() + 50);
    const year = Math.floor(cutoff.getUTCFullYear() / 100) * 100 + Number(shortYear);
    const format = (y: number) => `${day!.slice(0, 3)}, ${date} ${month} ${y} ${time} GMT`;
    value = format(Date.parse(format(year)) > cutoff.getTime() ? year - 100 : year);
  } else if (asctime) {
    const [, day, month, date, time, year] = asctime;
    value = `${day}, ${date!.replace(' ', '0')} ${month} ${year} ${time} GMT`;
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toUTCString() !== value) return null;
  return Math.max(0, time - nowMs);
}

export interface ArenaDatasetEntry {
  name: string;
  rank: number;
  organization: string;
  rating: number;
  ratingLower: number;
  ratingUpper: number;
  voteCount: number;
  publishedAt: string;
}
export interface ArenaDataset {
  entries: ArenaDatasetEntry[];
  publishedAt: string;
  sourceUrl: string;
  totalRows: number;
  revision?: string;
}
export type DatasetFetch = (url: string, init: RequestInit) => Promise<Response>;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Arena 数据结构无效');
  return value as Record<string, unknown>;
}
function text(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > 300)
    throw new Error(`Arena 字段无效：${field}`);
  return value;
}
function number(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new Error(`Arena 字段无效：${field}`);
  return value;
}
function integer(value: unknown, field: string, min: number): number {
  const n = number(value, field);
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`Arena 字段无效：${field}`);
  return n;
}
function publicationDate(value: unknown): string {
  const publishedAt = text(value, 'leaderboard_publish_date');
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(publishedAt) ||
    !Number.isFinite(Date.parse(publishedAt)) ||
    new Date(publishedAt).toISOString().slice(0, 10) !== publishedAt
  )
    throw new Error('Arena 榜单发布日期无效');
  return publishedAt;
}
function entry(row: Record<string, unknown>, publishedAt: string): ArenaDatasetEntry {
  const result = {
    name: text(row.model_name, 'model_name'),
    rank: integer(row.rank, 'rank', 1),
    // 官方部分旧模型的厂商为空串；原样保留缺失，不虚构厂商，也不丢掉整份有效榜单。
    organization: text(row.organization, 'organization', true),
    rating: number(row.rating, 'rating'),
    ratingLower: number(row.rating_lower, 'rating_lower'),
    ratingUpper: number(row.rating_upper, 'rating_upper'),
    voteCount: integer(row.vote_count, 'vote_count', 0),
    publishedAt,
  };
  if (result.ratingLower > result.rating || result.rating > result.ratingUpper)
    throw new Error('Arena 评分区间无效');
  return result;
}
class ArenaBodyInterrupted extends Error {
  constructor(cause: unknown) {
    super('Arena 正文读取中断', { cause });
  }
}

async function readBody(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) throw new Error('Arena 响应为空');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let body = '';
  let bytes = 0;
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      const part = await readChunk();
      if (part.done) return body + decoder.decode();
      bytes += part.value.byteLength;
      if (bytes > MAX_PAGE_BYTES) {
        cancel();
        throw new Error('Arena 分页响应过大');
      }
      body += decoder.decode(part.value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }

  async function readChunk() {
    try {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      return part;
    } catch (error) {
      if (signal.aborted) throw new ArenaBodyInterrupted(signal.reason);
      if (isTransient(error)) throw new ArenaBodyInterrupted(error);
      // Fetch may also report invalid HTTP framing or content encoding during a read.
      throw error;
    }
  }
}

const connectionErrors = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ERR_STREAM_PREMATURE_CLOSE',
  'EAI_AGAIN',
  'ENOTFOUND',
]);

function errorCode(error: Error): string | undefined {
  const cause = error.cause as { code?: unknown } | undefined;
  const code = cause?.code ?? (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' && /^[A-Z_0-9]{1,64}$/.test(code) ? code : undefined;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

function isTransient(error: unknown): boolean {
  return (
    error instanceof ArenaBodyInterrupted ||
    isTimeout(error) ||
    (error instanceof Error && connectionErrors.has(errorCode(error) ?? ''))
  );
}

async function delay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (ms === 0) return;
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** 同步失败的页详情：写进错误信息，随现有 lastError 状态字段与日志留档，便于定位。 */
function messageOf(error: unknown): string {
  if (error instanceof Error) {
    if (error instanceof ArenaBodyInterrupted)
      return isTimeout(error.cause) ? '正文读取超时' : `正文读取中断（${messageOf(error.cause)}）`;
    const code = errorCode(error);
    if (code) return code;
    if (isTimeout(error)) return '请求超时';
  }
  return '网络请求失败';
}
function pageFailure(
  offset: number,
  retries: number,
  elapsedMs: number,
  base: string,
  lastError: string | null,
): Error {
  const pageNo = Math.floor(offset / PAGE_SIZE) + 1;
  const detail = [
    `第${pageNo}页`,
    `offset=${offset}`,
    `已重试${retries}次`,
    `耗时${elapsedMs}毫秒`,
  ];
  if (lastError) detail.push(`最后错误：${lastError}`);
  return new Error(`${base}（${detail.join('，')}）`);
}
function syncTimeoutFailure(
  offset: number,
  retries: number,
  elapsedMs: number,
  lastError: string | null,
): Error {
  return pageFailure(offset, retries, elapsedMs, 'Arena 数据集同步超时', lastError);
}
function withPageOffset(error: unknown, offset: number): Error {
  if (error instanceof Error && error.message.includes('offset=')) return error;
  const message =
    error instanceof Error && error.message.startsWith('Arena ')
      ? error.message
      : 'Arena 响应无法读取或不是有效 JSON';
  return new Error(`${message}（offset=${offset}）`);
}
async function backoff(
  retryNo: number,
  backoffMs: readonly number[],
  deadline: AbortSignal,
  offset: number,
  elapsedMs: number,
  lastError: string | null,
): Promise<void> {
  const waitMs = backoffMs[Math.min(retryNo - 1, backoffMs.length - 1)] ?? 0;
  try {
    await delay(waitMs, deadline);
  } catch {
    throw syncTimeoutFailure(offset, retryNo, elapsedMs, lastError);
  }
}

/** Sequential requests bound concurrency to one; 429 has bounded Retry-After backoff.
 * Fetch ALL rows before selecting overall: overall is not guaranteed to come first.
 * Reject partial pages, changed totals, gaps, truncation and mixed publish dates atomically.
 * A single page may fail transiently (5xx, timeout, connection reset): retry it a bounded
 * number of times with increasing backoff before failing the whole sync. The thrown error
 * records the failing page (page number, offset, HTTP status, elapsed time, retry count
 * and last error) so the existing sync status keeps a diagnosable record.
 */
interface FetchOptions {
  pageTimeoutMs?: number;
  syncTimeoutMs?: number;
  pageIntervalMs?: number;
  maxRateLimitRetries?: number;
  maxTransientRetries?: number;
  transientRetryBackoffMs?: readonly number[];
  clock?: Pick<Clock, 'nowMs'>;
}
export interface VerifiedArenaRevision {
  revision: string;
  totalRows: number;
}
export function fetchArenaDataset(
  fetchPage?: DatasetFetch,
  options?: FetchOptions,
): Promise<ArenaDataset>;
export function fetchArenaDataset(
  fetchPage: DatasetFetch,
  options: FetchOptions,
  verified: VerifiedArenaRevision | undefined,
): Promise<ArenaDataset | 'unchanged'>;
export async function fetchArenaDataset(
  fetchPage: DatasetFetch = fetch,
  options: FetchOptions = {},
  verified?: VerifiedArenaRevision,
): Promise<ArenaDataset | 'unchanged'> {
  const clock = options.clock ?? new SystemClock();
  const timeoutMs = options.syncTimeoutMs ?? SYNC_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  const deadlineMs = clock.nowMs() + timeoutMs;
  // 只为官方 503 等待信号预留一分钟，全部分页共享。
  let viewerWaitLeft = VIEWER_WAIT_BUDGET_MS;
  const maxTransientRetries = options.maxTransientRetries ?? 2;
  const transientBackoff = options.transientRetryBackoffMs ?? [2_000, 5_000];
  const entries: ArenaDatasetEntry[] = [];
  let publishedAt: string | undefined;
  let lastRequestStarted = clock.nowMs();
  let total: number | null = null;
  let revision: string | undefined;
  for (let offset = 0; total === null || offset < total; offset += PAGE_SIZE) {
    // Official service is rate-limited: pace pages rather than burst through the split.
    if (offset > 0) {
      try {
        await delay(
          Math.max(0, (options.pageIntervalMs ?? 3_450) - (clock.nowMs() - lastRequestStarted)),
          deadline,
        );
      } catch {
        throw syncTimeoutFailure(offset, 0, 0, null);
      }
    }
    let pageBody: string;
    let pageRevision: string;
    let transientRetries = 0;
    let rateLimitRetries = 0;
    let lastElapsedMs: number;
    let lastError: string | null;
    for (;;) {
      const startedAt = clock.nowMs();
      lastRequestStarted = startedAt;
      const signal = AbortSignal.any([
        deadline,
        AbortSignal.timeout(options.pageTimeoutMs ?? PAGE_TIMEOUT_MS),
      ]);
      let response: Response;
      try {
        signal.throwIfAborted();
        response = await fetchPage(`${ARENA_DATASET_URL}&offset=${offset}&length=${PAGE_SIZE}`, {
          method: 'GET',
          redirect: 'manual',
          signal,
          headers: { Accept: 'application/json', 'User-Agent': 'WeibanLeaderboard/2.0' },
        });
        if (response.status === 200) {
          const header = response.headers.get('x-revision');
          if (
            !header ||
            !/^[0-9a-f]{40}$/.test(header) ||
            (revision !== undefined && revision !== header)
          ) {
            void response.body?.cancel().catch(() => undefined);
            throw new Error(
              header && /^[0-9a-f]{40}$/.test(header)
                ? 'Arena 同步期间数据集版本发生变化'
                : 'Arena 数据集版本缺失或无效',
            );
          }
          pageRevision = header;
          pageBody = await readBody(response, signal);
          break;
        }
        lastElapsedMs = clock.nowMs() - startedAt;
      } catch (e) {
        lastElapsedMs = clock.nowMs() - startedAt;
        const failure = signal.aborted && !(e instanceof ArenaBodyInterrupted) ? signal.reason : e;
        lastError = messageOf(failure);
        // 同步总时限已到就不再重试：后一页也不可能成功。
        if (deadline.aborted)
          throw syncTimeoutFailure(offset, transientRetries, lastElapsedMs, lastError);
        if (!isTransient(failure)) {
          if (failure instanceof Error && failure.message.startsWith('Arena '))
            throw withPageOffset(failure, offset);
          throw pageFailure(
            offset,
            transientRetries,
            lastElapsedMs,
            'Arena 数据集请求失败',
            lastError,
          );
        }
        if (transientRetries < maxTransientRetries) {
          transientRetries++;
          await backoff(
            transientRetries,
            transientBackoff,
            deadline,
            offset,
            lastElapsedMs,
            lastError,
          );
          continue;
        }
        throw pageFailure(
          offset,
          transientRetries,
          lastElapsedMs,
          'Arena 数据集连接失败或同步超时',
          lastError,
        );
      }
      lastError = `HTTP ${response.status}`;
      if (response.status === 429) {
        void response.body?.cancel().catch(() => undefined);
        if (rateLimitRetries++ >= (options.maxRateLimitRetries ?? 2))
          throw pageFailure(
            offset,
            transientRetries,
            lastElapsedMs,
            'Arena 官方数据源限流',
            lastError,
          );
        const retry = response.headers.get('retry-after');
        const retryMs =
          retry === null
            ? 30_000
            : /^\d+$/.test(retry)
              ? Number(retry) * 1_000
              : Date.parse(retry) - clock.nowMs();
        // Respect Retry-After, but never hold a refresh indefinitely or retry in a burst.
        if (!Number.isFinite(retryMs) || retryMs > 60_000)
          throw pageFailure(
            offset,
            transientRetries,
            lastElapsedMs,
            'Arena 数据集限流，请稍后刷新',
            lastError,
          );
        try {
          await delay(Math.max(1_000, retryMs), deadline);
        } catch {
          throw syncTimeoutFailure(offset, transientRetries, lastElapsedMs, lastError);
        }
        continue;
      }
      const preparing = response.headers.get('x-error-code') === 'ResponseNotReady';
      if (response.status === 503 && (preparing || response.headers.has('retry-after'))) {
        void response.body?.cancel().catch(() => undefined);
        if (preparing) lastError = 'HTTP 503 ResponseNotReady';
        const now = clock.nowMs();
        if (deadline.aborted || now >= deadlineMs)
          throw syncTimeoutFailure(offset, transientRetries, lastElapsedMs, lastError);
        const retryMs = retryAfter503(response.headers.get('retry-after'), now);
        if (retryMs === null)
          throw pageFailure(
            offset,
            transientRetries,
            lastElapsedMs,
            'Arena Retry-After 无效',
            lastError,
          );
        const backoffMs =
          transientBackoff[Math.min(transientRetries, transientBackoff.length - 1)] ?? 0;
        const waitMs = Math.max(retryMs, backoffMs, preparing ? VIEWER_POLL_INTERVAL_MS : 0);
        const limit = preparing
          ? (options.maxTransientRetries ?? VIEWER_WAIT_BUDGET_MS / VIEWER_POLL_INTERVAL_MS)
          : maxTransientRetries;
        // 已知等待超出预算时直接终止，绝不缩短服务端要求的间隔。
        if (transientRetries >= limit || waitMs > viewerWaitLeft) {
          const failure = pageFailure(
            offset,
            transientRetries,
            lastElapsedMs,
            'Arena 数据集返回 HTTP 503',
            lastError,
          );
          if (preparing && offset === 0) throw new ArenaDatasetNotReadyError(failure.message);
          throw failure;
        }
        if (waitMs >= deadlineMs - now)
          throw syncTimeoutFailure(offset, transientRetries, lastElapsedMs, lastError);
        viewerWaitLeft -= waitMs;
        try {
          await delay(waitMs, deadline);
        } catch {
          throw syncTimeoutFailure(offset, transientRetries, lastElapsedMs, lastError);
        }
        transientRetries++;
        continue;
      }
      if (response.status >= 500 && transientRetries < maxTransientRetries) {
        void response.body?.cancel().catch(() => undefined);
        transientRetries++;
        await backoff(
          transientRetries,
          transientBackoff,
          deadline,
          offset,
          lastElapsedMs,
          lastError,
        );
        continue;
      }
      void response.body?.cancel().catch(() => undefined);
      throw pageFailure(
        offset,
        transientRetries,
        lastElapsedMs,
        `Arena 数据集返回 HTTP ${response.status}`,
        lastError,
      );
    }
    try {
      revision = pageRevision;
      const page = object(JSON.parse(pageBody) as unknown);
      const count = integer(page.num_rows_total, 'num_rows_total', 1);
      if (count > MAX_ROWS || page.partial !== false || (total !== null && total !== count))
        throw new Error('Arena 分页不完整或同步期间数据发生变化');
      total = count;
      if (!Array.isArray(page.rows) || page.rows.length !== Math.min(PAGE_SIZE, count - offset))
        throw new Error('Arena 分页缺失');
      for (let i = 0; i < page.rows.length; i++) {
        const wrapper = object(page.rows[i]);
        if (
          wrapper.row_idx !== offset + i ||
          !Array.isArray(wrapper.truncated_cells) ||
          wrapper.truncated_cells.length !== 0
        )
          throw new Error('Arena 行号缺失、重复或字段被截断');
        const row = object(wrapper.row);
        const category = text(row.category, 'category');
        const date = publicationDate(row.leaderboard_publish_date);
        if (publishedAt !== undefined && publishedAt !== date)
          throw new Error('Arena 榜单存在混合发布日期');
        publishedAt = date;
        if (category === 'overall') entries.push(entry(row, date));
      }
      // 只对之前已经完整校验过的同一官方提交和行数复用快照。
      if (
        offset === 0 &&
        verified &&
        verified.revision === pageRevision &&
        verified.totalRows === count
      )
        return 'unchanged';
    } catch (e) {
      throw withPageOffset(e, offset);
    }
  }
  return validatedSnapshot(entries, total!, revision);
}

/** 原始文件与 Viewer 共享日期、字段及重复名次校验。只转换 Parquet 的无损整数列。 */
export function fromArenaRows(
  rows: readonly Record<string, unknown>[],
  revision: string,
): ArenaDataset {
  if (!/^[a-f0-9]{40}$/.test(revision) || rows.length < 1 || rows.length > MAX_ROWS)
    throw new Error('Arena 文件版本或行数无效');
  const entries: ArenaDatasetEntry[] = [];
  let publishedAt: string | undefined;
  for (const row of rows) {
    const category = text(row.category, 'category');
    const date = publicationDate(row.leaderboard_publish_date);
    if (publishedAt !== undefined && publishedAt !== date)
      throw new Error('Arena 榜单存在混合发布日期');
    publishedAt = date;
    if (category !== 'overall') continue;
    entries.push(
      entry(
        {
          ...row,
          rank: typeof row.rank === 'bigint' ? Number(row.rank) : row.rank,
          vote_count: typeof row.vote_count === 'bigint' ? Number(row.vote_count) : row.vote_count,
        },
        date,
      ),
    );
  }
  return validatedSnapshot(entries, rows.length, revision);
}

function validatedSnapshot(
  entries: ArenaDatasetEntry[],
  total: number,
  revision: string | undefined,
): ArenaDataset {
  // Only publish after the complete latest split has been validated.
  if (!entries.length) throw new Error('Arena 完整数据中没有 overall 榜单');
  // 官方可能为同名模型发布两个不同名次。保留两条原始记录，展示时由领域层取最好名次。
  const keys = new Set(entries.map(({ name, rank }) => JSON.stringify([name, rank])));
  if (keys.size !== entries.length) throw new Error('Arena overall 存在重复名次记录');
  entries.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
  return {
    entries,
    publishedAt: entries[0]!.publishedAt,
    sourceUrl: ARENA_DATASET_SOURCE,
    totalRows: total,
    revision,
  };
}
