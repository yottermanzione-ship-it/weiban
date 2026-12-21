/**
 * 3.26（G3-1）：models.dev 公开模型目录的解析与按模型名匹配（纯函数，不联网）。
 *
 * 数据源：https://models.dev/api.json（开源项目 sst/models.dev）。结构：
 *   { [providerId]: { id, name, models: { [modelId]: { id, name, attachment?, modalities?: { input: string[] },
 *     limit?: { context, output }, cost?: { input, output, cache_read?, cache_write? } } } } }
 * cost 单位是「美元 / 百万 token」；limit 单位是 token。
 *
 * 只保留预填需要的字段（压缩后约 1MB），存数据库缓存，后台检索在内存里做。
 */
import type { ModelsDevMatch, ModelsDevPrice } from '@weiban/contracts';

export const MODELS_DEV_URL = 'https://models.dev/api.json';
export const DEFAULT_USD_CNY_RATE = 7.2;

/** 压缩后的一条模型（字段名缩短，减少缓存体积）。 */
export interface CompactModel {
  /** providerId */
  p: string;
  /** modelId（服务商那边的原名） */
  id: string;
  /** 显示名 */
  n: string;
  /** 价格（美元 / 百万 token）：输入、输出、缓存读取、缓存写入；缺的为 null。 */
  c: [number | null, number | null, number | null, number | null] | null;
  /** 上下文长度、最大输出 */
  ctx: number | null;
  out: number | null;
  /** 输入支持图片：true / false / null（没写） */
  img: boolean | null;
}

export interface ModelsDevIndex {
  providers: Record<string, string>;
  models: CompactModel[];
}

const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const posInt = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;

/** 把 api.json 解析成压缩索引；结构不对抛出带中文原因的错误。 */
export function compactModelsDev(raw: unknown): ModelsDevIndex {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('models.dev 返回的数据格式不对（不是服务商列表）');
  const providers: Record<string, string> = {};
  const models: CompactModel[] = [];
  for (const [providerKey, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const provider = value as Record<string, unknown>;
    const pid = typeof provider.id === 'string' && provider.id ? provider.id : providerKey;
    const list = provider.models;
    if (!list || typeof list !== 'object') continue;
    providers[pid] =
      typeof provider.name === 'string' && provider.name ? provider.name.slice(0, 80) : pid;
    for (const [modelKey, m] of Object.entries(list as Record<string, unknown>)) {
      if (!m || typeof m !== 'object') continue;
      const model = m as Record<string, unknown>;
      const id = (typeof model.id === 'string' && model.id ? model.id : modelKey).slice(0, 200);
      const cost =
        model.cost && typeof model.cost === 'object'
          ? (model.cost as Record<string, unknown>)
          : null;
      const limit =
        model.limit && typeof model.limit === 'object'
          ? (model.limit as Record<string, unknown>)
          : null;
      const modalities =
        model.modalities && typeof model.modalities === 'object'
          ? (model.modalities as Record<string, unknown>)
          : null;
      const inputs = Array.isArray(modalities?.input) ? (modalities.input as unknown[]) : null;
      const price: CompactModel['c'] = cost
        ? [num(cost.input), num(cost.output), num(cost.cache_read), num(cost.cache_write)]
        : null;
      models.push({
        p: pid,
        id,
        n: (typeof model.name === 'string' && model.name ? model.name : id).slice(0, 120),
        c: price && price.some((v) => v !== null) ? price : null,
        ctx: posInt(limit?.context),
        out: posInt(limit?.output),
        img: inputs ? inputs.includes('image') : null,
      });
    }
  }
  if (!models.length) throw new Error('models.dev 返回的数据里没有模型');
  return { providers, models };
}

/**
 * 模型名规范化：小写；去掉「服务商/」前缀与已知的「:free」标记，保留规格后缀；空格、下划线、点号统一成连字符
 * （claude-opus-4.6 与 claude-opus-4-6 视为同一个）。
 */
export function normalizeModelName(name: string): string {
  let s = name.trim().toLowerCase();
  if (s.includes('/')) s = s.slice(s.lastIndexOf('/') + 1);
  s = s.replace(/^~/, '');
  s = s.replace(/:free$/, '');
  return s
    .replace(/[\s_.]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** 宽松匹配：再去掉日期、latest 等后缀（claude-sonnet-4-5-20250929 → claude-sonnet-4-5）。 */
export function looseModelName(normalized: string): string {
  return normalized
    .replace(/-(\d{8}|\d{4}-\d{2}-\d{2}|\d{6}|\d{4})$/, '')
    .replace(/-(latest|preview|exp|experimental)$/, '')
    .replace(/-(\d{8}|\d{4}-\d{2}-\d{2}|\d{6}|\d{4})$/, '');
}

/** 出品方 / 上游前缀 → models.dev 的官方服务商 ID。 */
const VENDOR_PROVIDERS: Array<[RegExp, string[]]> = [
  [/谷歌|google|gemini|gemma/i, ['google', 'google-vertex']],
  [/anthropic|claude/i, ['anthropic']],
  [/openai|gpt|^o\d/i, ['openai']],
  [/深度求索|deepseek/i, ['deepseek']],
  [/月之暗面|moonshot|kimi/i, ['moonshotai', 'moonshotai-cn']],
  [/智谱|zhipu|glm|z-?ai/i, ['zhipuai', 'zai']],
  [/阿里|通义|百炼|qwen|dashscope|alibaba/i, ['alibaba', 'alibaba-cn']],
  [/小米|xiaomi|mimo/i, ['xiaomi']],
  [/^x\.?ai$|grok/i, ['xai']],
  [/minimax|稀宇/i, ['minimax', 'minimax-cn']],
  [/mistral/i, ['mistral']],
  [/meta|llama/i, ['llama', 'meta']],
  [/字节|豆包|doubao|bytedance|volc/i, ['volcengine', 'bytedance']],
  [/cohere|command/i, ['cohere']],
];

/** 官方（首发）服务商：同名条目多时优先这些，再其次是有价格的条目。 */
const FIRST_PARTY = new Set(VENDOR_PROVIDERS.flatMap(([, ids]) => ids));

function vendorProviders(...hints: Array<string | undefined>): string[] {
  const out: string[] = [];
  for (const hint of hints) {
    const raw = (hint ?? '').trim();
    if (!raw) continue;
    for (const [re, ids] of VENDOR_PROVIDERS) if (re.test(raw)) out.push(...ids);
  }
  return out;
}

export interface ModelsDevLookupIndex {
  original: Map<string, CompactModel[]>;
  exact: Map<string, CompactModel[]>;
  loose: Map<string, CompactModel[]>;
  providers: Record<string, string>;
  providerNames: Map<string, Set<string>>;
  namespaces: Set<string>;
}

function providerHint(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function modelNamespace(id: string): string {
  return id.slice(0, id.lastIndexOf('/') + 1).toLowerCase();
}

export function buildLookupIndex(index: ModelsDevIndex): ModelsDevLookupIndex {
  const original = new Map<string, CompactModel[]>();
  const exact = new Map<string, CompactModel[]>();
  const loose = new Map<string, CompactModel[]>();
  const providerNames = new Map<string, Set<string>>();
  const namespaces = new Set<string>();
  const registerProviderName = (name: string, providerId: string) => {
    const key = providerHint(name);
    if (!key) return;
    const ids = providerNames.get(key) ?? new Set<string>();
    ids.add(providerId);
    providerNames.set(key, ids);
  };
  for (const [id, name] of Object.entries(index.providers)) {
    registerProviderName(id, id);
    registerProviderName(name, id);
  }
  const push = (map: Map<string, CompactModel[]>, key: string, m: CompactModel) => {
    if (!key) return;
    const list = map.get(key);
    if (list) list.push(m);
    else map.set(key, [m]);
  };
  for (const m of index.models) {
    registerProviderName(m.p, m.p);
    const namespace = modelNamespace(m.id);
    if (namespace) namespaces.add(namespace);
    const n = normalizeModelName(m.id);
    push(original, m.id.trim().toLowerCase(), m);
    push(exact, n, m);
    push(loose, looseModelName(n), m);
  }
  return { original, exact, loose, providers: index.providers, providerNames, namespaces };
}

function pickBest(candidates: CompactModel[], preferred: string[]): CompactModel {
  const score = (m: CompactModel) => {
    const pref = preferred.indexOf(m.p);
    return (
      (pref >= 0 ? 1000 - pref : 0) +
      (FIRST_PARTY.has(m.p) ? 100 : 0) +
      (m.c ? 10 : 0) +
      (m.ctx ? 2 : 0) +
      (m.out ? 1 : 0)
    );
  };
  return [...candidates].sort((a, b) => score(b) - score(a) || a.p.localeCompare(b.p))[0]!;
}

const round4 = (v: number) => Math.round(v * 10_000) / 10_000;

function knownProviders(index: ModelsDevLookupIndex, hint: string | undefined): Set<string> {
  const name = providerHint(hint);
  return index.providerNames.get(name) ?? new Set(vendorProviders(name));
}

function matchCandidates(
  index: ModelsDevLookupIndex,
  input: string,
  vendor: string | undefined,
  allowLoose: boolean,
  relayBase = false,
): { candidates: CompactModel[]; exact: boolean } | null {
  const normalized = normalizeModelName(input);
  const exact = index.exact.get(normalized) ?? [];
  const original = index.original.get(input.toLowerCase()) ?? [];
  const sameCase = original.filter((model) => model.id === input);
  const loose =
    !exact.length && allowLoose ? (index.loose.get(looseModelName(normalized)) ?? []) : [];
  const all = [...new Set([...original, ...exact, ...loose])];
  if (!all.length) return null;

  const prefixIds = knownProviders(index, input.split('/').at(-2));
  const vendorIds = knownProviders(index, vendor);
  const namespace = modelNamespace(input);
  const knownNamespace = index.namespaces.has(namespace);
  const bareName = input.split('/').at(-1)?.toLowerCase();
  const bareOriginal = all.filter((model) => model.id.toLowerCase() === bareName);
  // 其他平台收录过同一前缀下的别款型号，不代表本型号也来自那个平台。
  // 只有完整原名不存在、前缀与明确的厂商共同指向原厂时，才允许选择同名的原厂报价。
  const officialBare =
    !original.length &&
    bareOriginal.some(
      (model) => FIRST_PARTY.has(model.p) && vendorIds.has(model.p) && prefixIds.has(model.p),
    );
  const useNamespace = knownNamespace && !officialBare && !(relayBase && prefixIds.size);
  const originalTiers =
    relayBase && prefixIds.size
      ? [bareOriginal, sameCase, original]
      : [sameCase, original, bareOriginal];
  const tier = [...originalTiers, exact, loose].find((models) => models.length)!;
  // 先锁定原名层次。若有可靠厂商线索，只能在同一层内消歧；互相矛盾时留空。
  const candidates = tier.filter(
    (model) =>
      (!vendorIds.size || vendorIds.has(model.p)) &&
      (useNamespace
        ? modelNamespace(model.id) === namespace
        : !prefixIds.size || prefixIds.has(model.p)) &&
      (!officialBare || FIRST_PARTY.has(model.p)),
  );
  const prices = candidates
    .filter((model) => model.c !== null)
    .map((model) => JSON.stringify(model.c));
  return { candidates: new Set(prices).size > 1 ? [] : candidates, exact: tier !== loose };
}

export function toCny(price: ModelsDevPrice, rate: number): ModelsDevPrice {
  const f = (v: number | null) => (v === null ? null : Math.min(100_000, round4(v * rate)));
  return {
    input: f(price.input),
    output: f(price.output),
    cacheRead: f(price.cacheRead),
    cacheWrite: f(price.cacheWrite),
  };
}

// 中转站的强度和线路尾缀只在已知型号族上解释。先在每一层查完整型号，
// 保留正式规格（尤其 Qwen Max、Pro、Flash、版本号和日期），不改发给中转站的名字。
function relayBase(input: string) {
  const name = input.slice(input.lastIndexOf('/') + 1);
  if (/-(pdz|p-d-z)$/i.test(name)) return input.replace(/-(pdz|p-d-z)$/i, '');
  if (!/^(gpt-|o[134](?:-|$)|claude-|gemini-|grok-|deepseek-|glm-)/i.test(name)) return input;
  if (/^gpt-/i.test(name) && /-d$/i.test(name)) return input.slice(0, -2);
  if (/^(gemini-|grok-)/i.test(name) && /-max$/i.test(name)) return input.slice(0, -4);
  return input.replace(/-(minimal|low|medium|high|xhigh|ultra)$/i, '');
}

/** 按模型名（可带出品方）找最合适的一条；找不到返回 null。 */
export function lookupModel(
  index: ModelsDevLookupIndex,
  name: string,
  vendor: string | undefined,
  rate: number,
): ModelsDevMatch | null {
  const input = name.trim();
  const beforeFree = input.replace(/:free$/i, '');
  let base = beforeFree;
  const direct = matchCandidates(index, input, vendor, relayBase(base) === base);
  let match = direct;
  for (let i = 0; !match && i < 3; i++) {
    const next = relayBase(base);
    if (!next || base === next) break;
    base = next;
    match = matchCandidates(index, base, vendor, false, true);
  }
  const candidates = match?.candidates ?? [];
  if (!candidates.length) return null;
  const best = pickBest(candidates, vendorProviders(vendor, input.split('/').at(-2), input));
  const priceUsd: ModelsDevPrice = {
    input: best.c?.[0] ?? null,
    output: best.c?.[1] ?? null,
    cacheRead: best.c?.[2] ?? null,
    cacheWrite: best.c?.[3] ?? null,
  };
  return {
    providerId: best.p,
    providerName: index.providers[best.p] ?? best.p,
    modelId: best.id,
    name: best.n,
    exact: direct?.exact === true,
    alternatives: candidates.length - 1,
    priceUsd,
    priceCny: toCny(priceUsd, rate),
    contextTokens: best.ctx,
    maxOutputTokens: best.out,
    supportsImage: best.img,
  };
}
