import { type Op } from './ops';
import { type FieldSpec, specOf } from './schema';
import { label } from './presentation';
import { retiredUse } from './model-scenarios';

export function lookupFor(k: string, op: Op, part: string): Op | undefined {
  if (k === 'userId' || k === 'authorUserId')
    return ['createOrder', 'adjustBalance'].includes(op) ? 'selectableUsers' : 'lookupLabels';
  if (k === 'characterId' || k === 'characterAId' || k === 'characterBId') return 'pickCharacter';
  if (k === 'upstreamId') return 'listUpstreams';
  if (
    (k === 'modelKey' && op !== 'upsertModel') ||
    k === 'decisionModelKey' ||
    k === 'baseModelKey' ||
    part.match(/\.(recommended|internal|fixed)\./)
  )
    return 'modelLabels';
  if (k === 'voiceId') return 'listVoices';
  if (k === 'cardTemplateId') return 'listTemplates';
  if (k === 'entityKey' || k === 'fromEntityKey') return 'listEntities';
  return;
}
const hints: Record<string, string> = {
  perUserConcurrency: '留空表示不限',
  perUserRpm: '留空表示不限',
  q: '输入关键词',
  priceFen: '元',
  amountFen: '元',
  apiKey: '仅本次提交使用',
  baseUrl: 'https://',
  reason: '写下这次操作的原因',
  password: '请输入新密码',
  note: '可填写内部备注',
  versionLabel: '例如 12 月常规价格',
  modelKey: '厂商 / 模型标识',
  sourceUrl: 'https://',
  confirmUsername: '再次输入用户登录名',
  text: '请输入内容',
  presetPrompt: '情景设定内容',
  userId: '查昵称、登录名或用户编号',
  entityKey: '搜索身份或使用编号',
  characterId: '查角色名或使用编号',
  voiceId: '选择音色',
  upstreamId: '选择上游账号',
  downloadUrl: '完整的安装包地址',
  usdCnyRate: '1 美元对应的人民币金额',
};
export const hintFor = (k: string) => hints[k] || '填写' + label(k);
export const longText = (k: string, f: FieldSpec) =>
  [
    'text',
    'body',
    'reason',
    'intro',
    'referenceText',
    'presetPrompt',
    'note',
    'message',
    'forceUpdateMessage',
    'reviewNote',
    'description',
    'content',
    'contactHint',
    'evidence',
    'summary',
    'background',
  ].includes(k) ||
  ((specOf(f).maxLength || 0) > 512 &&
    !(k.toLowerCase().includes('url') || k === 'apiKey' || k === 'password'));
export function caption(k: string, op: Op, s: FieldSpec) {
  if (k === 'id' && op === 'createScenarioMode') return '标识（小写字母开头，可用数字和下划线）';
  if (k === 'confirmNoRealPersonPortrait') return '我确认表情不含真人肖像';
  if (k === 'until' && op === 'banAuthor') return '限制发布至（北京时间）';
  if (k === 'cutoverConfirmed') return '旧站已停止认单，或已隔离收款账户';
  if (k === 'kind' && op === 'createUpstream') return '接口类型';
  if (k === 'ageSetting') return '年龄分级';
  if (k === 'priceFen' || k === 'amountFen' || k === 'firstPriceFen' || k.endsWith('Micros'))
    return label(k) + '（元）';
  if (k === 'thresholds') return '各级好感度门槛';
  if (k === 'confirm') return '确认恢复此版本';
  if (k === 'q') return '关键词';
  if (k === 'enabled') return '启用';
  if (k === 'label' && op === 'createRelation') return '关系名称';
  if (specOf(s).format === 'date-time') return label(k) + '（北京时间）';
  return label(k);
}
export function hiddenField(op: Op, k: string, parent = '') {
  return (
    (op === 'upsertModel' && k === 'defaultFor') ||
    (op === 'updateScenarioSettings' && retiredUse(parent, k)) ||
    (op === 'editEco' && k === 'decisionModelKey') ||
    ['clientOrderId', 'idempotencyKey', 'expectedRevision'].includes(k) ||
    (op === 'adjustBalance' && k === 'amountMicros') ||
    (op === 'purge' && k === 'purge')
  );
}
export function blockedField(k: string, op: Op, existing: boolean) {
  return (
    (existing && op === 'upsertModel' && k === 'modelKey') ||
    (['months', 'planId'].includes(k) && op === 'savePlans')
  );
}
