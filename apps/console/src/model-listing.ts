import { AdminModelWrite } from '@weiban/contracts';
import { asText, entity, listOf, type Row } from './ops';
import { equalInput } from './verification';

export function listingLabel(status: unknown) {
  return status === 'on' ? '已上架' : status === 'off' ? '已下架' : '全部状态';
}

export function checkModel(row: Row, detail: Row) {
  if (
    !row.modelKey ||
    row.modelKey !== detail.modelKey ||
    row.deletedAt ||
    detail.deletedAt ||
    typeof detail.enabled !== 'boolean' ||
    !asText(detail, 'catalogRevision').trim()
  )
    throw Error('无法核对模型标识或目录版本。请刷新模型目录。');
  if (
    [
      'enabled',
      'displayName',
      'vendorName',
      'upstreamId',
      'upstreamModelId',
      'catalogRevision',
    ].some((k) => row[k] !== undefined && row[k] !== detail[k])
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
  if (
    ['rates', 'costRates', 'serviceRates', 'hasTimeBands', 'discount', 'routes', 'scenarios'].some(
      (key) => !equalInput(before[key], fresh[key]),
    )
  )
    throw Error('价格、线路或场景刚刚发生变化。请重新核对后再操作。');
}

export function checkListingResult(before: Row, current: Row) {
  if (
    !before.modelKey ||
    current.modelKey !== before.modelKey ||
    current.deletedAt ||
    current.enabled !== !before.enabled
  )
    throw Error('返回的模型或上下架状态与本次操作不一致。请刷新目录核对。');
}

export function listingImpact(row: Row, data: Row) {
  const models = listOf(data.models);
  if (
    models.length !== 1 ||
    models[0]?.modelKey !== row.modelKey ||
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
