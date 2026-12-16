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

  it('非图片或抓取失败返回 null，不存媒体，且记录脱敏结构化 warn 日志', async () => {
    const warn = vi.fn();
    const html = deps({ status: 200, contentType: 'text/html', body: new Uint8Array() });
    await expect(
      fetchAvatarMedia(
        { safeFetch: html.safeFetch } as never,
        { putObject: html.putObject } as never,
        'https://example.com/a?token=super-secret-token',
        { warn },
      ),
    ).resolves.toBeNull();
    expect(html.putObject).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'example.com',
        status: 200,
        reason: 'unsupported_content_type',
      }),
      expect.any(String),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('super-secret-token');

    const missing = deps(null);
    await expect(
      fetchAvatarMedia(
        { safeFetch: missing.safeFetch } as never,
        { putObject: missing.putObject } as never,
        'not-a-url',
        { warn },
      ),
    ).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith({ reason: 'invalid_url' }, expect.any(String));
  });

  it('兼容 image/jpg 非标头及 CDN 返回 WebP 正文但标 JPEG 头的场景', async () => {
    const jpgHeader = deps({
      status: 200,
      contentType: 'image/jpg; charset=binary',
      body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
    });
    await expect(
      fetchAvatarMedia(
        { safeFetch: jpgHeader.safeFetch } as never,
        { putObject: jpgHeader.putObject } as never,
        'https://cdn.example.com/a.jpg',
      ),
    ).resolves.toBe('media-1');
    expect(jpgHeader.putObject).toHaveBeenCalledWith(
      expect.objectContaining({ purpose: 'character_avatar', mimeType: 'image/jpeg' }),
    );

    // WebP 文件头（RIFF....WEBP）但响应头标 image/jpeg：按真实位图头归并 image/webp，仍交由 sharp 解码校验。
    const webpBytes = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');
    const cdnWebp = deps({
      status: 200,
      contentType: 'image/jpeg',
      body: webpBytes,
    });
    await expect(
      fetchAvatarMedia(
        { safeFetch: cdnWebp.safeFetch } as never,
        { putObject: cdnWebp.putObject } as never,
        'https://tvax1.sinaimg.cn/avatar.jpg',
      ),
    ).resolves.toBe('media-1');
    expect(cdnWebp.putObject).toHaveBeenCalledWith(
      expect.objectContaining({ purpose: 'character_avatar', mimeType: 'image/webp' }),
    );
  });

  it('HTTP 非 200、网络抛错与解码入库失败均返回 null 并记录脱敏 warn 日志', async () => {
    const warn = vi.fn();
    const notFound = deps({ status: 404, contentType: 'image/png', body: new Uint8Array() });
    await expect(
      fetchAvatarMedia(
        { safeFetch: notFound.safeFetch } as never,
        { putObject: notFound.putObject } as never,
        'https://img.example.com/404.png?auth=secret',
        { warn },
      ),
    ).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(
      { host: 'img.example.com', status: 404, reason: 'http_status' },
      expect.any(String),
    );

    const decodeFailed = {
      safeFetch: vi.fn(async () => ({
        status: 200,
        contentType: 'image/png',
        body: new Uint8Array([1, 2, 3]),
      })),
      putObject: vi.fn(async () => {
        throw Object.assign(new Error('图片无法解码'), { code: 'bad_request' });
      }),
    };
    await expect(
      fetchAvatarMedia(
        { safeFetch: decodeFailed.safeFetch } as never,
        { putObject: decodeFailed.putObject } as never,
        'https://img.example.com/corrupt.png?sig=secret2',
        { warn },
      ),
    ).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(
      {
        host: 'img.example.com',
        status: 200,
        reason: 'decode_or_store_failed',
        errorCode: 'bad_request',
      },
      expect.any(String),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });
});
