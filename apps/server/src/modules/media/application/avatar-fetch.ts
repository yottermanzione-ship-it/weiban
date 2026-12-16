import { MEDIA_LIMITS, type MediaSystemPort } from '@weiban/contracts';
import type { LinkPreviewService } from './link-preview.js';

export interface AvatarFetchLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

const IMAGE_MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
};

function normalizeImageMime(raw: string): string {
  const base = raw.split(';')[0]!.trim().toLowerCase();
  return IMAGE_MIME_ALIASES[base] ?? base;
}

/** 按常见位图文件头识别真实 MIME（兼容 CDN 自动转码但未改 Content-Type 的场景，最终仍经 sharp 真图解码校验）。 */
function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg';
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return 'image/png';
  if (bytes.length >= 6) {
    const header = String.fromCharCode(
      bytes[0]!,
      bytes[1]!,
      bytes[2]!,
      bytes[3]!,
      bytes[4]!,
      bytes[5]!,
    );
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12) {
    const riff = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
    const webp = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp';
  }
  return null;
}

/**
 * 头像公开来源抓取（2026-12-15）：安全抓取（SSRF/DNS/重定向/字节上限走 LinkPreviewService）
 * 后存为 character_avatar 媒体。微博图床自动带 Referer。失败记录脱敏诊断日志并返回 null，
 * 由调用方决定报错口径，不静默上架空头像。
 */
export async function fetchAvatarMedia(
  fetcher: Pick<LinkPreviewService, 'safeFetch'>,
  media: Pick<MediaSystemPort, 'putObject'>,
  url: string,
  logger?: AvatarFetchLogger,
): Promise<string | null> {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    logger?.warn({ reason: 'invalid_url' }, '头像抓取失败');
    return null;
  }
  const weiboImage =
    host === 'sinaimg.cn' || host.endsWith('.sinaimg.cn') || host.endsWith('.weibo.com');
  let response: Awaited<ReturnType<Pick<LinkPreviewService, 'safeFetch'>['safeFetch']>>;
  try {
    response = await fetcher.safeFetch(
      url,
      MEDIA_LIMITS.imageMaxBytes,
      weiboImage ? 'weibo-image' : undefined,
    );
  } catch {
    logger?.warn({ host, reason: 'fetch_error' }, '头像抓取失败');
    return null;
  }
  if (!response) {
    logger?.warn({ host, reason: 'fetch_unavailable' }, '头像抓取失败');
    return null;
  }
  if (response.status !== 200) {
    logger?.warn({ host, status: response.status, reason: 'http_status' }, '头像抓取失败');
    return null;
  }
  const declaredMime = normalizeImageMime(response.contentType);
  if (!(MEDIA_LIMITS.imageMimeTypes as readonly string[]).includes(declaredMime)) {
    logger?.warn(
      {
        host,
        status: response.status,
        reason: 'unsupported_content_type',
        contentType: declaredMime || 'empty',
      },
      '头像抓取失败',
    );
    return null;
  }
  const sniffed = sniffImageMime(response.body);
  const mimeType =
    sniffed && (MEDIA_LIMITS.imageMimeTypes as readonly string[]).includes(sniffed)
      ? sniffed
      : declaredMime;
  try {
    const object = await media.putObject({
      ownerUserId: null,
      purpose: 'character_avatar',
      bytes: response.body,
      mimeType,
    });
    return object.mediaId;
  } catch (error) {
    const errorCode =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code ?? '')
        : undefined;
    logger?.warn(
      {
        host,
        status: response.status,
        reason: 'decode_or_store_failed',
        ...(errorCode ? { errorCode } : {}),
      },
      '头像抓取失败',
    );
    return null;
  }
}
