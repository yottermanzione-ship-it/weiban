import type { Op } from './ops';
export function uploadPurpose(op: Op, name: string) {
  if (['wechatQr', 'alipayQr'].includes(name)) return 'qr';
  if (['avatarMediaId', 'imageMediaId', 'selfReferenceMediaIds'].includes(name))
    return 'character_avatar';
  if (['sampleMediaId', 'careFallbackMediaId'].includes(name)) return 'voice_sample';
  if (name === 'mediaId' && op === 'addSticker') return 'sticker_library';
  if (
    name === 'imageMediaIds' ||
    (['baby', 'junior', 'adult'].includes(name) && ['createSpecies', 'updateSpecies'].includes(op))
  )
    return 'pet_art';
  if (name === 'mediaId' && ['createTemplate', 'updateTemplate'].includes(op))
    return 'card_template';
  if (name === 'coverMediaId') return 'character_avatar';
  return '';
}
export function qrData(file: File) {
  if (!['image/jpeg', 'image/png'].includes(file.type) || file.size > 299970)
    throw new Error('请选小于 293 KB 的 PNG 或 JPG 收款码');
  return new Promise<string>((yes, no) => {
    const r = new FileReader();
    r.onload = () => (typeof r.result === 'string' ? yes(r.result) : no(new Error('无法读取图片')));
    r.onerror = () => no(new Error('无法读取图片'));
    r.readAsDataURL(file);
  });
}
export function safeImage(v: unknown) {
  if (typeof v !== 'string') return '';
  if (/^data:image\/(?:png|jpeg|webp);base64,[\w+/=]+$/.test(v)) return v;
  try {
    const u = new URL(v, location.href);
    if (
      /^https?:$/.test(u.protocol) &&
      /^\/api\/v1\/media\/[a-f0-9-]{36}\/content$/i.test(u.pathname) &&
      /^https?:$/.test(location.protocol)
    )
      return u.pathname + u.search;
    if (
      u.origin === location.origin &&
      /^https?:$/.test(u.protocol) &&
      /^\/(?:api\/v1\/media\/|media\/|assets\/)/.test(u.pathname)
    )
      return u.href;
  } catch {
    /* 不展示陌生来源的媒体 */
  }
  return '';
}
