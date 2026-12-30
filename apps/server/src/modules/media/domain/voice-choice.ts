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
  scope: {
    defaultKey: string | null;
    legacyKey: boolean;
    assignedElsewhere: string[];
    legacyElsewhere?: string[];
  },
): T[] {
  const others = new Set(scope.assignedElsewhere);
  const old = new Set(scope.legacyElsewhere);
  const heldByOther = (v: VoiceEntry) =>
    others.has(v.id) || old.has(v.id) || old.has(v.providerVoiceKey);
  const voiceKey = (v: VoiceEntry) => JSON.stringify([v.modelKey, v.providerVoiceKey]);
  const direct = scope.defaultKey && rows.find((row) => row.id === scope.defaultKey);
  const matches = direct
    ? [direct]
    : scope.legacyKey
      ? rows.filter((row) => row.providerVoiceKey === scope.defaultKey)
      : [];
  if (!scope.defaultKey || (scope.legacyKey && !matches.length)) {
    // 无默认值或只留了一个已退出目录的旧键。通用池必须排除未打导入标签的旧卡占用。
    const assigned = rows.filter((row) => heldByOther(row) || reserved(row));
    const held = new Set(assigned.map((row) => row.sampleMediaId).filter(Boolean));
    const heldKeys = new Set(assigned.map(voiceKey));
    return rows.filter(
      (row) => !heldKeys.has(voiceKey(row)) && (!row.sampleMediaId || !held.has(row.sampleMediaId)),
    );
  }
  const primary = matches[0];
  if (matches.length !== 1 || !primary) return [];
  const sample = primary.sampleMediaId;
  const otherKeys = new Set(rows.filter(heldByOther).map(voiceKey));
  const conflict = rows.some(
    (row) =>
      heldByOther(row) &&
      (row.id === primary.id ||
        voiceKey(row) === voiceKey(primary) ||
        (!!sample && row.sampleMediaId === sample)),
  );
  // 旧卡线索不能覆盖其他角色的归属，显式共用的预设只保留管理员指定的那一条。
  if (conflict && scope.legacyKey) return [];
  if (conflict || !sample || !primary.enabled) return [primary];
  // 旧库的一部分千问与 MIMO 复用同一个样音。没有新的绑定时只补齐确切匹配的对端。
  return rows.filter((row) => {
    if (row.id === primary.id) return true;
    if (!row.enabled || row.sampleMediaId !== sample || otherKeys.has(voiceKey(row))) return false;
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
