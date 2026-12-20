import { z } from 'zod';
import { PriceUnit, type EndpointDef } from '@weiban/contracts';
import { endpoints, asText, entity, textOf, type Op, type Row, type RequestData } from './ops';
import { label, format, routeCost, secret } from './presentation';
import { dayInChina, range } from './time';
import { modelForm } from './model-scenarios';

export type Side = 'params' | 'body' | 'query';
export interface FieldSpec {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  anyOf?: FieldSpec[];
  properties?: Record<string, FieldSpec>;
  required?: string[];
  format?: string;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  items?: FieldSpec;
  $ref?: string;
  pattern?: string;
  additionalProperties?: boolean | FieldSpec;
  propertyNames?: FieldSpec;
}
const cache = new Map<string, FieldSpec>();
export function shape(op: Op, side: Side = 'body'): FieldSpec {
  const key = op + '.' + side;
  const existing = cache.get(key);
  if (existing) return existing;
  const endpoint: EndpointDef = endpoints[op];
  const def = endpoint[side];
  const result: FieldSpec = def
    ? (z.toJSONSchema(def, { io: 'input', unrepresentable: 'any', cycles: 'ref' }) as FieldSpec)
    : { type: 'object', properties: {} };
  cache.set(key, result);
  return result;
}
export function nullable(f: FieldSpec): boolean {
  return !!(
    (Array.isArray(f.type) && f.type.includes('null')) ||
    f.anyOf?.some((x) => x.type === 'null') ||
    f.type === 'null'
  );
}
export function specOf(s: FieldSpec) {
  const alt = s.anyOf?.filter((x) => x.type !== 'null');
  const f = alt?.find((x) => x.const === undefined) ?? alt?.[0] ?? s;
  return Array.isArray(f.type) ? { ...f, type: f.type.find((t) => t !== 'null') } : f;
}
export function textOptions(s: FieldSpec) {
  const v = specOf(s);
  return (
    v.enum ??
    (s.anyOf?.every((x) => x.const !== undefined || x.type === 'null')
      ? s.anyOf.filter((x) => x.const !== undefined).map((x) => x.const)
      : [])
  );
}
export const parts = (s: FieldSpec) => Object.entries(specOf(s).properties ?? {});
export function defaultValue(field: FieldSpec, required = true, expand = false): unknown {
  const f = specOf(field);
  if (field.default !== undefined && !expand) return structuredClone(field.default);
  if (!required && !expand) return undefined;
  if (!expand && nullable(field)) return null;
  if (f.const !== undefined) return f.const;
  if (f.default !== undefined) return structuredClone(f.default);
  // 多选和字符串列表由用户添加有效项。提前填充 undefined 会在 JSON 中留下无法删除的 null。
  if (f.type === 'array' && specOf(f.items ?? {}).type !== 'object' && f.minItems !== f.maxItems)
    return [];
  if (f.type === 'array')
    return Array.from({ length: Math.min(f.minItems || 0, 10) }, () => defaultValue(f.items || {}));
  if (f.type === 'object')
    return Object.fromEntries(
      parts(f)
        .map(([k, s]) => [k, defaultValue(s, f.required?.includes(k) ?? false)])
        .filter((a) => a[1] !== undefined),
    );
  if (f.type === 'boolean') return false;
  if (f.enum) return undefined;
  if (f.type === 'string') return '';
  return undefined;
}
function project(s: FieldSpec, existing: unknown, all: boolean): unknown {
  if (existing === undefined) return all ? defaultValue(s) : undefined;
  if (existing === null) return nullable(s) ? null : all ? defaultValue(s) : undefined;
  const f = specOf(s);
  if (f.properties) {
    const src = entity(existing);
    const copy: Row = {};
    for (const [k, v] of parts(f)) {
      const val = project(v, src[k], !!f.required?.includes(k));
      if (val !== undefined) copy[k] = val;
    }
    return copy;
  }
  if (f.items && Array.isArray(existing)) return existing.map((x) => project(f.items!, x, true));
  return existing;
}
export const projectData = (s: FieldSpec, raw: Row) => entity(project(s, raw, true));
export const financial = [
  'adjustBalance',
  'createOrder',
  'manualReceipt',
  'matchReceipt',
  'changeMembership',
  'saveCollection',
  'activatePriceVersion',
  'updatePriceDraft',
  'createUpstreamBill',
] as Op[];
const highRisk = [
  'deleteUser',
  'purge',
  'deleteModels',
  'deleteUpstream',
  'banUser',
  'banAuthor',
  'removeWork',
  'deleteComment',
  'deleteRelation',
  'deleteHoliday',
  'deleteScenarioMode',
  'deleteSticker',
  'deleteWorkLink',
  'deleteAnnouncement',
  'deleteReleaseNote',
  'retryDeletion',
  'legacyRestore',
  'mergeEntity',
  'splitEntity',
  'rejectRequest',
  'resetPassword',
  'rotateUpstreamKey',
  'deviceState',
  'withdrawAnnouncement',
  'unpublishCharacter',
] as Op[];
export const danger = (op: Op) => highRisk.includes(op);
export const previewReads: Op[] = [
  'listUsageRecords',
  'usageSummary',
  'usageOverview',
  'listTaskAttempts',
  'listModelTasks',
  'modelTaskOverview',
  'lookupModelsDev',
  'exportModelTasks',
  'exportUsageRecords',
  'previewDeleteModels',
];
export const writing = (op: Op) => endpoints[op].method !== 'GET' && !previewReads.includes(op);
export const auditFields = new Set(['expectedRevision', 'clientOrderId', 'idempotencyKey']);
export const pagingKeys = new Set(['cursor', 'page', 'pageSize', 'limit']);
export const searchFields = [
  'q',
  'status',
  'group',
  'sort',
  'platform',
  'appKind',
  'kind',
  'scenario',
  'channel',
  'from',
  'to',
  'userId',
  'characterId',
];
export function baseFilter(id: Op): Row {
  if (['listUsageRecords', 'listModelTasks', 'usageSummary'].includes(id))
    return {
      filter: range(),
      ...(id === 'usageSummary'
        ? { groupBy: ['day'], limit: 500, sort: 'key_asc', includeCacheReceipts: true }
        : {}),
    };
  if (id === 'listReconciliation') return { from: dayInChina(-6), to: dayInChina() };
  if (id === 'listAdminAlerts') return { status: 'open', view: 'actionable' };
  if (id === 'listReports') return { status: 'pending' };
  return {};
}
export function getParams(op: Op, src: Row) {
  const data: Row = {};
  for (const [k] of parts(shape(op, 'params'))) {
    let val = src[k];
    if (k === 'deviceId' || k === 'receiptId') val ??= src.id;
    if (k === 'userId')
      val ??= entity(src.user).userId ?? src.authorUserId ?? entity(src.author).userId;
    if (k === 'version') val ??= src.currentVersion;
    if (k === 'revision') val ??= src.restoreRevision;
    if (k === 'fingerprint') val ??= entity(src.issue).fingerprint;
    if (val !== undefined && val !== null) data[k] = val;
  }
  return data;
}
export function editSeed(op: Op, row: Row, create = false): Row {
  const f = shape(op);
  const src =
    op === 'editEco' ? entity(row.config) : op === 'triage' && row.issue ? entity(row.issue) : row;
  const blank = entity(defaultValue(f));
  const start = create ? blank : projectData(f, src);
  if ('reason' in start && op !== 'editDecision') start.reason = '';
  if (op === 'editEco') return { ...start, decisionModelKey: null };
  if (op === 'updateScenarioSettings') return modelForm(op, start);
  if (op === 'adjustBalance')
    return {
      direction: 'grant',
      userId: row.userId,
      reason: '',
      idempotencyKey: crypto.randomUUID(),
    };
  if (op === 'createOrder')
    return {
      clientOrderId: crypto.randomUUID(),
      userId: row.userId,
      planId: 'month',
      useFirstPrice: false,
    };
  if (op === 'changeMembership')
    return { expiresAt: entity(entity(row.user).membership).expiresAt ?? null, reason: '' };
  if (op === 'resetPassword') return { password: '' };
  if (op === 'reply') return { text: '', resolve: false };
  if (op === 'matchReceipt') return { reason: '' };
  if (op === 'manualReceipt')
    return { orderId: row.id, amountFen: row.amountFen, receiptReference: '', reason: '' };
  if (op === 'updateAnnouncement') return { ...start, resetReads: false };
  if (op === 'rotateUpstreamKey') return { apiKey: '' };
  if (op === 'legacyUpdate')
    return { expectedRevision: src.revision, fields: src.fields, note: '' };
  if (op === 'legacyRestore') return { expectedRevision: src.revision, confirm: undefined };
  if (op === 'deleteModels') return { modelKeys: src.modelKeys, expectedRevision: src.revision };
  if (op === 'previewDeleteModels')
    return { modelKeys: src.modelKeys ?? [src.modelKey].filter(Boolean) };
  if (op === 'batchUpstreams') return { upstreamIds: src.upstreamIds };
  if (op === 'upsertModel') {
    // 保持原始字段及顺序，旧草稿正是据此核对配置是否改变。
    if (!src.modelKey)
      return {
        ...blank,
        enabled: false,
        sortOrder: 0,
        leaderboardRank: null,
        defaultFor: [],
        capabilities: [],
        tags: [],
        rates: null,
        expectedRevision: null,
        ...src,
      };
    for (const key of ['serviceRates', 'routes'])
      if (Array.isArray(start[key]) && !start[key].length) delete start[key];
    return { ...start, expectedRevision: src.catalogRevision ?? null };
  }
  if (op === 'editUpdate' || op === 'approveUpdate') return start;
  if (op === 'deviceState') return { active: !src.active };
  if (op === 'setEligibility') return { override: src.override ?? null, reason: '' };
  if (op === 'createUpstream') return { ...blank, kind: 'openai_compatible', enabled: false };
  if (op === 'updateArenaName') return { arenaModelName: src.arenaModelName ?? null };
  if (op === 'getEntity') return {};
  if (op === 'listTaskAttempts') return { taskKey: src.taskKey };
  if (op === 'changeAlias') return { op: 'propose', reason: '' };
  if (op === 'fulfillRequest')
    return { characterId: src.characterId ?? '', message: '', addToContacts: false };
  if (op === 'progress' || op === 'take' || op === 'rejectRequest') return { message: '' };
  if (op === 'activatePriceVersion') return { effectiveFrom: null };
  if (op === 'lookupModelsDev') return { items: [{ name: '' }] };
  if (op === 'updateScenarioMode' && row.isBuiltin)
    return { presetPrompt: row.presetPrompt, enabled: row.enabled };
  if (op === 'deleteUser') return { confirmUsername: '', reason: '' };
  if (op === 'addSticker') return { ...blank, confirmNoRealPersonPortrait: false };
  if (op === 'deleteSticker') return blank;
  if (op === 'banAuthor') return { until: undefined, reason: '' };
  if (op === 'testUpstream') return {};
  if (op === 'saveCollection') return { ...start, cutoverConfirmed: src.cutoverConfirmed === true };
  return start;
}
export function clean(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => clean(x));
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v)
        .filter(
          ([k, x]) => x !== undefined && !['__proto__', 'prototype', 'constructor'].includes(k),
        )
        .map(([k, x]) => [k, clean(x)]),
    );
  return v;
}
export function validate(op: Op, input: RequestData) {
  const contract: EndpointDef = endpoints[op];
  const errors: Record<string, string> = {};
  for (const section of ['params', 'query', 'body'] as const) {
    const parsed = contract[section]?.safeParse(input[section] ?? {});
    if (!parsed || parsed.success) continue;
    for (const error of parsed.error.issues) {
      const key = section + '.' + error.path.join('.');
      if (errors[key]) continue;
      const last = String(error.path.at(-1) ?? '操作');
      const desc = error.path
        .map((k) => (typeof k === 'number' ? '第 ' + (k + 1) + ' 项' : label(String(k))))
        .join(' / ');
      let msg = error.message;
      if (!/[\u3400-\u9fff]/.test(msg)) {
        switch (error.code) {
          case 'too_small':
            msg = error.minimum === 1 ? '请填写或选择此项' : '最少 ' + String(error.minimum);
            break;
          case 'too_big':
            msg = '最多 ' + String(error.maximum);
            break;
          case 'invalid_format':
            msg = error.format === 'uuid' ? '请选择有效记录' : '请核对填写格式';
            break;
          case 'invalid_value':
            msg = '请从可选值中选择';
            break;
          case 'invalid_type':
            msg = '请填写有效的' + (label(last) || '内容');
            break;
          default:
            msg = '当前组合不符合要求，请核对';
        }
      }
      errors[key] = (desc ? desc + ' · ' : '') + (secret(last) ? '请核对密钥或密码格式' : msg);
    }
  }
  return errors;
}
export function differences(
  before: unknown,
  after: unknown,
  parent = '',
): Array<{ field: string; from: string; to: string }> {
  const result: Array<{ field: string; from: string; to: string }> = [];
  function visit(a: unknown, b: unknown, path: string, key: string) {
    if (a === b || auditFields.has(key)) return;
    if (b && typeof b === 'object' && !Array.isArray(b)) {
      for (const [k, v] of Object.entries(b)) {
        if (k === '__proto__') continue;
        if (key === 'routes' && k === 'costRates' && v !== undefined) {
          // 提交的线路采购价会整体替换。单项留空或整组清空时也要核对曾经设置的单位。
          const oldCosts = entity(entity(a)[k]);
          const newCosts = entity(v);
          for (const unit of PriceUnit.options) {
            if (oldCosts[unit] === newCosts[unit]) continue;
            result.push({
              field: path + ' / ' + label(k) + ' / ' + label(unit),
              from: routeCost(oldCosts[unit]),
              to: routeCost(newCosts[unit]),
            });
          }
          continue;
        }
        visit(entity(a)[k], v, path ? path + ' / ' + label(k) : label(k), k);
      }
      return;
    }
    if (
      Array.isArray(b) &&
      b.some((i) => (!!i && typeof i === 'object') || typeof i === 'number')
    ) {
      const prev = Array.isArray(a) ? a : [];
      for (let i = 0; i < Math.max(prev.length, b.length); i++)
        visit(prev[i], b[i], path + ' / ' + (i + 1), key);
      return;
    }
    if (JSON.stringify(a ?? null) === JSON.stringify(b ?? null)) return;
    const str = (v: unknown) =>
      secret(key)
        ? '已隐藏'
        : key === 'alipayQr' || key === 'wechatQr'
          ? v
            ? '已上传'
            : '未设置'
          : v == null || v === ''
            ? '未设置'
            : format(key, v, true);
    result.push({ field: path, from: str(a), to: b === undefined ? '移除' : str(b) });
  }
  visit(before, after, parent, '');
  return result;
}
export function canDo(op: Op, row: Row, who = '') {
  const s = asText(row, 'status'),
    user = entity(row.user);
  if (
    [
      'resetPassword',
      'deleteUser',
      'banUser',
      'unbanUser',
      'adjustBalance',
      'createOrder',
      'changeMembership',
    ].includes(op) &&
    user.status === 'deleting'
  )
    return false;
  if (
    ['resetPassword', 'deleteUser', 'banUser', 'unbanUser'].includes(op) &&
    (user.role === 'admin' || (user.username === who && who !== ''))
  )
    return false;
  if (op === 'banUser') return !user.ban;
  if (op === 'unbanUser') return Boolean(user.ban);
  if (op === 'matchReceipt') return s === 'review';
  if (op === 'manualReceipt') return s !== 'paid';
  if (op === 'take') return s === 'pending';
  if (op === 'progress' || op === 'fulfillRequest') return s === 'in_progress';
  if (op === 'rejectRequest') return ['pending', 'in_progress'].includes(s);
  if (op === 'reopen') return s === 'resolved';
  if (op === 'reply' || op === 'finishTicket') return s !== 'resolved';
  if (op === 'publishAnnouncement') return s !== 'published';
  if (op === 'withdrawAnnouncement') return s === 'published';
  if (op === 'deleteAnnouncement') return s !== 'published';
  if (op === 'deleteScenarioMode') return !row.isBuiltin;
  if (op === 'acknowledgeAdminAlert') return !row.acknowledgedAt;
  if (op === 'activatePriceVersion' || op === 'updatePriceDraft') return s === 'draft';
  if (op === 'resolveReport') return s === 'pending';
  if (row.target) {
    const target = entity(row.target);
    if (op === 'deleteComment') return !!target.commentId;
    if (op === 'removeWork') return !!target.workId;
    if (op === 'banAuthor') return !!(target.authorUserId || row.authorUserId);
  }
  if (op === 'withdrawUpdate') return s === 'effective';
  if (op === 'submitUpdate') return s === 'draft' || s === 'rejected';
  if (op === 'approveUpdate' || op === 'rejectUpdate') return s === 'pending';
  if (op === 'editUpdate') return s !== 'effective';
  if (op === 'publishCharacter') return s !== 'published';
  if (op === 'unpublishCharacter') return s === 'published';
  if (op === 'removeWork') return s === 'listed';
  if (op === 'restoreWork') return s === 'removed_by_admin';
  if (['legacyDetail', 'legacyUpdate', 'legacyRevision', 'legacyRestore'].includes(op))
    return textOf(row.format).includes('legacy');
  return true;
}
