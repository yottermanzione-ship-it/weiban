import { MEDIA_LIMITS, type MediaSystemPort } from '@weiban/contracts';
import type { LinkPreviewService } from './link-preview.js';

/**
 * 头像公开来源抓取（2026-12-15）：安全抓取（SSRF/DNS/重定向/字节上限走 LinkPreviewService）
 * 后存为 character_avatar 媒体。微博图床自动带 Referer。失败返回 null，由调用方决定报错口径，
 * 不静默上架空头像。
 */
export async function fetchAvatarMedia(
  fetcher: Pick<LinkPreviewService, 'safeFetch'>,
  media: Pick<MediaSystemPort, 'putObject'>,
  url: string,
): Promise<string | null> {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  const weiboImage =
    host === 'sinaimg.cn' || host.endsWith('.sinaimg.cn') || host.endsWith('.weibo.com');
  const response = await fetcher.safeFetch(
    url,
    MEDIA_LIMITS.imageMaxBytes,
    weiboImage ? 'weibo-image' : undefined,
  );
  if (!response || response.status !== 200) return null;
  const mime = response.contentType.split(';')[0]!.trim().toLowerCase();
  if (!(MEDIA_LIMITS.imageMimeTypes as readonly string[]).includes(mime)) return null;
  const object = await media.putObject({
    ownerUserId: null,
    purpose: 'character_avatar',
    bytes: response.body,
    mimeType: mime,
  });
  return object.mediaId;
}
