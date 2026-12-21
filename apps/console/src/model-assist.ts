import { asText, type Row } from './ops';
import {
  inferModel,
  canonicalVendor,
  vendorNames,
  writableDisplayName,
  writableVendor,
} from './brands';

export function vendorOptions(rows: Row[]) {
  const all = new Map<string, string>();
  for (const label of [...rows.map((r) => asText(r, 'vendorName')), ...vendorNames]) {
    const v = writableVendor(label);
    if (v && !all.has(v.toLowerCase())) all.set(v.toLowerCase(), v);
  }
  return [...all.values()];
}

// 精确型号还可能来自另一家服务商。只有服务商也一致，才可将参考结果当作精确匹配。
export function exactQuote(vendor: string, match: Row) {
  const name = canonicalVendor(vendor).toLowerCase();
  return Boolean(
    name &&
    match.exact &&
    !match.alternatives &&
    ['providerName', 'providerId'].some(
      (k) => canonicalVendor(asText(match, k)).toLowerCase() === name,
    ),
  );
}

export function catalogReference(rows: Row[], raw: string, selectedKey?: string) {
  const same = raw
    ? rows.filter(
        (r) => r.upstreamModelId === raw && !r.deletedAt && r.modelKey !== 'voice/cascade-call',
      )
    : [];
  const selected = selectedKey ? same.find((r) => r.modelKey === selectedKey) : undefined;
  return { row: selected ?? (same.length === 1 ? same[0] : undefined), count: same.length };
}

// 只有新建时补齐空白和先前自动填入的字段，编辑历史模型、手动覆盖和草稿都不代填。
export function modelAssist() {
  const suggested = new Map<string, string>();
  const manual = new Set<string>();
  return (draft: Row, field: string, rows: Row[], selectedKey?: string) => {
    if (!['upstreamModelId', 'modelKey', 'vendorName', 'displayName'].includes(field)) return {};
    if (field !== 'upstreamModelId') {
      if (asText(draft, field)) manual.add(field);
      else manual.delete(field);
    }
    const fixed = (k: string) =>
      manual.has(k) || (!!asText(draft, k) && suggested.get(k) !== draft[k]);
    const raw = asText(draft, 'upstreamModelId').trim();
    const input =
      raw ||
      (fixed('modelKey') ? asText(draft, 'modelKey') : '') ||
      (fixed('displayName') ? asText(draft, 'displayName') : '');
    const { row, count } = catalogReference(rows, raw, selectedKey);
    const vendor = fixed('vendorName')
      ? asText(draft, 'vendorName')
      : row
        ? writableVendor(asText(row, 'vendorName'))
        : '';
    const item = inferModel(input, vendor);
    if (row) item.displayName = writableDisplayName(asText(row, 'displayName')) || item.displayName;
    if (count && !vendor) {
      item.vendorName = '';
      item.modelKey = '';
    } else if (!count && !vendor && item.vendorName) {
      const existing = rows.find(
        (r) => canonicalVendor(asText(r, 'vendorName')) === item.vendorName,
      );
      if (existing)
        item.vendorName = writableVendor(asText(existing, 'vendorName')) || item.vendorName;
    }
    const patch: Row = {};
    for (const [name, v] of Object.entries(item)) {
      if (fixed(name) || name === field) continue;
      const next =
        (name === 'modelKey' && (!raw || count > 0 || rows.some((r) => r.modelKey === v))) ||
        (name === 'displayName' && !raw)
          ? ''
          : v;
      if (asText(draft, name) === next) continue;
      patch[name] = next || undefined;
      suggested.set(name, next);
    }
    return patch;
  };
}
