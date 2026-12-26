import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  geography,
  mainland,
  localities,
  filterRegions,
  type CountryData,
  type Directory,
} from '../src/data/region-atlas.js';

const read = (file: string) =>
  JSON.parse(
    readFileSync(new URL('../public/regions/v1/' + file + '.json', import.meta.url), 'utf8'),
  );
describe('地区选择共用同一份本地数据', () => {
  it('省市、直辖市、直管市、区县和无下级城市均可选', () => {
    const cn = mainland(read('CN'));
    expect(cn.children).toHaveLength(31);
    const guangdong = cn.children.find((c) => c.title === '广东省')!;
    expect(guangdong.choices.map((c) => c.label)).toContain('佛山市');
    expect(filterRegions(cn.choices, 'foshan')[0]?.label).toBe('佛山市');
    expect(filterRegions(cn.choices, '顺德区')[0]?.value).toBe('佛山市 顺德区');
    expect(cn.choices.filter((c) => c.value === '济源市')).toHaveLength(1);
    expect(cn.choices.some((c) => c.label === '县')).toBe(false);
    expect(cn.children.find((c) => c.title === '重庆市')?.choices).toHaveLength(38);
    expect(cn.choices.every((c) => c.value.length <= 32)).toBe(true);
  });
  it('新加坡规划区和马来西亚州县能用中英文查找', () => {
    const dir = read('directory') as Directory;
    const asia = geography(2, dir);
    expect(asia.children.slice(0, 2).map((c) => c.title)).toEqual(['新加坡', '马来西亚']);
    const sg = localities('新加坡', read('SG').SG);
    expect(sg.choices).toHaveLength(56);
    expect(filterRegions(sg.choices, 'Tampines')[0]?.value).toBe('新加坡 淡滨尼');
    expect(filterRegions(sg.choices, '兀兰')[0]?.value).toBe('新加坡 兀兰');
    const my = localities('马来西亚', read('MY').MY);
    expect(my.children).toHaveLength(16);
    for (const [input, label] of [
      ['Johor Bahru', '新山'],
      ['PetalingJaya', '八打灵再也'],
      ['怡保', '怡保'],
      ['亚庇', '亚庇'],
      ['Penang', '槟城'],
      ['Kota Kinabalu', '亚庇'],
    ] as const)
      expect(filterRegions(my.choices, input).some((c) => c.label === label)).toBe(true);
  });
  it('所有分包都可达，选择的值符合资料长度，空行政区没有死入口', () => {
    const dir = read('directory') as Directory;
    const available = new Map(
      [1, 2, 3, 4, 5, 7].flatMap((i) =>
        geography(i, dir).children.map((c) => [c.code, c.title] as const),
      ),
    );
    expect([...available.keys()].sort()).toEqual(Object.keys(dir).sort());
    const loaded = new Map<string, Record<string, CountryData>>();
    let count = 0;
    for (const [key, [, , file]] of Object.entries(dir)) {
      if (!loaded.has(file)) loaded.set(file, read(file));
      const data = loaded.get(file)![key]!;
      const listing = localities(available.get(key)!, data);
      count += listing.choices.length;
      expect(listing.choices.length, key).toBeGreaterThan(0);
      expect(
        listing.choices.every(
          (v) => v.value.length > 0 && v.value.length <= 32 && !v.value.includes('undefined'),
        ),
        key,
      ).toBe(true);
    }
    expect(count).toBeGreaterThan(200000);
  });
});
