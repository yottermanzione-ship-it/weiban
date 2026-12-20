import { AdminModelWrite } from '@weiban/contracts';
import { asText, entity, listOf, type Row } from './ops';
import { equalInput } from './verification';

export function listingLabel(status: unknown) {
  return status === 'on' ? '已上架' : status === 'off' ? '已下架' : '全部状态';
}

const identityKeys = ['displayName', 'vendorName', 'upstreamId', 'upstreamModelId'] as const;
const configurationKeys = [
  'rates',
  'costRates',
  'serviceRates',
  'hasTimeBands',
  'discount',
  'routes',
  'scenarios',
  'capabilities',
  'tags',
  'leaderboardRank',
  'sortOrder',
  'displayMultiplierManual',
  'billingBounds',
  'systemMessageMode',
  'arenaModelName',
];
const hasRevision = (row: Row) =>
  typeof row.catalogRevision === 'string' && !!row.catalogRevision.trim();
const sameConfiguration = (before: Row, after: Row) =>
  configurationKeys.every((key) => equalInput(before[key], after[key]));

function checkModel(row: Row, detail: Row) {
  if (
    !row.modelKey ||
    row.modelKey !== detail.modelKey ||
    row.deletedAt ||
    detail.deletedAt ||
    typeof detail.enabled !== 'boolean' ||
    !hasRevision(detail)
  )
    throw Error('无法核对模型标识或目录版本。请刷新模型目录。');
  if (
    [...identityKeys, 'enabled', 'catalogRevision'].some(
      (k) => row[k] !== undefined && row[k] !== detail[k],
    )
  )
    throw Error('模型或上下架状态已变化。请刷新目录后重新确认。');
}

// 目录和计价共用 PUT。只填写必需的目录字段。省略线路、折扣、服务单价和计费边界，避免发布新价格或重建线路。
export function listingWrite(row: Row, detail: Row) {
  checkModel(row, detail);
  const {
    modelKey,
    displayName,
    vendorName,
    upstreamId,
    upstreamModelId,
    capabilities,
    tags,
    leaderboardRank,
    sortOrder,
    enabled,
    catalogRevision,
  } = detail;
  // 旧接口在主线路不匹配时会创建或重写线路，这类异常目录不能用快捷操作修补。
  if (
    !listOf(detail.routes).some(
      (route) => route.upstreamId === upstreamId && route.upstreamModelId === upstreamModelId,
    )
  )
    throw Error('主线路与目录不一致。请先在「配置模型」核对线路。');
  const input = AdminModelWrite.safeParse({
    modelKey,
    displayName,
    vendorName,
    upstreamId,
    upstreamModelId,
    capabilities,
    tags,
    leaderboardRank,
    sortOrder,
    defaultFor: [],
    enabled: !enabled,
    rates: null,
    expectedRevision: catalogRevision,
  });
  if (
    !input.success ||
    input.data.displayName !== displayName ||
    input.data.vendorName !== vendorName
  )
    throw Error('这条旧配置不符合当前保存要求，无法只改上下架状态。请先核对模型标识、名称和厂商。');
  return input.data;
}

export function unchangedListing(before: Row, fresh: Row) {
  checkModel(before, fresh);
  if (!sameConfiguration(before, fresh))
    throw Error('价格、线路或场景刚刚发生变化。请重新核对后再操作。');
}

function sameIdentity(before: Row, current: Row) {
  return (
    !!before.modelKey &&
    before.modelKey === current.modelKey &&
    !before.deletedAt &&
    !current.deletedAt &&
    identityKeys.every((key) => !!asText(before, key) && before[key] === current[key])
  );
}

// 旧版本、回执、重读分别对应三次快照。即使名称相同，新建的同键模型也不能当成原记录。
export function checkListingResult(before: Row, current: Row, receipt?: Row) {
  if (
    !sameIdentity(before, current) ||
    !hasRevision(before) ||
    !hasRevision(current) ||
    current.catalogRevision === before.catalogRevision ||
    (receipt && receipt.catalogRevision !== current.catalogRevision) ||
    !sameConfiguration(before, current) ||
    current.enabled !== !before.enabled
  )
    throw Error('返回的模型、版本或配置与本次操作不一致。请刷新目录核对。');
}

// 连接中断时浏览器可能在网络层重送相同的 PUT。第二次 409 不能证明第一次没写入。
export function conflictSummary(before: Row, current: Row) {
  if (
    !sameIdentity(before, current) ||
    !hasRevision(current) ||
    typeof current.enabled !== 'boolean'
  )
    return '无法核实原模型的当前版本，请刷新目录核对。';
  return (
    '目录版本发生变化。当前显示「' +
    (current.enabled ? '已上架' : '已下架') +
    '」，无法确认是哪次操作生效。'
  );
}

export function listingImpact(row: Row, data: Row) {
  const models = listOf(data.models);
  if (
    models.length !== 1 ||
    models[0]?.modelKey !== row.modelKey ||
    models[0]?.displayName !== row.displayName ||
    models[0]?.enabled !== row.enabled ||
    typeof data.users !== 'number' ||
    typeof data.characters !== 'number'
  )
    return '';
  const references = [
    Array.isArray(data.recommended) && data.recommended.length && '场景推荐',
    Array.isArray(data.internal) && data.internal.length && '平台内部任务',
    data.ecologyDecision && '生态决策',
    data.displayMultiplierBase && '倍率基准',
  ].filter(Boolean);
  return [
    data.users + ' 位用户、' + data.characters + ' 个角色选用了此模型。',
    references.length ? '还用于' + references.join('、') + '。' : '',
  ].join('');
}

export function listingFeedback(current: Row) {
  const available = entity(current.availability).available;
  return !current.enabled
    ? '已下架'
    : available === true
      ? '已上架'
      : available === false
        ? '已上架，当前仍不可用'
        : '已上架，调用状态待核实';
}

// 目录摘要没有版本。命中同一个键时，至少不能让旧操作按钮和最新的详情互相矛盾。
export function checkListingPage(saved: Row, page: Row) {
  const matches = listOf(page.items).filter((item) => item.modelKey === saved.modelKey);
  if (
    matches.length > 1 ||
    matches.some((item) => !sameIdentity(saved, item) || item.enabled !== saved.enabled) ||
    listOf(page.issues).some((item) => item.modelKey === saved.modelKey)
  )
    throw Error('目录状态与刚核对的详情不一致。请重新读取后再操作。');
}
