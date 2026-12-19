import { expect, test, type Page } from '@playwright/test';

const users = '/api/v1/admin/billing/users';
const counts = '/api/v1/admin/users/overview';
const models = '/api/v1/admin/model/models/page';
const alerts = '/api/v1/admin/alerts';
const table = (page: Page) => page.locator('table.records');
const head = (page: Page, name: string) =>
  table(page).locator('thead').getByRole('button', { name, exact: true });
const idle = (page: Page) => expect(page.locator('#records')).toHaveAttribute('aria-busy', 'false');
const mobile = (page: Page, name: string) =>
  page.getByRole('navigation', { name: '列表排序' }).getByRole('button', { name, exact: true });

function watchQuery(page: Page, path: string) {
  return page
    .waitForRequest((r) => r.method() === 'GET' && new URL(r.url()).pathname === path)
    .then((r) => new URL(r.url()).searchParams);
}
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((done) => {
    release = done;
  });
  return { wait, release };
}

test.beforeEach(async ({ page }) => {
  if (process.env.WB_CONSOLE_QA !== 'isolated') throw Error('仅可连接专用回环测试实例。');
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === 'http://127.0.0.1:5196'
      ? route.continue()
      : route.abort(),
  );
  await page.goto('/#userPage');
  await page.locator('[name=username]').fill('browser_admin');
  await page.locator('[name=password]').fill('correct horse battery');
  await page.locator('.login-submit').click();
  await expect(table(page).locator('tbody tr').first()).toBeVisible();
  await expect(page.locator('.user-segments small')).toHaveCount(3);
});

test('用户列表直接按活跃和注册时间交替排序，等待时保留人数、表头和旧行', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (r) => requests.push(new URL(r.url()).pathname));
  const oldCount = await page.locator('.user-segments small').first().innerText();
  await expect(page.getByRole('button', { name: '筛选', exact: true })).toHaveCount(0);
  const held = gate();
  await page.route(
    '**/admin/billing/users?**',
    async (r) => {
      await held.wait;
      await r.continue();
    },
    { times: 1 },
  );
  await page.evaluate(() => {
    for (const e of document.querySelectorAll('.user-segments small,thead,tbody tr:first-child'))
      e.setAttribute('data-existing', 'true');
  });
  try {
    for (const [name, sort, dir] of [
      ['活跃', 'active_asc', 'ascending'],
      ['活跃', 'active_desc', 'descending'],
      ['注册时间', 'oldest', 'ascending'],
      ['注册时间', 'newest', 'descending'],
      ['活跃', 'active_asc', 'ascending'],
      ['积分余额', 'balance_asc', 'ascending'],
      ['积分余额', 'balance_desc', 'descending'],
      ['近30天消耗', 'spent_asc', 'ascending'],
      ['近30天消耗', 'spent_desc', 'descending'],
    ] as const) {
      const query = watchQuery(page, users);
      await head(page, name).click();
      const q = await query;
      expect(q.get('sort')).toBe(sort);
      expect(q.get('page')).toBe('1');
      if (requests.filter((x) => x === users).length === 1) {
        await expect(page.locator('#records')).toHaveAttribute('aria-busy', 'true');
        await expect(page.locator('tbody tr[data-existing]')).toHaveCount(1);
        await expect(page.locator('tbody')).toHaveAttribute('inert', '');
        await expect(page.locator('#records .empty')).toHaveCount(0);
        held.release();
      }
      await idle(page);
      await expect(page.locator('thead[data-existing]')).toHaveCount(1);
      await expect(page.locator('.user-segments small[data-existing]').first()).toHaveText(
        oldCount,
      );
      await expect(head(page, name).locator('..')).toHaveAttribute('aria-sort', dir);
    }
  } finally {
    held.release();
  }
  expect(requests.filter((p) => p === counts)).toHaveLength(0);
  expect(requests.filter((p) => p === users)).toHaveLength(9);
});
test('平板和窄窗口可直接操作两个时间表头，无需拖动表格或避开操作栏', async ({ page }) => {
  for (const width of [706, 768, 861, 1024, 1080, 1280]) {
    await page.setViewportSize({ width, height: 850 });
    for (const name of ['活跃', '注册时间']) {
      const button = head(page, name);
      await expect(button).toBeInViewport({ ratio: 1 });
      expect(
        await button.evaluate((el) => {
          const box = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
          );
        }),
      ).toBe(true);
    }
    expect(
      await page.locator('.grid-wrap').evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
  }
  await page.setViewportSize({ width: 768, height: 850 });
  const req = watchQuery(page, users);
  await head(page, '注册时间').click();
  expect((await req).get('sort')).toBe('oldest');
  await idle(page);
  await expect(head(page, '注册时间').locator('..')).toHaveAttribute('aria-sort', 'ascending');
});
test('手机直接点击排序，维持搜索和分组，网络失败恢复旧排序并能重试', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const search = page.getByRole('searchbox', { name: '搜索' });
  await search.fill('browser_');
  const requested = watchQuery(page, users);
  await search.press('Enter');
  expect((await requested).get('q')).toBe('browser_');
  await idle(page);
  await expect(search).toHaveValue('browser_');
  await expect(page.locator('.tokens')).toContainText('搜索 · browser_');
  const switchGroup = watchQuery(page, users);
  await page.locator('.user-segments button').first().click();
  const grouped = await switchGroup;
  expect(grouped.get('group')).toBe('all');
  expect(grouped.get('q')).toBe('browser_');
  await idle(page);
  await expect(search).toHaveValue('browser_');
  await expect(page.locator('.tokens')).toContainText('搜索 · browser_');
  for (const [name, sort] of [
    ['活跃', 'active_asc'],
    ['活跃', 'active_desc'],
    ['注册时间', 'oldest'],
    ['注册时间', 'newest'],
  ] as const) {
    const query = watchQuery(page, users);
    await mobile(page, name).click();
    const q = await query;
    expect(q.get('sort')).toBe(sort);
    expect(q.get('q')).toBe('browser_');
    expect(q.get('group')).toBe('all');
    await idle(page);
    await expect(mobile(page, name)).toHaveClass(/current/);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const previous = await table(page).locator('tbody').innerText();
  await page.route('**/admin/billing/users?**', (r) => r.fulfill({ status: 503, json: {} }), {
    times: 1,
  });
  await mobile(page, '活跃').click();
  await expect(page.getByRole('status')).toContainText('仍显示上次结果');
  await expect(mobile(page, '注册时间')).toHaveClass(/current/);
  expect(await table(page).locator('tbody').innerText()).toBe(previous);
  const retry = watchQuery(page, users);
  await page.getByRole('button', { name: '重试', exact: true }).click();
  expect((await retry).get('sort')).toBe('active_asc');
  await idle(page);
  await expect(mobile(page, '活跃')).toHaveClass(/current/);
});
test('排序快速连点以末次为准，翻页沿用方向，改变方向回到第一页', async ({ page }) => {
  const held = gate();
  const grid = page.locator('.grid-wrap');
  await grid.evaluate((el) => {
    el.scrollTop = 300;
  });
  const offset = await grid.evaluate((el) => el.scrollTop);
  expect(offset).toBeGreaterThan(0);
  try {
    await page.route('**/admin/billing/users?**', async (r) => {
      if (new URL(r.request().url()).searchParams.get('sort') === 'active_asc') {
        await held.wait;
        return r.continue().catch(() => {});
      }
      const resp = await r.fetch();
      await r.fulfill({ json: { ...(await resp.json()), total: 701 } });
    });
    const early = watchQuery(page, users);
    await head(page, '活跃').click();
    expect((await early).get('sort')).toBe('active_asc');
    expect(await grid.evaluate((el) => el.scrollTop)).toBe(offset);
    const latest = watchQuery(page, users);
    await head(page, '活跃').click();
    expect((await latest).get('sort')).toBe('active_desc');
    await idle(page);
    expect(await grid.evaluate((el) => el.scrollTop)).toBe(0);
    held.release();
    const next = watchQuery(page, users);
    await page.getByRole('button', { name: '下一页' }).click();
    const second = await next;
    expect(second.get('sort')).toBe('active_desc');
    expect(second.get('page')).toBe('2');
    await idle(page);
    await expect(head(page, '活跃').locator('..')).toHaveAttribute('aria-sort', 'descending');
    const first = watchQuery(page, users);
    await head(page, '注册时间').click();
    const reset = await first;
    expect(reset.get('sort')).toBe('oldest');
    expect(reset.get('page')).toBe('1');
    await idle(page);
  } finally {
    held.release();
  }
});
test('从即将到期进入时，概览人数不充当全部人数，超长搜索保留表格且不请求', async ({ page }) => {
  await page.route('**/admin/users/overview?**', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...(await response.json()), totalUsers: 700 } });
  });
  await page.route('**/admin/billing/users?**', async (route) => {
    const response = await route.fetch();
    if (new URL(route.request().url()).searchParams.get('group') === 'all')
      return route.fulfill({ json: { ...(await response.json()), total: 701 } });
    return route.fulfill({ response });
  });
  await page.goto('/#desk');
  await expect(page.locator('.metrics')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('.metrics').getByRole('button', { name: /注册用户/ })).toContainText(
    '700',
  );
  const membership = watchQuery(page, users);
  await page
    .locator('.metrics')
    .getByRole('button', { name: /七天内到期/ })
    .click();
  expect((await membership).get('group')).toBe('expiring');
  await idle(page);
  const tab = page.locator('.user-segments button').first();
  await expect(tab).toHaveText('全部');
  await tab.click();
  await idle(page);
  await expect(tab.locator('small')).toHaveText('701');
  const first = table(page).locator('tbody tr').first();
  const name = await first.innerText();
  const search = page.getByRole('searchbox', { name: '搜索' });
  const attempts: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname === users || u.pathname === counts) attempts.push(u.pathname);
  });
  await search.fill('字'.repeat(201));
  await search.press('Enter');
  await expect(page.getByRole('alert')).toContainText('搜索词最多 200 个字符');
  await expect(search).toHaveAttribute('aria-invalid', 'true');
  await expect(head(page, '活跃')).toBeVisible();
  await expect(tab.locator('small')).toHaveText('701');
  expect(await first.innerText()).toBe(name);
  expect(attempts).toHaveLength(0);
  const valid = watchQuery(page, users);
  await search.fill('browser_other');
  await search.press('Enter');
  expect((await valid).get('q')).toBe('browser_other');
  await idle(page);
  await expect(page.locator('#search-limit')).toHaveCount(0);
  expect(attempts).toEqual([users]);
});
test('本地排序后分别导出本页和全部匹配项，排除已删除的上游账号', async ({ page }) => {
  const stamp = '2026-10-05T12:00:00.000Z';
  const items = Array.from({ length: 33 }, (_, i) => ({
    upstreamId: crypto.randomUUID(),
    name: '合成上游' + String(i + 1).padStart(2, '0'),
    kind: 'openai_compatible',
    baseUrl: 'https://example.invalid',
    maskedKey: '***',
    status: 'active',
    enabled: true,
    createdAt: stamp,
    statusChangedAt: stamp,
    todayCalls: 32 - i,
    todayCostMicros: i + 1,
    deletedAt: i === 32 ? stamp : null,
  }));
  await page.route('**/admin/model/upstreams', (r) => r.fulfill({ json: { items } }));
  await page.goto('/#listUpstreams');
  const grid = table(page);
  await expect(grid.locator('tbody tr')).toHaveCount(25);
  await expect(page.locator('.pager')).toContainText('32 条记录');
  await grid.locator('thead [data-column="todayCalls"] button').click();
  await expect(grid.locator('tbody tr').first()).toContainText('合成上游32');
  async function csv(label: string) {
    const file = page.waitForEvent('download');
    await page.getByRole('button', { name: label, exact: true }).click();
    const data = await (await file).createReadStream();
    const pieces: Buffer[] = [];
    for await (const chunk of data) pieces.push(Buffer.from(chunk));
    return Buffer.concat(pieces).toString('utf8').trim().split(/\r?\n/).slice(1);
  }
  const first = await csv('导出当前筛选页');
  expect(first).toHaveLength(25);
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(grid.locator('tbody tr')).toHaveCount(7);
  const next = await csv('导出当前筛选页');
  expect(next).toHaveLength(7);
  expect(next[0]).toContain('合成上游07');
  expect(next[6]).toContain('合成上游01');
  const all = await csv('导出全部 32 条');
  expect(all).toEqual([...first, ...next]);
  expect(all.join('')).not.toContain('合成上游33');
  await page.getByRole('searchbox', { name: '筛选显示的记录' }).fill('合成上游33');
  await expect(grid).toHaveCount(0);
  await expect(page.getByRole('button', { name: '导出当前筛选页' })).toBeDisabled();
});
test('模型名称、单条积分、倍率及客户端异常次数都能按全部匹配项切换排序', async ({ page }) => {
  for (const [id, path, headers] of [
    [
      'modelPage',
      models,
      [
        ['模型名称', 'name'],
        ['每条约需（积分）', 'reply'],
        ['展示倍率', 'multiplier'],
      ],
    ],
    ['issues', '/api/v1/admin/client-logs', [['发生次数', 'count']]],
  ] as const) {
    await page.goto('/#' + id);
    await expect(head(page, headers[0][0])).toBeVisible();
    for (const [name, key] of headers) {
      for (const dir of ['asc', 'desc']) {
        const req = watchQuery(page, path);
        await head(page, name).click();
        expect((await req).get('sort')).toBe(key + '_' + dir);
        await idle(page);
        await expect(head(page, name).locator('..')).toHaveAttribute(
          'aria-sort',
          dir === 'asc' ? 'ascending' : 'descending',
        );
      }
    }
  }
});
test('运行提醒的全部状态与全部级别可独立操作，工作台查看全部不带隐藏筛选', async ({ page }) => {
  await page.goto('/#listAdminAlerts');
  const select = page.locator('#records select[aria-label="状态"]');
  await expect(select.locator('option')).toHaveText(['待处理', '全部状态']);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(select).toBeVisible();
  const all = watchQuery(page, alerts);
  await select.selectOption('all');
  const q = await all;
  expect(q.get('status')).toBe('all');
  expect(q.get('view')).toBe('actionable');
  await idle(page);
  const every = watchQuery(page, alerts);
  await page.getByRole('button', { name: '全部级别' }).click();
  expect((await every).has('view')).toBe(false);
  await idle(page);
  await page.goto('/#desk');
  await expect(page.locator('.metrics')).toHaveAttribute('aria-busy', 'false');
  const jump = watchQuery(page, alerts);
  await page.locator('.pulse').getByRole('button', { name: '查看全部' }).click();
  const direct = await jump;
  expect(direct.get('status')).toBe('all');
  expect(direct.has('view')).toBe(false);
  await expect(select).toHaveValue('all');
});
