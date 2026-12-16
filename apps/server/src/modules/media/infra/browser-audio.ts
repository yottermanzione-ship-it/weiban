/** 播放时兼容 Apple WebKit；原文件仍加密保存，不调用模型、不写临时音频。 */
import { spawn } from 'node:child_process';
import { AppError } from '../../../platform/http/app-error.js';

const MAX_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 6 * 1024 * 1024;
const MAX_ACTIVE = 2;
const CACHE_TTL_MS = 45_000;
const CACHE_MAX_BYTES = 24 * 1024 * 1024;
const CACHE_MAX_ENTRIES = 256;
const TARGET_MIME_TYPE = 'audio/mpeg';

export interface CompatibleAudioInput {
  body: Buffer;
  mimeType: string;
  /** 媒体对象与版本标识（如 `${mediaId}:${contentHash}`），供并发合并与短时内存缓存使用。 */
  cacheKey?: string;
}

export interface CompatibleAudioOptions {
  /** 显式覆盖并发合并与短时内存缓存键；未提供时不做跨请求合并。 */
  cacheKey?: string;
  /** 平台时钟当前毫秒数（用于确定性 TTL 判断，避免读取系统墙钟）。 */
  nowMs?: number;
}

export interface BrowserAudioTranscoderOptions {
  maxActive?: number;
  ttlMs?: number;
  maxCacheBytes?: number;
}

interface CacheEntry {
  body: Buffer;
  expiresAtMs: number | null;
  timer: NodeJS.Timeout;
}

/** iOS 的各浏览器和主屏幕网页共用 WebKit；桌面 Safari 也用兼容音频。 */
export function needsCompatibleAudio(mimeType: string, userAgent = ''): boolean {
  if (mimeType !== 'audio/ogg') return false;
  if (/iPhone|iPad|iPod/i.test(userAgent)) return true;
  return (
    /AppleWebKit/i.test(userAgent) &&
    /Safari/i.test(userAgent) &&
    !/Chrome|Chromium|Android|Edg\/|OPR\//i.test(userAgent)
  );
}

const ARGS = [
  '-hide_banner',
  '-loglevel',
  'error',
  '-nostdin',
  '-threads',
  '1',
  '-protocol_whitelist',
  'pipe',
  '-f',
  'ogg',
  '-i',
  'pipe:0',
  '-map',
  '0:a:0',
  '-vn',
  '-map_metadata',
  '-1',
  '-ac',
  '1',
  '-ar',
  '24000',
  '-c:a',
  'libmp3lame',
  '-b:a',
  '96k',
  '-f',
  'mp3',
  'pipe:1',
];

function transcode(input: Buffer): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('/usr/bin/ffmpeg', ARGS, { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      resolve(null);
      return;
    }
    let done = false;
    let size = 0;
    let diagnosticBytes = 0;
    const chunks: Buffer[] = [];
    const finish = (body: Buffer | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!body) child.kill('SIGKILL');
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(body);
    };
    const timer = setTimeout(() => finish(null), 12_000);
    timer.unref();
    child.once('error', () => finish(null));
    child.stdin!.on('error', () => finish(null));
    child.stdout!.on('error', () => finish(null));
    child.stderr!.on('error', () => finish(null));
    child.stdout!.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) finish(null);
      else chunks.push(chunk);
    });
    // 诊断可能含音频标签：只计数，不保存或打印。
    child.stderr!.on('data', (chunk: Buffer) => {
      diagnosticBytes += chunk.length;
      if (diagnosticBytes > 64 * 1024) finish(null);
    });
    child.once('close', (code, signal) => {
      if (code !== 0 || signal !== null || size < 128) {
        finish(null);
        return;
      }
      const body = Buffer.concat(chunks, size);
      const mp3 =
        body.subarray(0, 3).toString('ascii') === 'ID3' ||
        (body[0] === 0xff && (body[1]! & 0xe0) === 0xe0);
      finish(mp3 ? body : null);
    });
    child.stdin!.end(input);
  });
}

export class BrowserAudioTranscoder {
  private readonly maxActive: number;
  private readonly ttlMs: number;
  private readonly maxCacheBytes: number;
  private active = 0;
  private cachedBytes = 0;
  private readonly inFlight = new Map<string, Promise<Buffer>>();
  private readonly cache = new Map<string, CacheEntry>();

  constructor(options: BrowserAudioTranscoderOptions = {}) {
    this.maxActive = options.maxActive ?? MAX_ACTIVE;
    this.ttlMs = options.ttlMs ?? CACHE_TTL_MS;
    this.maxCacheBytes = options.maxCacheBytes ?? CACHE_MAX_BYTES;
  }

  /** 必须先通过既有签名、到期和归属检查，再传入已授权的音频。 */
  async convert(
    media: CompatibleAudioInput,
    userAgent?: string,
    options?: CompatibleAudioOptions,
  ): Promise<{ body: Buffer; mimeType: string }> {
    if (!needsCompatibleAudio(media.mimeType, userAgent)) return media;
    if (!media.body.length || media.body.length > MAX_INPUT_BYTES)
      throw new AppError('bad_request', '语音文件无法播放');

    const baseKey = options?.cacheKey ?? media.cacheKey;
    const key = baseKey ? `${baseKey}:${TARGET_MIME_TYPE}` : null;
    if (key) {
      const cached = this.getCached(key, options?.nowMs);
      if (cached) return { body: cached, mimeType: TARGET_MIME_TYPE };
      const pending = this.inFlight.get(key);
      if (pending) {
        const body = await pending;
        return { body: Buffer.from(body), mimeType: TARGET_MIME_TYPE };
      }
    }

    if (this.active >= this.maxActive)
      throw new AppError('rate_limited', '语音播放繁忙，请稍后重试');
    this.active += 1;
    const run = (async (): Promise<Buffer> => {
      try {
        const body = await transcode(media.body);
        if (!body) throw new AppError('service_unavailable', '语音暂时无法播放，请稍后重试');
        if (key) this.putCache(key, body, options?.nowMs);
        return body;
      } finally {
        this.active -= 1;
        if (key) this.inFlight.delete(key);
      }
    })();
    if (key) this.inFlight.set(key, run);
    const body = await run;
    return { body: key ? Buffer.from(body) : body, mimeType: TARGET_MIME_TYPE };
  }

  clear(): void {
    for (const key of [...this.cache.keys()]) this.evictKey(key);
  }

  stats(): { entries: number; bytes: number; inFlight: number; active: number } {
    return {
      entries: this.cache.size,
      bytes: this.cachedBytes,
      inFlight: this.inFlight.size,
      active: this.active,
    };
  }

  private getCached(key: string, nowMs?: number): Buffer | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs !== null && nowMs !== undefined && nowMs >= entry.expiresAtMs) {
      this.evictKey(key);
      return null;
    }
    // 刷新 LRU 顺序；保留原定过期时间，避免循环播放无限延长明文驻留。
    this.cache.delete(key);
    this.cache.set(key, entry);
    return Buffer.from(entry.body);
  }

  private putCache(key: string, body: Buffer, nowMs?: number): void {
    if (body.length > this.maxCacheBytes || this.ttlMs <= 0) return;
    if (this.cache.has(key)) this.evictKey(key);
    while (
      this.cachedBytes + body.length > this.maxCacheBytes ||
      this.cache.size >= CACHE_MAX_ENTRIES
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.evictKey(oldestKey);
    }
    // 独立分配，淘汰时仅擦除缓存副本，避免占用整块 Buffer 池。
    const stored = Buffer.alloc(body.length);
    body.copy(stored);
    const timer = setTimeout(() => this.evictKey(key), this.ttlMs);
    timer.unref();
    this.cache.set(key, {
      body: stored,
      expiresAtMs: nowMs !== undefined ? nowMs + this.ttlMs : null,
      timer,
    });
    this.cachedBytes += stored.length;
  }

  private evictKey(key: string): void {
    const entry = this.cache.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.cache.delete(key);
    this.cachedBytes -= entry.body.length;
    entry.body.fill(0);
  }
}

const defaultTranscoder = new BrowserAudioTranscoder();

export function clearCompatibleBrowserAudioCache(): void {
  defaultTranscoder.clear();
}

/** 必须先通过既有签名、到期和归属检查，再传入已授权的音频。 */
export async function compatibleBrowserAudio(
  media: CompatibleAudioInput,
  userAgent?: string,
  options?: CompatibleAudioOptions,
): Promise<{ body: Buffer; mimeType: string }> {
  return defaultTranscoder.convert(media, userAgent, options);
}
