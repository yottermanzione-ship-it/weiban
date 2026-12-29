import { it, expect } from 'vitest';
import { activityIntent, roleActivityNote } from './role-activity.js';
it('作品、行程问句与普通聊天分开，隐私优先', () => {
  for (const q of ['你最近在拍什么？', '新歌什么时候播出', '演唱会日程', '想听你聊聊这次作品'])
    expect(activityIntent(q)).toBe('public');
  expect(activityIntent('我在吃饺子')).toBe('none');
  expect(activityIntent('演唱会后你住哪家酒店？')).toBe('private');
});
it('没有材料不编，计划不冒充已参加，提示不包含外链', () => {
  expect(roleActivityNote(null)).toContain('不确定');
  const note = roleActivityNote({
    asOfDate: '2026-12-31',
    items: [
      {
        updateId: 'sample',
        phase: 'upcoming',
        kind: 'event',
        startDate: '2027-01-06',
        endDate: null,
        content: '线上谈创作',
        sourceUrl: 'https://example.org/public',
      },
    ],
  });
  expect(note).toContain('预告，尚未发生');
  expect(note).toContain('线上谈创作');
  expect(note).not.toContain('example.org');
});
