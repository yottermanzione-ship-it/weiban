import { expect, test } from '@playwright/test';
import type { ClientLogIssue } from '@weiban/contracts';

test('异常分类与总次数请求全量数据，处理第二页的问题保留列表位置', async ({ page }) => {
  const instant = '2026-12-01T09:00:00.000Z';
  const issue = (
    hex: string,
    kind: ClientLogIssue['kind'],
    title: string,
    totalCount: number,
  ): ClientLogIssue => ({
    fingerprint: hex.repeat(64),
    kind,
    title,
    totalCount,
    appKind: 'web',
    affectedUsers: 1,
    firstSeenAt: instant,
    lastSeenAt: instant,
    firstVersion: '0.1.0',
    lastVersion: '0.1.0',
    status: 'open',
    note: '',
  });
  const latest = issue('a', 'api_failure', '接口返回 HTTP 502', 2);
  const script = issue('b', 'js_error', '脚本异常', 12);
  const render = issue('c', 'render_error', '旧版页面渲染异常', 9);
  const filteredQueries: string[] = [];
  let detailReads = 0;
  const user = {
    userId: 'deafbeef-1234-4bbc-83aa-999999999999',
    username: 'sample_admin',
    role: 'admin',
    profileCompleted: true,
    createdAt: instant,
  };
  await page.route('**/health', (route) => route.fulfill({ json: { ok: true } }));
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname.endsWith('/auth/login'))
      return route.fulfill({
        json: {
          user,
          session: {
            sessionId: user.userId,
            token: 'synthetic-browser-session'.repeat(2),
            kind: 'admin',
            expiresAt: '2099-01-01T00:00:00.000Z',
          },
        },
      });
    if (pathname.endsWith('/client-logs')) {
      const kinds = searchParams.get('kinds') ?? searchParams.get('kind');
      const more = Boolean(kinds?.includes('render_error'));
      if (kinds) filteredQueries.push(searchParams.toString());
      return route.fulfill({
        json: {
          items: searchParams.get('cursor') ? [render] : kinds ? [script] : [latest],
          nextCursor: more && !searchParams.get('cursor') ? 'second-page' : null,
          todayIssues: 0,
          versions: [],
        },
      });
    }
    if (pathname.endsWith('/' + render.fingerprint)) {
      if (request.method() === 'PATCH') {
        Object.assign(render, request.postDataJSON());
        return route.fulfill({ json: render });
      }
      detailReads++;
      return route.fulfill({ json: { issue: render, samples: [], days: [], users: [] } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/client-logs');
  await page.getByLabel('管理员账号').fill('sample_admin');
  await page.getByLabel('密码', { exact: true }).fill('browser fixture');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('button', { name: latest.title })).toBeVisible();
  await page.getByRole('button', { name: '异常分类' }).click();
  await page.getByRole('checkbox', { name: '脚本报错' }).check();
  await expect(page.getByRole('button', { name: script.title })).toBeVisible();
  await page.getByRole('checkbox', { name: '页面崩溃' }).check();
  await page.getByRole('heading', { name: '客户端异常' }).click();
  await page.getByRole('columnheader', { name: /次数 \/ 近30天登录人数/ }).click();
  await expect
    .poll(() => {
      const query = new URLSearchParams(filteredQueries.at(-1));
      return [query.get('kinds'), query.get('sort')];
    })
    .toEqual(['js_error,render_error', 'count_desc']);
  await page.getByRole('button', { name: '加载更多' }).click();
  await page.getByRole('button', { name: render.title }).click();
  const beforeSave = filteredQueries.length;
  const drawer = page.getByRole('dialog').last();
  await drawer.getByTitle('待处理', { exact: true }).click();
  await page.locator('.ant-select-item-option[title="已处理"]').click();
  await drawer.getByRole('textbox', { name: '处理备注' }).fill('已核实');
  const beforeDetailReads = detailReads;
  await drawer.getByRole('button', { name: '保存' }).click();
  await expect(drawer.getByRole('button', { name: '保存' })).toBeDisabled();
  await drawer.getByRole('button', { name: 'Close' }).click();
  await expect(drawer).not.toBeVisible();
  await expect(page.getByRole('button', { name: render.title })).toBeVisible();
  expect(render.note).toBe('已核实');
  expect(render.status).toBe('resolved');
  expect(detailReads).toBe(beforeDetailReads);
  expect(filteredQueries).toHaveLength(beforeSave);
});
