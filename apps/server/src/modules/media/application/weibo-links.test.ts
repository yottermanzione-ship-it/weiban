import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { TestClock } from '../../../platform/index.js';
import { WeiboLinks, trustedWeiboUrl, UnlinkableWeiboImage } from './weibo-links.js';

const raw = 'https://wx2.sinaimg.cn/mw2000/abc123.jpg';
const sample = () =>
  sharp({ create: { width: 1200, height: 900, channels: 3, background: '#367786' } })
    .jpeg()
    .toBuffer();
const row = async (links: WeiboLinks, body: Buffer, url = raw) => {
  const id = randomUUID();
  return {
    id,
    ownerId: null,
    purpose: 'weibo_material',
    ...(await links.prepare(id, url, body, 'image/jpeg')),
  };
};
describe('微博配图只保存受信来源和摘要', () => {
  it('并发已满后排队不超过八秒，超时请求不继续回源，完成后可继续读图', async () => {
    const clock = new TestClock(),
      links = new WeiboLinks(clock, 0),
      buf = await sample();
    const refs = await Promise.all(
      Array.from({ length: 5 }, (_, i) => row(links, buf, raw.replace('abc', 'asset' + i))),
    );
    let done!: () => void;
    const paused = new Promise<void>((resolve) => {
      done = resolve;
    });
    const fetch = vi.fn(async (url: string) => {
      await paused;
      return { status: 200, contentType: 'image/jpeg', body: buf, finalUrl: new URL(url) };
    });
    links.attach({ safeFetch: fetch });
    vi.useFakeTimers();
    try {
      const active = refs.slice(0, 4).map((r) => links.read(r, false));
      const timeout = expect(links.read(refs[4]!, true)).rejects.toMatchObject({
        code: 'service_unavailable',
      });
      await vi.advanceTimersByTimeAsync(8001);
      await timeout;
      done();
      await Promise.all(active);
      expect(fetch).toHaveBeenCalledTimes(4);
      expect((await links.read(refs[4]!, false)).body.equals(buf)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(5);
    } finally {
      done();
      vi.useRealTimers();
    }
  });
  it('只收公开图片地址，拒绝查询串、认证、其他主机、路径混淆和不可信内容', () => {
    expect(trustedWeiboUrl(raw)).toBe(raw);
    for (const v of [
      'http://wx2.sinaimg.cn/mw2000/a.jpg',
      raw + '?sign=1',
      raw + '#secret',
      raw + '\n',
      raw.replace('wx2', 'fake@wx2'),
      raw.replace('wx2', 'wx5'),
      raw.replace('abc', '../abc'),
      raw.replace('abc', '%2fabc'),
      raw.replace('jpg', 'svg'),
      raw.replace('.cn/', '.cn.evil.com/'),
    ])
      expect(() => trustedWeiboUrl(v)).toThrow(UnlinkableWeiboImage);
  });
  it('多个相同素材只缓存一次，过期后九个并发请求只回源一次，返回字节互相隔离', async () => {
    const clock = new TestClock(),
      links = new WeiboLinks(clock),
      buf = await sample();
    const fetch = vi.fn(async () => ({
      status: 200,
      contentType: 'image/jpeg',
      body: buf,
      finalUrl: new URL(raw),
    }));
    links.attach({ safeFetch: fetch });
    const a = await row(links, buf),
      b = await row(links, buf);
    expect(a.storageKey).not.toContain(a.id + '.sealed');
    expect(links.usage().images).toBe(1);
    (await links.read(a, false)).body.fill(0);
    expect((await links.read(b, false)).body.equals(buf)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    clock.advance(21 * 60_000);
    expect(links.usage().bytes).toBe(0);
    const all = await Promise.all(
      Array.from({ length: 9 }, (_, i) => links.read(i % 2 ? a : b, i !== 0)),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(all[0]!.body.equals(buf)).toBe(true);
    expect(all[1]!.mimeType).toBe('image/webp');
    expect(links.usage().bytes).toBeLessThanOrEqual(links.usage().limit);
  });
  it('冷列表只缓存缩略图，点开后原图不能复用低清图，小图先发的大图并发请求仍合并', async () => {
    const clock = new TestClock();
    const links = new WeiboLinks(clock);
    const source = await sample(),
      ref = await row(links, source);
    const fetch = vi.fn(async () => ({
      status: 200,
      finalUrl: new URL(raw),
      contentType: 'image/jpeg',
      body: source,
    }));
    links.attach({ safeFetch: fetch });
    clock.advance(21 * 60000);
    const a = await links.read(ref, true);
    expect((await sharp(a.body).metadata()).width).toBeLessThanOrEqual(640);
    expect(links.usage().bytes).toBe(a.body.length);
    expect((await links.read(ref, true)).body.equals(a.body)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    const b = await links.read(ref, false);
    expect(b.body.equals(source)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    clock.advance(21 * 60000);
    const [small, full] = await Promise.all([links.read(ref, true), links.read(ref, false)]);
    expect(full.body.equals(source)).toBe(true);
    expect(small.body.equals(a.body)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('首次不匹配后重试成功，仍只缓存所请求的缩略图，直到用户点开大图', async () => {
    const clock = new TestClock();
    const links = new WeiboLinks(clock);
    const source = await sample();
    const ref = await row(links, source);
    const other = await sharp(source).negate().jpeg().toBuffer();
    let n = 0;
    const fetch = vi.fn(async () => ({
      status: 200,
      finalUrl: new URL(raw),
      contentType: 'image/jpeg',
      body: n++ === 0 ? other : source,
    }));
    links.attach({ safeFetch: fetch });
    clock.advance(21 * 60000);
    const preview = await links.read(ref, true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((await sharp(preview.body).metadata()).width).toBeLessThanOrEqual(640);
    expect(links.usage().bytes).toBe(preview.body.length);
    expect((await links.read(ref, true)).body.equals(preview.body)).toBe(true);
    expect((await links.read(ref, false)).body.equals(source)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('拒绝远端换图与跳转，失败时短期抑制重复请求，恢复后可展示', async () => {
    const clock = new TestClock(),
      links = new WeiboLinks(clock, 0),
      buf = await sample(),
      ref = await row(links, buf);
    let changed = true,
      redirect = false;
    const fetch = vi.fn(async () => ({
      status: 200,
      contentType: 'image/jpeg',
      body: changed ? Buffer.from('not the same') : buf,
      finalUrl: new URL(redirect ? 'https://wx2.sinaimg.cn/large/other.jpg' : raw),
    }));
    links.attach({ safeFetch: fetch });
    for (let i = 0; i < 3; i++)
      await expect(links.read(ref, false)).rejects.toMatchObject({ code: 'not_found' });
    expect(fetch).toHaveBeenCalledTimes(2);
    changed = false;
    redirect = true;
    clock.advance(31_000);
    await expect(links.read(ref, true)).rejects.toMatchObject({ code: 'not_found' });
    redirect = false;
    clock.advance(31_000);
    expect((await links.read(ref, false)).body.equals(buf)).toBe(true);
    expect(links.usage().images).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  it('同路径短暂返回不同内容，只收下一次匹配原摘要的响应，读图不接收替换件', async () => {
    const links = new WeiboLinks(new TestClock(), 0),
      image = await sample();
    const original = await row(links, image);
    expect(links.publicSource(original).url).toBe(raw);
    expect(() => links.publicSource({ ...original, ownerId: randomUUID() })).toThrow();
    expect(() => links.publicSource({ ...original, purpose: 'character_avatar' })).toThrow();
    let requests = 0;
    links.attach({
      safeFetch: async () => ({
        status: 200,
        finalUrl: new URL(raw),
        contentType: 'image/jpeg',
        body: ++requests === 1 ? Buffer.from('other') : image,
      }),
    });
    expect((await links.read(original, false)).body.equals(image)).toBe(true);
    expect(requests).toBe(2);
  });
  it('同一 JPEG 元数据变动只能返回原先已核准的 WebP 字节，原件清理仍需源字节一致', async () => {
    const clock = new TestClock();
    const links = new WeiboLinks(clock);
    const base = await sharp(await sample())
      .withExif({ IFD0: { Artist: 'sample-A' } })
      .jpeg()
      .toBuffer();
    const variant = await sharp(await sample())
      .withExif({ IFD0: { Artist: 'sample-B' } })
      .jpeg()
      .toBuffer();
    expect(variant.equals(base)).toBe(false);
    const ref = await row(links, base);
    const before = await links.read(ref, false);
    expect(before.mimeType).toBe('image/webp');
    let body = variant;
    links.attach({
      safeFetch: async () => ({
        status: 200,
        finalUrl: new URL(raw),
        contentType: 'image/jpeg',
        body,
      }),
    });
    await expect(links.verifyBeforeRemoval(ref)).rejects.toMatchObject({
      reason: 'digest_mismatch',
    });
    clock.advance(21 * 60000);
    expect((await links.read(ref, false)).body.equals(before.body)).toBe(true);
    const miniature = await links.read(ref, true);
    expect((await sharp(miniature.body).metadata()).exif).toBeUndefined();
    await expect(links.read({ ...ref, contentHash: '0'.repeat(64) }, false)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(links.verifyBeforeRemoval(ref)).rejects.toMatchObject({
      reason: 'digest_mismatch',
    });
    body = await sharp(base).negate().jpeg().toBuffer();
    clock.advance(21 * 60000);
    await expect(links.read(ref, true)).rejects.toMatchObject({ code: 'not_found' });
  });
  it('只有平台公开微博图片可以命中，其他图片和错误媒体 ID 不发请求', async () => {
    const links = new WeiboLinks(new TestClock(), 0);
    const ref = await row(links, await sample());
    const fetch = vi.fn(async () => null);
    links.attach({ safeFetch: fetch });
    for (const patch of [
      { id: randomUUID() },
      { purpose: 'chat_image' },
      { ownerId: randomUUID() },
    ])
      await expect(links.read({ ...ref, ...patch }, false)).rejects.toMatchObject({
        code: 'not_found',
      });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('热点图片受总字节数限制，超过阈值淘汰旧图', async () => {
    const buf = await sample(),
      links = new WeiboLinks(new TestClock(), buf.length + 3200);
    const old = await row(links, buf);
    await row(links, buf, raw.replace('abc', 'def'));
    expect(links.usage().images).toBe(1);
    await expect(links.read(old, false)).rejects.toMatchObject({ code: 'not_found' });
  });
});
