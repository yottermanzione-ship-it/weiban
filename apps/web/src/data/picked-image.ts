import { ApiFailure } from '@weiban/client-core';
import { MEDIA_LIMITS } from '@weiban/contracts';

/** FileReader also works on WebViews predating Blob.arrayBuffer(). */
async function imageType(file: Blob): Promise<string> {
  const header = await new Promise<Uint8Array | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = reader.onabort = () => resolve(null);
    reader.readAsArrayBuffer(file.slice(0, 12));
  });
  if (!header) {
    // Some providers can still stream their original file to the server. Its decoder verifies the bytes.
    if (MEDIA_LIMITS.imageMimeTypes.some((mime) => mime === file.type)) return file.type;
    throw new ApiFailure('bad_request', '无法读取这张照片，请从相册重新选择', 400);
  }
  const tag = String.fromCharCode(...header);
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return 'image/jpeg';
  if (tag.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (tag.startsWith('GIF87a') || tag.startsWith('GIF89a')) return 'image/gif';
  if (tag.startsWith('RIFF') && tag.slice(8) === 'WEBP') return 'image/webp';
  if (tag.slice(4, 8) === 'ftyp') {
    const brand = tag.slice(8);
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return 'image/heic';
    if (brand === 'mif1' || brand === 'msf1') return 'image/heif';
  }
  if (tag.startsWith('BM')) return 'image/bmp';
  throw new ApiFailure('bad_request', '无法识别图片格式，请选择 JPG、PNG、WebP 或 GIF', 400);
}

async function decode(blob: Blob) {
  try {
    const bitmap = await createImageBitmap(blob);
    return { source: bitmap, release: () => bitmap.close?.() };
  } catch {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    try {
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = reject;
        image.src = url;
      });
      return { source: image, release: () => URL.revokeObjectURL(url) };
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
  }
}

const tooLarge = () => new ApiFailure('bad_request', '图片超过 10 MB，请选择较小的照片', 400);

/** Normalize picker metadata before preview or upload. The server still decodes and verifies every upload. */
export async function prepareImage(file: File, { resize = true } = {}) {
  const type = await imageType(file);
  const supported = MEDIA_LIMITS.imageMimeTypes.some((mime) => mime === type);
  const original = file.type === type ? file : file.slice(0, file.size, type);
  const withinLimit = file.size <= MEDIA_LIMITS.imageMaxBytes;
  if ((!resize || type === 'image/gif') && !withinLimit) throw tooLarge();
  if (!resize && supported) return { blob: original, width: null, height: null };

  let decoded: Awaited<ReturnType<typeof decode>> | undefined;
  let width: number | null = null;
  let height: number | null = null;
  try {
    decoded = await decode(original);
    width = decoded.source.width;
    height = decoded.source.height;
    const longest = Math.max(width, height);
    if (supported && (type === 'image/gif' || (longest <= 2048 && withinLimit)))
      return { blob: original, width, height };

    const scale = Math.min(1, 2048 / longest);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (context) {
      context.drawImage(decoded.source, 0, 0, canvas.width, canvas.height);
      const jpeg = await new Promise<Blob | null>((done) =>
        canvas.toBlob(done, 'image/jpeg', 0.86),
      );
      if (jpeg && jpeg.size > 0 && jpeg.size <= MEDIA_LIMITS.imageMaxBytes)
        return { blob: jpeg, width: canvas.width, height: canvas.height };
    }
  } catch {
    // Some phones can upload a supported original even when their local decoder or canvas fails.
  } finally {
    decoded?.release();
  }
  if (!supported)
    throw new ApiFailure('bad_request', '这台设备无法转换这种照片，请导出为 JPG 或选择截图', 400);
  if (!withinLimit) throw tooLarge();
  return { blob: original, width, height };
}
