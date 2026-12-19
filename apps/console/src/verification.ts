import { Id } from '@weiban/contracts';
import { asText, entity, listOf, textOf, type Op, type RequestData, type Row } from './ops';
import { writing } from './schema';

export class ReceiptMismatch extends Error {
  readonly reference: string;
  constructor(detail: string, reference?: unknown) {
    super('服务端回执与核对内容不一致。' + detail + '请先核账，勿重复提交。');
    this.reference = Id.safeParse(reference).data ?? '';
  }
}
function same(a: unknown, b: unknown) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  return a === b || (/^[0-9a-f-]{36}$/i.test(a) && a.toLowerCase() === b.toLowerCase());
}
export function accountMatches(value: unknown, id: unknown) {
  const row = entity(value);
  return (
    same(row.userId, id) &&
    same(entity(row.user).userId, id) &&
    (row.account == null || same(entity(row.account).userId, id))
  );
}
const invalidAccount = '返回的用户资料与所选账号不一致，请刷新后重新选择。';
function mismatch(op: Op, why: string): never {
  if (writing(op)) throw new ReceiptMismatch(why);
  throw Error(why + '请刷新后重试。');
}
// 响应通过契约校验后，仍要核对详情与请求是否属于同一条记录。
export function verifyTarget(op: Op, input: RequestData, payload: unknown) {
  const value = entity(payload),
    args = input.params || {};
  if (op === 'userDetail' && !accountMatches(payload, args.userId)) throw Error(invalidAccount);
  for (const [key, id] of Object.entries(args)) {
    if (id != null && Object.hasOwn(value, key) && value[key] !== id && !same(value[key], id))
      mismatch(op, '返回的记录编号与选择不符。');
  }
  if (op === 'userPage' && listOf(value.items).some((r) => !accountMatches(r, r.userId)))
    throw Error(invalidAccount);
  if (op === 'getIssue' && asText(value, 'issue.fingerprint') !== args.fingerprint)
    mismatch(op, '问题编号不一致。');
  if (op === 'getEntity' && asText(value, 'entity.entityKey') !== input.query?.entityKey)
    mismatch(op, '身份编号不一致。');
  if (op === 'receiptDetails') {
    const receipt = entity(value.receipt),
      linked = entity(value.linkedOrder);
    if (!same(receipt.id, args.receiptId)) mismatch(op, '到账编号不一致。');
    if (
      value.linkedOrder &&
      (!same(linked.id, receipt.orderId) ||
        receipt.channel !== linked.channel ||
        receipt.amountFen !== linked.amountFen)
    )
      mismatch(op, '关联订单的编号、渠道或金额不符。');
    if (
      listOf(entity(value.candidates).items).some(
        (order) =>
          order.amountFen !== receipt.amountFen ||
          order.channel !== receipt.channel ||
          !order.userId ||
          order.status === 'paid',
      )
    )
      mismatch(op, '候选订单与到账信息不符。');
  }
  if (
    op === 'listWorkLinks' &&
    listOf(value.items).some((row) => !same(row.characterId, args.characterId))
  )
    mismatch(op, '作品链接的所属角色不一致。');
  if (
    op === 'userLogs' &&
    listOf(value.items).some((row) => row.userId != null && !same(row.userId, args.userId))
  )
    mismatch(op, '返回的事件与所选用户不符。');
  if (op === 'deviceState' && !same(value.id, args.deviceId)) mismatch(op, '设备编号不符。');
  if (op === 'createOrder') {
    const order = entity(value.order);
    if (!same(order.userId, input.body?.userId) || order.planId !== input.body?.planId)
      throw new ReceiptMismatch('会员订单的账号或套餐不符。', order.orderId);
  }
  if (op === 'adjustBalance') {
    const add = input.body?.direction === 'grant';
    const amount =
      Number(input.body?.amountMicros ?? Math.round(Number(input.body?.points) * 10000)) *
      (add ? 1 : -1);
    if (
      value.type !== (add ? 'admin_grant' : 'admin_deduct') ||
      value.amountMicros !== amount ||
      (value.points != null && Math.round(Number(value.points) * 10000) !== amount)
    )
      throw new ReceiptMismatch('积分方向或数量不符。', value.entryId);
  }
}
export function membershipQuote(offer: unknown, body: Row): Row {
  const data = entity(offer);
  const plan = listOf(data.plans).find((x) => x.planId === body.planId);
  if (!plan) throw Error('套餐已变化，请重新获取报价。');
  const first = body.useFirstPrice === true;
  const allowed =
    entity(data.firstPurchaseAvailableByPlan)[String(body.planId)] ?? data.firstPurchaseAvailable;
  if (first && !allowed) throw Error('首购资格已变化，请重新获取报价。');
  return {
    userId: body.userId,
    planId: body.planId,
    firstPurchase: first,
    priceFen: first ? plan.firstPriceFen : plan.priceFen,
    listPriceFen: plan.priceFen,
    bonusPoints: plan.bonusPoints,
  };
}
export function sameQuote(expected: Row, actual: Row) {
  return Object.entries(expected).every(
    ([k, v]) => actual[k] === v || (k === 'userId' && same(v, actual[k])),
  );
}
export function verifyBilling(
  op: Op,
  request: RequestData,
  source: Row,
  payload: unknown,
  quote?: Row,
) {
  const result = entity(payload);
  if (op === 'createOrder' && (!quote || !sameQuote(quote, entity(result.order))))
    throw new ReceiptMismatch(
      '会员订单的价格、赠送积分或首购状态发生变化。',
      entity(result.order).orderId,
    );
  if (op === 'matchReceipt' || op === 'manualReceipt') {
    const ignore = request.body?.orderId === null;
    if (
      (op === 'matchReceipt' && !same(result.id, request.params?.receiptId)) ||
      source.channel !== result.channel ||
      source.amountFen !== result.amountFen
    )
      throw new ReceiptMismatch('到账渠道、金额或编号不符。', result.id);
    if (result.status === 'review')
      throw new ReceiptMismatch('到账记录仍待处理，尚未确认入账。', result.id);
    if (
      ignore
        ? result.status !== 'ignored' || result.orderId != null
        : result.status !== 'matched' || !same(result.orderId, request.body?.orderId)
    )
      throw new ReceiptMismatch('到账处理状态或订单编号不符。', result.id);
  }
}
// 只比较原表单会发回服务端的字段，忽略更新时间等非提交内容。
export function equalInput(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((x, i) => equalInput(x, b[i]));
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(b))
    return false;
  const u = entity(a),
    v = entity(b);
  return [...new Set([...Object.keys(u), ...Object.keys(v)])].every((k) => equalInput(u[k], v[k]));
}
export function receiptChanged(source: Row, actual: Row) {
  return (
    !same(source.id, actual.id) ||
    actual.channel !== source.channel ||
    actual.amountFen !== source.amountFen ||
    actual.status !== 'review' ||
    !textOf(actual.id)
  );
}
