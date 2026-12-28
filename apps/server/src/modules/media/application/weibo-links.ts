import { createHash } from 'node:crypto';
import { MEDIA_LIMITS } from '@weiban/contracts';
import { AppError, type Clock } from '../../../platform/index.js';
import { encodeWeibo, type WeiboImage } from './weibo-encoding.js';
import type { LinkPreviewService } from './link-preview.js';

const prefix = 'weibo-ref/v1/';
const lifetimeMs = 20 * 60_000;
const maxEntries = 1024;
const maxInFlight = 4;
const maxWaiters = 32;
const digest = (input: Buffer) => createHash('sha256').update(input).digest('hex');
const missing = () => new AppError('not_found', '微博配图暂时无法显示，请查看原帖');
const busy = () => new AppError('service_unavailable', '配图加载繁忙，请稍后再试');
type Verified = { id: string; ownerId: string | null; purpose: string; storageKey: string };
type HotPhoto = { photo: WeiboImage; until: number; cost: number };
type Fetcher = Pick<LinkPreviewService, 'safeFetch'>;
export const isWeiboReference = (key: string) => key.startsWith(prefix);
export class UnlinkableWeiboImage extends Error {}
export class WeiboOriginFailure extends Error {
  constructor(
    readonly reason:
      | 'origin_unavailable'
      | 'origin_redirect'
      | 'digest_mismatch'
      | 'size_limit'
      | `origin_http_${number}`,
  ) {
    super('public photo verification failed');
  }
}

/** A server-generated token only, never a client-controlled proxy endpoint.
 * Only the public canonical CDN path may survive into a backup. */
export function trustedWeiboUrl(value: string) {
  if (
    !/^https:\/\/wx[1-4]\.sinaimg\.cn\/(?:mw2000|large|orj360|orj480|orj960|mw690|bmiddle|thumbnail)\/[A-Za-z0-9_-]{1,150}\.(?:jpe?g|png|gif|webp)$/.test(
      value,
    ) ||
    new URL(value).href !== value
  )
    throw new UnlinkableWeiboImage();
  return value;
}

function reference(row: Verified) {
  if (
    row.ownerId !== null ||
    row.purpose !== 'weibo_material' ||
    !row.storageKey.startsWith(prefix + row.id + '/')
  )
    throw missing();
  const tail = row.storageKey.slice(prefix.length + row.id.length + 1);
  const hash = tail.slice(0, 64);
  if (!/^[0-9a-f]{64}$/.test(hash) || tail[64] !== '/') throw missing();
  const url = trustedWeiboUrl('https://' + tail.slice(65));
  return { key: tail, url, hash };
}

/** Process-local, shared only by platform public posts. No browser is sent to
 * a third party. No permanent file, CDN query parameters or session data. */
export class WeiboLinks {
  private source?: Fetcher;
  private cache = new Map<string, HotPhoto>();
  private bytes = 0;
  private inflight = new Map<string, Promise<WeiboImage>>();
  private negative = new Map<string, number>();
  private active = 0;
  private waiting: Array<() => void> = [];
  constructor(
    private clock: Clock,
    private readonly ceiling = 48 * 1024 ** 2,
  ) {}
  attach(source: Fetcher) {
    this.source = source;
  }
  sweep() {
    for (const [key, item] of this.cache) if (item.until <= this.clock.nowMs()) this.evict(key);
    for (const [key, until] of this.negative)
      if (until <= this.clock.nowMs()) this.negative.delete(key);
  }
  usage() {
    this.sweep();
    return { images: this.cache.size, bytes: this.bytes, limit: this.ceiling };
  }
  private evict(key: string) {
    const old = this.cache.get(key);
    if (old) {
      this.bytes -= old.cost;
      this.cache.delete(key);
    }
  }
  private remember(key: string, photo: WeiboImage) {
    const cost = photo.body.length + (photo.thumb?.length ?? 0);
    this.evict(key);
    this.negative.delete(key);
    if (cost > this.ceiling) return;
    while (this.bytes + cost > this.ceiling || this.cache.size >= maxEntries)
      this.evict(this.cache.keys().next().value!);
    this.cache.set(key, { cost, photo, until: this.clock.nowMs() + lifetimeMs });
    this.bytes += cost;
  }
  async prepare(id: string, source: string, body: Buffer, mime: string) {
    const url = trustedWeiboUrl(source);
    const key = digest(body) + '/' + url.slice('https://'.length);
    const photo = await encodeWeibo(body, mime);
    this.remember(key, photo);
    return {
      storageKey: prefix + id + '/' + key,
      thumbStorageKey: null,
      mimeType: photo.mimeType,
      width: photo.width,
      height: photo.height,
      sizeBytes: photo.body.length,
      contentHash: digest(photo.body),
    };
  }
  async probe(url: string, hash: string) {
    trustedWeiboUrl(url);
    const response = await this.source?.safeFetch(url, MEDIA_LIMITS.imageMaxBytes, 'weibo-image');
    if (!response) throw new WeiboOriginFailure('origin_unavailable');
    if (response.status !== 200) throw new WeiboOriginFailure(`origin_http_${response.status}`);
    if (response.finalUrl.href !== url) throw new WeiboOriginFailure('origin_redirect');
    if (response.body.length > MEDIA_LIMITS.imageMaxBytes)
      throw new WeiboOriginFailure('size_limit');
    if (digest(response.body) !== hash) throw new WeiboOriginFailure('digest_mismatch');
    return { body: response.body, mime: response.contentType.split(';')[0]!.trim().toLowerCase() };
  }
  private async fetch(key: string, url: string, hash: string) {
    if (this.active >= maxInFlight) {
      if (this.waiting.length >= maxWaiters) throw busy();
      await new Promise<void>((resume, reject) => {
        const giveSlot = () => {
          clearTimeout(timer);
          resume();
        };
        const timer = setTimeout(() => {
          const i = this.waiting.indexOf(giveSlot);
          if (i >= 0) this.waiting.splice(i, 1);
          reject(busy());
        }, 8000);
        this.waiting.push(giveSlot);
      });
    } else this.active++;
    try {
      const data = await this.probe(url, hash);
      const photo = await encodeWeibo(data.body, data.mime);
      this.remember(key, photo);
      return photo;
    } catch {
      if (this.negative.size >= maxEntries)
        this.negative.delete(this.negative.keys().next().value!);
      this.negative.set(key, this.clock.nowMs() + 30_000);
      throw missing();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
  async read(row: Verified, thumbnail: boolean) {
    const { key, url, hash } = reference(row);
    const hit = this.cache.get(key);
    let photo: WeiboImage;
    if (hit && hit.until > this.clock.nowMs()) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      photo = hit.photo;
    } else {
      this.evict(key);
      if ((this.negative.get(key) ?? 0) > this.clock.nowMs()) throw missing();
      let pending = this.inflight.get(key);
      if (!pending) {
        pending = this.fetch(key, url, hash).finally(() => this.inflight.delete(key));
        this.inflight.set(key, pending);
      }
      photo = await pending;
    }
    const thumb = thumbnail ? photo.thumb : null;
    return {
      body: Buffer.from(thumb ?? photo.body),
      mimeType: thumb ? 'image/webp' : photo.mimeType,
    };
  }
}
