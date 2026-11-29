import { describe, expect, it } from 'vitest';
import { publicMomentImageRatio, publicMomentPhotoDraw } from './moment-scenery.js';

describe('公共朋友圈配图比例', () => {
  it('使用旧档比例和上限，零或缺失采用旧站无生图模型的默认值', () => {
    for (const input of [null, {}, { image_ratio: 0 }, { image_ratio: 'invalid' }])
      expect(publicMomentImageRatio(input)).toBe(0.22);
    expect(publicMomentImageRatio({ image_ratio: '0.15' })).toBe(0.15);
    expect(publicMomentImageRatio({ image_ratio: 0.8 })).toBe(0.3);
  });

  it('按角色和日期稳定抽签，选图库索引和比例抽签彼此独立', () => {
    const draws = Array.from({ length: 1000 }, (_, n) =>
      publicMomentPhotoDraw('role-' + n, '2026-11-30'),
    );
    expect(publicMomentPhotoDraw('role-0', '2026-11-30')).toEqual(draws[0]);
    expect(publicMomentPhotoDraw('role-0', '2026-12-01')).not.toEqual(draws[0]);
    const selected = draws.filter((x) => x.chance < 0.22);
    expect(selected.length).toBeGreaterThan(175);
    expect(selected.length).toBeLessThan(265);
    expect(new Set(selected.map((x) => x.index % 6)).size).toBe(6);
  });
});
