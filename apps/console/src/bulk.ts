import { entity, asText, type Op, type Row, type RequestData } from './ops';
import { canDo, getParams } from './schema';
export interface BatchChoice {
  op: Op;
  label: string;
  on?: boolean;
}
export const bulk: Partial<Record<Op, BatchChoice[]>> = {
  userPage: [
    { op: 'banUser', label: '封禁' },
    { op: 'unbanUser', label: '解除封禁' },
    { op: 'deleteUser', label: '注销用户' },
  ],
  directory: [
    { op: 'publishCharacter', label: '上架' },
    { op: 'unpublishCharacter', label: '下架' },
    { op: 'setEligibility', label: '调整资格' },
    { op: 'purge', label: '永久删除' },
  ],
  tickets: [
    { op: 'finishTicket', label: '标为解决' },
    { op: 'reopen', label: '重新打开' },
  ],
  listAdminAlerts: [{ op: 'acknowledgeAdminAlert', label: '标为已处理' }],
  listAnnouncements: [
    { op: 'publishAnnouncement', label: '发布' },
    { op: 'withdrawAnnouncement', label: '撤回' },
  ],
  holidays: [
    { op: 'editHoliday', label: '启用', on: true },
    { op: 'editHoliday', label: '停用', on: false },
  ],
  questions: [
    { op: 'editQuestion', label: '上架', on: true },
    { op: 'editQuestion', label: '下架', on: false },
  ],
  modelPage: [{ op: 'previewDeleteModels', label: '预览删除影响' }],
  listUpstreams: [
    { op: 'batchUpstreams', label: '测试、启用或停用' },
    { op: 'deleteUpstream', label: '删除未使用账号' },
  ],
};
const idFields: Partial<Record<Op, string>> = {
  userPage: 'userId',
  directory: 'characterId',
  tickets: 'ticketId',
  listAdminAlerts: 'alertId',
  listAnnouncements: 'announcementId',
  holidays: 'holidayId',
  questions: 'questionId',
  modelPage: 'modelKey',
  listUpstreams: 'upstreamId',
};
export function rowKey(id: Op, row: Row) {
  return asText(row, idFields[id] || 'id');
}
export function selectable(id: Op, row: Row) {
  if (
    id === 'userPage' &&
    (entity(row.user).role !== 'user' || entity(row.user).status !== 'active')
  )
    return false;
  if (id === 'listAdminAlerts' && row.acknowledgedAt) return false;
  return !!rowKey(id, row) && !row.deletedAt;
}
export function eligible(id: Op, opt: BatchChoice, row: Row) {
  if (!selectable(id, row) || !canDo(opt.op, row)) return false;
  if (opt.op === 'editHoliday') return row.enabled !== opt.on;
  if (opt.op === 'editQuestion') return row.listed !== opt.on;
  if (opt.op === 'publishAnnouncement') return row.status === 'draft' || row.status === 'withdrawn';
  return true;
}
export function requestFor(
  opt: BatchChoice,
  row: Row,
  reason: string,
  override: unknown,
): RequestData {
  const args: RequestData = { params: getParams(opt.op, row) };
  if (opt.op === 'purge') args.query = { purge: 'true' };
  if (opt.op === 'deleteUser') args.body = { confirmUsername: entity(row.user).username, reason };
  if (opt.op === 'banUser') args.body = { reason };
  if (opt.op === 'setEligibility') args.body = { override, reason };
  if (opt.op === 'editHoliday') args.body = { enabled: opt.on };
  if (opt.op === 'editQuestion') args.body = { listed: opt.on };
  return args;
}
