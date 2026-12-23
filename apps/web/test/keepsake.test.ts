import { expect, it } from 'vitest';
import { keepsakeName, keepsakePicture } from '../src/features/keepsake.js';

it('只改内置纪念卡标题，不改自定义文案、好感度阶段和获取条件', () => {
  const milestone = (day: number) => ({
    kind: 'anniversary' as const,
    title: '认识第 ' + day + ' 天',
  });
  const selected = [7, 30, 100].map(milestone);
  expect(selected.map(keepsakeName)).toEqual(['初寄春风', '满月来信', '百日成诗']);
  expect(selected.map((c) => c.title)).toEqual(['认识第 7 天', '认识第 30 天', '认识第 100 天']);
  expect(new Set(selected.map(keepsakePicture)).size).toBe(3);
  expect(keepsakeName({ kind: 'familiarity', title: '朋友' })).toBe('朋友');
  expect(keepsakeName({ kind: 'moment', title: '认识第 7 天' })).toBe('认识第 7 天');
  expect(keepsakeName({ kind: 'anniversary', title: '窗台上的花开了' })).toBe('窗台上的花开了');
  expect(keepsakeName(milestone(999))).toBe('认识第 999 天');
});
