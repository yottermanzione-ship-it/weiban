import { ApiFailure, formatMoney } from '@weiban/client-core';
import { z } from 'zod';
import { at, asText, entity, textOf, type Row } from './ops';
import { terms, options } from './words';
import { retiredScenario } from './model-scenarios';

const enumKeys = new Set(
  'appKind lastOutcome kinds personaTags sentenceLength catchphraseFrequency typoStyle scene confidence moodBaseline stickerRate creationMethod exampleMode portraitPolicy clear screen disabledActions characterCategories romantic outputParameter sizes purposes businessEvidence cancellationReason sent closeness purchaseKind appHint systemMessageMode available detail direction method status state role tier kind category platform platforms platformType type purpose creditSource modelType source basis severity decisionType planId implementation fallback channel format dateType reason op origin action actionKey conversationKind appliesTo billingOwner unit outcome avatarPattern integration provider errorCode cause ageSetting realPersonKind defaultFor scenarios week days tags capabilities providerCode membership frequency tag actions sort view group gender holdStatus language os network browser module asset stage emptyKind groupBy counting outputParameter pauseReason errorCode statusCode currentTier creditSource errorKind'.split(
    ' ',
  ),
);
export const secret = (key: string) =>
  /^(?:apiKey|password|accessToken|refreshToken|token|authorization|sessionToken|webhookSecret|clientSecret|secret|credentials|privateKey|secretKey|passwordHash|pairingSecret)$/i.test(
    key,
  );
export function label(key: string) {
  if (key === 'user.createdAt') return '注册时间';
  const terminal = key.split('.').at(-1) ?? key;
  if (Object.hasOwn(terms, terminal)) return terms[terminal]!;
  return Object.hasOwn(options, terminal) ? options[terminal]! : terminal;
}
export function choice(key: string, v: unknown) {
  const s = textOf(v);
  if (key === 'scenarios' && retiredScenario(s)) return options[s] + '（旧场景，已停用）';
  if ((key === 'tag' || key === 'tags') && s === 'work') return '涉及工作';
  if (key === 'enabled' && (s === 'true' || s === 'false'))
    return s === 'true' ? '已启用' : '已停用';
  if (key === 'status' && s === 'off') return '已停用';
  if (key === 'status' && s === 'active') return '正常';
  if (key === 'group' && s === 'pro') return 'PRO+ 会员';
  if (key === 'amount' && s === 'none') return '不限';
  if (key === 'status' && s === 'retired') return '已停用';
  return Object.hasOwn(options, s) ? options[s]! : s;
}
export const num = (x: unknown, max = 4) =>
  typeof x === 'number' && Number.isFinite(x)
    ? x.toLocaleString('zh-CN', { maximumFractionDigits: max })
    : '—';
export const money = (x: unknown) =>
  typeof x === 'number' && Number.isSafeInteger(x) ? formatMoney(x) : '—';
// 线路按计价单位存整数微元，模型本身的 input、output 等字段已经是元。
export const routeCost = (value: unknown) => (value == null ? '沿用价目表' : money(value));
export const fen = (v: unknown) => (typeof v === 'number' ? '¥ ' + (v / 100).toFixed(2) : '—');
export const percent = (n: unknown) => (typeof n === 'number' ? num(n * 100, 2) + '%' : '—');
export function brief(v: unknown, limit = 12) {
  const s = textOf(v);
  return s.length > limit ? s.slice(0, limit - 3) + '…' + s.slice(-3) : s;
}
export function formatTime(s: unknown, full = false) {
  if (typeof s !== 'string' || !s) return '—';
  if (!s.includes('T')) return s;
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) return s;
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const val = (k: string) => parts.find((i) => i.type === k)?.value ?? '';
  const y = val('year');
  return (
    (full || String(new Date().getFullYear()) !== y ? y + '-' : '') +
    val('month') +
    '-' +
    val('day') +
    ' ' +
    val('hour') +
    ':' +
    val('minute') +
    (full ? ':' + val('second') : '')
  );
}
export function actor(v: unknown) {
  const o = entity(v);
  return (
    textOf(o.nickname) ||
    textOf(o.username) ||
    textOf(o.displayName) ||
    textOf(o.name) ||
    brief(o.userId ?? o.authorUserId) ||
    textOf(v)
  );
}
export function summarize(value: unknown): string {
  const o = entity(value);
  if ('purged' in o) return o.purged ? '已清理' : '待清理';
  if ('firstName' in o || 'nickname' in o || 'username' in o) return actor(value);
  if ('tier' in o) return choice('tier', o.tier);
  if ('basis' in o) return choice('basis', o.basis);
  if ('available' in o) return o.available ? '可用' : choice('reason', o.reason) || '不可用';
  if ('label' in o || 'name' in o || 'title' in o || 'displayName' in o)
    return textOf(o.label ?? o.name ?? o.title ?? o.displayName);
  if ('kind' in o) return choice('kind', o.kind);
  if ('type' in o) return choice('type', o.type);
  if ('min' in o && 'max' in o) return num(o.min) + ' – ' + num(o.max);
  if ('from' in o && 'to' in o) return formatTime(o.from) + ' – ' + formatTime(o.to);
  return (
    (Object.values(o).find((x) => typeof x === 'string' && x.length > 0 && x.length < 28) as
      string | undefined) || '查看详情'
  );
}
export function fieldValue(row: Row, k: string): unknown {
  if (k === 'user') return row.user ?? row;
  if (k === 'status' && row.acknowledgedAt !== undefined)
    return row.acknowledgedAt ? 'resolved' : 'open';
  const value = at(row, k);
  if (value === undefined && /Points$/.test(k)) {
    const raw = at(row, k.replace(/Points$/, 'Micros'));
    if (typeof raw === 'number') return raw / 10000;
  }
  return value;
}
export function format(key: string, v: unknown, full = false): string {
  const k = key.split('.').at(-1) ?? key;
  if (v == null || v === '') return '—';
  if (k === 'updatedAt' && v === '1970-01-01T00:00:00.000Z') return '尚未修改';
  if (
    (k === 'firstPurchase' || k === 'enabled' || k === 'romantic') &&
    (v === 'true' || v === 'false')
  )
    return format(k, v === 'true', full);
  if (secret(k)) return '••••••';
  if (k === 'until' && v === 'permanent') return '永久';
  if (/^data:(?:image|audio|video)\//.test(textOf(v))) return '已上传';
  if (typeof v === 'boolean')
    return k === 'enabled'
      ? v
        ? '已启用'
        : '已停用'
      : k === 'listed'
        ? v
          ? '已上架'
          : '未上架'
        : k === 'online'
          ? v
            ? '在线'
            : '离线'
          : k === 'published'
            ? v
              ? '已发布'
              : '草稿'
            : k === 'ledgerConsistent'
              ? v
                ? '一致'
                : '需核对'
              : v
                ? '是'
                : '否';
  if (typeof v === 'number') {
    if (k.endsWith('Micros')) return money(v);
    if (k.endsWith('Fen')) return fen(v);
    if (k.endsWith('Ms')) return num(v, 1) + ' ms';
    if (
      [
        'failureRate',
        'cacheHitRate',
        'inputCoverage',
        'stablePrefixRate',
        'diffRatio',
        'hitRate',
      ].includes(k)
    )
      return percent(v);
    if (['sizeBytes'].includes(k)) return num(v / 1024, 1) + ' KB';
    if (/^(versionCode|latestVersionCode|minSupportedVersionCode|year)$/.test(k)) return String(v);
    if (k === 'bonusPercent') return num(v) + '%';
    return num(v, 6);
  }
  if (Array.isArray(v)) {
    if (k === 'modules') return v.filter((x) => entity(x).purged).length + ' / ' + v.length;
    if (!v.length) return '—';
    if (v.some((x) => typeof x === 'object')) return v.length + ' 项';
    return v.map((x) => (enumKeys.has(k) || k === 'keys' ? choice(k, x) : textOf(x))).join('、');
  }
  if (typeof v === 'object') return summarize(v);
  if (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(v)) return formatTime(v, full);
  if (!full && /Id$/.test(k) && /^[a-f0-9]{8}-/i.test(textOf(v))) return brief(v, 13);
  if (enumKeys.has(k)) return choice(k, v);
  return textOf(v);
}
// 文本列沿用表格实际显示的名称和状态，避免用户按昵称排序时看到的是编号顺序。
export function cellText(
  row: Row,
  column: string,
  labels: Record<string, string>,
  v = fieldValue(row, column),
): string {
  if (column === 'user')
    return actor(v) || asText(v, 'userId') || asText(v, 'reporterUserId') || '—';
  if (column === 'user.membership') return choice('tier', entity(v).tier) || '—';
  if (column === 'acknowledgedAt') return v ? '已处理' : '待处理';
  if (column === 'user.lastActiveAt' && v === null) return '暂无记录';
  if (column === 'categoryId' && row.basis) return choice('basis', row.basis);
  if (column === 'userLabel') return actor(v) || brief(row.userId);
  if (column === 'enabled' && row.modelKey && row.vendorName && typeof v === 'boolean')
    return v ? '已上架' : '已下架';
  if (
    column === 'availability' &&
    entity(v).detail === 'model_removed' &&
    !row.deletedAt &&
    row.enabled === false
  )
    return '已停用';
  if (column === 'availability')
    return entity(v).available === false
      ? choice('detail', entity(v).detail) || '不可用'
      : entity(v).available
        ? '可用'
        : '—';
  if (column === 'roleName' && !v) return '未命名申请';
  if (column === 'keys' && Array.isArray(v))
    return v.map((key) => labels[textOf(key)] || choice('keys', key)).join(' / ') || '合计';
  if (column === 'userId')
    return labels[asText(row, 'userId')] || actor(row.user ?? row) || format(column, v);
  if (typeof v === 'string' && Object.hasOwn(labels, v)) return labels[v]!;
  return format(column, v);
}
export function tone(x: unknown): string {
  if (
    x === true ||
    /^(active|published|enabled|effective|ok|bound|completed|done|paid|matched|succeeded|listed|message_saved|resolved|pro_plus|available|healthy|online|on|success|approved|updated)$/i.test(
      textOf(x),
    )
  )
    return 'good';
  if (
    /^(failed|critical|issue|deleting|blocked|error|invalid|quota_exhausted|unavailable|rejected|banned|pairing_issue|undelivered|expired)$/i.test(
      textOf(x),
    )
  )
    return 'bad';
  if (
    /^(draft|open|pending|pending_check|warning|needs_review|review|scheduled|paused|retry_pending|missing|unbound)$/i.test(
      textOf(x),
    )
  )
    return 'wait';
  if (/^(in_progress|running|replied|info|normal|recovered|actioned)$/i.test(textOf(x)))
    return 'info';
  return 'quiet';
}
export function titleOf(o: Row) {
  if (o.user) return actor(o.user);
  for (const field of [
    'roleName',
    'displayName',
    'characterName',
    'providerName',
    'name',
    'title',
    'summary',
    'nickname',
    'username',
    'versionLabel',
    'text',
    'modelKey',
    'label',
    'platform',
    'decisionType',
    'planId',
    'type',
    'id',
    'userId',
  ]) {
    if (asText(o, field)) return brief(format(field, o[field]), 48);
  }
  return '记录详情';
}
export function redact(s: string) {
  return s
    .replace(
      /(Bearer\s+|sk-|(?:api[_-]?key|secret|token|password)\s*[:=]\s*)[\w./+_=-]{4,}/gi,
      '$1••••',
    )
    .replace(/(https?:\/\/[^?\s#]+)\?[^ \n]+/g, '$1')
    .slice(0, 360);
}
export function explain(err: unknown, writing = false) {
  if (err instanceof ApiFailure) {
    if (err.code === 'unauthenticated' || err.status === 401) return '登录已失效，请重新登录。';
    if (err.status === 403) return '当前账号无权操作，请核对管理员权限。';
    if (err.status === 409) return redact(err.message) + ' 请刷新后核对当前值。';
    if (err.status === 429) return '请求过于频繁，请稍后再试。';
    if (!err.status || err.status >= 500)
      return writing
        ? '未收到明确的操作结果。请先刷新核对，避免重复提交。'
        : err.status
          ? '服务暂时不可用，请稍后重试。'
          : '没有收到服务器响应，请检查连接或稍后重试。';
    return redact(err.message);
  }
  if (err instanceof z.ZodError) return '数据与当前版本不一致，请检查填写内容或刷新页面。';
  return err instanceof Error ? redact(err.message) : '加载失败，请重试。';
}
export function downloadTable(name: string, cols: string[], rows: Row[]) {
  const identifiers: Record<string, string> = {
    userId: '用户编号',
    characterId: '角色编号',
    modelKey: '模型标识',
  };
  const csv = (v: string) =>
    '"' + (/^[\s]*[=@+-]/.test(v) ? "'" : '') + v.replaceAll('"', '""') + '"';
  const lines = [
    cols.map((x) => csv(identifiers[x] ?? label(x))).join(','),
    ...rows.map((row) => cols.map((k) => csv(format(k, fieldValue(row, k), true))).join(',')),
  ];
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name + '.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
