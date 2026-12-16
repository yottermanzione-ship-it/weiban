import { expect, test, type Page, type WebSocketRoute } from './fixtures.js';
import { WS_PATH, WsCloseCode } from '@weiban/contracts';

async function signIn(page: Page, name: string, password: string) {
  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill(name);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
}

async function openDeletion(page: Page, name: string, password: string) {
  await signIn(page, name, password);
  await page.evaluate(() => {
    localStorage.setItem('account-deletion-canary', 'synthetic');
    sessionStorage.setItem('account-deletion-canary', 'synthetic');
  });
  await page.goto('/settings/delete-account');
  await page.getByRole('button', { name: '注销账号', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '输入密码确认注销' });
  await expect(dialog).toBeVisible();
  return dialog;
}

for (const [layout, name, password, width, height] of [
  ['mobile', 'browser_delete_mobile', 'test06', 390, 844],
  ['desktop', 'browser_delete_desktop', 'test007', 1280, 900],
] as const) {
  test(`真实 API 注销迁移账号 ${layout}，${width}×${height}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    let socket: WebSocketRoute | undefined;
    let calls = 0;
    await page.routeWebSocket(`**${WS_PATH}`, (route) => {
      socket = route;
    });
    const dialog = await openDeletion(page, name, password);
    await expect.poll(() => !!socket).toBe(true);
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let committed = false;
    await page.route('**/api/v1/me', async (route) => {
      if (route.request().method() !== 'DELETE') return route.continue();
      calls++;
      const response = await route.fetch();
      if (response.status() === 202) {
        committed = true;
        if (layout === 'desktop') await socket?.close({ code: WsCloseCode.unauthenticated });
        await waiting;
      }
      await route.fulfill({ response });
    });
    const input = dialog.getByLabel('密码');
    const submit = dialog.getByRole('button', { name: '注销账号' });
    await expect(submit).toBeDisabled();
    await input.fill('x'.repeat(129));
    await input.press('Enter');
    await expect(dialog.getByRole('alert')).toHaveText('请输入 1–128 位的登录密码');
    expect(calls).toBe(0);
    await input.fill('wrong');
    await submit.click();
    await expect(dialog.getByRole('alert')).toHaveText('密码错误');
    await expect(input).toHaveValue('');
    expect(calls).toBe(1);
    await page.screenshot({ path: info.outputPath(`${layout}-wrong-password.png`) });
    await input.fill(password);
    await input.press('Enter');
    await expect.poll(() => committed).toBe(true);
    if (layout === 'desktop')
      await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    else {
      await expect(dialog.getByRole('button', { name: '正在注销…' })).toBeDisabled();
      await expect(dialog.getByRole('button', { name: '取消' })).toBeDisabled();
      await dialog
        .locator('form')
        .evaluate((form) =>
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
        );
    }
    release();
    await expect(page.getByRole('heading', { name: '账号已注销' })).toBeVisible();
    expect(calls).toBe(2);
    await page.screenshot({ path: info.outputPath(`${layout}-complete.png`) });
    expect(
      await page.evaluate(() => [
        localStorage.getItem('account-deletion-canary'),
        sessionStorage.getItem('account-deletion-canary'),
      ]),
    ).toEqual([null, null]);
    if (layout === 'desktop') await page.reload();
    else await page.getByRole('button', { name: '好的' }).click();
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  });
}

test('429 保持登录，超时后显示结果未知且不重发', async ({ page }, info) => {
  await page.addInitScript(() => {
    const set = window.setTimeout.bind(window);
    window.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) =>
      set(callback, delay === 20_000 ? 1500 : delay, ...args)) as typeof window.setTimeout;
  });
  const dialog = await openDeletion(page, 'browser_layout', 'correct horse battery');
  let calls = 0;
  let status = 429;
  await page.route('**/api/v1/me', async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    calls++;
    if (status === 429)
      return route.fulfill({
        status,
        json: {
          error: { code: 'account_locked', message: '请 15 分钟后再试', requestId: 'fixture' },
        },
      });
    // 模拟已发起但迟迟收不到回执。这个分支没有把 DELETE 发给测试服务器。
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await route.abort().catch(() => {});
  });
  const input = dialog.getByLabel('密码');
  await input.fill('test06');
  await input.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText('请 15 分钟后再试');
  await input.fill('test06');
  await expect(dialog.getByRole('button', { name: '注销账号' })).toBeDisabled();
  await input.press('Enter');
  expect(calls).toBe(1);
  status = 0;
  await page.reload();
  await page.getByRole('button', { name: '注销账号', exact: true }).click();
  await input.fill('test06');
  await input.press('Enter');
  await expect(dialog.getByRole('alert')).toContainText('请求超时，暂时无法确认注销结果');
  await page.screenshot({ path: info.outputPath('mobile-timeout.png') });
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect(page.getByRole('button', { name: '注销账号', exact: true })).toBeDisabled();
  expect(calls).toBe(2);
});

test('扫码订单没有回执后只查询记录，不重发下单请求', async ({ page }) => {
  await signIn(page, 'browser_layout', 'correct horse battery');
  await page.route('**/api/v1/billing/scan/options', (route) =>
    route.fulfill({ json: { enabled: true, monitorOnline: true, channels: ['wechat'] } }),
  );
  let creates = 0;
  let reads = 0;
  await page.route(/\/api\/v1\/billing\/scan\/orders(?:\?|$)/, (route) => {
    if (route.request().method() === 'POST') {
      creates++;
      return route.abort('failed');
    }
    reads++;
    return route.fulfill({ json: { items: [], nextCursor: null } });
  });
  await page.goto('/wallet/recharge');
  await page.getByRole('button', { name: '扫码充值', exact: true }).click();
  await expect.poll(() => reads).toBeGreaterThan(0);
  const initialReads = reads;
  await page.getByRole('button', { name: '微信扫码付款' }).click();
  await expect(
    page.getByText('未收到服务器响应，订单结果待确认。请先查看订单记录。'),
  ).toBeVisible();
  await expect.poll(() => reads).toBeGreaterThan(initialReads);
  expect(creates).toBe(1);
});
