import { describe, expect, it, vi } from 'vitest';
import { fetchAvatarMedia } from './avatar-fetch.js';

function deps(response: unknown) {
  const safeFetch = vi.fn(async () => response);
  const putObject = vi.fn(async () => ({ mediaId: 'media-1' }));
  return { safeFetch, putObject };
}

describe('fetchAvatarMedia', () => {
  it('微博图床带 weibo-image 来源抓取并存 character_avatar', async () => {
    const { safeFetch, putObject } = deps({
      status: 200,
      contentType: 'image/jpeg',
      body: new Uint8Array([1]),
    });
    await expect(
      fetchAvatarMedia(
        { safeFetch } as never,
        { putObject } as never,
        'https://tvax1.sinaimg.cn/a.jpg',
      ),
    ).resolves.toBe('media-1');
    expect(safeFetch).toHaveBeenCalledWith(
      'https://tvax1.sinaimg.cn/a.jpg',
      expect.any(Number),
      'weibo-image',
    );
    expect(putObject).toHaveBeenCalledWith(
      expect.objectContaining({ purpose: 'character_avatar', mimeType: 'image/jpeg' }),
    );
  });

  it('非图片或抓取失败返回 null，不存媒体', async () => {
    const html = deps({ status: 200, contentType: 'text/html', body: new Uint8Array() });
    await expect(
      fetchAvatarMedia(
        { safeFetch: html.safeFetch } as never,
        { putObject: html.putObject } as never,
        'https://example.com/a',
      ),
    ).resolves.toBeNull();
    expect(html.putObject).not.toHaveBeenCalled();
    const missing = deps(null);
    await expect(
      fetchAvatarMedia(
        { safeFetch: missing.safeFetch } as never,
        { putObject: missing.putObject } as never,
        'not-a-url',
      ),
    ).resolves.toBeNull();
  });
});
