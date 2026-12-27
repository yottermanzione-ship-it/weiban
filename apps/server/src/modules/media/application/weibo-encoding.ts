import sharp from 'sharp';
import { MEDIA_LIMITS } from '@weiban/contracts';
import { AppError } from '../../../platform/index.js';

/** Only for platform-owned public Weibo material. The normal media path is separate. */
export interface WeiboImage {
  body: Buffer;
  mimeType: string;
  width: number;
  height: number;
  thumb: Buffer | null;
}

const KiB = 1024;
const inputOptions = { failOn: 'error', limitInputPixels: 40_000_000 } as const;
const formats: Record<string, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};
export const maxMain = 320 * KiB;
export const previewBytes = 40 * KiB;
export const smallPreviewBytes = 8 * KiB - 256; // leave room for the encrypted envelope in two blocks

async function render(
  source: Buffer,
  edge: number,
  quality: number,
  animated: boolean,
): Promise<WeiboImage> {
  const { data, info } = await sharp(source, { ...inputOptions, animated })
    .rotate()
    .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .webp({ quality, effort: 3 })
    .toBuffer({ resolveWithObject: true });
  return {
    body: data,
    width: info.width,
    height: info.pageHeight ?? info.height,
    mimeType: 'image/webp',
    thumb: null,
  };
}

export async function publicPreview(source: Buffer, small = false): Promise<WeiboImage> {
  // Never crop a wide landscape or a tall screenshot. Only the preview of a GIF is static.
  const sizes = small
    ? ([
        [256, 68],
        [176, 60],
        [112, 50],
      ] as const)
    : ([
        [640, 76],
        [512, 70],
        [384, 64],
        [256, 60],
      ] as const);
  for (const [side, quality] of sizes) {
    const image = await render(source, side, quality, false);
    if (image.body.length <= (small ? smallPreviewBytes : previewBytes)) return image;
  }
  if (!small) return publicPreview(source, true);
  throw new AppError('bad_request', '无法生成微博缩略图');
}

export async function encodeWeibo(source: Buffer, mime: string): Promise<WeiboImage> {
  try {
    if (!source.length || source.length > MEDIA_LIMITS.imageMaxBytes) throw new Error();
    const meta = await sharp(source, { ...inputOptions, animated: true }).metadata();
    if (
      !meta.width ||
      !meta.height ||
      meta.width * meta.height > inputOptions.limitInputPixels ||
      formats[meta.format ?? ''] !== mime ||
      !(MEDIA_LIMITS.imageMimeTypes as readonly string[]).includes(mime)
    )
      throw new Error();
    const moving = (meta.pages ?? 1) > 1;
    const preview = await publicPreview(source);
    const longest = Math.max(meta.width, meta.pageHeight ?? meta.height);
    const keepSmall = longest <= 1600 && source.length <= (moving ? maxMain : 64 * KiB);
    // Preserve the orientation-aware dimensions and animation of already small files. Even
    // those must pass the full decoder, not just a header check or first-frame thumbnail.
    if (keepSmall) {
      const validated = await sharp(source, { ...inputOptions, animated: true })
        .rotate()
        .webp({ quality: 75 })
        .toBuffer({ resolveWithObject: true });
      return {
        body: Buffer.from(source),
        mimeType: mime,
        width: validated.info.width,
        height: validated.info.pageHeight ?? validated.info.height,
        thumb: longest > 640 || source.length > previewBytes ? preview.body : null,
      };
    }
    // A 1600 px ceiling on a 1:10 screenshot leaves just 160 horizontal pixels.
    // Preserve the short edge when possible. The encoded byte limit stays the same.
    const ratio = longest / Math.min(meta.width, meta.pageHeight ?? meta.height);
    const longSide = (short: number, ceiling: number) =>
      Math.min(ceiling, Math.round(short * ratio));
    const sizes = moving
      ? ([
          [960, 76],
          [640, 70],
          [448, 64],
          [320, 55],
          [192, 50],
        ] as const)
      : ratio > 2.25 && longest > 1600
        ? ([
            [longSide(960, 8192), 82],
            [longSide(800, 6600), 77],
            [longSide(680, 5500), 72],
            [longSide(540, 4200), 68],
            [longSide(440, 3300), 64],
            [longSide(360, 2500), 60],
            [1280, 58],
            [720, 55],
          ] as const)
        : ([
            [1600, 82],
            [1440, 77],
            [1280, 72],
            [1080, 68],
            [896, 64],
            [720, 60],
          ] as const);
    for (const [side, quality] of sizes) {
      const image = await render(source, side, quality, moving);
      if (image.body.length > maxMain) continue;
      if (
        !moving &&
        image.body.length >= source.length &&
        source.length <= maxMain &&
        longest <= 1600
      ) {
        image.body = Buffer.from(source);
        image.mimeType = mime;
        const swap = (meta.orientation ?? 0) >= 5;
        image.width = swap ? meta.height : meta.width;
        image.height = swap ? meta.width : meta.height;
      }
      if (image.body.length > preview.body.length || Math.max(image.width, image.height) > 640)
        image.thumb = preview.body;
      return image;
    }
    // Oversized animation still has a valid still preview and the original post link.
    return preview;
  } catch {
    throw new AppError('bad_request', '微博图片无法解码或像素过大');
  }
}
