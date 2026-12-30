import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { PublicHighlights } from '@weiban/contracts';
import { PublicActivityList } from '../src/features/public-highlights.js';

const updateId = '019af011-0000-751c-9000-000000000002';
const content = '林溪将参加线上创作分享会。';
function render(sourceUrl: string) {
  const data = PublicHighlights.parse({
    asOfDate: '2026-12-30',
    items: [
      {
        updateId,
        kind: 'event',
        content,
        startDate: '2027-01-02',
        endDate: null,
        phase: 'upcoming',
        sourceUrl,
      },
    ],
  });
  return renderToStaticMarkup(createElement(PublicActivityList, { data, onAsk: () => undefined }));
}
it('无链接动态只展示正文和问问 TA，不显示内部编号或查看出处', () => {
  const html = render('urn:uuid:' + updateId);
  expect(html.replace(/<[^>]*>/g, '')).toContain(content);
  expect(html).toContain('问问 TA');
  expect(html).not.toMatch(/查看出处|<a\b|urn:uuid:/);
  expect(html).not.toContain(updateId);
});
it('旧版 HTTPS 来源保留原文入口', () => {
  const url = 'https://example.org/announcements/7';
  const html = render(url);
  expect(html).toContain('查看出处');
  expect(html).toContain('href="' + url + '"');
  expect(html).toContain('问问 TA');
});
