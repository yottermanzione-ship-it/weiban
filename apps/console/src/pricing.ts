import { listOf, asText, textOf, entity, one, type Row } from './ops';
import { money, num } from './presentation';
import { obsoleteChoice } from './model-scenarios';
export function margin(sale: unknown, cost: unknown) {
  if (
    typeof sale !== 'number' ||
    typeof cost !== 'number' ||
    !Number.isSafeInteger(sale) ||
    !Number.isSafeInteger(cost)
  )
    return { difference: '未填写', ratio: '—', rate: '—', tone: 'quiet' };
  const diff = sale - cost;
  return {
    difference: diff === 0 ? '持平' : money(diff),
    ratio: cost === 0 ? '零成本' : num(sale / cost, 4) + ' 倍',
    rate: cost === 0 ? '—' : num(diff / cost, 6) + ' 元',
    tone: diff < 0 ? 'bad' : diff > 0 ? 'good' : 'quiet',
  };
}
export function noPrice(catalog: Row[], rows: Row[]) {
  const all = new Set(rows.map((x) => asText(x, 'modelKey')));
  return catalog
    .filter((x) => x.enabled && !x.deletedAt && !all.has(asText(x, 'modelKey')))
    .map((x) => asText(x, 'displayName') || asText(x, 'modelKey'));
}
export function compactPrices(rows: unknown) {
  return listOf(rows).map((r) => ({
    modelKey: r.modelKey,
    unit: r.unit,
    priceMicros: r.priceMicros,
    costMicros: r.costMicros,
    band: r.band ?? null,
  }));
}
function changed(a: unknown, b: unknown): boolean {
  if (a === b) return false;
  if (a === undefined || a === null || typeof a !== 'object' || typeof b !== 'object' || b === null)
    return true;
  const x = entity(a),
    y = entity(b);
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a) !== JSON.stringify(b);
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].some((k) => changed(x[k], y[k]));
}
// 目录写入每次传入的单价会重建全天价。只发送明确改动的项目，保留已有分时与单独成本。
export function modelWrite(draft: Row, base: Row, creating: boolean) {
  const invalid = obsoleteChoice('upsertModel', draft, base);
  if (invalid) throw new Error(invalid);
  const data = one(draft);
  // 写入契约要求提供此兼容字段，当前服务固定返回空数组。
  data.defaultFor = [];
  if (!creating && draft.modelKey !== base.modelKey)
    throw new Error('编辑现有模型时不能更改模型键');
  if (!creating && !textOf(base.expectedRevision)) throw new Error('无法核对目录版本，请刷新详情');
  data.expectedRevision = creating ? null : base.expectedRevision;
  const service = listOf(data.serviceRates);
  const old = listOf(base.serviceRates);
  if (!creating && old.some((x) => !service.some((y) => x.unit === y.unit)))
    throw new Error('要移除已有的服务计价单位，请从价目表创建新版本。');
  const touched = service.filter(
    (x) =>
      creating ||
      changed(
        x,
        old.find((y) => x.unit === y.unit),
      ),
  );
  if (touched.length) data.serviceRates = touched;
  else delete data.serviceRates;
  if (!creating && !changed(data.rates, base.rates) && !changed(data.costRates, base.costRates)) {
    data.rates = null;
    delete data.costRates;
  }
  const routes = listOf(data.routes);
  if (!routes.length) {
    if (!creating && listOf(base.routes).length > 0) throw new Error('至少保留一条可用线路。');
    delete data.routes;
  } else {
    const changingPrimary =
      !creating &&
      (data.upstreamId !== base.upstreamId || data.upstreamModelId !== base.upstreamModelId);
    if (changingPrimary) {
      const original = routes.find((row) => row.upstreamId === base.upstreamId);
      if (!original || original.upstreamModelId !== base.upstreamModelId)
        throw new Error('主线路和线路列表同时变动，请只在下方的线路列表修改。');
      original.upstreamId = data.upstreamId;
      original.upstreamModelId = data.upstreamModelId;
    }
    if (new Set(routes.map((x) => x.upstreamId)).size !== routes.length)
      throw new Error('同一个上游账号只能设置一条线路。');
    const primary = [...routes].sort(
      (a, b) => Number(a.priority) - Number(b.priority) || Number(b.weight) - Number(a.weight),
    )[0]!;
    if (!creating && changed(data.billingBounds, base.billingBounds)) {
      if (
        changed(
          primary.billingBounds,
          listOf(base.routes).find((x) => x.upstreamId === primary.upstreamId)?.billingBounds,
        )
      )
        throw new Error('计费边界有两处修改，请使用线路里的计费边界。');
      primary.billingBounds = data.billingBounds;
    }
    data.upstreamId = primary.upstreamId;
    data.upstreamModelId = primary.upstreamModelId;
    data.billingBounds = primary.billingBounds ?? null;
  }
  return data;
}
// 只撤回仍和自动填值相同的字段。手工输入的金额、原始文件里的价格都要留下。
export function quoteHistory() {
  const changes = new Map<string, { before: unknown; applied: Row }>();
  function undo(target: Row, key: string) {
    const change = changes.get(key);
    if (!change) return;
    const current = target[key];
    if (current !== null && typeof current === 'object') {
      const original = entity(change.before);
      const copy = { ...entity(current) };
      for (const [k, v] of Object.entries(change.applied)) {
        if (copy[k] === v) {
          if (Object.hasOwn(original, k)) copy[k] = original[k];
          else delete copy[k];
        }
      }
      if (!Object.keys(copy).length && change.before === undefined) delete target[key];
      else target[key] = Object.keys(copy).length ? copy : change.before;
    }
    changes.delete(key);
  }
  return {
    apply(target: Row, key: string, patch: Row) {
      undo(target, key);
      const prev = target[key];
      changes.set(key, { before: prev, applied: patch });
      target[key] = { ...entity(prev), ...patch };
    },
    clear(target: Row) {
      for (const key of changes.keys()) undo(target, key);
    },
  };
}
