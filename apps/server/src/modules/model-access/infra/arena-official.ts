/** Only use the repository's own latest split if its Dataset Viewer is explicitly not ready. */
import { createHash } from 'node:crypto';
import { parquetMetadata, parquetReadObjects } from 'hyparquet';
import { z } from 'zod';
import {
  ARENA_DATASET_SOURCE,
  ArenaDatasetNotReadyError,
  fetchArenaDataset,
  fromArenaRows,
  type ArenaDataset,
  type DatasetFetch,
  type VerifiedArenaRevision,
} from './arena-dataset.js';

const DATASET = 'lmarena-ai/leaderboard-dataset';
const FILE = 'text_style_control/latest-00000-of-00001.parquet';
const METADATA = 'https://huggingface.co/api/datasets/' + DATASET + '?blobs=true';
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_UNPACKED = 32n * 1024n * 1024n;
const metaSchema = z.object({
  id: z.literal(DATASET),
  sha: z.string().regex(/^[a-f0-9]{40}$/),
  siblings: z.array(z.object({ rfilename: z.string() }).passthrough()).max(1200),
});
const fileSchema = z.object({
  rfilename: z.literal(FILE),
  size: z.number().int().min(12).max(MAX_BYTES),
  lfs: z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), size: z.number().int() }),
});

function reject(message: string): never {
  throw new Error('Arena 官方原文件' + message);
}
function cancel(r: Response) {
  void r.body?.cancel().catch(() => {});
}

async function limited(r: Response, maximum: number, signal: AbortSignal) {
  if (r.status !== 200 || !r.body || Number(r.headers.get('content-length')) > maximum) {
    cancel(r);
    reject(r.status !== 200 ? '请求失败（HTTP ' + r.status + '）' : '长度无效');
  }
  const reader = r.body.getReader();
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  const parts: Uint8Array[] = [];
  let length = 0;
  signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maximum) {
        abort();
        reject('长度超过上限');
      }
      parts.push(part.value);
    }
    return Buffer.concat(parts, length);
  } finally {
    signal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

export async function decodeOfficialParquet(bytes: Uint8Array, revision: string) {
  if (bytes.byteLength < 12 || bytes.byteLength > MAX_BYTES) reject('长度无效');
  const file = new Uint8Array(bytes).buffer;
  if (
    Buffer.from(file, 0, 4).toString() !== 'PAR1' ||
    Buffer.from(file, file.byteLength - 4, 4).toString() !== 'PAR1'
  )
    reject('格式无效');
  const metadata = parquetMetadata(file);
  const count = metadata.num_rows;
  if (
    count < 1n ||
    count > 100000n ||
    metadata.row_groups.length > 1024 ||
    metadata.schema.length > 96
  )
    reject('行数或结构超限');
  let rows = 0n,
    unpacked = 0n;
  const required = [
    'model_name',
    'organization',
    'rank',
    'rating',
    'rating_lower',
    'rating_upper',
    'vote_count',
    'category',
    'leaderboard_publish_date',
  ];
  for (const group of metadata.row_groups) {
    if (group.num_rows < 1n || group.columns.length > 96) reject('分组无效');
    rows += group.num_rows;
    const fields = new Set<string>();
    for (const c of group.columns) {
      const m = c.meta_data;
      if (
        c.file_path ||
        !m ||
        m.path_in_schema.length !== 1 ||
        m.num_values !== group.num_rows ||
        m.total_uncompressed_size < 0n ||
        m.total_uncompressed_size > MAX_UNPACKED
      )
        reject('包含无效列');
      const col = m.path_in_schema[0]!;
      if (fields.has(col)) reject('包含重复列');
      fields.add(col);
      unpacked += m.total_uncompressed_size;
    }
    if (required.some((col) => !fields.has(col))) reject('缺少必需列');
  }
  if (count !== rows || unpacked > MAX_UNPACKED) reject('完整性校验失败');
  const records = await parquetReadObjects({ file, metadata, columns: required });
  if (records.length !== Number(count)) reject('行数不符');
  return fromArenaRows(records, revision);
}

export async function fetchOfficialFile(
  request: DatasetFetch,
  verified?: VerifiedArenaRevision,
  signal = AbortSignal.timeout(60000),
): Promise<ArenaDataset | 'unchanged'> {
  const get = async (url: string, accept: string) => {
    signal.throwIfAborted();
    return request(url, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      signal,
      headers: { Accept: accept, 'User-Agent': 'WeibanLeaderboard/2.0' },
    });
  };
  try {
    const info = await limited(await get(METADATA, 'application/json'), 512 * 1024, signal);
    const { sha, siblings } = metaSchema.parse(
      JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(info)),
    );
    const latest = siblings.filter(
      (f) =>
        f.rfilename.startsWith('text_style_control/latest') && f.rfilename.endsWith('.parquet'),
    );
    if (latest.length !== 1) reject('分片已变化');
    const { size, lfs } = fileSchema.parse(latest[0]);
    if (lfs.size !== size) reject('文件大小不一致');
    const mime = 'application/octet-stream';
    let response = await get(ARENA_DATASET_SOURCE + '/resolve/' + sha + '/' + FILE, mime);
    if (response.status === 302 || response.status === 307) {
      cancel(response);
      const target = new URL(response.headers.get('location') ?? '');
      // File URLs carry temporary query fields. Never forward any user header, accept a second redirect or log the URL.
      if (
        target.origin !== 'https://us.aws.cdn.hf.co' ||
        target.username ||
        target.password ||
        target.hash ||
        !/^\/xet-bridge-us\/[a-f0-9]{24}\/[a-f0-9]{64}$/.test(target.pathname) ||
        response.headers.get('x-repo-commit') !== sha ||
        Number(response.headers.get('x-linked-size')) !== size
      )
        reject('下载目标或版本不符');
      response = await get(target.href, mime);
    }
    const bytes = await limited(response, size, signal);
    if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== lfs.sha256)
      reject('摘要或大小不符');
    const data = await decodeOfficialParquet(bytes, sha);
    signal.throwIfAborted();
    return verified?.revision === sha && data.totalRows === verified.totalRows ? 'unchanged' : data;
  } catch (e) {
    if (signal.aborted) reject('获取超时');
    if (e instanceof Error && e.message.startsWith('Arena ')) throw e;
    reject('读取或解析失败');
  }
}

export async function fetchArenaOfficial(request: DatasetFetch, verified?: VerifiedArenaRevision) {
  const overall = AbortSignal.timeout(480000);
  try {
    return await fetchArenaDataset(request, {}, verified);
  } catch (error) {
    if (!(error instanceof ArenaDatasetNotReadyError)) throw error;
    try {
      return await fetchOfficialFile(
        request,
        verified,
        AbortSignal.any([overall, AbortSignal.timeout(60000)]),
      );
    } catch (fallback) {
      throw new Error(
        'Arena 分页首屏尚未就绪（HTTP 503），' +
          (fallback instanceof Error ? fallback.message : '官方原文件不可用'),
        { cause: fallback },
      );
    }
  }
}
