import { randomBytes } from 'node:crypto';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { encodeWeibo, publicPreview, smallPreviewBytes } from './weibo-encoding.js';

describe('公开微博图片分级', () => {
  it('高细节照片按字节回退，旋转后保持比例，主图与两级预览均有上限', async () => {
    const width = 1920,
      height = 1280;
    const source = await sharp(randomBytes(width * height * 3), {
      raw: { width, height, channels: 3 },
    })
      .withMetadata({ orientation: 6 })
      .jpeg({ quality: 92 })
      .toBuffer();
    const main = await encodeWeibo(source, 'image/jpeg');
    expect(main.mimeType).toBe('image/webp');
    expect(main.body.length).toBeLessThanOrEqual(320 * 1024);
    expect(main.height).toBeGreaterThanOrEqual(720);
    expect(main.height).toBeLessThanOrEqual(1600);
    expect(main.height / main.width).toBeCloseTo(1.5, 2);
    expect(main.thumb).not.toBeNull();
    expect(main.thumb!.length).toBeLessThanOrEqual(40 * 1024);
    const small = await publicPreview(source, true);
    expect(small.body.length).toBeLessThanOrEqual(smallPreviewBytes);
    for (const data of [main.body, main.thumb!, small.body]) {
      const meta = await sharp(data).metadata();
      expect(meta.format).toBe('webp');
      expect(meta.height! / meta.width!).toBeCloseTo(1.5, 1);
      expect(meta.exif).toBeUndefined();
    }
  });
  it('较清晰的长图不裁边、不放大，微型图保留原始字节且不写第二份', async () => {
    const source = await sharp({
      create: { width: 800, height: 4000, channels: 3, background: '#aa8855' },
    })
      .png()
      .toBuffer();
    const main = await encodeWeibo(source, 'image/png');
    expect([main.width, main.height]).toEqual([800, 4000]);
    const tiny = await sharp(source).resize({ height: 60 }).png().toBuffer();
    const result = await encodeWeibo(tiny, 'image/png');
    expect(result.body.equals(tiny)).toBe(true);
    expect(result.thumb).toBeNull();
    expect([result.width, result.height]).toEqual([12, 60]);
  });
  it('很长的截图和横图优先保留短边清晰度，字节上限仍有效', async () => {
    for (const [width, height] of [
      [800, 12000],
      [12000, 800],
    ] as const) {
      const source = await sharp({ create: { width, height, channels: 3, background: '#f6eee4' } })
        .png()
        .toBuffer();
      const photo = await encodeWeibo(source, 'image/png');
      expect(Math.max(photo.width, photo.height)).toBe(8192);
      expect(Math.min(photo.width, photo.height)).toBeGreaterThanOrEqual(540);
      expect(photo.width > photo.height).toBe(width > height);
      expect(photo.body.length).toBeLessThanOrEqual(320 * 1024);
      expect(photo.thumb!.length).toBeLessThanOrEqual(40 * 1024);
    }
  });
  it('复杂透明 PNG 即使在极端压力下也可得到不超过两个块的缩略图', async () => {
    const source = await sharp(randomBytes(512 * 512 * 4), {
      raw: { width: 512, height: 512, channels: 4 },
    })
      .png()
      .toBuffer();
    const valid = await encodeWeibo(source, 'image/png');
    const tiny = await publicPreview(source, true);
    expect(valid.body.length).toBeLessThanOrEqual(320 * 1024);
    expect(tiny.body.length).toBeLessThanOrEqual(smallPreviewBytes);
    expect((await sharp(tiny.body).metadata()).hasAlpha).toBe(true);
  });

  it('小图如果携带 EXIF 或附加内容，转码且不保留元数据或尾部文本', async () => {
    const editor = sharp({
      create: { width: 800, height: 500, channels: 3, background: '#f2eee4' },
    });
    const jpeg = await editor
      .clone()
      .withMetadata({ orientation: 6, exif: { IFD0: { ImageDescription: 'synthetic-canary' } } })
      .jpeg()
      .toBuffer();
    const png = Buffer.concat([
      await editor.clone().png().toBuffer(),
      Buffer.from('synthetic-canary'),
    ]);
    for (const [source, mime] of [
      [jpeg, 'image/jpeg'],
      [png, 'image/png'],
    ] as const) {
      const transformed = await encodeWeibo(source, mime);
      expect(transformed.mimeType).toBe('image/webp');
      expect(transformed.body.includes(Buffer.from('synthetic-canary'))).toBe(false);
      expect((await sharp(transformed.body).metadata()).exif).toBeUndefined();
    }
  });

  it('标准 PNG 内的文本块不可随小图透传', async () => {
    const png = await sharp({
      create: { width: 160, height: 160, channels: 3, background: '#335577' },
    })
      .png()
      .toBuffer();
    const block = Buffer.from('tEXtComment\0png-text-canary', 'ascii');
    const length = Buffer.alloc(4),
      crc = Buffer.alloc(4);
    length.writeUInt32BE(block.length - 4);
    crc.writeUInt32BE(crc32(block));
    const input = Buffer.concat([png.subarray(0, -12), length, block, crc, png.subarray(-12)]);
    const result = await encodeWeibo(input, 'image/png');
    expect(result.body.includes(Buffer.from('png-text-canary'))).toBe(false);
    expect([result.width, result.height]).toEqual([160, 160]);
  });

  it('总帧像素超限时只解码第一帧做预览', async () => {
    // Build a small valid GIF with many repeated frames, without allocating the whole stack.
    const two = await sharp(
      Buffer.concat([Buffer.alloc(640 * 480 * 3, 10), Buffer.alloc(640 * 480 * 3, 220)]),
      { raw: { width: 640, height: 960, channels: 3, pageHeight: 480 } },
    )
      .gif({ loop: 0, delay: [40, 40] })
      .toBuffer();
    const start = two.indexOf(Buffer.from([33, 249, 4]));
    expect(start).toBeGreaterThan(0);
    const many = Buffer.concat([
      two.subarray(0, start),
      ...Array.from({ length: 70 }, () => two.subarray(start, -1)),
      Buffer.from([59]),
    ]);
    expect((await sharp(many).metadata()).pages).toBe(140);
    const preview = await encodeWeibo(many, 'image/gif');
    expect(preview.width).toBe(640);
    expect(preview.mimeType).toBe('image/webp');
    expect(preview.body.length).toBeLessThanOrEqual(40 * 1024);
  });

  it('拒绝伪格式、截断、空文件和过大的输入', async () => {
    const bytes = await sharp({
      create: { width: 120, height: 100, channels: 3, background: '#6080dc' },
    })
      .jpeg()
      .toBuffer();
    for (const [image, mime] of [
      [bytes, 'image/gif'],
      [bytes.subarray(0, 32), 'image/jpeg'],
      [Buffer.alloc(0), 'image/webp'],
      [Buffer.alloc(10 * 1024 * 1024 + 1), 'image/png'],
    ] as const)
      await expect(encodeWeibo(image, mime)).rejects.toMatchObject({ code: 'bad_request' });
  });
});
