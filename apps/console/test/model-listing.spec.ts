import { test, expect, type Page } from '@playwright/test';

const key = 'browser/chat-fixture';
const list = '/api/v1/admin/model/models/page';
const detail = '/api/v1/admin/model/models/' + encodeURIComponent(key);
const row = (page: Page) => page.locator('table.records tbody tr').filter({ hasText: key });
const panel = (page: Page) => page.locator('dialog[open]').last();
const command = (page: Page, name: string) =>
  panel(page).getByRole('button', { name, exact: true });
const action = (page: Page, name: string) => row(page).getByRole('button', { name, exact: true });
const tab = (page: Page, name: string) =>
  page.locator('#records .tabs').getByRole('button', { name, exact: true });
const settled = (page: Page) =>
  expect(page.locator('#records')).toHaveAttribute('aria-busy', 'false');

test.beforeEach(async ({ page }) => {
  if (process.env.WB_CONSOLE_QA !== 'isolated') throw Error('仅可连接专用回环测试实例。');
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === 'http://127.0.0.1:5196'
      ? route.continue()
      : route.abort(),
  );
  await page.goto('/#modelPage');
  await page.locator('[name=username]').fill('browser_admin');
  await page.locator('[name=password]').fill('correct horse battery');
  await page.locator('.login-submit').click();
  await expect(action(page, '下架')).toBeVisible();
});

test('模型上下架保留原价格、路线和筛选，取消不写，双击只提交一次', async ({ page }) => {
  const writes: string[] = [];
  page.on('request', (r) => {
    if (['PUT', 'PATCH', 'DELETE'].includes(r.method())) writes.push(new URL(r.url()).pathname);
  });
  await tab(page, '已上架').click();
  await settled(page);
  const get = page.waitForResponse((r) => new URL(r.url()).pathname === detail);
  await action(page, '下架').click();
  const before = await (await get).json();
  await expect(command(page, '确认下架')).toBeEnabled();
  await expect(panel(page)).toContainText(key);
  await expect(panel(page)).toContainText(/\d+ 位用户、\d+ 个角色/);
  await command(page, '取消').click();
  expect(writes).toEqual([]);
  await row(page).locator('.record-link').click();
  await command(page, '下架模型').click();
  await command(page, '取消').click();
  await expect(command(page, '下架模型')).toBeVisible();
  await command(page, '下架模型').click();
  await expect(command(page, '确认下架')).toBeEnabled();
  const put = page.waitForRequest((r) => r.method() === 'PUT');
  await command(page, '确认下架').evaluate((b: HTMLButtonElement) => {
    b.click();
    b.click();
  });
  const request = await put;
  const data = request.postDataJSON();
  expect(data).toMatchObject({
    modelKey: key,
    enabled: false,
    rates: null,
    expectedRevision: before.catalogRevision,
  });
  for (const field of [
    'routes',
    'costRates',
    'serviceRates',
    'discount',
    'displayMultiplierManual',
    'billingBounds',
  ])
    expect(data).not.toHaveProperty(field);
  await expect(panel(page)).toHaveCount(0);
  await settled(page);
  await expect(row(page)).toHaveCount(0);
  await expect(tab(page, '已上架')).toHaveAttribute('aria-selected', 'true');
  await page.setViewportSize({ width: 320, height: 690 });
  await tab(page, '已下架').click();
  await expect(action(page, '上架')).toBeVisible();
  await expect(row(page)).toContainText('已下架');
  await action(page, '上架').click();
  const up = page.waitForResponse(
    (r) => r.request().method() === 'PUT' && new URL(r.url()).pathname === detail,
  );
  await command(page, '确认上架').click();
  const after = await (await up).json();
  expect(after.enabled).toBe(true);
  for (const k of [
    'scenarios',
    'capabilities',
    'rates',
    'costRates',
    'serviceRates',
    'routes',
    'billingBounds',
    'discount',
    'displayMultiplierManual',
  ])
    expect(after[k], k).toEqual(before[k]);
  await expect(panel(page)).toHaveCount(0);
  await settled(page);
  await expect(row(page)).toHaveCount(0);
  await tab(page, '全部模型').click();
  await expect(action(page, '下架')).toBeVisible();
  expect(writes).toEqual([detail, detail]);
});

test('下架操作前核对线路采购价，详情和修改预览均用元，清空后沿用价目表', async ({ page }) => {
  const writes: string[] = [];
  await page.route('**/admin/model/models/browser*', async (r) => {
    if (r.request().method() !== 'GET') {
      writes.push(r.request().method());
      return r.abort();
    }
    const response = await r.fetch();
    const json = await response.json();
    json.routes[0].costRates = { input_tokens_per_million: 1330000, search_call: 0 };
    return r.fulfill({ response, json });
  });
  await row(page).locator('.record-link').click();
  const dialog = panel(page);
  await dialog
    .locator('summary')
    .filter({ hasText: /^可用线路/ })
    .click();
  const costs = dialog.locator('.object-stack summary').filter({ hasText: /^采购价/ });
  await costs.click();
  const route = costs.locator('..');
  await expect(route).toContainText('¥ 1.33');
  await expect(route).toContainText('¥ 0.00');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  await action(page, '配置模型').click();
  await command(page, '线路与限制').click();
  const group = dialog.locator('[data-field="body.routes.0.costRates"]');
  const input = group.getByRole('spinbutton', { name: '百万输入', exact: true });
  await expect(input).toHaveValue('1.33');
  await input.fill('1.625');
  await input.blur();
  const search = group.getByRole('spinbutton', { name: '单次搜索', exact: true });
  await search.clear();
  await search.blur();
  await command(page, '下一步，核对').click();
  const changes = dialog.locator('.change-set .change-row:not(.change-head)');
  const inputChange = changes.filter({ hasText: '百万输入' });
  await expect(inputChange).toContainText('¥ 1.33');
  await expect(inputChange).toContainText('¥ 1.625');
  const searchChange = changes.filter({ hasText: '单次搜索' });
  await expect(searchChange).toContainText('¥ 0.00');
  await expect(searchChange).toContainText('沿用价目表');
  await expect(dialog.locator('.review')).not.toContainText('1,625,000');
  await command(page, '返回检查').click();
  await command(page, '线路与限制').click();
  await expect(input).toHaveValue('1.625');
  expect(writes).toEqual([]);
});
test('下架时其他管理员改价或改状态，确认前中止，不覆盖也不删除', async ({ page }) => {
  let reads = 0;
  const writes: string[] = [];
  page.on('request', (r) => {
    if (['PUT', 'DELETE', 'PATCH'].includes(r.method())) writes.push(r.url());
  });
  await page.route('**/admin/model/models/browser*', async (r) => {
    if (r.request().method() !== 'GET') return r.abort();
    const response = await r.fetch();
    const json = await response.json();
    if (++reads === 2) json.rates = { input: 1, output: 12, cache: 1 };
    if (reads === 3) json.enabled = false;
    return r.fulfill({ response, json });
  });
  await action(page, '下架').click();
  await command(page, '确认下架').click();
  await expect(panel(page)).toContainText('本次未提交');
  await expect(panel(page)).toContainText('价格、线路或场景刚刚发生变化');
  await command(page, '刷新目录').click();
  await settled(page);
  await action(page, '下架').click();
  await expect(panel(page)).toContainText('状态已变化');
  await expect(command(page, '确认下架')).toHaveCount(0);
  expect(writes).toEqual([]);
});

for (const mode of ['断网', '错误回执', '重读不符', '价格缺失', '并发冲突'] as const) {
  test('模型读回保护 · ' + mode + '不能提示已完成或再写一次', async ({ page }) => {
    let attempts = 0;
    let snapshot: Record<string, unknown> = {};
    const noPrice = mode === '价格缺失';
    if (noPrice) {
      await page.route('**/admin/model/models/page?**', async (r) => {
        const response = await r.fetch();
        const json = await response.json();
        for (const m of json.items)
          if (m.modelKey === key) {
            m.enabled = false;
            m.rates = null;
          }
        return r.fulfill({ response, json });
      });
      await page.reload();
      await expect(action(page, '上架')).toBeVisible();
    }
    await page.route('**/admin/model/models/browser*', async (r) => {
      if (r.request().method() !== 'PUT') {
        const response = await r.fetch();
        snapshot = await response.json();
        if (noPrice) {
          snapshot.enabled = false;
          snapshot.rates = null;
        }
        return r.fulfill({ response, json: snapshot });
      }
      attempts++;
      if (mode === '断网') return r.abort('connectionclosed');
      if (mode === '并发冲突')
        return r.fulfill({
          status: 409,
          json: { error: { code: 'conflict', message: '目录已更新', requestId: 'local-qa' } },
        });
      if (mode === '价格缺失')
        return r.fulfill({
          status: 422,
          json: {
            error: {
              code: 'model_unavailable',
              message: '价目表没有对应价格',
              requestId: 'local-qa',
            },
          },
        });
      return r.fulfill({
        json: { ...snapshot, catalogRevision: 'saved-revision', enabled: mode !== '重读不符' },
      });
    });
    const verb = noPrice ? '上架' : '下架';
    await action(page, verb).click();
    await command(page, '确认' + verb).click();
    await expect(panel(page).getByRole('alert')).toBeVisible();
    await expect(panel(page).getByRole('alert')).toContainText(
      noPrice ? '未能上架' : '操作结果待核对',
    );
    if (noPrice) await expect(panel(page)).toContainText('价目表没有对应价格');
    if (mode === '并发冲突') await expect(panel(page)).toContainText('当前显示「已上架」');
    await expect(command(page, '确认' + verb)).toHaveCount(0);
    await expect(command(page, '刷新目录')).toBeVisible();
    await command(page, '刷新目录').click();
    await settled(page);
    await expect(action(page, verb)).toBeVisible();
    expect(attempts).toBe(1);
  });
}

for (const mode of [
  '先成功后冲突',
  '回执缺版本',
  '重读为旧版本',
  '版本再次变化',
  '重读时同键重建',
  '目录仍是旧状态',
]) {
  test('模型读回保护 · ' + mode, async ({ page }) => {
    let attempts = 0,
      reads = 0;
    let last: Record<string, unknown> = {};
    await page.route('**/admin/model/models/browser*', async (r) => {
      if (r.request().method() === 'PUT') {
        attempts++;
        if (mode === '先成功后冲突')
          return r.fulfill({
            status: 409,
            json: { error: { code: 'conflict', message: '版本冲突', requestId: 'local-qa' } },
          });
        return r.fulfill({
          json: {
            ...last,
            enabled: false,
            catalogRevision: mode === '回执缺版本' ? undefined : 'rev-new',
          },
        });
      }
      if (!attempts) {
        const res = await r.fetch();
        last = await res.json();
        return r.fulfill({ response: res, json: last });
      }
      reads++;
      const after = {
        ...last,
        enabled: false,
        catalogRevision:
          mode === '重读为旧版本'
            ? last.catalogRevision
            : mode === '版本再次变化'
              ? 'rev-newer'
              : 'rev-new',
        displayName: mode === '重读时同键重建' ? 'Changed Model' : last.displayName,
      };
      return r.fulfill({ json: after });
    });
    await action(page, '下架').click();
    await command(page, '确认下架').click();
    if (mode === '目录仍是旧状态') {
      await expect(page.getByRole('alert')).toContainText('目录状态与刚核对的详情不一致');
      await expect(row(page)).toHaveCount(0);
    } else {
      const alert = panel(page).getByRole('alert');
      await expect(alert).toContainText('操作结果待核对');
      await expect(alert).not.toContainText('未能下架');
      if (mode === '先成功后冲突') await expect(alert).toContainText('当前显示「已下架」');
      await expect(command(page, '确认下架')).toHaveCount(0);
    }
    await expect(page.locator('.toast').filter({ hasText: '已下架' })).toHaveCount(0);
    expect(attempts).toBe(1);
    expect(reads).toBe(mode === '回执缺版本' ? 0 : 1);
  });
}
test('下架操作在窄屏和中等宽度不遮挡其他按钮，不横向溢出', async ({ page }) => {
  for (const width of [320, 390, 705, 706, 900, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 880 });
    await action(page, '下架').scrollIntoViewIfNeeded();
    const geometry = await row(page).evaluate((r) => {
      const a = r.querySelector('.identifier')!.getBoundingClientRect();
      const b = r.querySelector('.grid-actions')!.getBoundingClientRect();
      const grid = r.closest('.grid-wrap')!;
      return {
        over: a.bottom > b.top + 1 && a.right > b.left + 1,
        overflow: grid.scrollWidth - grid.clientWidth,
        hits: [...r.querySelectorAll('.grid-actions button')].map((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }),
      };
    });
    expect(geometry, '屏宽 ' + width).toEqual({
      over: false,
      overflow: 0,
      hits: [true, true, true],
    });
  }
});

test('模型上下架保留过滤条件，最后一页仅有一条时回到有效页', async ({ page }) => {
  let off = false;
  await page.route('**/admin/model/models/page?**', async (r) => {
    const url = new URL(r.request().url());
    const response = await r.fetch({ url: url.origin + list + '?page=1&pageSize=25' });
    const base = (await response.json()).items.find(
      (v: { modelKey: string }) => v.modelKey === key,
    );
    const pageNo = Number(url.searchParams.get('page'));
    const items =
      pageNo === 1
        ? Array.from({ length: 25 }, (_, i) => ({ ...base, modelKey: 'other/test-' + i }))
        : off
          ? []
          : [base];
    return r.fulfill({ response, json: { items, total: off ? 25 : 26 } });
  });
  await tab(page, '已上架').click();
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(row(page)).toBeVisible();
  let snapshot: Record<string, unknown> = {};
  await page.route('**/admin/model/models/browser*', async (r) => {
    if (r.request().method() === 'PUT') off = true;
    if (off)
      return r.fulfill({ json: { ...snapshot, enabled: false, catalogRevision: 'updated' } });
    const response = await r.fetch();
    snapshot = await response.json();
    return r.fulfill({ response, json: snapshot });
  });
  await action(page, '下架').click();
  await command(page, '确认下架').click();
  await expect(panel(page)).toHaveCount(0);
  await settled(page);
  await expect(tab(page, '已上架')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('table.records tbody tr')).toHaveCount(25);
  await expect(page.locator('.pager')).toContainText('25 条记录');
});
