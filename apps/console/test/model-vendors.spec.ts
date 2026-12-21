import { test, expect, type Page } from '@playwright/test';

const row = (p: Page, s: string) => p.locator('.records tbody tr').filter({ hasText: s }).first();
const box = (p: Page) => p.locator('dialog[open]').last();
const press = (p: Page, name: string) => box(p).getByRole('button', { name, exact: true });
const input = (p: Page, k: string) =>
  box(p)
    .locator('[data-field="body.' + k + '"] input')
    .first();
const account = '浏览器受控聊天上游';
const model = 'Browser Fixture Chat';
test.beforeEach(async ({ page }) => {
  if (process.env.WB_CONSOLE_QA !== 'isolated') throw Error('需要独立测试环境');
  await page.route('**/*', (r) =>
    new URL(r.request().url()).origin === 'http://127.0.0.1:5196' ? r.continue() : r.abort(),
  );
  await page.goto('/#modelPage');
  await page.locator('[name=username]').fill('browser_admin');
  await page.locator('[name=password]').fill('correct horse battery');
  await page.locator('.login-submit').click();
  await expect(row(page, model)).toBeVisible();
});
test('模型搜索输入即查，中文组词期间不查，清空和回车都不重复请求', async ({ page }) => {
  const terms: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname.endsWith('/models/page')) terms.push(u.searchParams.get('q') || '');
  });
  const search = page.getByRole('searchbox', { name: '搜索', exact: true });
  await search.fill('br');
  await search.fill('Browser Fixture');
  await expect.poll(() => terms).toEqual(['Browser Fixture']);
  await expect(search).toBeFocused();
  await search.press('Enter');
  await search.clear();
  await expect.poll(() => terms).toEqual(['Browser Fixture', '']);
  await search.dispatchEvent('compositionstart');
  await search.evaluate((e: HTMLInputElement) => {
    e.value = 'zhong';
    e.dispatchEvent(new InputEvent('input', { isComposing: true, bubbles: true }));
  });
  await page.waitForTimeout(340);
  expect(terms).toHaveLength(2);
  await search.evaluate((e: HTMLInputElement) => {
    e.value = '中转站';
    e.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  });
  await expect.poll(() => terms).toEqual(['Browser Fixture', '', '中转站']);
  await search.clear();
  await expect(row(page, model)).toBeVisible();
  await expect.poll(() => terms).toHaveLength(4);
});
test('模型目录不请求第三方图片，旧名称、厂商别名及未知厂商在窄屏下可区分', async ({ page }) => {
  const bad: string[] = [];
  page.on('request', (r) => {
    if (
      r.resourceType() === 'image' &&
      !r.url().startsWith('http://127.0.0.1:5196/') &&
      !r.url().startsWith('data:')
    )
      bad.push(r.url());
  });
  await page.route('**/admin/model/models/page?*', async (r) => {
    const response = await r.fetch(),
      json = await response.json();
    json.items = [
      ['Google', 'google/gemini-3.8-flash', 'Gemini 3.8 Flash'],
      ['Xiaomi', 'xiaomi/abliterated-model', 'Abliterated Model'],
      ['手工厂商', 'manual/other', '未识别的型号'],
    ].map(([vendorName, modelKey, displayName]) => ({
      ...json.items[0],
      vendorName,
      modelKey,
      displayName,
    }));
    json.total = json.items.length;
    return r.fulfill({ response, json });
  });
  await page.reload();
  for (const width of [320, 390, 706, 932, 1380]) {
    await page.setViewportSize({ width, height: 856 });
    for (const [s, v] of [
      ['Gemini 3.8', 'google'],
      ['Abliterated Model', 'abliteration'],
    ] as const) {
      const target = row(page, s),
        logo = target.locator('[data-vendor="' + v + '"] img');
      await expect(logo).toBeVisible();
      await expect
        .poll(() => logo.evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBeGreaterThan(0);
      await expect(target.getByRole('button', { name: '下架', exact: true })).toBeVisible();
    }
    await expect(row(page, '未识别的型号').locator('.vendor-mark')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  }
  expect(bad).toEqual([]);
});
test('新增时自动给出厂商、名称和模型键，选过的厂商及手填名保留，过期报价不出现', async ({
  page,
}) => {
  const lookups: string[] = [];
  await page.route('**/admin/model/models-dev/lookup', async (r) => {
    const { name, vendor } = r.request().postDataJSON().items[0];
    lookups.push(name);
    if (name.includes('slow')) await new Promise((resolve) => setTimeout(resolve, 850));
    const prices = { input: 2, output: 8, cacheRead: 0.5, cacheWrite: null };
    await r.fulfill({
      json: {
        fetchedAt: '2026-12-20T12:00:00Z',
        usdCnyRate: 1,
        items: [
          {
            name,
            match: {
              modelId: name.replace(/-max$/, ''),
              name,
              providerName: vendor,
              providerId: vendor.toLowerCase(),
              exact: false,
              alternatives: 0,
              priceCny: prices,
              priceUsd: prices,
              contextTokens: 32000,
              maxOutputTokens: null,
              supportsImage: null,
            },
          },
        ],
      },
    });
  });
  await page.getByRole('button', { name: '添加模型' }).click();
  const id = input(page, 'upstreamModelId'),
    vendor = input(page, 'vendorName');
  await id.fill('gemini-slow-max');
  await expect(vendor).toHaveValue('Google');
  await expect(input(page, 'displayName')).toHaveValue('gemini-slow-max');
  await expect(input(page, 'modelKey')).toHaveValue('google/gemini-slow-max');
  await expect.poll(() => lookups.length).toBe(1);
  await id.fill('gemini-3.8-flash-max');
  await expect(box(page).locator('.quote-result')).toContainText('gemini-3.8-flash');
  await expect(box(page).locator('.quote-result')).not.toContainText('slow');
  await expect(id).toHaveValue('gemini-3.8-flash-max');
  await input(page, 'displayName').fill('日常模型');
  await press(page, '选择厂商').click();
  await box(page).getByRole('option', { name: 'Anthropic', exact: true }).click();
  await id.fill('claude-sonnet-5-low');
  await expect(vendor).toHaveValue('Anthropic');
  await expect(input(page, 'displayName')).toHaveValue('日常模型');
  await expect(input(page, 'modelKey')).toHaveValue('anthropic/claude-sonnet-5-low');
  await expect(box(page).locator('.quote-result')).toContainText('Anthropic');
});
test('可选用已有型号，保留手改标识，不复制价格和账号', async ({ page }) => {
  const writes: string[] = [];
  page.on('request', (r) => {
    if (['PATCH', 'PUT', 'DELETE'].includes(r.method())) writes.push(r.url());
  });
  await page.route('**/admin/model/models-dev/lookup', (r) => r.abort());
  await page.getByRole('button', { name: '添加模型' }).click();
  await press(page, '从已有型号选择').click();
  await box(page).getByRole('searchbox', { name: '查找已有型号' }).fill('Local Fixture');
  await box(page)
    .getByRole('button', { name: /Browser Fixture Chat/ })
    .first()
    .click();
  await expect(input(page, 'upstreamModelId')).toHaveValue('browser-chat');
  await expect(input(page, 'vendorName')).toHaveValue('Local Fixture');
  await expect(input(page, 'displayName')).toHaveValue(model);
  await expect(input(page, 'upstreamId')).toHaveValue('');
  await input(page, 'modelKey').fill('custom/my-second-model');
  await input(page, 'upstreamModelId').fill('gemini-3.8-flash-max');
  await expect(input(page, 'modelKey')).toHaveValue('custom/my-second-model');
  await expect(input(page, 'vendorName')).toHaveValue('Google');
  expect(writes).toEqual([]);
});
test('同名时按选中行回填和询价，切换同名厂商时保留手填项', async ({ page }) => {
  const providers: string[] = [];
  await page.route('**/admin/model/catalog', async (r) => {
    const response = await r.fetch();
    const json = await response.json();
    const items = [
      ['google/gemini-same', 'Google', 'Google Standard'],
      ['partner/relay', 'Partner', 'Partner Chat'],
      ['legacy/other', '独立厂商', '联营同名'],
    ].map(([modelKey, vendorName, displayName]) => ({
      ...json.items[0],
      modelKey,
      vendorName,
      displayName,
      upstreamModelId: 'gemini-same',
    }));
    await r.fulfill({ response, json: { ...json, items } });
  });
  await page.route('**/admin/model/models-dev/lookup', async (r) => {
    const { name, vendor } = r.request().postDataJSON().items[0];
    providers.push(vendor);
    await r.fulfill({
      json: { fetchedAt: '2026-12-20T12:00:00Z', usdCnyRate: 1, items: [{ name, match: null }] },
    });
  });
  await page.getByRole('button', { name: '添加模型' }).click();
  const choose = async (label: string) => {
    await press(page, '从已有型号选择').click();
    await box(page).locator('.quote-models button').filter({ hasText: label }).click();
  };
  await choose('Partner Chat');
  await expect(input(page, 'vendorName')).toHaveValue('Partner');
  await expect(input(page, 'displayName')).toHaveValue('Partner Chat');
  await expect(input(page, 'upstreamId')).toHaveValue('');
  await expect(input(page, 'modelKey')).toHaveValue('');
  await expect(box(page)).toContainText('已有「Partner Chat」');
  await expect.poll(() => providers).toEqual(['Partner']);
  await choose('Google Standard');
  await expect(input(page, 'displayName')).toHaveValue('Google Standard');
  await expect.poll(() => providers).toEqual(['Partner', 'Google']);
  await choose('联营同名');
  await expect(input(page, 'vendorName')).toHaveValue('');
  await expect(box(page)).toContainText('已有「联营同名」');
  await expect(press(page, '查询参考价')).toBeDisabled();
  await input(page, 'modelKey').fill('my/second');
  await input(page, 'displayName').fill('My own name');
  await choose('Partner Chat');
  await expect(input(page, 'modelKey')).toHaveValue('my/second');
  await expect(input(page, 'displayName')).toHaveValue('My own name');
  await expect.poll(() => providers).toEqual(['Partner', 'Google', 'Partner']);
});
test('智谱自动补全和中文搜索能选到可保存的英文厂商', async ({ page }) => {
  await page.route('**/admin/model/models-dev/lookup', (r) => r.abort());
  await page.getByRole('button', { name: '添加模型' }).click();
  await input(page, 'upstreamModelId').fill('glm-5.1');
  await expect(input(page, 'vendorName')).toHaveValue('Zhipu AI');
  await input(page, 'vendorName').fill('智谱');
  await box(page).getByRole('option', { name: 'Zhipu AI', exact: true }).click();
  await expect(input(page, 'vendorName')).toHaveValue('Zhipu AI');
});
for (const mode of ['同名', '手填', '唯一', '失败'] as const)
  test('新建时目录尚未返回不按猜测询价，返回后处理' + mode, async ({ page }) => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lookups: { name: string; vendor: string }[] = [];
    await page.route('**/admin/model/catalog', async (r) => {
      const response = await r.fetch();
      const json = await response.json();
      const items = [
        ['indie/other', 'Indie', 'Indie Variant'],
        ['google/variant-primary', 'Google', 'Google Primary'],
      ]
        .slice(0, mode === '唯一' ? 1 : 2)
        .map(([modelKey, vendorName, displayName]) => ({
          ...json.items[0],
          modelKey,
          vendorName,
          displayName,
          upstreamModelId: 'gemini-same',
        }));
      await wait;
      if (mode === '失败') return r.abort();
      await r.fulfill({ response, json: { ...json, items } });
    });
    await page.route('**/admin/model/models-dev/lookup', async (r) => {
      const item = r.request().postDataJSON().items[0];
      lookups.push(item);
      await r.fulfill({
        json: {
          fetchedAt: '2026-12-20T12:00:00Z',
          usdCnyRate: 1,
          items: [{ name: item.name, match: null }],
        },
      });
    });
    await page.getByRole('button', { name: '添加模型' }).click();
    const name = input(page, 'upstreamModelId'),
      vendor = input(page, 'vendorName');
    try {
      await name.fill('gpt-old');
      await name.fill('gemini-same');
      if (mode === '手填') {
        await vendor.fill('Manual');
        await input(page, 'displayName').fill('My name');
        await input(page, 'modelKey').fill('custom/model');
      }
      await expect(press(page, '查询参考价')).toBeDisabled();
      await page.waitForTimeout(550);
      expect(lookups).toEqual([]);
    } finally {
      release();
    }
    if (mode === '失败') await expect(box(page)).toContainText('目录读取失败');
    else await expect(press(page, '从已有型号选择')).toBeVisible();
    if (mode === '同名' || mode === '失败') {
      await expect(vendor).toHaveValue('');
      await expect(input(page, 'modelKey')).toHaveValue('');
      await expect(press(page, '查询参考价')).toBeDisabled();
      await expect(box(page).locator('.quote-result')).toHaveCount(0);
      await page.waitForTimeout(550);
      expect(lookups).toEqual([]);
      if (mode === '同名') return;
      await vendor.fill('Indie');
    } else {
      await expect(input(page, 'displayName')).toHaveValue(
        mode === '手填' ? 'My name' : 'Indie Variant',
      );
      await expect(input(page, 'modelKey')).toHaveValue(mode === '手填' ? 'custom/model' : '');
    }
    await expect
      .poll(() => lookups)
      .toEqual([{ name: 'gemini-same', vendor: mode === '手填' ? 'Manual' : 'Indie' }]);
  });

test('上游账号在手机、平板和桌面都能看到同一行操作', async ({ page }) => {
  await page.goto('/#listUpstreams');
  const line = row(page, account);
  await expect(line).toBeVisible();
  for (const width of [320, 390, 705, 706, 769, 913, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    await expect(line.getByRole('button', { name: '停用', exact: true })).toBeVisible();
    const dimensions = await line.evaluate((el) => {
      const grid = el.closest('.grid-wrap')!;
      const controls = el.querySelector('.grid-actions')!.getBoundingClientRect();
      return {
        scroll: grid.scrollWidth - grid.clientWidth,
        overflow: document.documentElement.scrollWidth - innerWidth,
        intersect: [...el.querySelectorAll('td:not(.grid-actions)')].some((cell) => {
          const r = cell.getBoundingClientRect();
          return (
            r.right > controls.left + 1 &&
            r.bottom > controls.top + 1 &&
            r.top + 1 < controls.bottom
          );
        }),
      };
    });
    expect(dimensions, String(width)).toEqual({ scroll: 0, overflow: 0, intersect: false });
  }
});
test('直接停用和启用账号只改 enabled，取消不写，确认后保持在原列表', async ({ page }) => {
  const writes: unknown[] = [];
  page.on('request', (r) => {
    if (['PATCH', 'PUT', 'DELETE'].includes(r.method())) writes.push(r.postDataJSON());
  });
  await page.goto('/#listUpstreams');
  const target = row(page, account),
    toggle = (v: string) => target.getByRole('button', { name: v, exact: true });
  await expect(toggle('停用')).toBeVisible();
  await toggle('停用').click();
  await expect(box(page)).toContainText(account);
  await press(page, '取消').click();
  expect(writes).toEqual([]);
  await toggle('停用').click();
  await press(page, '确认停用').evaluate((e: HTMLButtonElement) => {
    e.click();
    e.click();
  });
  await expect(toggle('启用')).toBeEnabled();
  expect(writes).toEqual([{ enabled: false }]);
  await page.reload();
  await page.setViewportSize({ width: 375, height: 812 });
  await toggle('启用').click();
  await press(page, '确认启用').click();
  await expect(toggle('停用')).toBeEnabled();
  expect(writes).toEqual([{ enabled: false }, { enabled: true }]);
});
test('上游账号已变更、回执断连或换错账号时不盲重试，不误报成功', async ({ page }) => {
  await page.goto('/#listUpstreams');
  const trigger = row(page, account).getByRole('button', { name: '停用', exact: true });
  await expect(trigger).toBeVisible();
  let writes = 0;
  const stale = '**/admin/model/upstreams';
  await page.route(stale, async (r) => {
    const response = await r.fetch(),
      json = await response.json();
    for (const item of json.items) if (item.name === account) item.name = '变更后的名称';
    return r.fulfill({ response, json });
  });
  await page.route('**/admin/model/upstreams/*', (r) => {
    if (r.request().method() !== 'PATCH') return r.continue();
    writes++;
    return writes === 1
      ? r.abort()
      : r.fulfill({ json: { upstreamId: 'changed', enabled: false, name: '错误目标' } });
  });
  await trigger.click();
  await press(page, '确认停用').click();
  await expect(box(page)).toContainText('本次未提交');
  expect(writes).toBe(0);
  await page.unroute(stale);
  for (let i = 1; i <= 2; i++) {
    await press(page, '刷新账号列表').click();
    await expect(trigger).toBeEnabled();
    await trigger.click();
    await press(page, '确认停用').click();
    await expect(box(page)).toContainText('结果待核对');
    expect(writes).toBe(i);
    await expect(press(page, '确认停用')).toHaveCount(0);
  }
});
