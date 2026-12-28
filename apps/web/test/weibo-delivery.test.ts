import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { directPhotosEnabled, setDirectPhotos, photoUrl } from '../src/data/weibo-delivery.js';
import { photoRows } from '../src/features/moment-photo-layout.js';

const signed =
  'https://app.weiban.online/api/v1/media/10000000-1000-4000-8000-000000000001/content?token=example#expires=12345';
const account = 'trial:session';
beforeEach(() => {
  const db = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => db.get(k),
    setItem: (k: string, v: string) => db.set(k, v),
    removeItem: (k: string) => db.delete(k),
  });
  vi.stubGlobal('navigator', { userAgent: 'WeibanShell/3 WeibanPublicPhotos/1' });
});
afterEach(() => vi.unstubAllGlobals());
it('只给本机已选择直连的当前用户、受支持的安卓壳和有效公开图片链接加标记', () => {
  expect(photoUrl(signed, true, account)).toBe(signed);
  expect(setDirectPhotos(account, true)).toBe(true);
  expect(photoUrl(signed, true, account)).toBe(signed.replace('#', '&wb=1#'));
  expect(directPhotosEnabled('trial:otherSession')).toBe(true);
  expect(photoUrl(signed, true, 'other:session')).toBe(signed);
  expect(photoUrl(signed, false, account)).toBe(signed);
  expect(photoUrl(signed, true, 'public')).toBe(signed);
  expect(setDirectPhotos('public', true)).toBe(false);
  for (const v of [
    signed.replace('app.', 'evil.'),
    signed.replace('https', 'http'),
    signed.replace('?token=', '?k=1&token='),
    signed.replace('#', '&next=x#'),
  ]) {
    expect(photoUrl(v, true, account)).toBe(v);
  }
  vi.stubGlobal('navigator', { userAgent: 'Chrome/131 WeibanShell/3' });
  expect(photoUrl(signed, true, account)).toBe(signed);
});
it('关闭和浏览器存储不可用时均走原路径', () => {
  expect(setDirectPhotos(account, true)).toBe(true);
  expect(setDirectPhotos(account, false)).toBe(true);
  expect(photoUrl(signed, true, account)).toBe(signed);
  vi.stubGlobal('localStorage', {
    getItem: () => {
      throw Error('offline');
    },
  });
  expect(photoUrl(signed, true, account)).toBe(signed);
});
it('多图顺序、丢失宽高及超长图边界', () => {
  for (let n = 1; n <= 9; n++) {
    const pictures = Array.from({ length: n }, (_, i) => ({
      mediaId: String(i),
      width: i === 0 ? null : i % 2 ? 100 : 2000,
      height: i === 0 ? null : i % 2 ? 2100 : 100,
    }));
    const rows = photoRows(pictures);
    expect(rows.flat().map((r) => r.index)).toEqual(pictures.map((_, i) => i));
    expect(rows[0]![0]!.ratio).toBe(1);
    expect(rows.flat().every((t) => t.ratio >= 0.45 && t.ratio <= 2.8)).toBe(true);
    expect(rows.every((row) => row.length <= 3)).toBe(true);
  }
});
