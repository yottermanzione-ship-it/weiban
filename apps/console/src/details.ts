import {
  endpoints,
  entity,
  asText,
  textOf,
  listOf,
  type Op,
  type Row,
  type RequestData,
} from './ops';
import { parts, shape, getParams } from './schema';
export const extraActions: Partial<Record<Op, Op[]>> = {
  userPage: ['listAccountLedger', 'getOffer', 'userLogs'],
  directory: ['getDefaultVoice', 'setDefaultVoice', 'searchCard', 'changeAlias'],
  listEntities: ['searchCard', 'changeAlias'],
  modelPage: ['lookupModelsDev'],
  listUpstreams: ['upstreamModelReferences'],
};
export function detailArgs(op: Op, src: Row): RequestData {
  const params = getParams(op, src),
    q: Row = {};
  if (op === 'getEntity') q.entityKey = src.entityKey;
  if (op === 'upstreamModelReferences') q.ids = src.upstreamId;
  if (op === 'legacyRevision') q.revision = src.revision;
  if (op === 'listTaskAttempts') return { body: { taskKey: src.taskKey, limit: 25 } };
  if (op === 'lookupModelsDev')
    return {
      body: { items: [{ name: src.upstreamModelId ?? src.displayName, vendor: src.vendorName }] },
    };
  return { params, query: q };
}
export function mandatory(op: Op, source: Row) {
  const keys = parts(shape(op, 'params')).map(([k]) => k);
  if (op === 'getEntity') keys.push('entityKey');
  if (op === 'legacyRevision') keys.push('revision');
  if (op === 'upstreamModelReferences') keys.push('upstreamId');
  return keys.some((k) => source[k] === null || source[k] === undefined || source[k] === '');
}
export const uniqueId = (row: Row) =>
  [
    'fingerprint',
    'ticketId',
    'requestId',
    'reportId',
    'templateId',
    'announcementId',
    'releaseNoteId',
    'orderId',
    'runId',
    'decisionId',
    'usageRecordId',
    'taskKey',
    'updateId',
    'entryId',
    'relationId',
    'commentId',
    'workId',
    'workLinkId',
    'packId',
    'stickerId',
    'voiceId',
    'speciesId',
    'changeId',
    'priceVersionId',
    'questionId',
    'holidayId',
    'entityKey',
    'modelKey',
    'upstreamId',
    'id',
    'userId',
    'characterId',
    'date',
    'decisionType',
    'platform',
  ]
    .map((k) => asText(row, k))
    .find(Boolean) || '';
export function collection(value: unknown, subset?: string): Row[] {
  const data = entity(value);
  if (subset) return listOf(data[subset]);
  return listOf(Array.isArray(value) ? value : data.items);
}
export function queryParts(op: Op) {
  const side = endpoints[op].method === 'GET' ? 'query' : 'body';
  const schema = shape(op, side);
  return {
    side: side as 'query' | 'body',
    schema,
    filters: parts(schema).filter(([k]) => !['cursor', 'limit', 'pageSize', 'page'].includes(k)),
  };
}
export function provision(op: Op, row: Row) {
  switch (op) {
    case 'deleteComment':
      return { commentId: row.commentId ?? entity(row.target).commentId };
    case 'removeWork':
      return { workId: row.workId ?? entity(row.target).workId };
    case 'manualReceipt':
      return { ...row, orderId: row.id };
    case 'banAuthor':
      return {
        userId:
          row.authorUserId ??
          entity(row.author).authorId ??
          entity(row.author).userId ??
          entity(row.target).authorUserId,
      };
    case 'editCharacter': {
      const a = entity(row.avatar);
      return {
        ...row,
        avatar: { ...a, imageMediaId: entity(a.image).mediaId ?? a.imageMediaId ?? null },
      };
    }
    default:
      return row;
  }
}
export const usagemenu = ['usageSummary', 'listUsageRecords', 'listModelTasks'] as Op[];
export function readableURL(value: unknown) {
  const s = textOf(value);
  try {
    const link = new URL(s);
    return link.protocol === 'https:' &&
      !link.username &&
      !link.password &&
      !link.search &&
      !link.hash
      ? link.href
      : '';
  } catch {
    return '';
  }
}
