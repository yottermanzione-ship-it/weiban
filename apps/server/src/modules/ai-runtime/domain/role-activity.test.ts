import { it, expect } from 'vitest';
import { activityIntent, roleActivityParts } from './role-activity.js';
import type { PublicHighlight } from '@weiban/contracts';
it('作品、行程问句与普通聊天分开，隐私优先', () => {
  for (const q of ['你最近在拍什么？', '新歌什么时候播出', '演唱会日程', '想听你聊聊这次作品'])
    expect(activityIntent(q)).toBe('public');
  expect(activityIntent('我在吃饺子')).toBe('none');
  expect(activityIntent('演唱会后你住哪家酒店？')).toBe('private');
});
it('没有材料不编，计划不冒充已参加，提示不包含外链', () => {
  expect(roleActivityParts(null, '你有新作吗', true).turn).toContain('不确定');
  const facts = roleActivityParts(
    {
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
    },
    '你有公开活动吗',
    true,
  );
  const note = facts.profile + facts.turn;
  expect(note).toContain('预告，尚未发生');
  expect(note).toContain('线上谈创作');
  expect(note).not.toContain('example.org');
});
it('用户没有问行程时，作品、获奖、活动同时可用，问旧作时才补充那部作品', () => {
  const work: PublicHighlight = {
    updateId: 'work',
    kind: 'new_work',
    startDate: '2026-11-01',
    endDate: null,
    phase: 'past',
    content: '新作《小满》上线。',
    sourceUrl: 'https://example.org/public',
  };
  const items: PublicHighlight[] = [
    { ...work, updateId: 'archive', startDate: '2024-11-01', content: '短片《上山》上映。' },
    work,
    { ...work, updateId: 'award', kind: 'award', content: '《小满》获青年单元奖。' },
    {
      ...work,
      updateId: 'live',
      kind: 'event',
      phase: 'today',
      startDate: '2026-12-30',
      content: '公开创作会。',
    },
    {
      ...work,
      updateId: 'next',
      kind: 'event',
      phase: 'upcoming',
      startDate: '2027-01-02',
      content: '作品分享会。',
    },
    {
      ...work,
      updateId: 'late',
      kind: 'event',
      phase: 'upcoming',
      startDate: '2027-04-01',
      content: '春季音乐会。',
    },
  ];
  const result = { asOfDate: '2026-12-30', items };
  const ambient = roleActivityParts(result, '恭喜呀', false);
  expect(ambient.sources?.ids).toEqual(['work', 'award', 'live', 'next']);
  expect(ambient.profile).toContain('已获奖');
  expect(ambient.profile).toContain('不把作品的荣誉当作个人奖');
  expect(ambient.profile).not.toContain('上山');
  expect(ambient.turn).toBe('');
  const question = roleActivityParts(result, '《上山》讲的什么', true);
  expect(question.profile).toBe(ambient.profile);
  expect(question.turn).toContain('上山');
  expect(question.turn).not.toContain('《小满》');
  expect(activityIntent('分享会后航 班 号发来')).toBe('private');
});

it('多部作品和过期预告不挡住后续行程，点名取回的老活动只在本轮出现', () => {
  const work: PublicHighlight = {
    updateId: 'new',
    kind: 'new_work',
    phase: 'past',
    startDate: '2026-12-28',
    endDate: null,
    content: '定档12月28日的作品预告。',
    sourceUrl: 'https://example.org/film',
  };
  const others = Array.from({ length: 10 }, (_, i) => ({
    ...work,
    updateId: 'w' + i,
    startDate: '2026-12-' + (20 - i),
    content: '作品' + i,
  }));
  const events = ['02', '06', '10', '18'].map((day) => ({
    ...work,
    updateId: 'next' + day,
    phase: 'upcoming' as const,
    kind: 'event' as const,
    startDate: '2027-01-' + day,
    content: day + '日演出',
  }));
  const archival: PublicHighlight = {
    ...work,
    updateId: 'archive',
    kind: 'event',
    startDate: '2025-12-05',
    content: '《小城》往年创作会。',
  };
  const result = {
    asOfDate: '2026-12-30',
    items: [work, ...others, ...events, archival],
    queryOnlyIds: ['archive'],
  };
  const calendar = roleActivityParts(result, '接下来有什么演出？', true);
  expect(calendar.profile).not.toContain('已发布');
  expect(calendar.profile).not.toContain('往年创作会');
  expect(calendar.sources?.ids).toHaveLength(10);
  expect(calendar.turn).toContain('18日演出');
  const named = roleActivityParts(result, '你还记得《小城》吗？', true);
  expect(named.profile).toEqual(calendar.profile);
  expect(named.turn).toContain('往年创作会');
  expect(named.sources?.ids).toContain('archive');
});
