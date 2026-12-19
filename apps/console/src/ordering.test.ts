import { describe, expect, it } from 'vitest';
import { endpoints, listOf, entity, type Op } from './ops';
import { demo } from '../sample/gateway';
import { nextOrder, remoteOrder, sortedRows, sortPairs } from './ordering';
import { pageById } from './sections';
import { choice, fieldValue, format, label } from './presentation';

describe('后台列表排序', () => {
  it('每个全局排序入口都对应现有列和契约，两次点击分别为升序、降序', () => {
    for (const id of ['userPage', 'modelPage', 'issues'] as const) {
      for (const [column, pair] of Object.entries(sortPairs(id))) {
        expect(pageById(id)?.columns).toContain(column);
        for (const [index, sort] of pair.entries()) {
          expect(endpoints[id].query!.parse({ sort }).sort).toBe(sort);
          const order = remoteOrder(id, sort);
          expect(order).toEqual({ column, asc: index === 0 });
          expect(nextOrder(column, order)).toEqual({ column, asc: index !== 0 });
        }
      }
    }
    const users: Op = 'userPage';
    expect(remoteOrder(users, undefined)).toEqual({ column: 'user.createdAt', asc: false });
    const activity = nextOrder('user.lastActiveAt', remoteOrder(users, 'oldest'));
    expect(activity.asc).toBe(true);
    expect(nextOrder('user.createdAt', activity).asc).toBe(true);
  });
  it('时间按原始时刻排序，跨年、秒数和空值不受展示格式影响', () => {
    const rows = [
      { when: '2026-01-01T00:00:50Z' },
      { when: null },
      { when: '2025-12-31T23:59:59Z' },
      { when: '2026-01-01T00:00:02Z' },
    ];
    expect(sortedRows(rows, { column: 'when', asc: true }, {})).toEqual([
      rows[2],
      rows[3],
      rows[0],
      rows[1],
    ]);
    expect(sortedRows(rows, { column: 'when', asc: false }, {})).toEqual([
      rows[0],
      rows[3],
      rows[2],
      rows[1],
    ]);
    expect(rows[1]?.when).toBeNull();
    expect(format('updatedAt', '1970-01-01T00:00:00.000Z')).toBe('尚未修改');
  });
  it('先对完整列表排序再分页，支持负数和同值稳定顺序', () => {
    const list = Array.from({ length: 31 }, (_, i) => ({ id: i, value: i === 30 ? -4 : i % 10 }));
    const sorted = sortedRows(list, { column: 'value', asc: true }, {});
    expect(sorted.slice(0, 4).map((r) => r.id)).toEqual([30, 0, 10, 20]);
    expect(sortedRows(list, undefined, {})).toBe(list);
    expect(list[0]?.id).toBe(0);
  });
  it('筛选和导出区分同名选项、布尔值、昵称与编号', () => {
    expect(choice('tag', 'work')).toBe('涉及工作');
    expect(choice('type', 'work')).toBe('作品');
    expect(choice('status', 'off')).toBe('已停用');
    expect(format('enabled', 'false')).toBe('已停用');
    expect(format('firstPurchase', 'false')).toBe('否');
    expect(format('romantic', 'true')).toBe('是');
    expect(label('user.createdAt')).toBe('注册时间');
    expect(fieldValue({ nickname: '同名', userId: 'uid' }, 'userId')).toBe('uid');
  });
  it('账号按显示名排序，处理状态按待处理和已处理分组', () => {
    const entries = [
      { userId: '1', nickname: 'B', acknowledgedAt: null },
      { userId: '2', nickname: 'A', acknowledgedAt: '2026-12-01T12:00:00Z' },
    ];
    expect(sortedRows(entries, { column: 'userId', asc: true }, {})).toEqual(
      [...entries].reverse(),
    );
    expect(sortedRows(entries, { column: 'acknowledgedAt', asc: true }, {})).toEqual(entries);
    expect(sortedRows(entries, { column: 'acknowledgedAt', asc: false }, {})).toEqual(
      [...entries].reverse(),
    );
  });
  it('离线体验版同样按次数排序并区分运行提醒级别', async () => {
    const sample = demo();
    const count = async (sort: string) =>
      listOf(entity(await sample.send('issues', { query: { sort } })).items).map((r) =>
        Number(r.totalCount),
      );
    const asc = await count('count_asc');
    expect(asc.length).toBeGreaterThan(1);
    expect(asc).toEqual([...asc].sort((x, y) => x - y));
    expect(await count('count_desc')).toEqual([...asc].reverse());
    const alerts = entity(
      await sample.send('listAdminAlerts', { query: { view: 'info', status: 'all' } }),
    );
    expect(listOf(alerts.items).every((r) => r.severity === 'info')).toBe(true);
    expect(alerts.openCount).toBe(listOf(alerts.items).filter((r) => !r.acknowledgedAt).length);
  });
});
