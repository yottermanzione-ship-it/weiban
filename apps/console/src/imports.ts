import { z } from 'zod';
import { inferModel, writableVendor } from './brands';
import { entity, textOf, type Row } from './ops';
import { editSeed } from './schema';
const money = z.number().min(0).max(100000);
const tier = z.object({
  input: money,
  output: money,
  cache: money.nullish(),
  cache_write: money.nullish(),
  cache_write_5m: money.nullish(),
  cache_write_1h: money.nullish(),
});
const files = z.object({
  models: z
    .array(
      z.object({
        model: z.string().trim().min(1),
        vendor: z.string().trim().nullish(),
        retail_prices_cny_per_mtok: tier,
        supplier_lowest_prices_cny_per_mtok: tier.nullish(),
        public_display_official_multiplier: money.nullish(),
        arena_overall_rank: z.number().int().positive().nullish(),
        arena_model: z.string().nullish(),
        supplier_lowest_model: z.string().nullish(),
        needs_validation: z.boolean().nullish(),
      }),
    )
    .min(1)
    .max(2000),
});
function rates(v: z.infer<typeof tier>) {
  return {
    input: v.input,
    output: v.output,
    cache: v.cache ?? null,
    cacheWrite5m: v.cache_write_5m ?? v.cache_write ?? null,
    cacheWrite1h: v.cache_write_1h ?? null,
  };
}
export function parseOffers(t: string) {
  const parsed = files.safeParse(JSON.parse(t));
  if (!parsed.success)
    throw Error(
      '导入文件缺少或包含无效的名称、厂商或报价。请检查 ' +
        (parsed.error.issues[0]?.path.join('.') || 'models'),
    );
  return parsed.data.models.map((item, i) => {
    const name = item.model.trim(),
      guessed = inferModel(name),
      vendor = item.vendor
        ? writableVendor(item.vendor) || item.vendor
        : guessed.vendorName || inferModel(item.supplier_lowest_model ?? '').vendorName,
      provider = vendor
        .toLowerCase()
        .replace(/[^a-z0-9_.-]+/g, '-')
        .replace(/^[_.-]+/, '')
        .slice(0, 48);
    const id =
      name
        .split('/')
        .at(-1)
        ?.replace(/[^a-zA-Z0-9_.:-]+/g, '-')
        .replace(/^[_.:-]+/, '')
        .slice(0, 80) || '';
    return {
      key:
        (!item.vendor && guessed.modelKey) ||
        (provider ? provider + '/' + id : inferModel(name, vendor).modelKey),
      name,
      upstreamName: item.supplier_lowest_model?.trim() || name,
      vendor,
      rank: item.arena_overall_rank ?? null,
      arena: item.arena_model,
      manual: item.public_display_official_multiplier,
      enabled: false,
      checked: false,
      done: false,
      verify: item.needs_validation === true,
      retail: rates(item.retail_prices_cny_per_mtok),
      cost: item.supplier_lowest_prices_cny_per_mtok
        ? rates(item.supplier_lowest_prices_cny_per_mtok)
        : null,
      index: i + 1,
      context: 128000,
      maxOutput: 8192,
      vision: false,
      info: '',
      error: '',
      hint: '',
      match: null as Row | null,
    };
  });
}
export type Offer = ReturnType<typeof parseOffers>[number];
export function importData(o: Offer, upstream: string, existing?: Row) {
  const model = existing
    ? editSeed('upsertModel', existing)
    : {
        modelKey: o.key,
        tags: [],
        enabled: o.enabled,
        upstreamId: upstream,
        upstreamModelId: o.upstreamName,
        defaultFor: [],
        expectedRevision: null,
        scenarios: ['chat', 'voice_call', 'private'],
        sortOrder: o.rank ?? o.index,
        capabilities: o.vision ? ['vision'] : [],
        billingBounds: {
          format: 'billing-bounds-v1',
          text: {
            contextTokens: o.context,
            maxOutputTokens: o.maxOutput,
            totalOutputIncludesReasoning: true,
            outputParameter: 'max_tokens',
            maxImages: o.vision ? 4 : 0,
          },
        },
      };
  return {
    ...model,
    displayName: o.name,
    vendorName: o.vendor,
    rates: o.retail,
    ...(o.cost ? { costRates: o.cost } : {}),
    ...(o.arena !== undefined ? { arenaModelName: o.arena } : {}),
    ...(o.manual !== undefined ? { displayMultiplierManual: o.manual } : {}),
    leaderboardRank: o.rank,
  };
}
const undoQuote = new WeakMap<Offer, () => void>();
export function discardSuggestion(o: Offer) {
  undoQuote.get(o)?.();
  undoQuote.delete(o);
  o.match = null;
  o.checked = false;
  o.hint = '名称有变动，请重新核对报价';
}
export function quoteImport(o: Offer, match: Row) {
  undoQuote.get(o)?.();
  const undo: (() => void)[] = [];
  function assign<T extends object, K extends keyof T>(obj: T, k: K, v: T[K]) {
    const prev = obj[k];
    obj[k] = v;
    undo.push(() => {
      if (obj[k] === v) obj[k] = prev;
    });
  }
  undoQuote.set(o, () => undo.forEach((fn) => fn()));
  const p = entity(match.priceCny);
  if (!match.providerName) return;
  o.match = match;
  o.hint = textOf(match.providerName) + ' · ' + textOf(match.modelId);
  if (typeof match.contextTokens === 'number')
    assign(o, 'context', Math.min(10000000, match.contextTokens));
  if (typeof match.maxOutputTokens === 'number')
    assign(o, 'maxOutput', Math.min(32000, match.maxOutputTokens));
  if (match.supportsImage === true) assign(o, 'vision', true);
  for (const row of [o.retail, o.cost])
    if (row && typeof p.input === 'number' && p.input > 0) {
      if (row.cache === null && typeof p.cacheRead === 'number')
        assign(row, 'cache', Number(((row.input * p.cacheRead) / p.input).toFixed(4)));
      if (row.cacheWrite5m === null && typeof p.cacheWrite === 'number')
        assign(row, 'cacheWrite5m', Number(((row.input * p.cacheWrite) / p.input).toFixed(4)));
    }
}
