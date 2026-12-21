import { asText, type Row } from './ops';
import { inferModel, canonicalVendor, vendorNames } from './brands';

export function vendorOptions(rows: Row[]) {
  const all = new Map<string, string>();
  for (const label of [...rows.map((r) => asText(r, 'vendorName')), ...vendorNames]) {
    const v = label.trim();
    if (v && !all.has(v.toLowerCase())) all.set(v.toLowerCase(), v);
  }
  return [...all.values()];
}

// 只有新建时补齐空白和先前自动填入的字段，编辑历史模型、手动覆盖和草稿都不代填。
export function modelAssist() {
  const suggested = new Map<string, string>();
  const manual = new Set<string>();
  return (draft: Row, field: string, rows: Row[]) => {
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
    const item = inferModel(input, fixed('vendorName') ? asText(draft, 'vendorName') : '');
    const known = rows.filter(
      (r) => r.upstreamModelId === raw && r.modelKey !== 'voice/cascade-call',
    );
    if (raw && known.length === 1 && known[0]) {
      const r = known[0];
      if (!fixed('vendorName')) item.vendorName = asText(r, 'vendorName') || item.vendorName;
      if (!fixed('displayName')) item.displayName = asText(r, 'displayName') || item.displayName;
    }
    const existing = rows.find((r) => canonicalVendor(asText(r, 'vendorName')) === item.vendorName);
    if (existing && !fixed('vendorName')) item.vendorName = asText(existing, 'vendorName');
    const patch: Row = {};
    for (const [name, v] of Object.entries(item)) {
      if (fixed(name) || name === field) continue;
      const next =
        (name === 'modelKey' && (!raw || rows.some((r) => r.modelKey === v))) ||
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
