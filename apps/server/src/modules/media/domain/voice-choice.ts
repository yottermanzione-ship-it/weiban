/** 音色归属只看角色默认绑定和旧库的同源样音，不通过昵称、标签文案或用户曾经的选择反推。 */
interface VoiceEntry {
  id: string;
  name: string;
  modelKey: string;
  tags: string[];
  providerVoiceKey: string;
  sampleMediaId: string | null;
  enabled: boolean;
}

function platform(v: VoiceEntry) {
  if (/mimo/iu.test(v.modelKey) || v.providerVoiceKey.startsWith('mimo-reference:')) return 'MIMO';
  if (/qwen|dashscope|cosyvoice|千问/iu.test(v.modelKey)) return '千问';
  return null;
}

export function voiceLabel(v: VoiceEntry) {
  const family = platform(v);
  if (!family) return v.name;
  const name = v.name
    .replace(/^(?:mi\s*mo|qwen|千问)(?:\s*(?:clone|克隆|音色复刻))?\s*[-—–|/／·:：]\s*/iu, '')
    .replace(/\s*[-—–|/／·:：]\s*(?:mi\s*mo|qwen|千问)(?:\s*(?:clone|克隆|音色复刻))?\s*$/iu, '')
    .trim();
  const label =
    name && !/^(?:mi\s*mo|qwen|千问)(?:\s*(?:clone|克隆|音色复刻))?$/iu.test(name)
      ? family + ' / ' + name
      : family;
  return label.slice(0, 80).replace(/[\uD800-\uDBFF]$/u, '');
}

function reserved(v: VoiceEntry) {
  return (
    v.tags.some((tag) => /^(?:legacy|clone|克隆)$/iu.test(tag)) ||
    v.providerVoiceKey.startsWith('mimo-reference:') ||
    /clone|克隆|音色复刻/iu.test(v.name)
  );
}

export function voiceChoices<T extends VoiceEntry>(
  rows: T[],
  scope: { defaultKey: string | null; legacyKey: boolean; assignedElsewhere: string[] },
): T[] {
  const others = new Set(scope.assignedElsewhere);
  if (!scope.defaultKey) {
    const assigned = rows.filter((row) => others.has(row.id) || reserved(row));
    const held = new Set(assigned.map((row) => row.sampleMediaId).filter(Boolean));
    const voiceKey = (v: VoiceEntry) => JSON.stringify([v.modelKey, v.providerVoiceKey]);
    const heldKeys = new Set(assigned.map(voiceKey));
    // 保留已停用的通用条目的身份，方便旧草稿重存。列表和实际使用仍须检查 enabled。
    return rows.filter(
      (row) => !heldKeys.has(voiceKey(row)) && (!row.sampleMediaId || !held.has(row.sampleMediaId)),
    );
  }
  const direct = rows.find((row) => row.id === scope.defaultKey);
  if (!direct && !scope.legacyKey) return [];
  // 旧卡上的供应商键必须唯一，而且不能覆盖别人的显式绑定。
  const matches = direct
    ? [direct]
    : rows.filter((row) => row.providerVoiceKey === scope.defaultKey);
  const primary = matches[0];
  if (matches.length !== 1 || !primary || (scope.legacyKey && others.has(primary.id))) return [];
  if (!primary.enabled) return [primary];
  const sample = primary.sampleMediaId;
  if (!sample || rows.some((row) => row.sampleMediaId === sample && others.has(row.id)))
    return [primary];
  // 旧库的一部分千问与 MIMO 复用同一个样音。没有新的绑定时只补齐确切匹配的对端。
  return rows.filter((row) => {
    if (row.id === primary.id) return true;
    if (!row.enabled || row.sampleMediaId !== sample) return false;
    const qwen = platform(primary) === '千问' ? primary : row;
    const mimo = qwen === primary ? row : primary;
    return (
      platform(qwen) === '千问' &&
      qwen.tags.includes('legacy') &&
      mimo.providerVoiceKey === 'mimo-reference:' + sample &&
      mimo.tags.includes('legacy')
    );
  });
}
