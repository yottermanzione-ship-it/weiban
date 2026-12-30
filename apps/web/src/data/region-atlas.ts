import { previewFetch } from './preview-site.js';
import { REGION_GROUPS } from './regions.js';

export type Region = { label: string; hint?: string; value: string; search: string };
export type RegionBranch = {
  title: string;
  choices: Region[];
  children: RegionBranch[];
  code?: string;
  keywords?: string;
};
export type ProvinceData = {
  provinces: Record<string, [string, string[]][]>;
  pinyin: Record<string, string>;
};
export type CountryData = [string[], [string, number, string?][]];
export type Directory = Record<string, [string, string, string]>;
const folder = '/regions/v1/';
const recent = new Map<string, Promise<unknown>>();
export async function atlas<T>(stem: string): Promise<T> {
  if (!/^[a-zA-Z-]+$/.test(stem)) throw new Error('无效地区');
  let result = recent.get(stem);
  if (!result) {
    const pending = previewFetch(folder + stem + '.json', {
      referrerPolicy: 'no-referrer',
    }).then(async (response) => {
      if (!response.ok) throw new Error('地区列表读取失败');
      return response.json() as Promise<unknown>;
    });
    recent.set(stem, pending);
    void pending.catch(() => {
      if (recent.get(stem) === pending) recent.delete(stem);
    });
    if (recent.size > 8) recent.delete(recent.keys().next().value!);
    result = pending;
  }
  return (await result) as T;
}
const continents = ['', '', 'AS', 'EU', 'NA', 'SA AF OC', '', 'AN'];
export const normalizeRegion = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f\s\-·'’.,]/g, '')
    .toLowerCase();
function item(label: string, value = label, hint = '', extra = ''): Region {
  return { label, value, hint, search: normalizeRegion([label, value, hint, extra].join('/')) };
}
export function filterRegions(choices: Region[], query: string) {
  const needle = normalizeRegion(query);
  if (!needle) return choices;
  const first: Region[] = [],
    rest: Region[] = [];
  for (const row of choices) {
    if (!row.search.includes(needle)) continue;
    if (row.search.startsWith(needle) || row.search.includes('/' + needle)) first.push(row);
    else rest.push(row);
  }
  return first.concat(rest);
}
const branch = (title: string): RegionBranch => ({ title, choices: [], children: [] });
export function mainland(data: ProvinceData): RegionBranch {
  const root = branch('中国大陆');
  for (const [province, cities] of Object.entries(data.provinces)) {
    const area = branch(province);
    area.keywords = data.pinyin[province];
    const municipality = cities.length === 1 && cities[0]?.[0] === province;
    for (const [city, districts] of cities) {
      const town = item(city, city, municipality ? '' : province, data.pinyin[city]);
      area.choices.push(town);
      root.choices.push(town);
      const inside = municipality ? area : branch(city);
      for (const district of districts) {
        const full = city + ' ' + district;
        const choice = item(
          district,
          full.length <= 32 ? full : district,
          city,
          data.pinyin[district],
        );
        inside.choices.push(choice);
        root.choices.push(choice);
      }
      if (!municipality && districts.length) area.children.push(inside);
    }
    root.children.push(area);
  }
  return root;
}
function localName(id: string, english: string) {
  if (id === 'TW') return '中国台湾';
  if (id === 'HK') return '中国香港';
  if (id === 'MO') return '中国澳门';
  if (id === 'SG') return '新加坡';
  if (id === 'MY') return '马来西亚';
  try {
    return names?.of(id) || english;
  } catch {
    return english;
  }
}
const names =
  typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames('zh-CN', { type: 'region', fallback: 'none' })
    : null;
export function geography(index: number, directory: Directory): RegionBranch {
  const source = REGION_GROUPS[index];
  const group = branch(source?.label ?? '地区');
  const codes = Object.keys(directory).filter((id) =>
    index === 1
      ? ['TW', 'HK', 'MO'].includes(id)
      : !['TW', 'HK', 'MO'].includes(id) &&
        continents[index]?.split(' ').includes(directory[id]![0]),
  );
  const priority = ['SG', 'MY', 'HK', 'MO', 'TW'];
  const rank = (x: string) => (priority.includes(x) ? priority.indexOf(x) : 100);
  const choices = codes.map((id) => {
    const country = branch(localName(id, directory[id]![1]));
    country.keywords = directory[id]![1] + ' ' + id;
    country.code = id;
    return country;
  });
  group.children = choices.sort(
    (a, b) => rank(a.code!) - rank(b.code!) || a.title.localeCompare(b.title, 'zh-CN'),
  );
  group.choices = (source?.items ?? [])
    .filter((s) => !choices.some((c) => c.title === s))
    .map((s) => item(s));
  return group;
}
export function localities(title: string, data: CountryData): RegionBranch {
  const [names, rows] = data;
  const section = branch(title);
  const sub = names.map(branch);
  const repeated = new Set<string>(),
    seen = new Set<string>();
  for (const [name] of rows) {
    if (seen.has(name)) repeated.add(name);
    seen.add(name);
  }
  // Keep the country itself as an option (including city states and legacy country-level entries).
  if (title.length <= 32) section.choices.push(item(title));
  for (const [label, index, aliases = ''] of rows) {
    const parent = sub[index];
    const area = parent?.title ?? '';
    const full = repeated.has(label) && area && area !== label ? area + ' ' + label : label;
    const value = [title + ' ' + full, full, title + ' ' + label, label].find(
      (s) => s.length <= 32,
    );
    if (!value) continue;
    const original = aliases.split(',')[0];
    const subtitle = [
      area !== label ? area : '',
      original && /[一-鿿]/.test(label) && /[a-z]/i.test(original) ? original : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const entry = item(label, value, subtitle, aliases);
    section.choices.push(entry);
    parent?.choices.push(entry);
  }
  if (names.length > 1 && rows.length > 100)
    section.children = sub
      .filter((s) => s.title && s.choices.length)
      .sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
  return section;
}
export async function openRegion(index: number, code?: string) {
  if (index === 0) return mainland(await atlas<ProvinceData>('CN'));
  if (index === 6) return geography(index, {});
  const directory = await atlas<Directory>('directory');
  if (!code) return geography(index, directory);
  const [, english, stem] = directory[code]!;
  const source = await atlas<Record<string, CountryData>>(stem);
  return localities(localName(code, english), source[code]!);
}
export async function nearbyRegion(latitude: number, longitude: number) {
  // Every location gets the same file. Neither coordinates nor a geohash enter the URL.
  const points = await atlas<[number, number, string][]>('nearby');
  const horizontal = Math.cos((latitude * Math.PI) / 180);
  let best = 55 ** 2,
    name: string | null = null;
  for (const [lat, lon, label] of points) {
    const distance = 111 ** 2 * ((lat - latitude) ** 2 + (horizontal * (lon - longitude)) ** 2);
    if (distance < best) {
      best = distance;
      name = label;
    }
  }
  return name;
}
