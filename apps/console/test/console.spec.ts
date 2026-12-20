import { test, expect, type Page } from '@playwright/test';
import { pages } from '../src/sections';

test.beforeEach(async ({ page }) => {
  if (process.env.WB_CONSOLE_QA !== 'isolated')
    throw new Error('只可在本机专属的合成测试服务上运行。请先阅读 apps/console/README.md。');
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === 'http://127.0.0.1:5196'
      ? route.continue()
      : route.abort(),
  );
  await page.goto('/');
});
const dialog = (page: Page) => page.locator('dialog[open]').last();
const button = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true }).first();
const formButton = (page: Page, name: string) =>
  dialog(page).getByRole('button', { name, exact: true });
async function login(page: Page, name = 'browser_admin') {
  await page.locator('input[name=username]').fill(name);
  await page.locator('input[name=password]').fill('correct horse battery');
  await page.locator('.login-submit').click();
  if (name === 'browser_admin') await expect(page.locator('.desk')).toBeVisible();
}
const open = (page: Page, id: string) =>
  page.evaluate((key) => {
    window.location.hash = key;
  }, id);
test('普通账号被拒，退出管理员后刷新不能恢复会话', async ({ page }) => {
  const rejected = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/login'),
  );
  await login(page, 'browser_user');
  expect((await rejected).status()).toBe(403);
  await expect(page.locator('form [role="alert"]')).toBeVisible();
  await expect(page.locator('input[name=password]')).toHaveValue('');
  await expect(page.locator('.desk')).toHaveCount(0);
  await login(page);
  const mark = button(page, '微伴工作台').locator('svg.mark');
  await expect(mark).toBeVisible();
  const avatar = button(page, '管理账户').locator('img');
  await expect(avatar).toBeVisible();
  await expect(avatar).toHaveJSProperty('naturalWidth', 1024);
  const asset = await avatar.getAttribute('src');
  expect(asset).toMatch(/^\/assets\/weiban-admin-[-\w]+\.png$/);
  await expect(page.locator('link[rel=icon]')).toHaveAttribute('href', asset!);
  await button(page, '管理账户').click();
  await expect(dialog(page).locator('.identity .avatar img')).toHaveAttribute('src', asset!);
  await expect(dialog(page).locator('.identity')).toContainText('browser_admin');
  await formButton(page, '退出登录').click();
  await expect(page.locator('.login-submit')).toBeVisible();
  await page.reload();
  await expect(page.locator('.login-submit')).toBeVisible();
  await expect(page.locator('.desk')).toHaveCount(0);
});
test('原站管理会话刷新后可进入告警直达页，退出后不能恢复', async ({ page }) => {
  await login(page);
  // 仅读取管理会话是否存在，不把凭据传回测试进程。
  const legacyStorePresent = () =>
    page.evaluate(
      async () =>
        new Promise<boolean>((resolve, reject) => {
          const db = indexedDB.open('weiban-admin', 1);
          db.onupgradeneeded = () => db.transaction?.abort();
          db.onerror = () => reject(new Error('原站管理库不可用'));
          db.onsuccess = () => {
            const connection = db.result;
            const tx = connection.transaction('records', 'readonly');
            const saved = tx.objectStore('records').get('session');
            tx.oncomplete = () => {
              connection.close();
              resolve(
                saved.result?.session?.kind === 'admin' && saved.result?.user?.role === 'admin',
              );
            };
            tx.onabort = () => {
              connection.close();
              reject(new Error('检查管理会话失败'));
            };
          };
        }),
    );
  expect(await legacyStorePresent()).toBe(true);
  await page.goto('/admin/alerts');
  await expect(page.locator('#work h1')).toHaveText('运行提醒');
  await expect(button(page, '管理账户').locator('img')).toHaveJSProperty('naturalWidth', 1024);
  await button(page, '管理账户').click();
  await formButton(page, '退出登录').click();
  await expect(page.locator('.login-submit')).toBeVisible();
  expect(await legacyStorePresent()).toBe(false);
  await page.reload();
  await expect(page.locator('.login-submit')).toBeVisible();
  await expect(page.locator('#work')).toHaveCount(0);
});
test('充值与会员读取实际扫码状态，旧档位字段和联系文案不充当开关', async ({ page }) => {
  await login(page);
  // 先离开工作台，避免把它并发发出的用量汇总查询（POST）计入本页操作。
  await open(page, 'getGatewayLimits');
  await expect(page.locator('.limits')).toBeVisible();
  const writes: string[] = [];
  const privateReads: string[] = [];
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname;
    if (r.method() !== 'GET') writes.push(path);
    if (path.startsWith('/api/v1/admin/scan-payments/')) privateReads.push(path);
  });
  const real = page.waitForResponse('**/billing/scan/options');
  await open(page, 'getRechargeOptions');
  const response = await real;
  expect(response.status()).toBe(200);
  const current = await response.json();
  const status = page.getByRole('region', { name: '收款状态' });
  await expect(
    status.getByText(current.enabled ? '已开启' : '未开启', { exact: true }),
  ).toBeVisible();
  await expect(
    status.getByText(current.monitorOnline ? '在线' : '离线', { exact: true }),
  ).toBeVisible();
  const options = { enabled: true, monitorOnline: true, channels: ['wechat', 'alipay'] };
  await page.route('**/billing/scan/options', (r) => r.fulfill({ json: options }));
  await page.setViewportSize({ width: 320, height: 740 });
  await button(page, '刷新数据').click();
  await expect(status).toContainText('已开启');
  await expect(status).toContainText('微信、支付宝');
  await expect(status.getByText('在线', { exact: true })).toBeVisible();
  await expect(page.locator('#work')).not.toContainText('支付已开启');
  const hint = status.getByText('暂未开放在线充值', { exact: false });
  await expect(hint).toBeHidden();
  await status.locator('summary').click();
  await expect(hint).toBeVisible();
  expect(await status.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  options.monitorOnline = false;
  await open(page, 'plans');
  await expect(status).toContainText('已开启');
  await expect(status).toContainText('离线');
  await expect(status).toContainText('暂时无法创建扫码订单');
  options.enabled = false;
  options.monitorOnline = true;
  await open(page, 'getRechargeOptions');
  await expect(status).toContainText('未开启');
  await expect(status.getByText('在线', { exact: true })).toBeVisible();
  expect(privateReads).toEqual([]);
  await status.getByRole('button', { name: '收款设置' }).click();
  await expect(page.locator('#work h1')).toHaveText('收款设置');
  await open(page, 'getRechargeOptions');
  await status.getByRole('button', { name: '查看收款设备' }).click();
  await expect(page.locator('#work h1')).toHaveText('收款设备');
  expect(writes).toEqual([]);
});
test('扫码状态读取失败、格式异常或断网均不误报，档位可读且重试后恢复', async ({
  page,
  context,
}) => {
  await login(page);
  let count = 0;
  await page.route('**/billing/scan/options', (r) => {
    count++;
    if (count === 1) return r.fulfill({ status: 503, json: {} });
    if (count === 2) return r.fulfill({ json: { enabled: false } });
    return r.fulfill({ json: { enabled: true, monitorOnline: true, channels: ['alipay'] } });
  });
  await open(page, 'getRechargeOptions');
  const area = page.getByRole('region', { name: '收款状态' });
  const retry = area.getByRole('button', { name: '重试' });
  await expect(area).toContainText('暂时无法确认收款状态');
  await expect(area.locator('.tag')).toHaveCount(0);
  await expect(page.locator('.matrix')).toContainText('t10');
  await retry.click();
  await expect.poll(() => count).toBe(2);
  await expect(retry).toBeVisible();
  await expect(area.locator('.tag')).toHaveCount(0);
  await retry.click();
  await expect(area).toContainText('已开启');
  await expect(area).toContainText('支付宝');
  await expect(area).not.toContainText('微信');
  await context.setOffline(true);
  try {
    await expect(area).toContainText('暂时无法确认收款状态');
    await expect(area.locator('.tag')).toHaveCount(0);
  } finally {
    await context.setOffline(false);
  }
  await expect(area).toContainText('已开启');
  await expect(area.getByText('在线', { exact: true })).toBeVisible();
});
test('配置核对和返回不写入，确认一次后可从接口重新读回', async ({ page }) => {
  await login(page);
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PUT' && r.url().endsWith('/admin/model/limits')) writes.push(r.method());
  });
  await open(page, 'getGatewayLimits');
  await button(page, '编辑配置').click();
  const input = dialog(page).locator('[data-field="body.perUserConcurrency"] input');
  const next = (await input.inputValue()) === '4' ? '5' : '4';
  await input.fill(next);
  await formButton(page, '下一步，核对').click();
  await expect(dialog(page).locator('.review')).toContainText('每用户并发');
  await formButton(page, '返回检查').click();
  await expect(input).toHaveValue(next);
  expect(writes).toEqual([]);
  await formButton(page, '下一步，核对').click();
  await formButton(page, '确认修改限额').click();
  await formButton(page, '完成').click();
  expect(writes).toEqual(['PUT']);
  await page.reload();
  await button(page, '编辑配置').click();
  await expect(input).toHaveValue(next);
});
test('积分调整在已入账但丢回执时不自动补写，人工重试复用流水且只加一次', async ({ page }) => {
  await login(page);
  await open(page, 'userPage');
  const row = page.locator('tbody tr').filter({ hasText: 'browser_other' }).first();
  const balance = async () =>
    Number((await row.locator('td.numeric').first().innerText()).replaceAll(',', ''));
  const before = await balance();
  const attempts: { key: string; entry: string }[] = [];
  await page.route('**/admin/billing/accounts/*/adjustments', async (route) => {
    const res = await route.fetch({ maxRedirects: 0 });
    expect(res.ok()).toBe(true);
    const { entryId } = await res.json();
    attempts.push({ key: route.request().postDataJSON().idempotencyKey, entry: entryId });
    if (attempts.length === 1) await route.abort('failed');
    else await route.fulfill({ response: res });
  });
  await row.locator('.tlink').click();
  await dialog(page).locator('[data-field="body.points"] input').fill('0.1234');
  await dialog(page).locator('[data-field="body.reason"] textarea').fill('隔离测试回执');
  await formButton(page, '下一步，核对').click();
  expect(attempts).toHaveLength(0);
  await formButton(page, '确认调整积分').click();
  await expect(dialog(page).getByRole('alert')).toContainText('没有自动重发');
  expect(attempts).toHaveLength(1);
  await formButton(page, '用原流水重试').click();
  await formButton(page, '完成').click();
  await page.reload();
  expect((await balance()) - before).toBeCloseTo(0.1234, 6);
  expect(attempts).toHaveLength(2);
  expect(attempts[0]?.entry).toBeTruthy();
  expect(attempts[0]?.key).toBeTruthy();
  expect(attempts[1]).toEqual(attempts[0]);
});
test('窄屏导航可用，键盘搜索进入限额页后退出编辑不横向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await login(page);
  await button(page, '打开导航').click();
  await dialog(page).getByText('用户列表', { exact: true }).click();
  await expect(page.locator('h1')).toHaveText('用户列表');
  await page.setViewportSize({ width: 320, height: 680 });
  const groups = page.locator('.tabs.user-segments');
  await expect(groups.getByRole('button')).toHaveCount(4);
  await expect(groups.getByRole('button', { name: '已封禁' })).toBeInViewport({ ratio: 1 });
  expect(await groups.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await open(page, 'modelPage');
  await button(page, '添加模型').click();
  const modelTabs = dialog(page).locator('.edit-tabs');
  await expect(modelTabs.getByRole('button')).toHaveCount(5);
  const sorting = modelTabs.getByRole('button', { name: '展示排序', exact: true });
  await expect(sorting).toBeInViewport({ ratio: 1 });
  expect(await modelTabs.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await sorting.click();
  await expect(dialog(page).locator('[data-field="body.sortOrder"] input')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.keyboard.press('Control+k');
  await page.getByRole('textbox', { name: '搜索功能' }).fill('网关限额');
  await page.keyboard.press('Enter');
  await button(page, '编辑配置').click();
  await expect(dialog(page).locator('[data-field="body.perUserConcurrency"] input')).toBeVisible();
  expect(await dialog(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('从所有功能入口打开真实工作区，首屏不出现未处理异常', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.name));
  page.on('response', (r) => {
    if (r.status() >= 400 && r.url().includes('/api/')) errors.push(r.status().toString());
  });
  await login(page);
  for (const screen of pages) {
    await open(page, screen.id);
    await expect(page.locator('h1')).toHaveText(screen.title);
    await expect(page.locator('.workspace .spin')).toHaveCount(0);
    await expect(page.locator('.workspace .notice.bad')).toHaveCount(0);
    expect(errors, screen.id).toEqual([]);
  }
});
test('用量筛选可反复点选、去重和移除用户，查询只带最终选择', async ({ page }) => {
  await login(page);
  await open(page, 'listUsageRecords');
  await button(page, '筛选').click();
  const field = dialog(page).locator('[data-field="body.filter.userIds"]');
  const input = field.getByRole('combobox');
  const chips = field.locator('.picked-names button');
  for (const n of [0, 0, 1]) {
    await input.click();
    await field.getByRole('option').nth(n).click();
  }
  await expect(chips).toHaveCount(2);
  const remaining = await chips.nth(1).getAttribute('title');
  await chips.first().click();
  await expect(chips).toHaveCount(1);
  const requests = page.waitForRequest(
    (r) => r.method() === 'POST' && r.postData()?.includes('userIds') === true,
  );
  await formButton(page, '应用筛选').click();
  const body = (await requests).postDataJSON();
  expect(body.filter.userIds).toEqual([remaining]);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page.locator('.workspace .spin')).toHaveCount(0);
  await expect(page.locator('.workspace .notice.bad')).toHaveCount(0);
});
test('场景筛选与编辑仅提供有效配置，保留识图能力并拦截旧选项', async ({ page }) => {
  await login(page);
  await open(page, 'modelPage');
  const filter = page.locator('#records select[aria-label="场景"]');
  await expect(filter.locator('option')).toHaveCount(6);
  await expect(
    filter.locator('option[value="vision"],option[value="image_generation"]'),
  ).toHaveCount(0);
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PUT') writes.push(new URL(r.url()).pathname);
  });
  await button(page, '配置模型').click();
  const panel = dialog(page);
  await formButton(page, '能力与场景').click();
  await expect(panel.locator('[data-field="body.defaultFor"]')).toHaveCount(0);
  await expect(
    panel.locator('[data-field="body.capabilities"]').getByRole('checkbox', { name: '图片理解' }),
  ).toBeVisible();
  const scenes = panel.locator('[data-field="body.scenarios"]');
  await expect(scenes).toContainText('语音通话');
  await expect(scenes).not.toContainText(/图片理解|图片生成/);
  await formButton(page, '高级 · 编辑完整数据').click();
  const text = panel.getByLabel('完整数据', { exact: true });
  const model = JSON.parse(await text.inputValue());
  expect(model.defaultFor).toBeUndefined();
  await text.fill(JSON.stringify({ ...model, defaultFor: ['chat'] }));
  await formButton(page, '应用并返回表单').click();
  await expect(panel).toContainText('「默认场景」已停用');
  await formButton(page, '放弃文本修改').click();
  await formButton(page, '取消').click();
  await open(page, 'getScenarioSettings');
  await button(page, '编辑配置').click();
  await expect(panel.locator('[data-field="body.recommended.chat"]')).toBeVisible();
  await expect(
    panel.locator(
      '[data-field="body.recommended.vision"],[data-field="body.recommended.image_generation"]',
    ),
  ).toHaveCount(0);
  await formButton(page, '内部任务').click();
  await expect(panel.locator('[data-field="body.internal.safety"]')).toBeVisible();
  await expect(
    panel.locator('[data-field="body.internal.adult_check"],[data-field="body.internal.planner"]'),
  ).toHaveCount(0);
  await formButton(page, '高级 · 编辑完整数据').click();
  const current = JSON.parse(await text.inputValue());
  await text.fill(
    JSON.stringify({ ...current, internal: { ...current.internal, adult_check: null } }),
  );
  await formButton(page, '应用并返回表单').click();
  await expect(panel).toContainText('包含已停用的场景');
  expect(writes).toHaveLength(0);
});
test('新模型缺缓存价时不能直接写入，人工补齐后默认停用，单价可读回', async ({ page }) => {
  await login(page);
  await open(page, 'modelPage');
  await button(page, '批量导入').click();
  const panel = dialog(page);
  await panel.getByLabel('新模型使用的上游').selectOption({ label: '浏览器受控聊天上游' });
  const name = 'Nova-' + Date.now();
  const sample = {
    models: [{ model: name, vendor: 'Lab', retail_prices_cny_per_mtok: { input: 4, output: 12 } }],
  };
  const writes: number[] = [];
  page.on('response', (r) => {
    if (r.request().method() === 'PUT') writes.push(r.status());
  });
  await panel.locator('input[type=file]').setInputFiles({
    name: 'example.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(sample)),
  });
  await panel.getByRole('checkbox', { name: '全选导入项' }).check();
  await expect(panel.getByText('缺缓存价', { exact: true })).toBeVisible();
  await formButton(page, '定位缺项').click();
  await formButton(page, '缓存读取按输入价计').click();
  await formButton(page, '核对选中项').click();
  await expect(formButton(page, '确认导入 1 项')).toBeEnabled();
  expect(writes).toHaveLength(0);
  await formButton(page, '确认导入 1 项').click();
  await expect(panel).toContainText('已保存 1 / 1 项');
  await formButton(page, '完成').click();
  expect(writes).toEqual([200]);
  await page.reload();
  const row = page.locator('tbody tr').filter({ hasText: 'lab/' + name });
  await expect(row).toContainText('已停用');
  await expect(row).toContainText('已下架');
  await expect(row.getByRole('button', { name: '上架', exact: true })).toBeEnabled();
  await row.getByRole('button', { name: '配置模型' }).click();
  await formButton(page, '定价').click();
  for (const [key, value] of Object.entries({ input: '4', output: '12', cache: '4' })) {
    await expect(panel.locator('[data-field="body.rates.' + key + '"] input')).toHaveValue(value);
  }
});
test('编辑中暂存不会写后台，刷新后可手动恢复，确认成功后清理本地副本', async ({ page }) => {
  await login(page);
  await open(page, 'getGatewayLimits');
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PUT' && r.url().endsWith('/admin/model/limits')) writes.push(r.method());
  });
  await button(page, '编辑配置').click();
  const input = dialog(page).locator('[data-field="body.cooldownSeconds"] input');
  const original = await input.inputValue();
  const value = original === '70' ? '75' : '70';
  await input.fill(value);
  page.once('dialog', (d) => d.accept());
  await formButton(page, '暂存草稿').click();
  await expect(dialog(page)).toHaveCount(0);
  await page.reload();
  await button(page, '编辑配置').click();
  await expect(input).toHaveValue(original);
  await formButton(page, '恢复草稿').click();
  await expect(input).toHaveValue(value);
  expect(writes).toHaveLength(0);
  await formButton(page, '下一步，核对').click();
  await formButton(page, '确认修改限额').click();
  await formButton(page, '完成').click();
  expect(writes).toHaveLength(1);
  expect(
    await page.evaluate(() =>
      Object.keys(localStorage).some((k) => k.startsWith('wb-console-draft:')),
    ),
  ).toBe(false);
  await page.reload();
  await button(page, '编辑配置').click();
  await expect(input).toHaveValue(value);
  await expect(dialog(page).locator('.saved-draft')).toHaveCount(0);
});
test('一个标签退出会关闭另一个标签正在看的用户详情', async ({ page, context }) => {
  await login(page);
  const other = await context.newPage();
  try {
    await other.goto('/#userPage');
    await other.locator('tbody .record-link').first().click();
    await expect(other.locator('dialog[open] .profile')).toBeVisible();
    await button(page, '管理账户').click();
    await formButton(page, '退出登录').click();
    for (const tab of [page, other]) {
      await expect(tab.locator('.login-submit')).toBeVisible();
      await expect(tab.locator('dialog[open]')).toHaveCount(0);
      await expect(tab.locator('tbody')).toHaveCount(0);
    }
  } finally {
    await other.close();
  }
});
test('权限拒绝后仍可操作，缺错误体的 401 也应回登录页', async ({ page }) => {
  await login(page);
  const path = '**/admin/model/limits';
  await page.route(path, (r) => r.fulfill({ status: 403, body: 'denied' }));
  await open(page, 'getGatewayLimits');
  await expect(page.locator('.workspace [role=alert]')).toContainText('无权');
  await expect(button(page, '管理账户')).toBeVisible();
  await page.unroute(path);
  await page.route(path, (r) => r.fulfill({ status: 401, body: 'expired' }));
  await button(page, '重试').click();
  await expect(page.locator('.login-submit')).toBeVisible();
  await expect(page.locator('.workspace')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.login-submit')).toBeVisible();
});
test('联网时不覆盖编辑，关闭后只补读一次，失败时标明旧值', async ({ page }) => {
  await login(page);
  let reads = 0;
  await page.route('**/admin/model/limits', (route) => {
    reads++;
    return reads === 3 ? route.fulfill({ status: 503, body: 'error' }) : route.continue();
  });
  await open(page, 'getGatewayLimits');
  await button(page, '编辑配置').click();
  const v = dialog(page).locator('[data-field="body.failureThreshold"] input');
  await v.fill('9');
  await page.evaluate(() => {
    for (let i = 0; i < 4; i++) window.dispatchEvent(new Event('online'));
  });
  await expect(v).toHaveValue('9');
  expect(reads).toBe(1);
  page.once('dialog', (d) => d.accept());
  await formButton(page, '取消').click();
  await expect.poll(() => reads).toBe(2);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.workspace .notice.warn')).toContainText('仍显示上次结果');
  await expect(page.locator('.limits')).toBeVisible();
  expect(reads).toBe(3);
  await button(page, '重试').click();
  await expect.poll(() => reads).toBe(4);
  await expect(page.locator('.workspace .notice.warn')).toHaveCount(0);
});
test('上传合成素材并创建一个模板，选中一个类型，刷新后读取原图', async ({ page }) => {
  await login(page);
  await open(page, 'listTemplates');
  await button(page, '新建模板').click();
  const panel = dialog(page);
  const name = '测试模板-' + Date.now();
  await panel.locator('[data-field="body.name"] input').fill(name);
  await panel.locator('[data-field="body.kinds"] input').first().check();
  const data = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = c.height = 512;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#f5f3e8';
    ctx.fillRect(0, 0, 512, 512);
    ctx.fillStyle = '#086960';
    ctx.fillRect(128, 128, 256, 256);
    return c.toDataURL('image/png').split(',')[1]!;
  });
  const file = panel.locator('[data-field="body.mediaId"] input[type=file]');
  await file.setInputFiles({
    name: 'fixture.png',
    mimeType: 'image/png',
    buffer: Buffer.from(data, 'base64'),
  });
  await panel.locator('[data-field="body.portraitFree"] button').click();
  await formButton(page, '下一步，核对').click();
  await expect(panel.locator('.review')).toContainText('纪念日');
  const request = page.waitForRequest(
    (r) => r.url().endsWith('/card-templates') && r.method() === 'POST',
  );
  await formButton(page, '确认新建模板').click();
  expect((await request).postDataJSON().kinds).toEqual(['anniversary']);
  await formButton(page, '完成').click();
  await page.reload();
  const row = page.locator('tbody tr').filter({ hasText: name });
  await row.locator('.record-link').click();
  await expect
    .poll(() =>
      panel
        .locator('img')
        .first()
        .evaluate((el) => [
          (el as HTMLImageElement).naturalWidth,
          (el as HTMLImageElement).naturalHeight,
        ]),
    )
    .toEqual([512, 512]);
});
test('检索操作名只定位到管理页面，不直接执行操作', async ({ page }) => {
  await login(page);
  const writes: string[] = [];
  page.on('request', (r) => {
    if (!['GET', 'HEAD'].includes(r.method()) && r.url().includes('/upstreams/'))
      writes.push(r.method());
  });
  await page.keyboard.press('Control+k');
  await page.getByRole('textbox', { name: '搜索功能' }).fill('更换密钥');
  await expect(dialog(page)).toContainText('上游账号');
  await page.keyboard.press('Enter');
  await expect(page.locator('h1')).toHaveText('上游账号');
  await expect(page.locator('.workspace .spin')).toHaveCount(0);
  expect(writes).toHaveLength(0);
  await expect(dialog(page)).toHaveCount(0);
});
test('批量导出仅包含所选合成用户，账户安全折叠且注销须输入匹配的登录名', async ({ page }) => {
  await login(page);
  await open(page, 'userPage');
  const row = page.locator('tbody tr').filter({ hasText: 'browser_other' }).first();
  await row.locator('input[type=checkbox]').check();
  const file = page.waitForEvent('download');
  await button(page, '导出已选').click();
  const data = await (await file).createReadStream();
  const pieces: Buffer[] = [];
  for await (const chunk of data) pieces.push(Buffer.from(chunk));
  const csv = Buffer.concat(pieces).toString('utf8').trim().split(/\r?\n/);
  expect(csv).toHaveLength(2);
  expect(csv[0]).toMatch(/^"用户编号","用户",/);
  expect(csv[1]).toMatch(/^"[a-f0-9-]{36}",/);
  expect(csv[1]).not.toContain('browser_admin');
  await button(page, '清空').click();
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'DELETE') writes.push(r.method());
  });
  await row.locator('.record-link').click();
  const details = dialog(page);
  await expect(details.locator('.profile')).toBeVisible();
  await expect(details.locator('.safety button').filter({ hasText: '注销账号' })).not.toBeVisible();
  await details.getByText('账户安全', { exact: true }).click();
  await formButton(page, '注销账号').click();
  await details.locator('[data-field="body.confirmUsername"] input').fill('wrong_username');
  await details.locator('[data-field="body.reason"] textarea').fill('仅验证确认保护');
  await formButton(page, '下一步，核对').click();
  await expect(details.getByRole('alert')).toContainText('输入的登录名与用户不符');
  expect(writes).toHaveLength(0);
});
test('模拟榜单同步失败时保留有效榜单，选择候选只填表且不触发手动抓取', async ({ page }) => {
  await login(page);
  const requests: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('leaderboard') && r.method() !== 'GET') requests.push(r.method());
  });
  await page.route('**/admin/model/leaderboard-status', (r) =>
    r.fulfill({
      json: {
        source: { label: 'Arena', url: 'https://arena.ai/leaderboard/text', asOf: '2026-12-16' },
        snapshot: { fetchedAt: '2026-12-17T02:00:00.000Z', method: 'fetch', entries: 120 },
        lastAttemptAt: '2026-12-18T00:00:00.000Z',
        lastOutcome: 'failed',
        lastError: '测试超时',
        matched: [
          {
            modelKey: 'example/a',
            displayName: 'A',
            arenaModelName: 'Alpha',
            rank: 1,
            relativeRank: 1,
          },
        ],
        unmatched: [
          {
            modelKey: 'example/b',
            displayName: 'B',
            arenaModelName: null,
            suggestions: [{ name: 'Beta v2', rank: 2, score: 0.89 }],
          },
        ],
      },
    }),
  );
  await open(page, 'getLeaderboardStatus');
  const summary = page.locator('.source-info');
  await expect(summary).toContainText('仍在使用上次成功的数据');
  await expect(summary).toContainText('2026-12-17');
  await expect(summary).toContainText('2026-12-18');
  await expect(page.locator('tbody')).toContainText('Alpha');
  await page.getByRole('button', { name: /^未匹配/ }).click();
  await expect(page.locator('tbody')).toContainText('Beta v2');
  await button(page, '修正榜单名称').click();
  await dialog(page).locator('.suggestions button').click();
  await expect(dialog(page).locator('[data-field="body.arenaModelName"] input')).toHaveValue(
    'Beta v2',
  );
  await formButton(page, '下一步，核对').click();
  await expect(dialog(page).locator('.review')).toContainText('Beta v2');
  expect(requests).toHaveLength(0);
});
