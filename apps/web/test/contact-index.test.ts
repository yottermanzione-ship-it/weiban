import { describe, it, expect } from 'vitest';
import { contactInitial, contactLabel } from '../src/data/contact-index.js';

describe('通讯录索引', () => {
  it.each([
    ['刘老根儿', 'L'],
    ['刘', 'L'],
    ['劉先生', 'L'],
    ['李小姐', 'L'],
    ['唐棠', 'T'],
    ['宋松', 'S'],
    ['沈云', 'S'],
    ['王维', 'W'],
    ['卫青', 'W'],
    ['司马南', 'S'],
    ['单先生', 'S'],
    ['欧阳晴', 'O'],
    ['  ✨ 小飞', 'X'],
    ['Émile', 'E'],
    ['ｍax', 'M'],
    ['000', '\u0023'],
    ['', '\u0023'],
  ])('%s → %s', (name, initial) => expect(contactInitial(name)).toBe(initial));
  it('显示与分组使用同一个名字，非空备注优先，清除备注时回到角色名', () => {
    for (const [remark, expected] of [
      [' 刘老师 ', 'L'],
      [' ', 'S'],
      [null, 'S'],
    ] as const) {
      const displayed = contactLabel(remark, '孙小雨');
      expect(contactInitial(displayed)).toBe(expected);
    }
  });
});
