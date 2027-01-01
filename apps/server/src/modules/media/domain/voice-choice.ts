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

interface VoiceScope {
  defaultKey: string | null;
  legacyKey: boolean;
  assignedElsewhere: string[];
  legacyElsewhere?: string[];
}

function sameSourcePair(a: VoiceEntry, b: VoiceEntry) {
  if (!a.sampleMediaId || a.sampleMediaId !== b.sampleMediaId) return false;
  const [qwen, mimo] = platform(a) === '千问' ? [a, b] : [b, a];
  return (
    platform(qwen) === '千问' &&
    qwen.tags.includes('legacy') &&
    mimo.providerVoiceKey === 'mimo-reference:' + qwen.sampleMediaId &&
    mimo.tags.includes('legacy')
  );
}

/** 只在已通过本角色归属检查的候选里切换，缺失或有歧义时不猜测。 */
export function messageVoiceId(choices: VoiceEntry[], voiceId: string, modelKey: string) {
  const source = choices.find((row) => row.id === voiceId);
  if (!source?.enabled) return null;
  if (source.modelKey === modelKey) return source.id;
  const peers = choices.filter(
    (row) => row.enabled && row.modelKey === modelKey && sameSourcePair(source, row),
  );
  if (peers.length) return peers.length === 1 ? peers[0]!.id : null;
  // 仅保留旧站的既有音色槽位。不同代的 TTS 不通用，不能把旧槽位键发给另一型号。
  // 明确选择 MiMo 复刻时，由资产服务另外验证参考录音归属，不能在这里改用千问。
  if (!source.tags.includes('legacy')) return null;
  const plus = 'qwen-audio-3.0-tts-plus';
  const flash = 'qwen/qwen-audio-3.1-tts-flash';
  const standard = 'xiaomi/mimo-v2.5-tts';
  const clone = 'xiaomi/mimo-v2.5-tts-voiceclone';
  if (![plus, flash, standard, clone].includes(modelKey)) return null;
  if (source.modelKey === standard && source.providerVoiceKey === 'mimo_default') return source.id;
  if (modelKey === clone || ![plus, clone].includes(source.modelKey) || !source.sampleMediaId)
    return null;
  const registered = modelKey === standard ? clone : plus;
  if (source.modelKey === registered) return source.id;
  const compatible = choices.filter(
    (row) => row.enabled && row.modelKey === registered && sameSourcePair(source, row),
  );
  if (compatible.length) return compatible.length === 1 ? compatible[0]!.id : null;
  return choices.length === 1 ? source.id : null;
}

export function voiceChoices<T extends VoiceEntry>(rows: T[], scope: VoiceScope): T[] {
  return voiceCatalog(rows, scope).items;
}

export function voiceCatalog<T extends VoiceEntry>(
  rows: T[],
  scope: VoiceScope,
): { items: T[]; dedicatedVoiceId: string | null } {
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
    const items = rows.filter(
      (row) => !heldKeys.has(voiceKey(row)) && (!row.sampleMediaId || !held.has(row.sampleMediaId)),
    );
    return { items, dedicatedVoiceId: null };
  }
  const primary = matches[0];
  if (matches.length !== 1 || !primary) return { items: [], dedicatedVoiceId: null };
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
  if (conflict && scope.legacyKey) return { items: [], dedicatedVoiceId: null };
  // 旧库把系统默认音色也登记为角色默认。保留播放兼容性，不将它显示为专属音色。
  if (primary.modelKey === 'xiaomi/mimo-v2.5-tts' && primary.providerVoiceKey === 'mimo_default')
    return { items: [primary], dedicatedVoiceId: null };
  if (conflict || !sample || !primary.enabled)
    return { items: [primary], dedicatedVoiceId: primary.enabled ? primary.id : null };
  // 旧库的一部分千问与 MIMO 复用同一个样音。没有新的绑定时只补齐确切匹配的对端。
  const items = rows.filter((row) => {
    if (row.id === primary.id) return true;
    return row.enabled && !otherKeys.has(voiceKey(row)) && sameSourcePair(primary, row);
  });
  const mimo = items.filter((row) => platform(row) === 'MIMO');
  return { items, dedicatedVoiceId: mimo.length === 1 ? mimo[0]!.id : primary.id };
}
