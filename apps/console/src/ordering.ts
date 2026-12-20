import { textOf, type Op, type Row } from './ops';
import { cellText, fieldValue, label } from './presentation';

export type Order = { column: string; asc: boolean };
type Pairs = Record<string, readonly [string, string]>;
// 与各查询契约的 sort 枚举逐项对应。顺序也用于窄屏上方的直接排序入口。
const remote: Partial<Record<Op, Pairs>> = {
  userPage: {
    'user.lastActiveAt': ['active_asc', 'active_desc'],
    'user.createdAt': ['oldest', 'newest'],
    'account.balancePoints': ['balance_asc', 'balance_desc'],
    'account.spentLast30DaysPoints': ['spent_asc', 'spent_desc'],
  },
  modelPage: {
    displayName: ['name_asc', 'name_desc'],
    pointsPerReply: ['reply_asc', 'reply_desc'],
    displayMultiplier: ['multiplier_asc', 'multiplier_desc'],
  },
  issues: { totalCount: ['count_asc', 'count_desc'] },
};
export const sortPairs = (id: Op): Pairs => remote[id] ?? {};
export function remoteOrder(id: Op, value: unknown): Order | undefined {
  const key = value ?? (id === 'userPage' ? 'newest' : undefined);
  for (const [column, [up, down]] of Object.entries(sortPairs(id))) {
    if (key === up || key === down) return { column, asc: key === up };
  }
}
export function nextOrder(column: string, active?: Order): Order {
  return { column, asc: active?.column !== column || !active.asc };
}
export function columnTitle(id: Op, key: string) {
  if (key === 'user.lastActiveAt') return '活跃';
  if (key === 'user.createdAt') return '注册时间';
  if (key === 'createdAt' && id === 'userPage') return '注册时间';
  if (key === 'displayName' && id === 'modelPage') return '模型名称';
  if (key === 'enabled' && id === 'modelPage') return '上架状态';
  if (key === 'title' && id === 'issues') return '问题';
  if (key === 'text' && id === 'tickets') return '工单内容';
  return (
    (
      {
        user: '用户',
        name: '名称',
        priceFen: '实付金额',
        pointsPerReply: '每条约需（积分）',
        amountFen: '金额',
        keys: '分组',
        items: '明细数量',
        userId: '用户',
        acknowledgedAt: '处理状态',
        categoryId: '分类',
        roleName: '申请角色',
      } as Record<string, string>
    )[key] || label(key)
  );
}

const collator = new Intl.Collator('zh-Hans', { numeric: true });
// 排序必须使用完整值。短日期不含年份，金额经过格式化也可能被舍入。
export function sortedRows(rows: Row[], order: Order | undefined, labels: Record<string, string>) {
  if (!order) return rows;
  const { column, asc } = order;
  const read = (row: Row) => {
    const v = fieldValue(row, column);
    if (column === 'acknowledgedAt' || column === 'categoryId')
      return cellText(row, column, labels, v);
    if (
      v === null ||
      v === undefined ||
      v === '' ||
      (column === 'updatedAt' && v === '1970-01-01T00:00:00.000Z')
    )
      return null;
    if (typeof v === 'number') return v;
    if (typeof v === 'string') {
      if (/^\d{4}-\d\d-\d\dT/.test(v) && Number.isFinite(Date.parse(v))) return Date.parse(v);
    }
    if (Array.isArray(v) && v.some((item) => typeof item === 'object') && column !== 'modules')
      return v.length;
    return cellText(row, column, labels, v);
  };
  return rows
    .map((row) => ({ row, value: read(row) }))
    .sort(({ value: a }, { value: b }) => {
      if (a == null || b == null) return Number(a == null) - Number(b == null);
      const difference =
        typeof a === 'number' && typeof b === 'number'
          ? a - b
          : collator.compare(textOf(a), textOf(b));
      return asc ? difference : -difference;
    })
    .map(({ row }) => row);
}
