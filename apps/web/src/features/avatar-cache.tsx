/*
 * F1-6 头像 / 图片缓存（2026-10-25 重做：快速上下滑动时会话列表 / 聊天里的头像和图片又闪一下）。
 *
 * 为什么以前拦住不：媒体的下载响应头是 `Cache-Control: private, no-store`
 * （删图后旧链接必须立刻失效，属安全设计），浏览器根本不缓存图片字节。
 * 虚拟列表快速滑动会把刚滚过的行卸载掉，行再挂回来是一个新的 <img>，必然重新下载 + 重新解码；
 * 链接缓存和「已加载过的 URL」只能省掉一次 JSON 请求，省不掉图片本身，所以还是会闪。
 *
 * 现在按 mediaId 记四样东西（都按账号隔离、都有上限、只在换账号 / 401 时整体清空）：
 * 1. 签名链接：有效期内稳定复用同一个 URL，资料刷新给了新签名也不换 src；
 * 2. 图片字节：画成功一次就把字节存成本地 object URL，重挂载第一帧直接从内存出图，不再请求网络；
 * 3. 已画状态：按 mediaId 记（不是按 URL），链接换了也不丢「已经显示过」的状态；
 * 4. 角色上次用的头像 mediaId：资料还没读到时也能先把图挂上，不先退回文字占位。
 *
 * 2026-10-25 第二轮（快速滚动复测）：
 * - 重挂载时「已有同一 mediaKey 的 blob」优先，绝不再探测 / 下载；以前 effect 会把 blob src
 *   改回网络 URL（paintedSource 命中或 probe new Image），每次重挂载又下一次。
 * - mediaKey / 账号（ownerKey）在同一个组件实例里变化时，state 与在途结果一起作废，不会显示
 *   上一个 mediaKey / 上一个账号的图。
 * - 资料顺带来的 hint 链接过期后不再延长期限：失效就走正式 getMedia；图片报错可以真刷新。
 * - 第一次出现的图（eager + 可缓存）用一次 fetch 换 blob，避免「<img> 一次 + 缓存再一次」。
 * - 原图缺少 mimeType 时先取元信息，不把旧版 MP4 当图片画。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { MEDIA_LINK_TTL_MS, MediaEndpoints, type MediaObject } from '@weiban/contracts';
import { ApiFailure } from '@weiban/client-core';
import { api } from '../data/client.js';
import { photoUrl } from '../data/weibo-delivery.js';
import { runtimeLogs } from '../data/runtime-logs.js';

/** 媒体链接是服务器签的 5 分钟；快过期时留 30 秒余量，避免把马上失效的链接交给页面。 */
const MARGIN_MS = 30_000;
const RENEWAL_COOLDOWN_MS = 60_000;
/** 缓存上限：刷得再久也不会无限涨，同时远大于一屏会话 / 聊天的图片数量，不会互相挤掉。 */
const LINK_LIMIT = 2000;
const LOADED_LIMIT = 5000;
const BLOB_LIMIT = 800;
const BLOB_BYTES = 24 * 1024 * 1024;
/** 单张超过 2 MB 的图不留在内存里（大图交给浏览器，别把内存吃光）。 */
const BLOB_ITEM_BYTES = 2 * 1024 * 1024;
/** 角色 → 上次用过的头像 mediaId。 */
const PICTURE_LIMIT = 4000;
/** 同时最多几个字节请求：快速滑一整屏时不要把连接池占满。 */
const MAX_TRANSFERS = 4;
/** 并发满了以后排队等槽的图片数；只是“等缓存”，不是用户还能看到的行，够用且有界。 */
const PENDING_BYTES_LIMIT = 64;
/** 记已经确认太大的链接，避免同一张大图每次挂载都白下 2 MB。 */
const TOO_BIG_LIMIT = 200;

export type MediaLink = {
  url: string;
  publicWeibo?: boolean;
  thumbnailUrl?: string | null;
  mimeType?: string;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  expiresAt: number;
  renewed?: boolean;
};

const links = new Map<string, MediaLink>();
/** Signed URLs rejected by the server must not be re-adopted from a cached profile. */
const rejectedUrls = new Map<string, true>();
const blockedRenewals = new Map<string, number>();
let serverOffsetMs = 0;
/** 图片缓存键 → 上次画成功用的链接（按 mediaId 记，不按 URL）。 */
const painted = new Map<string, string>();
/** 图片缓存键 → 本地 object URL（字节缓存在内存里）。 */
const blobs = new Map<string, { url: string; bytes: number }>();
/** 角色 ID → 头像 mediaId。 */
const avatarOf = new Map<string, string>();
/** 图片缓存键 → 正在进行的字节请求。 */
type ByteResult = string | { failedUrl: string; status: number | 'expired' } | undefined;
const inFlight = new Map<string, Promise<ByteResult>>();
/** 图片缓存键 → 可撤销的字节请求。 */
const transfers = new Map<string, AbortController>();
/** Foreground images and warmups awaiting the same media share one byte transfer. */
const pendingBytes = new Map<
  string,
  {
    url: string;
    promise: Promise<ByteResult>;
    finish: (value: ByteResult) => void;
  }
>();
/** 已经确认超过 2 MB 的链接。 */
const tooBig = new Map<string, true>();
let blobBytes = 0;
let scope = '';
/** 换账号时 +1：在途的字节缓存回来发现代号变了，就不许写进新账号的缓存。 */
let generation = 0;

/** 换账号（含 401 退出）时清空：别的账号的签名链接、图片字节和已画状态都不能复用。 */
export function ensureScope(): void {
  const next = api.ownerKey();
  if (next === scope) return;
  scope = next;
  generation += 1;
  for (const controller of transfers.values()) controller.abort();
  transfers.clear();
  inFlight.clear();
  for (const pending of pendingBytes.values()) pending.finish(undefined);
  pendingBytes.clear();
  links.clear();
  rejectedUrls.clear();
  blockedRenewals.clear();
  serverOffsetMs = 0;
  painted.clear();
  avatarOf.clear();
  tooBig.clear();
  for (const entry of blobs.values()) URL.revokeObjectURL(entry.url);
  blobs.clear();
  blobBytes = 0;
  decoded.clear();
}

/** 简单 LRU：取用时挪到队尾，超上限时从头淘汰。 */
function touch<K, V>(map: Map<K, V>, key: K): V | undefined {
  const hit = map.get(key);
  if (hit === undefined) return undefined;
  map.delete(key);
  map.set(key, hit);
  return hit;
}
function trim<K, V>(map: Map<K, V>, limit: number): void {
  while (map.size > limit) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

// ---------- 链接 ----------

function canonicalGrant(url: string) {
  return url.replace(/&wb=1(?=#expires=\d+$|$)/, '');
}
function isRejected(url: string): boolean {
  return rejectedUrls.has(canonicalGrant(url).split('#', 1)[0]!);
}

function rejectedLink(hit: MediaLink): boolean {
  return isRejected(hit.url) || Boolean(hit.thumbnailUrl && isRejected(hit.thumbnailUrl));
}

function renewalBlocked(mediaId: string): boolean {
  const until = blockedRenewals.get(mediaId);
  if (until === undefined) return false;
  if (performance.now() < until) return true;
  blockedRenewals.delete(mediaId);
  links.delete(mediaId);
  return false;
}

function freshLink(mediaId: string): MediaLink | undefined {
  const hit = touch(links, mediaId);
  if (!hit || rejectedLink(hit)) return undefined;
  return usableDeadline(hit.expiresAt) ? hit : undefined;
}

function usableDeadline(expiresAt: number): boolean {
  const remaining = expiresAt - Date.now();
  // A backwards device clock jump must not turn yesterday's grant into a fresh one.
  return remaining > MARGIN_MS && remaining <= MEDIA_LINK_TTL_MS;
}

function rejectUrl(url: string) {
  url = canonicalGrant(url);
  rejectedUrls.set(url.split('#', 1)[0]!, true);
  trim(rejectedUrls, LINK_LIMIT);
  const mediaId = signedMediaId(url, false);
  const link = mediaId ? links.get(mediaId) : undefined;
  if (mediaId && link?.renewed && (link.url === url || link.thumbnailUrl === url)) {
    blockedRenewals.set(mediaId, performance.now() + RENEWAL_COOLDOWN_MS);
    trim(blockedRenewals, LINK_LIMIT);
  }
}

function storeLink(mediaId: string, link: MediaLink): MediaLink {
  links.delete(mediaId);
  links.set(mediaId, link);
  trim(links, LINK_LIMIT);
  return link;
}

function adoptHint(mediaId: string, url: string): MediaLink | undefined {
  const hit = freshLink(mediaId);
  if (hit || isRejected(url)) return hit;
  if (renewalBlocked(mediaId) || signedMediaId(url, false) !== mediaId) return undefined;
  // Old profiles persisted only the opaque grant. A missing deadline needs a fresh link.
  const stamp = /#expires=(\d+)$/.exec(url);
  if (!stamp) return undefined;
  const expiresAt = Number(stamp[1]) - serverOffsetMs;
  const prior = links.get(mediaId);
  return usableDeadline(expiresAt)
    ? storeLink(mediaId, { url, expiresAt, renewed: prior !== undefined && rejectedLink(prior) })
    : undefined;
}

async function fetchLink(mediaId: string, needMetadata = false): Promise<MediaLink | undefined> {
  if (renewalBlocked(mediaId)) return undefined;
  // A warmup can complete between a component rendering and its effect starting.
  const cached = freshLink(mediaId);
  if (cached && (!needMetadata || cached.mimeType)) return cached;
  const owner = api.ownerKey();
  const requestedAt = Date.now();
  // Only this live response can calibrate the device clock. ApiClient coalesces concurrent GETs.
  let media: MediaObject;
  try {
    media = await api.call(MediaEndpoints.getMedia, { params: { mediaId }, networkOnly: true });
  } catch (error) {
    // The missing resource may be detected by metadata lookup before an img can be mounted.
    if (api.ownerKey() === owner && error instanceof ApiFailure && error.status === 404)
      runtimeLogs.captureResourceFailure('img');
    throw error;
  }
  if (owner !== api.ownerKey() || isRejected(media.url) || renewalBlocked(mediaId))
    return undefined;
  serverOffsetMs = Date.parse(media.urlExpiresAt) - MEDIA_LINK_TTL_MS - requestedAt;
  const hit = freshLink(mediaId);
  const prior = links.get(mediaId);
  return storeLink(mediaId, {
    url: hit?.url ?? media.url,
    thumbnailUrl: hit?.thumbnailUrl ?? media.thumbnailUrl ?? null,
    publicWeibo: media.purpose === 'weibo_material',
    mimeType: media.mimeType,
    width: media.width,
    height: media.height,
    durationMs: media.durationMs,
    expiresAt: hit?.expiresAt ?? requestedAt + MEDIA_LINK_TTL_MS,
    renewed: hit?.renewed || (prior !== undefined && rejectedLink(prior)),
  });
}

/** Use the same grants for pictures drawn outside React, such as share previews. */
export async function readSignedPicture<T>(
  mediaId: string,
  read: (url: string) => Promise<T | null>,
  hintUrl?: string,
): Promise<T | null> {
  ensureScope();
  const owner = scope;
  const fresh = () => fetchLink(mediaId).catch(() => undefined);
  const link = (hintUrl ? adoptHint(mediaId, hintUrl) : freshLink(mediaId)) ?? (await fresh());
  if (!link || api.ownerKey() !== owner) return null;
  const result = await read(link.url);
  if (api.ownerKey() !== owner) return null;
  if (result !== null) return result;
  rejectUrl(link.url);
  const renewed = await fresh();
  if (!renewed || api.ownerKey() !== owner) return null;
  const retried = await read(renewed.url);
  if (api.ownerKey() !== owner) return null;
  if (retried === null) rejectUrl(renewed.url);
  return retried;
}

export type MediaLinkResult = {
  link: MediaLink | undefined;
  error: boolean;
  /** 链接取不到（过期 / 失败）时重新请求一次；已知失效的链接不再复用。 */
  reload(manual?: boolean): void;
};

/**
 * 媒体的访问链接；有效期内的链接直接复用，不重复请求。
 * hintUrl 是资料接口顺带给的链接：正式链接还没取到时先用它显示，省一次往返。
 * needMetadata：原图（可能是旧版 MP4）没有 mimeType 时，先向服务器取元信息。
 */
export function useMediaLink(
  mediaId: string | null | undefined,
  hintUrl?: string,
  options: { needMetadata?: boolean } = {},
): MediaLinkResult {
  ensureScope();
  const owner = api.ownerKey();
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{ owner: string; mediaId: string; failed: boolean }>();
  const link = mediaId ? (hintUrl ? adoptHint(mediaId, hintUrl) : freshLink(mediaId)) : undefined;
  const needMetadata = !!options.needMetadata;
  const needsFetch = !link || (needMetadata && !link.mimeType);
  useEffect(() => {
    if (!mediaId || !needsFetch) return;
    let active = true;
    const finish = (failed: boolean) => {
      if (active && api.ownerKey() === owner) setSettled({ owner, mediaId, failed });
    };
    void fetchLink(mediaId, needMetadata).then(
      (result) => finish(!result),
      () => finish(true),
    );
    return () => {
      active = false;
    };
  }, [mediaId, owner, needMetadata, needsFetch, attempt]);
  const error =
    settled?.owner === owner && settled.mediaId === mediaId && settled.failed && needsFetch;
  useEffect(() => {
    if (!error) return;
    const retry = () => {
      if (mediaId && blockedRenewals.delete(mediaId)) links.delete(mediaId);
      setAttempt((value) => value + 1);
    };
    window.addEventListener('online', retry);
    window.addEventListener('weiban:settings-updated', retry);
    return () => {
      window.removeEventListener('online', retry);
      window.removeEventListener('weiban:settings-updated', retry);
    };
  }, [error, mediaId]);
  const reload = (manual = false) => {
    if (link) {
      rejectUrl(link.url);
      if (link.thumbnailUrl) rejectUrl(link.thumbnailUrl);
    }
    if (manual && mediaId && blockedRenewals.delete(mediaId)) links.delete(mediaId);
    setAttempt((value) => value + 1);
  };
  return {
    link,
    error,
    reload,
  };
}

/** 只需要 URL 的旧入口（聊天背景等）；链接本身走同一套按 mediaId 的缓存。 */
export function useMediaUrl(
  mediaId: string | null | undefined,
  hintUrl?: string,
): string | undefined {
  return useMediaLink(mediaId, hintUrl).link?.url;
}

// ---------- 图片字节 ----------

/** 某个 mediaId（+ 尺寸变体）已经缓存的本地图片地址。 */
export function pictureSource(key: string): string | undefined {
  return touch(blobs, key)?.url;
}

/** 某个 mediaId（+ 尺寸变体）上次画成功用的链接。 */
export function paintedSource(key: string): string | undefined {
  return touch(painted, key);
}

export function markPainted(key: string, url: string): void {
  painted.delete(key);
  painted.set(key, url);
  trim(painted, LOADED_LIMIT);
}

function forgetBytes(key: string): void {
  const hit = blobs.get(key);
  if (!hit) return;
  blobs.delete(key);
  blobBytes -= hit.bytes;
  URL.revokeObjectURL(hit.url);
}

/** 带上限地存一张图；被淘汰 / 覆盖的 object URL 立刻回收。 */
function storeBytes(key: string, blob: Blob): void {
  forgetBytes(key);
  blobs.set(key, { url: URL.createObjectURL(blob), bytes: blob.size });
  blobBytes += blob.size;
  while (blobs.size > BLOB_LIMIT || (blobBytes > BLOB_BYTES && blobs.size > 1)) {
    const oldest = blobs.keys().next();
    if (oldest.done) break;
    forgetBytes(oldest.value);
  }
}

function rememberTooBig(url: string): void {
  tooBig.set(url, true);
  trim(tooBig, TOO_BIG_LIMIT);
}

/**
 * 真正发一次字节请求；loadBytes 合并同图请求并限制并发。
 * 换账号后返回的在途结果直接丢弃；超过 2 MB 的不留在内存里，交给 <img> 走网络。
 * 关键：重挂载时先查 blobs，命中就直接返回，绝不会再请求网络。
 */
function startTransfer(key: string, url: string): Promise<ByteResult> {
  const owner = scope;
  const startedAt = generation;
  const controller = new AbortController();
  const job = fetch(url, { credentials: 'omit', signal: controller.signal })
    .then(async (response): Promise<ByteResult> => {
      if (!response.ok) {
        if (startedAt === generation && (response.status === 401 || response.status === 403))
          rejectUrl(url);
        return { failedUrl: url, status: response.status };
      }
      const length = Number(response.headers.get('content-length') ?? '');
      if (Number.isFinite(length) && length > BLOB_ITEM_BYTES) {
        rememberTooBig(url);
        controller.abort();
        return undefined;
      }
      const blob = await response.blob();
      if (startedAt !== generation || owner !== scope || !blob.size) return undefined;
      if (blob.size > BLOB_ITEM_BYTES) {
        rememberTooBig(url);
        return undefined;
      }
      storeBytes(key, blob);
      return blobs.get(key)?.url;
    })
    .catch(() => undefined)
    .finally(() => {
      // 换账号时 ensureScope 已经清过 map；这里只在仍是同一账号时收尾，别误删新账号的请求。
      if (startedAt === generation && owner === scope) {
        inFlight.delete(key);
        transfers.delete(key);
      }
      // 槽位空出来，接着缓存排队中的图。
      drainPending();
    });
  inFlight.set(key, job);
  transfers.set(key, controller);
  return job;
}

function drainPending(): void {
  while (inFlight.size < MAX_TRANSFERS && pendingBytes.size > 0) {
    const next = pendingBytes.entries().next();
    if (next.done) break;
    const [key, pending] = next.value;
    pendingBytes.delete(key);
    void loadBytes(key, pending.url).then(pending.finish);
  }
}

function loadBytes(key: string, url: string): Promise<ByteResult> {
  const cached = blobs.get(key);
  if (cached) return Promise.resolve(cached.url);
  if (isRejected(url)) return Promise.resolve({ failedUrl: url, status: 403 });
  // Check again on dequeue: a PWA may have been suspended while the transfer was waiting.
  const link = links.get(key.slice(key.indexOf(':') + 1));
  if (
    link &&
    (link.url === canonicalGrant(url) || link.thumbnailUrl === canonicalGrant(url)) &&
    link.expiresAt <= Date.now()
  )
    return Promise.resolve({ failedUrl: url, status: 'expired' });
  if (tooBig.has(url) || typeof fetch !== 'function') return Promise.resolve(undefined);
  const existing = inFlight.get(key) ?? pendingBytes.get(key)?.promise;
  if (existing) {
    const owner = scope;
    return existing.then((result) =>
      scope === owner && typeof result === 'object' && result.failedUrl !== url
        ? loadBytes(key, url)
        : result,
    );
  }
  if (inFlight.size < MAX_TRANSFERS) return startTransfer(key, url);
  // At capacity the native img fallback remains available; don't schedule a second copy of it.
  if (pendingBytes.size >= PENDING_BYTES_LIMIT) return Promise.resolve(undefined);
  let finish!: (value: ByteResult) => void;
  const promise = new Promise<ByteResult>((resolve) => {
    finish = resolve;
  });
  pendingBytes.set(key, { url, finish, promise });
  return promise;
}

function cacheBytes(key: string, url: string): void {
  void loadBytes(key, url);
}

/** 图片加载失败时清掉缓存：下次重试走网络，不会一直拿坏掉的地址。 */
export function forgetPicture(key: string): void {
  painted.delete(key);
  forgetBytes(key);
}

// ---------- 图片组件 ----------

type PictureState = { src: string | undefined; loaded: boolean; failed: boolean };

/**
 * 首帧状态：
 * 1. 同一 mediaKey 已有 blob → 直接用，绝不再探测 / 下载（重挂载 0 请求）；
 * 2. 上次画成功的就是当前链接 → 先用它，不白屏；
 * 3. 第一次出现且可缓存 + eager → 留空等一次 fetch 换 blob（只有一次网络请求）；
 * 4. 其余情况直接上链接（懒加载缩略图 / 大图查看器）。
 */
function initialPicture(
  mediaKey: string,
  url: string | undefined,
  cache: boolean,
  eager: boolean,
): PictureState {
  const local = cache ? pictureSource(mediaKey) : undefined;
  if (local) return { src: local, loaded: true, failed: false };
  const remembered = paintedSource(mediaKey);
  if (!url) return { src: undefined, loaded: false, failed: false };
  if (remembered === url) return { src: url, loaded: true, failed: false };
  if (cache && eager) return { src: undefined, loaded: false, failed: false };
  return { src: url, loaded: false, failed: false };
}

/**
 * 一张按 mediaId 缓存的图片。
 * - 首帧就有 src：内存里画过就直接给本地地址，否则给当前链接，绝不再先探测、空白一帧；
 * - 已有 blob 时链接变化 / 重挂载都不换 src，也不探测网络（以前这里会把 blob 改回网络）；
 * - mediaKey 或账号变化时 state 整体重置，不显示上一个 mediaKey / 账号的图或链接结果；
 * - 链接变了（旧链接过期）才探测新链接，加载完成前保留正在显示的旧图；
 * - 尺寸固定，不会因为图片晚到把行撑开。
 */
export function CachedImage({
  mediaKey,
  url,
  className,
  alt = '',
  width,
  height,
  eager = true,
  fade = false,
  cache = true,
  fallback = null,
  onBroken,
  onLinkBroken,
  onLoaded,
}: {
  mediaKey: string;
  url?: string;
  className?: string;
  alt?: string;
  width?: number;
  height?: number;
  /** 已加载过的图要 eager，不能等进了视口再请求。 */
  eager?: boolean;
  /** 第一次出现的图用淡入（聊天图片）；已画过的不淡入。 */
  fade?: boolean;
  /** 是否把字节留在内存里（大图查看器传 false）。 */
  cache?: boolean;
  fallback?: ReactNode;
  onBroken?(): void;
  /** 网络链接（hint / 旧签名）加载失败：交给上层回源正式 getMedia。 */
  onLinkBroken?(): void;
  /** 图片完成加载（含命中已画/内存缓存）时通知上层隐藏加载态。 */
  onLoaded?(): void;
}) {
  ensureScope();
  const owner = api.ownerKey();
  // 同一个组件实例里 mediaKey / 账号变了：state 必须整体重置（不能等卸载）。
  const identity = `${owner}|${mediaKey}`;
  const [identityState, setIdentityState] = useState(identity);
  const [state, setState] = useState<PictureState>(() =>
    initialPicture(mediaKey, url, cache, eager),
  );
  if (identityState !== identity) {
    setIdentityState(identity);
    setState(initialPicture(mediaKey, url, cache, eager));
  }
  /*
   * 回源回调放进 ref（U5 修 lint）：调用方每次渲染都传新函数，放进依赖会让探测副作用每次重渲染都重跑。
   * 只在探测还有效（url / mediaKey 没变）时才会调用，此时最新的回调与副作用开始时那个闭包的取值相同，行为不变。
   */
  const linkBroken = useRef(onLinkBroken);
  const broken = useRef(onBroken);
  const loadedCallback = useRef(onLoaded);
  const retried = useRef(false);
  useLayoutEffect(() => {
    linkBroken.current = onLinkBroken;
    broken.current = onBroken;
    loadedCallback.current = onLoaded;
  });
  useEffect(() => {
    if (state.loaded) loadedCallback.current?.();
  }, [state.loaded, identity]);
  useLayoutEffect(() => {
    retried.current = false;
  }, [identity]);
  // 每次签名都会生成新的 URL。连续失败只补取一次，真正画成功后才开始下一轮。
  const recoverLink = useCallback(() => {
    if (api.ownerKey() !== owner || retried.current || !linkBroken.current) return false;
    retried.current = true;
    linkBroken.current();
    return true;
  }, [owner]);
  // 首帧之后才到的新链接：先探测，确认能显示再换，避免把正在显示的图清空。
  useEffect(() => {
    if (!url) return;
    const local = cache ? pictureSource(mediaKey) : undefined;
    if (local) {
      // 内存里已经有这张图：保持 blob，不做任何网络探测（重挂载的关键路径）。
      if (state.src !== local) setState({ src: local, loaded: true, failed: false });
      return;
    }
    if (state.src === url) return;
    if (paintedSource(mediaKey) === url) {
      setState({ src: url, loaded: true, failed: false });
      return;
    }
    if (!state.src || state.failed) {
      if (cache && eager) {
        // 第一次出现：一次 fetch 拿字节，成功直接出 blob（只有一次网络下载）。
        let live = true;
        void loadBytes(mediaKey, url).then((src) => {
          if (!live || api.ownerKey() !== owner) return;
          if (typeof src === 'object' && src.failedUrl === url) {
            setState({ src: url, loaded: false, failed: true });
            if (
              (src.status === 401 || src.status === 403 || src.status === 'expired') &&
              recoverLink()
            )
              return;
            // fetch observed the actual HTTP failure; don't download it again just to raise an img error.
            if (src.status !== 'expired') runtimeLogs.captureResourceFailure('img');
            broken.current?.();
          } else if (typeof src === 'string') setState({ src, loaded: true, failed: false });
          else setState({ src: url, loaded: false, failed: false });
        });
        return () => {
          live = false;
        };
      }
      // 还没有画面（首次解析）：直接上，不必先探测一次再下载一次。
      setState({ src: url, loaded: false, failed: false });
      return;
    }
    let live = true;
    const probe = new Image();
    probe.onload = () => {
      if (!live || api.ownerKey() !== owner) return;
      markPainted(mediaKey, url);
      if (cache) cacheBytes(mediaKey, url);
      setState({ src: url, loaded: true, failed: false });
    };
    probe.onerror = () => {
      if (!live) return;
      // 新链接不能显示：保留还在显示的那张（如果有），同时让上层回源正式链接。
      setState((previous) => (previous.src ? previous : { ...previous, failed: true }));
      recoverLink();
    };
    probe.src = url;
    return () => {
      live = false;
    };
  }, [url, state.src, state.failed, mediaKey, cache, eager, owner, recoverLink]);
  if (state.failed) return <>{fallback}</>;
  if (!state.src) return null;
  const classes = [className, fade && state.loaded ? 'loaded' : ''].filter(Boolean).join(' ');
  return (
    <img
      className={classes || undefined}
      src={state.src}
      alt={alt}
      aria-hidden={alt ? undefined : true}
      width={width}
      height={height}
      // 已经画过的图（本轮或之前）不再 lazy：等进了视口才请求就又空白一帧。
      loading={eager || state.loaded ? 'eager' : 'lazy'}
      decoding="async"
      onLoad={() => {
        if (api.ownerKey() !== owner) return;
        retried.current = false;
        if (url) {
          markPainted(mediaKey, url);
          // blob 已经在内存里时 cacheBytes 会直接返回；懒加载的图在这里补一次字节缓存。
          if (cache) cacheBytes(mediaKey, url);
        }
        setState((previous) => (previous.loaded ? previous : { ...previous, loaded: true }));
      }}
      onError={() => {
        if (api.ownerKey() !== owner) return;
        if (state.src?.startsWith('blob:')) {
          // 内存里的地址被回收了：清掉缓存，退回网络链接再试一次。
          forgetBytes(mediaKey);
          if (url) {
            setState({ src: url, loaded: false, failed: false });
            return;
          }
        }
        // 换到新链接后，旧 <img> 的报错才晚到：不能把新链接也一起判死。
        if (url && state.src && state.src !== url) return;
        forgetPicture(mediaKey);
        setState((previous) => ({ ...previous, failed: true }));
        if (!recoverLink()) onBroken?.();
      }}
    />
  );
}

/**
 * 头像 / 聊天图片共用的「按 mediaId 记住链接 + 字节」图片组件（头像入口）。
 * 链接与“图片加载失败 → 回源正式 getMedia”都在这里闭环：冷启动先画的旧资料 hint
 * 失效时，不需要用户刷新就能自己恢复；连续失败保留占位图。
 */
export function CachedPicture({
  mediaId,
  hintUrl,
  className,
  alt = '',
  width,
  height,
  eager = true,
  thumbnail = false,
  fallback = null,
}: {
  mediaId: string;
  /** 资料顺带给的签名链接；没有时由 useMediaLink 自己取正式链接。 */
  hintUrl?: string;
  className?: string;
  alt?: string;
  /** 固定宽高，图片晚到也不撑开行。 */
  width?: number;
  height?: number;
  eager?: boolean;
  thumbnail?: boolean;
  /** 图片加载失败时显示（如昵称缩写）。 */
  fallback?: ReactNode;
}) {
  const mediaKey = `${thumbnail ? 't' : 'a'}:${mediaId}`;
  const placeholder = useRef<HTMLImageElement>(null);
  const [nearViewport, setNearViewport] = useState(false);
  const canLoad = eager || nearViewport || typeof IntersectionObserver === 'undefined';
  useEffect(() => {
    const element = placeholder.current;
    if (canLoad || !element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNearViewport(true);
      },
      { rootMargin: '240px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [canLoad]);
  const { link, reload, error } = useMediaLink(canLoad ? mediaId : undefined, hintUrl);
  // Delay the grant itself, so a lazy image first scrolled into view hours later gets a fresh one.
  if (!canLoad)
    return <img ref={placeholder} className={className} alt="" width={width} height={height} />;
  if (error && !link && !pictureSource(mediaKey)) return <>{fallback}</>;
  return (
    <CachedImage
      mediaKey={mediaKey}
      url={photoUrl(
        thumbnail ? (link?.thumbnailUrl ?? link?.url) : link?.url,
        link?.publicWeibo,
        api.ownerKey(),
      )}
      className={className}
      alt={alt}
      width={width}
      height={height}
      fallback={fallback}
      onLinkBroken={reload}
    />
  );
}

/** Older list records can carry only the URL. Recover the ID from our download route. */
const retiredMediaOrigins = new Set([
  'http://103.231.58.124',
  'http://app.weiban.online',
  'https://app.weiban.online',
  'http://weiban.online',
  'https://weiban.online',
  'http://www.weiban.online',
  'https://www.weiban.online',
]);

export function signedMediaId(url: string, acceptRetiredOrigin = true): string | undefined {
  try {
    const parsed = new URL(url, window.location.origin);
    const local = ['localhost', '127.0.0.1'].includes(window.location.hostname);
    if (
      (parsed.origin !== window.location.origin &&
        !(local && parsed.origin === 'http://127.0.0.1:3000') &&
        !(acceptRetiredOrigin && retiredMediaOrigins.has(parsed.origin))) ||
      !parsed.searchParams.has('token')
    )
      return undefined;
    return /^\/api\/v1\/media\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/content$/i.exec(
      parsed.pathname,
    )?.[1];
  } catch {
    return undefined;
  }
}

/** For older records containing a signed URL, and views which also accept external images. */
export function SignedPicture({
  url,
  alt = '',
  eager = true,
  ...props
}: {
  url: string;
  alt?: string;
  eager?: boolean;
  width?: number;
  height?: number;
}) {
  const mediaId = signedMediaId(url);
  if (mediaId && api.ownerKey() !== 'public')
    return (
      <CachedPicture
        key={mediaId}
        mediaId={mediaId}
        hintUrl={url}
        alt={alt}
        eager={eager}
        {...props}
      />
    );
  if (mediaId && !signedMediaId(url, false)) return null;
  return <img src={url} alt={alt} loading={eager ? 'eager' : 'lazy'} decoding="async" {...props} />;
}

// ---------- 角色头像 mediaId ----------

/** 记住角色这次用的头像 mediaId：资料还没读到时先挂图，不先闪文字占位。 */
export function rememberCharacterAvatar(characterId: string, mediaId: string | null | undefined) {
  ensureScope();
  if (!characterId) return;
  if (!mediaId) {
    avatarOf.delete(characterId);
    return;
  }
  avatarOf.delete(characterId);
  avatarOf.set(characterId, mediaId);
  trim(avatarOf, PICTURE_LIMIT);
}

export function recallCharacterAvatar(characterId: string): string | undefined {
  ensureScope();
  return characterId ? touch(avatarOf, characterId) : undefined;
}

// ---------- U8 启动预加载 ----------

/** 启动页期间解码过的头像：留着引用，浏览器才不会马上丢掉解码结果；有上限。 */
const decoded = new Set<HTMLImageElement>();
const DECODED_LIMIT = 80;

async function decodeInMemory(src: string): Promise<void> {
  if (typeof Image === 'undefined') return;
  const image = new Image();
  image.decoding = 'async';
  image.src = src;
  try {
    await image.decode();
  } catch {
    return;
  }
  decoded.add(image);
  while (decoded.size > DECODED_LIMIT) {
    const oldest = decoded.values().next();
    if (oldest.done) break;
    decoded.delete(oldest.value);
  }
}

/**
 * U8：启动页期间把一张头像的字节取进内存（与列表里 CachedPicture 同一个 `a:mediaId` 缓存）并解码，
 * 进首页时第一帧直接从内存出图。有资料顺带的签名链接就用它，否则取一次正式链接。
 * 并发由调用方控制（启动预加载最多 4 张同时下）；列表里同一张图在下载时直接复用这次请求。
 * 返回是否已就绪；失败不影响页面，页面照常自己加载。
 */
export async function preloadAvatar(mediaId: string, hintUrl?: string): Promise<boolean> {
  ensureScope();
  const owner = scope;
  const key = `a:${mediaId}`;
  let src = pictureSource(key);
  if (!src) {
    let link = freshLink(mediaId) ?? (hintUrl ? adoptHint(mediaId, hintUrl) : undefined);
    if (!link) {
      link = await fetchLink(mediaId).catch(() => undefined);
    }
    if (!link || tooBig.has(link.url) || owner !== scope) return false;
    const result = pictureSource(key) ?? (await loadBytes(key, link.url));
    src = typeof result === 'string' ? result : undefined;
    if (!src || owner !== scope) return false;
  }
  await decodeInMemory(src);
  return owner === scope;
}

// ---------- 当前账号自己的头像 ----------

/** 当前账号自己的头像 mediaId（资料还没读到时先用上次的，避免闪占位）。按账号区分。 */
const myAvatar = new Map<string, string | null>();
export function rememberMyAvatar(userId: string | undefined, mediaId: string | null | undefined) {
  if (userId && mediaId !== undefined) myAvatar.set(userId, mediaId);
}
export function recallMyAvatar(userId: string | undefined): string | null | undefined {
  return userId ? myAvatar.get(userId) : undefined;
}
