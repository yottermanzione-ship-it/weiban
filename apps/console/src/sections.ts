import { names, type Op } from './ops';

export const areas = [
  { key: 'desk', title: '工作台', icon: 'Home' },
  { key: 'people', title: '用户', icon: 'Users' },
  { key: 'finance', title: '财务', icon: 'Wallet' },
  { key: 'library', title: '角色', icon: 'Shapes' },
  { key: 'content', title: '内容', icon: 'Library' },
  { key: 'ai', title: '模型', icon: 'Cpu' },
  { key: 'ops', title: '运营', icon: 'Inbox' },
  { key: 'system', title: '系统', icon: 'Settings' },
] as const;
export type Area = (typeof areas)[number]['key'];
export type Screen = {
  area: Area;
  title: string;
  id: Op;
  columns: string[];
  commands: Op[];
  actions: Op[];
  icon: string;
  group: string;
  detail?: Op;
  mode?: 'config' | 'source' | 'analysis';
  edit?: Op;
  collection?: string;
};
const screens: Screen[] = [];
function group(area: Area, title: string) {
  return (
    id: Op,
    icon: string,
    columns: string,
    actions: Op[] = [],
    commands: Op[] = [],
    extra: Partial<Screen> = {},
  ) => {
    screens.push({
      area,
      id,
      title: names[id],
      group: title,
      icon,
      columns: columns.split(' ').filter(Boolean),
      actions,
      commands,
      ...extra,
    });
  };
}
const setup = (edit: Op, extra: Partial<Screen> = {}): Partial<Screen> => ({
  mode: 'config',
  edit,
  ...extra,
});
const accounts = group('people', '账号管理');
accounts(
  'userPage',
  'Users',
  'user account.balancePoints user.membership account.spentLast30DaysPoints user.lastActiveAt user.createdAt',
  [
    'adjustBalance',
    'createOrder',
    'changeMembership',
    'resetPassword',
    'banUser',
    'unbanUser',
    'deleteUser',
  ],
  [],
  { title: '用户列表', detail: 'userDetail' },
);
accounts('connections', 'Link', 'user channel characterName status lastActivityAt updatedAt');
accounts(
  'listPendingDeletions',
  'Archive',
  'username requestedAt modules lastRetriggeredAt',
  ['retryDeletion'],
  [],
  { title: '注销处理' },
);
const members = group('people', '会员服务');
members(
  'listOrders',
  'Badge',
  'userId planId priceFen bonusPoints renewal createdAt endsAt',
  [],
  ['createOrder'],
);
members(
  'listChanges',
  'History',
  'userId previousExpiresAt expiresAt reason operatorUserId createdAt',
);
members('plans', 'Crown', '', [], [], setup('savePlans'));
const ledger = group('finance', '收支');
ledger(
  'receipts',
  'Receipt',
  'channel amountFen status purchaseTitle observedAt orderId',
  ['matchReceipt'],
  [],
  { detail: 'receiptDetails', title: '到账核对' },
);
ledger(
  'scanOrders',
  'List',
  'title userId channel amountFen status createdAt expiresAt',
  ['manualReceipt'],
  [],
  { title: '扫码订单' },
);
ledger(
  'listTopups',
  'Coins',
  'userId type points balanceAfterPoints note createdAt',
  [],
  ['adjustBalance'],
  { title: '积分流水' },
);
ledger(
  'listReconciliation',
  'Scale',
  'date ledgerConsistent usageWithoutCharge chargeWithoutUsage unknownCostCalls upstreamDiffs',
  ['createUpstreamBill'],
  ['createUpstreamBill'],
);
ledger('listDebts', 'Clock', 'user debtPoints balancePoints lastChargeAt', ['adjustBalance']);
const commerce = group('finance', '价格与收款');
commerce(
  'listPriceVersions',
  'Tags',
  'versionLabel status items note createdAt effectiveFrom',
  ['updatePriceDraft', 'activatePriceVersion'],
  ['createPriceVersion'],
  { title: '价目表' },
);
commerce('getRechargeOptions', 'Coins', '', [], [], setup('updateRechargeOptions'));
commerce('getPostpaidSettings', 'Sliders', '', [], [], setup('updatePostpaidSettings'));
commerce('collectionSettings', 'QrCode', '', [], [], setup('saveCollection'));
commerce(
  'devices',
  'Phone',
  'name online listenerConnected queued lastSeenAt paired active',
  ['deviceState'],
  ['pairCode'],
);
const characters = group('library', '创作');
characters(
  'directory',
  'Smile',
  'name status classification format updatedAt',
  [
    'editCharacter',
    'publishCharacter',
    'unpublishCharacter',
    'getEligibility',
    'setEligibility',
    'legacyDetail',
    'legacyUpdate',
    'legacyRevision',
    'legacyRestore',
    'purgeImpact',
    'purge',
  ],
  ['createCharacter'],
  { detail: 'getCharacter' },
);
characters(
  'requests',
  'Inbox',
  'roleName status categoryId sourceWork userId createdAt',
  ['take', 'progress', 'fulfillRequest', 'rejectRequest'],
  [],
  { detail: 'requestDetail' },
);
characters('getRequestRules', 'Sliders', '', [], [], setup('changeRequestRules'));
characters(
  'listRelations',
  'Network',
  'characterAId characterBId label type closeness updatedAt',
  ['updateRelation', 'deleteRelation'],
  ['createRelation'],
);
characters(
  'listEntities',
  'Search',
  'displayName identity identifiers characters updatedAt',
  ['updateEntity', 'linkEntity', 'mergeEntity', 'splitEntity'],
  ['createEntity', 'searchCard', 'changeAlias'],
  { detail: 'getEntity' },
);
characters(
  'listWorkLinks',
  'Link',
  'title source appHint enabled lastCheck updatedAt',
  ['updateWorkLink', 'deleteWorkLink'],
  ['createWorkLink', 'getDefaultVoice', 'setDefaultVoice'],
);
const behavior = group('library', '行为与记忆');
behavior('ecosystem', 'Sprout', '', [], [], setup('editEco'));
behavior('listRuns', 'Activity', 'characterId userId status actionKey outcome points scheduledAt');
behavior(
  'decisions',
  'Workflow',
  'decisionType implementation modelKey confidenceThreshold updatedAt',
  ['editDecision'],
);
behavior(
  'listDecisions',
  'History',
  'decisionType characterId implementation choice fallback latencyMs createdAt',
);
behavior('getFamiliarityStages', 'Heart', '', [], [], setup('updateFamiliarityStages'));
behavior('memory', 'Database', '', [], [], setup('saveMemory'));
behavior(
  'listScenarioModes',
  'Layers',
  'name appliesTo isBuiltin enabled sortOrder updatedAt',
  ['updateScenarioMode', 'deleteScenarioMode'],
  ['createScenarioMode'],
);
const moderation = group('content', '社群与动态');
moderation(
  'listWorks',
  'Panels',
  'name author status adoptCount likeCount commentCount publishedAt',
  ['getWorkVersion', 'tightenClassification', 'removeWork', 'restoreWork', 'banAuthor'],
  [],
  { detail: 'getWork' },
);
moderation('listComments', 'Messages', 'authorNickname text characterId createdAt', [
  'deleteComment',
  'banAuthor',
]);
moderation(
  'listBans',
  'Shield',
  'nickname reason userId until bannedAt',
  ['unbanAuthor'],
  ['banAuthor'],
);
moderation(
  'updates',
  'Radio',
  'characterName content status source effectiveDate createdAt',
  ['editUpdate', 'submitUpdate', 'approveUpdate', 'rejectUpdate', 'withdrawUpdate'],
  ['newUpdate', 'triggerSearch'],
);
moderation('publicSettings', 'Search', '', [], [], setup('changePublicSettings'));
const media = group('content', '素材库');
media(
  'listVoices',
  'Mic',
  'name tags modelKey enabled updatedAt',
  ['updateVoice'],
  ['createVoice'],
);
media(
  'listPacks',
  'Sticker',
  'name stickers userVisible inStore enabled updatedAt',
  ['updatePack', 'addSticker', 'deleteSticker'],
  ['createPack'],
);
media(
  'listTemplates',
  'Gallery',
  'name kinds portraitFree classicalStyle enabled updatedAt',
  ['updateTemplate'],
  ['createTemplate'],
);
media('listSpecies', 'Paw', 'name intro appearances listed', ['updateSpecies'], ['createSpecies']);
media('questions', 'Message', 'text tags listed updatedAt', ['editQuestion'], ['addQuestion']);
media(
  'holidays',
  'Calendar',
  'name dateValue dateType category upcomingDates enabled',
  ['editHoliday', 'deleteHoliday'],
  ['addHoliday'],
);
media('listSymptomTags', 'Tags', 'name order enabled', [], ['putSymptomTags']);
const models = group('ai', '接入');
models(
  'modelPage',
  'Boxes',
  'displayName enabled scenarios pointsPerReply displayMultiplier availability',
  ['upsertModel', 'testModel', 'updateArenaName', 'previewDeleteModels'],
  ['upsertModel'],
  { detail: 'modelDetail' },
);
models(
  'listUpstreams',
  'Server',
  'name status enabled provider todayCalls todayCostMicros lastTestedAt',
  ['updateUpstream', 'testUpstream', 'listUpstreamModels', 'rotateUpstreamKey', 'deleteUpstream'],
  ['createUpstream'],
);
models('getScenarioSettings', 'Network', '', [], [], setup('updateScenarioSettings'));
models('getGatewayLimits', 'Gauge', '', [], [], setup('updateGatewayLimits'));
const quotes = group('ai', '榜单与定价');
quotes(
  'getLeaderboardStatus',
  'Award',
  'displayName arenaModelName rank relativeRank',
  ['updateArenaName'],
  [],
  { collection: 'matched', mode: 'source' },
);
quotes(
  'getModelsDevStatus',
  'Book',
  '',
  [],
  ['lookupModelsDev', 'refreshModelsDev', 'updateModelsDevSettings'],
  { mode: 'source', title: '模型参考价' },
);
quotes(
  'getDisplayMultiplierSettings',
  'Sliders',
  '',
  [],
  [],
  setup('updateDisplayMultiplierSettings'),
);
const stats = group('ai', '用量分析');
stats(
  'usageSummary',
  'Chart',
  'keys calls failedCalls totalTokens chargedPoints costMicros avgLatencyMs',
  [],
  [],
  { mode: 'analysis', collection: 'rows' },
);
stats(
  'listUsageRecords',
  'List',
  'modelKey userId status purpose latencyMs chargedPoints costMicros createdAt',
  [],
  ['exportUsageRecords'],
);
stats(
  'listModelTasks',
  'Workflow',
  'purpose state userLabel attemptCount lastModel chargedMicros startedAt',
  ['listTaskAttempts'],
  ['exportModelTasks'],
);
const work = group('ops', '服务与治理');
work(
  'tickets',
  'Headset',
  'text status kind category user updatedAt',
  ['reply', 'finishTicket', 'reopen', 'ticketLogs'],
  [],
  { detail: 'ticketDetail' },
);
work('listReports', 'Flag', 'target status reason user createdAt', [
  'resolveReport',
  'deleteComment',
  'removeWork',
  'banAuthor',
]);
const broadcast = group('ops', '发布');
broadcast(
  'listAnnouncements',
  'Megaphone',
  'title status platforms readCount startsAt endsAt',
  ['updateAnnouncement', 'publishAnnouncement', 'withdrawAnnouncement', 'deleteAnnouncement'],
  ['createAnnouncement'],
);
broadcast(
  'listReleaseNotes',
  'Notebook',
  'title platform version versionCode published publishedAt',
  ['updateReleaseNote', 'deleteReleaseNote'],
  ['createReleaseNote'],
);
broadcast(
  'listVersionPolicies',
  'Phone',
  'platform latestVersion latestVersionCode minSupportedVersionCode updatedAt',
  ['updateVersionPolicy'],
);
const monitor = group('system', '诊断与处理');
monitor('listAdminAlerts', 'Bell', 'summary severity occurrences lastRaisedAt acknowledgedAt', [
  'acknowledgeAdminAlert',
]);
monitor(
  'issues',
  'Activity',
  'title kind status appKind totalCount affectedUsers lastSeenAt',
  ['triage'],
  [],
  { detail: 'getIssue' },
);
monitor('getPlatformSummary', 'Wallet', 'upstreamId costMicros', [], [], {
  mode: 'source',
  collection: 'last30DaysCostByUpstream',
  title: '平台预算',
});
export const pages: readonly Screen[] = screens;
export const pageById = (id: string) => pages.find((x) => x.id === id);
export const areaLabel = (id: Area) => areas.find((x) => x.key === id)?.title;
export const aliases: Record<string, Op> = {
  accounts: 'userPage',
  'channel-connections': 'connections',
  'membership-records': 'listOrders',
  'recharge-records': 'listTopups',
  plans: 'plans',
  'scan-payments': 'receipts',
  prices: 'listPriceVersions',
  billing: 'listReconciliation',
  characters: 'directory',
  plaza: 'listWorks',
  'role-requests': 'requests',
  reports: 'listReports',
  support: 'tickets',
  announcements: 'listAnnouncements',
  'account-deletions': 'listPendingDeletions',
  'search-entities': 'listEntities',
  'memory-tiers': 'memory',
  'scenario-modes': 'listScenarioModes',
  usage: 'usageSummary',
  model: 'modelPage',
  'release-notes': 'listReleaseNotes',
  'version-policies': 'listVersionPolicies',
  'public-updates': 'updates',
  settings: 'getGatewayLimits',
  'admin/alerts': 'listAdminAlerts',
  'client-logs': 'issues',
  voices: 'listVoices',
  relations: 'listRelations',
  stickers: 'listPacks',
  ecology: 'ecosystem',
  holidays: 'holidays',
  'card-templates': 'listTemplates',
  'work-links': 'listWorkLinks',
  'symptom-tags': 'listSymptomTags',
  'pet-species': 'listSpecies',
  'daily-questions': 'questions',
  planner: 'decisions',
  membership: 'userPage',
  recharge: 'plans',
};
