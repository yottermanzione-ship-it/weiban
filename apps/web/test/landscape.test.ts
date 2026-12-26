import { expect, it } from 'vitest';
import { landscape } from '../src/features/moment-landscape.js';

it('本地预置封面随好友标识稳定分布，昵称和创建途径不影响分配', () => {
  const read = (i: number) => landscape('70000000-0000-4000-a000-' + String(i).padStart(12, '0'));
  const frames = new Set(Array.from({ length: 1200 }, (_, index) => read(index)));
  expect(frames.has(undefined)).toBe(false);
  expect(frames.size).toBe(20);
  expect(Array.from(frames).every((url) => !!url && !/^https?:/.test(url))).toBe(true);
  expect(read(71)).toEqual(read(71));
  expect(landscape()).toContain('00-bay');
});
