import type { Op } from './ops';
type Group = { title: string; keys: string[]; compact: string };
const group = (title: string, keys: string, compact = ''): Group => ({
  title,
  keys: keys.split(' '),
  compact,
});
const characters = [
  group('基本资料', 'name tagline intro birthday aliases works tags categoryId fanName'),
  group('头像与分级', 'avatar classification fallbackGreetings'),
  group('人设档案', 'card'),
];
const sections: Partial<Record<Op, Group[]>> = {
  upsertModel: [
    group('基本信息', 'modelKey displayName vendorName upstreamId upstreamModelId enabled', '基本'),
    group('定价', 'rates costRates serviceRates discount displayMultiplierManual'),
    group('能力与场景', 'capabilities scenarios systemMessageMode defaultFor tags'),
    group('线路与限制', 'routes billingBounds'),
    group('展示排序', 'arenaModelName leaderboardRank sortOrder', '排序'),
  ],
  createCharacter: characters,
  editCharacter: characters,
  legacyUpdate: [
    group('角色资料', 'fields avatarMediaId'),
    group('世界书', 'lorebook'),
    group('对话示例', 'examples'),
    group('修改记录', 'clear note'),
  ],
  editEco: [
    group('活跃时间', 'levels wakeWindow'),
    group('模型与动作', 'decisionModelKey decisionMaxOutputTokens disabledActions'),
  ],
  updateScenarioSettings: [
    group('用户可选', 'recommended'),
    group('内部任务', 'internal'),
    group('固定模型', 'fixed'),
  ],
};
export const editGroups = (op: Op) => sections[op] || [];
export function fieldGroup(op: Op, field: string) {
  const groups = editGroups(op);
  return groups.find((g) => g.keys.includes(field))?.title || groups[0]?.title;
}
