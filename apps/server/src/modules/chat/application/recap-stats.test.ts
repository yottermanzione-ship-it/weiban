import { describe, expect, it } from 'vitest';
import { selectStratifiedAnnualFragments } from './recap-stats.js';

interface FakeFrag {
  seq: number;
  period: 'early' | 'middle' | 'late';
  month: string;
}

describe('年度来信全年早/中/晚三段分层采样', () => {
  it('12 个月高密度消息下严格按三段均衡分配，不会被前半年截断', () => {
    const early: FakeFrag[] = Array.from({ length: 20 }, (_, i) => ({
      seq: i + 1,
      period: 'early',
      month: `2026-0${(i % 4) + 1}`,
    }));
    const middle: FakeFrag[] = Array.from({ length: 20 }, (_, i) => ({
      seq: 100 + i + 1,
      period: 'middle',
      month: `2026-0${(i % 4) + 5}`,
    }));
    const late: FakeFrag[] = Array.from({ length: 20 }, (_, i) => ({
      seq: 200 + i + 1,
      period: 'late',
      month: `2026-${String((i % 4) + 9).padStart(2, '0')}`,
    }));

    const picked = selectStratifiedAnnualFragments([early, middle, late], 24);
    expect(picked).toHaveLength(24);
    expect(picked.filter((f) => f.period === 'early')).toHaveLength(8);
    expect(picked.filter((f) => f.period === 'middle')).toHaveLength(8);
    expect(picked.filter((f) => f.period === 'late')).toHaveLength(8);
    // 结果保持按时间序号升序
    expect(picked.map((f) => f.seq)).toEqual([...picked.map((f) => f.seq)].sort((a, b) => a - b));
  });

  it('中段稀少时全额保留中段代表，并将余量均衡回补到早段与晚段', () => {
    const early: FakeFrag[] = Array.from({ length: 30 }, (_, i) => ({
      seq: i + 1,
      period: 'early',
      month: '2026-02',
    }));
    const middle: FakeFrag[] = [
      { seq: 150, period: 'middle', month: '2026-06' },
      { seq: 151, period: 'middle', month: '2026-07' },
    ];
    const late: FakeFrag[] = Array.from({ length: 30 }, (_, i) => ({
      seq: 300 + i + 1,
      period: 'late',
      month: '2026-12',
    }));

    const picked = selectStratifiedAnnualFragments([early, middle, late], 24);
    expect(picked).toHaveLength(24);
    expect(picked.filter((f) => f.period === 'middle').map((f) => f.seq)).toEqual([150, 151]);
    expect(picked.filter((f) => f.period === 'early')).toHaveLength(11);
    expect(picked.filter((f) => f.period === 'late')).toHaveLength(11);
  });

  it('仅单段有消息或配额为 0 时安全返回', () => {
    const late: FakeFrag[] = Array.from({ length: 5 }, (_, i) => ({
      seq: 500 + i,
      period: 'late',
      month: '2026-12',
    }));
    expect(selectStratifiedAnnualFragments([[], [], late], 24)).toHaveLength(5);
    expect(selectStratifiedAnnualFragments([[], [], late], 0)).toEqual([]);
  });
});
