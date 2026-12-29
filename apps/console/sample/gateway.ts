import { MusePublicBatch } from '@weiban/contracts';
import { entity, asText, textOf, listOf, one, type Row, type Op } from '../src/ops';
import { remoteOrder, sortedRows } from '../src/ordering';
import type { Gateway } from '../src/runtime';
import { sourceData, uid, stamp } from './data';
import { dayInChina } from '../src/time';
import { pages } from '../src/sections';
import { writing } from '../src/schema';
const countSeries = [
  8240, 9410, 8160, 10210, 9360, 12755, 11645, 10030, 12540, 13541, 12392, 16001, 13920, 16490,
  19452, 17610, 16842, 16109, 19980, 19742, 18442, 12458, 14719, 12934, 16823, 17526, 15088, 19746,
  18123, 22145,
];
function stats(calls: number, keys: string[] = []) {
  const failedCalls = Math.floor(calls * 0.0127);
  return {
    calls,
    keys,
    failedCalls,
    costMicros: Math.round(calls * 10922.6),
    chargedMicros: calls * 30518,
    chargedPoints: calls * 3.0518,
    inputTokens: calls * 2063,
    outputTokens: calls * 121,
    totalTokens: calls * 2184,
    avgLatencyMs: 1220 + (calls % 370),
    failureRate: failedCalls / Math.max(1, calls),
  };
}
function active(c: Row) {
  return !!entity(c.user).membership && entity(entity(c.user).membership).tier === 'pro_plus';
}
function soon(c: Row) {
  const d = Date.parse(asText(c, 'user.membership.expiresAt')) - Date.now();
  return active(c) && d >= 0 && d <= 7 * 86400000;
}
const details: Partial<Record<Op, [Op, string]>> = {
  userDetail: ['userPage', 'userId'],
  ticketDetail: ['tickets', 'ticketId'],
  requestDetail: ['requests', 'requestId'],
  getCharacter: ['directory', 'characterId'],
  modelDetail: ['modelPage', 'modelKey'],
  getWork: ['listWorks', 'workId'],
  getEntity: ['listEntities', 'entityKey'],
  getIssue: ['issues', 'fingerprint'],
};
const parent: Partial<Record<Op, Op>> = {
  devices: 'devices',
  saveCollection: 'collectionSettings',
  updateModelsDevSettings: 'getModelsDevStatus',
  addSticker: 'listPacks',
  deleteSticker: 'listPacks',
  banAuthor: 'listBans',
  createPriceVersion: 'listPriceVersions',
  upsertModel: 'modelPage',
  deleteModels: 'modelPage',
  putSymptomTags: 'listSymptomTags',
  createOrder: 'listOrders',
  deleteComment: 'listComments',
  removeWork: 'listWorks',
  changeMembership: 'userPage',
  adjustBalance: 'userPage',
  editEco: 'ecosystem',
  retryDeletion: 'listPendingDeletions',
  updateArenaName: 'modelPage',
};
const states: Partial<Record<Op, string>> = {
  take: 'in_progress',
  progress: 'in_progress',
  fulfillRequest: 'completed',
  rejectRequest: 'rejected',
  reopen: 'open',
  finishTicket: 'resolved',
  publishAnnouncement: 'published',
  withdrawAnnouncement: 'withdrawn',
  publishCharacter: 'published',
  unpublishCharacter: 'unpublished',
  removeWork: 'removed_by_admin',
  restoreWork: 'listed',
  rejectUpdate: 'rejected',
  approveUpdate: 'effective',
  submitUpdate: 'pending',
  withdrawUpdate: 'withdrawn',
  resolveReport: 'actioned',
};
const keyMap: Partial<Record<Op, string>> = {
  listAnnouncements: 'announcementId',
  questions: 'questionId',
  listTemplates: 'templateId',
  holidays: 'holidayId',
  listReleaseNotes: 'releaseNoteId',
  listPacks: 'packId',
  listVoices: 'voiceId',
  listSpecies: 'speciesId',
  listUpstreams: 'upstreamId',
  listWorkLinks: 'workLinkId',
  listRelations: 'relationId',
  directory: 'characterId',
  updates: 'updateId',
  listPriceVersions: 'priceVersionId',
  listEntities: 'entityKey',
};
const drop = new Set<Op>([
  'deleteComment',
  'deleteAnnouncement',
  'deleteReleaseNote',
  'deleteHoliday',
  'deleteUser',
  'deleteScenarioMode',
  'deleteRelation',
  'deleteUpstream',
  'deleteWorkLink',
  'retryDeletion',
  'purge',
  'unbanAuthor',
]);
const creates = [
  'addQuestion',
  'addHoliday',
  'newUpdate',
  'createCharacter',
  'createTemplate',
  'createVoice',
  'createSpecies',
  'createPack',
  'createWorkLink',
  'createRelation',
  'createReleaseNote',
  'createPriceVersion',
  'createUpstream',
  'createAnnouncement',
  'createScenarioMode',
  'createEntity',
];
export function demo(): Gateway {
  let db = structuredClone(sourceData);
  // 单文件离线体验用本页的示例编号。由 file: 打开的 blob: 页面不一定有 randomUUID。
  let sampleSequence = 0;
  const nextSampleId = () =>
    '00000000-0000-4000-8000-' + String(++sampleSequence).padStart(12, '0');
  const list = (op: Op) => db.collection[op] || [];
  async function send(op: Op, input: Parameters<Gateway['send']>[1] = {}) {
    if (input.signal?.aborted) throw new DOMException('cancelled', 'AbortError');
    const params = input.params ?? {},
      v = one(input.body),
      q = { ...input.query, ...v };
    const rows = list(op),
      config = db.configs[op],
      users = list('userPage');
    const uidValue = params.userId || q.userId,
      user = users.find((r) => r.userId === uidValue);
    const oneRecord = (id: Op, k: string, v: unknown) => list(id).find((r) => r[k] === v);
    if (op === 'museRoster')
      return {
        items: [
          {
            characterId: '0199f0a0-0000-7000-8000-000000009012',
            characterName: '林溪',
            lastCheckedAt: null,
          },
        ],
        nextCursor: null,
      };
    if (op === 'submitMuse') {
      const batch = MusePublicBatch.parse(v);
      if (
        batch.characterName !== '林溪' ||
        batch.characterId !== '0199f0a0-0000-7000-8000-000000009012'
      )
        throw new Error('本地体验请选用林溪的示范资料');
      let created = 0;
      const queue = list('updates');
      for (const row of batch.items) {
        if (
          queue.some(
            (o) =>
              o.source === 'muse' &&
              o.characterId === batch.characterId &&
              o.startDate === row.startDate &&
              o.sourceUrl === row.sourceUrl &&
              o.kind === row.kind,
          )
        )
          continue;
        queue.unshift({
          ...row,
          characterId: batch.characterId,
          characterName: batch.characterName,
          updateId: nextSampleId(),
          status: 'pending',
          source: 'muse',
          createdAt: new Date().toISOString(),
        });
        created++;
      }
      return { created, duplicates: batch.items.length - created };
    }
    if (op === 'scanStatus') {
      const settings = db.configs.collectionSettings;
      return {
        enabled: Boolean(settings?.enabled && settings.cutoverConfirmed),
        monitorOnline: list('devices').some((d) => d.active && d.online && d.listenerConnected),
        channels: [
          ...(settings?.wechatQr ? ['wechat'] : []),
          ...(settings?.alipayQr ? ['alipay'] : []),
        ],
      };
    }
    if (op === 'overview')
      return {
        totalUsers: users.length,
        proPlusUsers: users.filter(active).length,
        expiringSoonCount: users.filter(soon).length,
      };
    if (op === 'pendingDeletionCount') return { total: list('listPendingDeletions').length };
    if (op === 'pendingReportCount')
      return { total: list('listReports').filter((x) => x.status === 'pending').length };
    if (op === 'getOffer')
      return {
        ...db.configs.plans,
        firstPurchaseAvailable: true,
        membership: entity(user?.user).membership,
      };
    if (op === 'usageSummary') {
      const from = Date.parse(asText(v.filter, 'from')),
        to = Date.parse(asText(v.filter, 'to'));
      const days = Math.min(30, Math.max(1, Math.ceil((to - from) / 86400000))),
        s = countSeries.slice(-days),
        calls = s.reduce((a, b) => a + b, 0);
      const values =
        String(v.groupBy) === 'day'
          ? s.map((n, i) => stats(n, [dayInChina(i - s.length + 1)]))
          : list('modelPage')
              .slice(0, 5)
              .map((m, i) =>
                stats(Math.round(calls * ([0.36, 0.255, 0.18, 0.115, 0.09][i] || 0)), [
                  textOf(m.modelKey),
                ]),
              );
      return { totals: stats(calls), rows: values, truncated: false };
    }
    if (op === 'usageOverview') return { totals: stats(22145) };
    if (op === 'modelTaskOverview') return { total: list('listModelTasks').length, rescued: 2 };
    if (op === 'listTaskAttempts')
      return { items: list('listUsageRecords').slice(0, 2), nextCursor: null };
    if (op === 'exportUsageRecords' || op === 'exportModelTasks')
      return {
        items: list(op === 'exportModelTasks' ? 'listModelTasks' : 'listUsageRecords'),
        truncated: false,
      };
    if (op === 'receiptDetails') {
      const r = oneRecord('receipts', 'id', params.receiptId);
      return {
        receipt: r,
        noticeText: '本地对账示例',
        candidates: {
          items: list('scanOrders').filter(
            (o) => o.status !== 'paid' && o.channel === r?.channel && o.amountFen === r?.amountFen,
          ),
          nextCursor: null,
        },
      };
    }
    if (op === 'getEligibility')
      return {
        characterId: params.characterId,
        auto: oneRecord('directory', 'characterId', params.characterId)?.classification,
        override: null,
        history: [],
      };
    if (op === 'getDefaultVoice')
      return { characterId: params.characterId, voiceId: uid(2720), voiceName: '清和' };
    if (op === 'searchCard' || op === 'getWorkVersion')
      return {
        记录:
          op === 'searchCard'
            ? oneRecord('directory', 'characterId', params.characterId)
            : oneRecord('listWorks', 'workId', params.workId),
      };
    if (op === 'purgeImpact')
      return {
        name: oneRecord('directory', 'characterId', params.characterId)?.name,
        counts: { messages: 14, contacts: 2, conversations: 2, moments: 0 },
      };
    if (op === 'previewDeleteModels')
      return {
        models: list('modelPage').filter(
          (m) => Array.isArray(v.modelKeys) && v.modelKeys.includes(m.modelKey),
        ),
        users: 0,
        characters: 0,
        revision: '1'.repeat(64),
        routes: 1,
      };
    if (op === 'lookupModelsDev')
      return {
        items: listOf(v.items).map((x) => ({
          name: x.name,
          match: {
            providerName: '示例数据源',
            modelId: x.name,
            priceCny: { input: 6, output: 14, cacheRead: 1.2, cacheWrite: 2.6 },
            contextTokens: 128000,
            maxOutputTokens: 8192,
            supportsImage: false,
          },
        })),
      };
    if (op === 'listUpstreamModels')
      return {
        items: list('modelPage')
          .filter((x) => x.upstreamId === params.upstreamId)
          .map((x) => ({ id: x.upstreamModelId })),
      };
    if (op === 'upstreamModelReferences')
      return { items: list('modelPage').filter((x) => x.upstreamId === q.ids) };
    if (op === 'ticketLogs' || op === 'userLogs') return { items: [] };
    if (op === 'adminUpload') return { mediaId: nextSampleId() };
    if (op === 'pairCode') return { pairCode: '本地演示，不会生成真实配对码' };
    const d = details[op];
    if (d) {
      const [target, k] = d,
        item = oneRecord(target, k, params[k] || q[k]);
      if (!item) throw Error('本地示例中没有这条记录。');
      return structuredClone(
        op === 'getIssue'
          ? { issue: item, samples: [], days: [] }
          : op === 'getEntity'
            ? { entity: item, history: [] }
            : item,
      );
    }
    if (config) return structuredClone(config);
    if (!writing(op)) {
      const filtered = rows.filter((o) => {
        if (op === 'listAdminAlerts' && q.view && (q.view === 'info') !== (o.severity === 'info'))
          return false;
        if (op === 'questions' && q.tag && (!Array.isArray(o.tags) || !o.tags.includes(q.tag)))
          return false;
        if (q.q && !JSON.stringify(o).toLowerCase().includes(String(q.q).toLowerCase()))
          return false;
        if (q.ids && !String(q.ids).includes(asText(o, 'userId') || asText(o, 'characterId')))
          return false;
        if (
          (q.group === 'pro' && !active(o)) ||
          (q.group === 'expiring' && !soon(o)) ||
          (q.group === 'banned' && !entity(o.user).ban)
        )
          return false;
        if (op === 'listAdminAlerts' && q.status === 'open' && o.acknowledgedAt) return false;
        if (op === 'modelPage' && q.status && o.enabled !== (q.status === 'on')) return false;
        if (params.userId && o.userId !== params.userId) return false;
        if (params.characterId && o.characterId !== params.characterId) return false;
        if (q.scenario && Array.isArray(o.scenarios) && !o.scenarios.includes(q.scenario))
          return false;
        for (const k of [
          'channel',
          'kind',
          'status',
          'type',
          'planId',
          'userId',
          'category',
          'characterId',
          'enabled',
          'firstPurchase',
          'romantic',
          'basis',
          'fallback',
          'listed',
          'platform',
          'appKind',
          'decisionType',
          'source',
          'authorUserId',
        ]) {
          if (
            q[k] !== undefined &&
            q[k] !== 'all' &&
            o[k] !== undefined &&
            String(q[k]) !== String(o[k])
          )
            return false;
        }
        return true;
      });
      const order =
        remoteOrder(op, q.sort) ??
        (op === 'modelPage' ? { column: 'sortOrder', asc: q.sort !== 'priority_desc' } : undefined);
      const sorted = sortedRows(filtered, order, {});
      const limit = Number(q.limit || q.pageSize || 500),
        start = q.cursor ? Number(q.cursor) : ((Number(q.page) || 1) - 1) * limit;
      if (op === 'devices') return structuredClone(filtered);
      return structuredClone({
        items: sorted.slice(start, start + limit),
        total: filtered.length,
        nextCursor: start + limit < filtered.length ? String(start + limit) : null,
        openCount: (op === 'listAdminAlerts' ? filtered : rows).filter(
          (i) => i.status === 'open' || (op === 'listAdminAlerts' && !i.acknowledgedAt),
        ).length,
        pendingCount: rows.filter((i) => i.status === 'pending').length,
      });
    }
    // 数据只留在本页内存。真实服务副作用不在样例中伪造。
    const target =
      parent[op] ??
      pages.find((p) => p.edit === op || p.commands.includes(op) || p.actions.includes(op))?.id;
    const now = stamp(),
      newId = nextSampleId();
    if (op === 'updateArenaName') {
      const board = entity(db.configs.getLeaderboardStatus);
      const unmatched = listOf(board.unmatched);
      const matched = listOf(board.matched);
      const entry = [...matched, ...unmatched].find((x) => x.modelKey === params.modelKey);
      if (!entry) return { 说明: '本地示例未包含这条模型。' };
      const previous = entry.arenaModelName === v.arenaModelName ? entry.rank : undefined;
      const hit = listOf(entry.suggestions).find((x) => x.name === v.arenaModelName);
      entry.arenaModelName = v.arenaModelName;
      entry.rank = hit?.rank ?? previous;
      const model = list('modelPage').find((x) => x.modelKey === entry.modelKey);
      if (model) model.arenaModelName = entry.arenaModelName;
      board.matched = [...matched, ...unmatched]
        .filter((x) => x.rank)
        .sort((a, b) => Number(a.rank) - Number(b.rank))
        .map((x, i) => ({ ...x, relativeRank: i + 1 }));
      board.unmatched = [...matched, ...unmatched].filter((x) => !x.rank);
      return { 说明: '已更新本地示例的榜单名称。' };
    }
    if (op === 'adjustBalance' && user) {
      const wallet = entity(user.account),
        delta = Number(v.points) * (v.direction === 'grant' ? 1 : -1);
      wallet.balancePoints = Number((Number(wallet.balancePoints) + delta).toFixed(4));
      wallet.balanceMicros = Math.round(Number(wallet.balancePoints) * 10000);
      const line = {
        userId: uidValue,
        entryId: newId,
        points: delta,
        balanceAfterPoints: wallet.balancePoints,
        note: v.reason,
        kind: v.direction,
        type: 'admin_' + v.direction,
        createdAt: now,
      };
      list('listTopups').unshift(line);
      return line;
    }
    if (op === 'createOrder' && user) {
      const plan = listOf(db.configs.plans?.plans).find((x) => x.planId === v.planId);
      const m = entity(entity(user.user).membership),
        start = Math.max(Date.now(), Date.parse(asText(m, 'expiresAt')) || 0);
      m.tier = 'pro_plus';
      m.expiresAt = new Date(start + Number(plan?.months) * 30 * 86400000).toISOString();
      const o = {
        userId: v.userId,
        planId: v.planId,
        firstPurchase: v.useFirstPrice === true,
        listPriceFen: plan?.priceFen,
        orderId: newId,
        createdAt: now,
        endsAt: m.expiresAt,
        priceFen: v.useFirstPrice ? plan?.firstPriceFen : plan?.priceFen,
        bonusPoints: plan?.bonusPoints,
      };
      list('listOrders').unshift(o);
      return { order: o };
    }
    if (op === 'changeMembership' && user) {
      entity(user.user).membership = {
        tier: v.expiresAt ? 'pro_plus' : 'free',
        expiresAt: v.expiresAt,
      };
      list('listChanges').unshift({ ...v, userId: uidValue, createdAt: now });
      return v;
    }
    if (op === 'resetPassword') return { 说明: '体验模式不会更改任何密码。' };
    if (op === 'deviceState' || op === 'matchReceipt' || op === 'manualReceipt') {
      const obj =
        op === 'deviceState'
          ? oneRecord('devices', 'id', params.deviceId)
          : oneRecord('receipts', 'id', params.receiptId);
      const order = oneRecord('scanOrders', 'id', v.orderId);
      if (order) order.status = 'paid';
      if (obj)
        Object.assign(
          obj,
          op === 'deviceState' ? v : { ...v, status: v.orderId ? 'matched' : 'ignored' },
        );
      return obj ?? order;
    }
    if (op === 'updateUpstream') {
      const row = list('listUpstreams').find(
        (r) => r.upstreamId === params.upstreamId && !r.deletedAt,
      );
      if (!row) throw Error('上游账号不存在');
      Object.assign(row, v);
      return row;
    }
    if (op === 'batchUpstreams') {
      for (const row of list('listUpstreams'))
        if (
          Array.isArray(v.upstreamIds) &&
          v.upstreamIds.includes(row.upstreamId) &&
          v.action !== 'test'
        )
          row.enabled = v.action === 'enable';
      return { 说明: '这是本地分组，不会连接提供方。' };
    }
    if (op === 'deleteModels') {
      db.collection.modelPage = list('modelPage').filter(
        (m) => !Array.isArray(v.modelKeys) || !v.modelKeys.includes(m.modelKey),
      );
      return { 说明: '仅修改本地目录。' };
    }
    if (
      !target ||
      [
        'testModel',
        'rotateUpstreamKey',
        'testUpstream',
        'triggerSearch',
        'refreshModelsDev',
        'deleteSticker',
        'setDefaultVoice',
        'setEligibility',
        'legacyRestore',
        'legacyUpdate',
        'mergeEntity',
        'splitEntity',
        'changeAlias',
        'linkEntity',
        'createUpstreamBill',
      ].includes(op)
    )
      return { 说明: '此操作需要真实服务，演示只展示核对步骤。' };
    if (db.configs[target]) {
      const c = op === 'editEco' ? entity(db.configs.ecosystem?.config) : db.configs[target];
      Object.assign(c, v);
      return c;
    }
    const k = keyMap[target] || 'id';
    if (op === 'putSymptomTags') {
      db.collection.listSymptomTags = listOf(v.items);
      return v;
    }
    const found = list(target).find(
      (item) =>
        Object.keys(params).length && Object.entries(params).every(([k, a]) => item[k] === a),
    );
    if (op === 'upsertModel') {
      if (v.expectedRevision !== (found?.catalogRevision ?? null))
        throw Error('模型已变化，请刷新后再操作。');
      delete v.expectedRevision;
      v.catalogRevision = now;
      if (found && v.rates === null) delete v.rates;
      v.availability = { available: v.enabled, detail: v.enabled ? null : 'model_removed' };
      if (
        !v.routes &&
        (!found || v.upstreamId !== found.upstreamId || v.upstreamModelId !== found.upstreamModelId)
      )
        v.routes = [
          {
            upstreamId: v.upstreamId,
            upstreamModelId: v.upstreamModelId,
            priority: 1,
            weight: 100,
            enabled: true,
          },
        ];
    }
    if (drop.has(op)) {
      db.collection[target] = list(target).filter((x) => x !== found);
      return { 说明: '仅从示例列表移除。' };
    }
    if (op === 'banUser' || op === 'unbanUser') {
      if (user) entity(user.user).ban = op === 'banUser' ? { reason: v.reason } : null;
      return { 说明: '已修改示例用户状态。' };
    }
    if (creates.includes(op) || (!found && op === 'upsertModel') || op === 'banAuthor') {
      const insert: Row = { ...v, ...params, [k]: v[k] ?? newId, createdAt: now, updatedAt: now };
      if (op === 'createAnnouncement' || op === 'createPriceVersion' || op === 'createCharacter')
        insert.status = v.publish ? 'published' : 'draft';
      if (op === 'createUpstream') {
        delete insert.apiKey;
        insert.maskedKey = '已隐藏';
      }
      list(target).unshift(insert);
      return insert;
    }
    if (!found) return { 说明: '本地没有该操作的服务回执。' };
    if (op === 'reply') {
      const replies = listOf(found.replies);
      replies.push({ text: v.text, createdAt: now });
      found.replies = replies;
      found.status = v.resolve ? 'resolved' : 'replied';
    } else if (op === 'acknowledgeAdminAlert') found.acknowledgedAt = now;
    else if (op === 'activatePriceVersion') found.status = 'active';
    else Object.assign(found, v);
    if (states[op]) found.status = states[op];
    found.updatedAt = now;
    return structuredClone(found);
  }
  return {
    sample: true,
    restore: async () => ({ username: '微伴体验' }),
    signIn: async () => ({ username: '微伴体验' }),
    signOut: async () => {
      db = structuredClone(sourceData);
    },
    health: async () => db.version,
    send,
  };
}
