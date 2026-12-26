import { expect, test, type Page, type WebSocketRoute } from './fixtures.js';
import { AuthResponse, WS_PATH, WsCloseCode } from '@weiban/contracts';

declare global {
  interface Window {
    recordDisabledOwner(owner: string): Promise<void>;
  }
}

async function simulateNativePush(page: Page) {
  const owners: string[] = [];
  await page.exposeFunction('recordDisabledOwner', (owner: string) => {
    owners.push(owner);
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', {
      value: navigator.userAgent + ' WeibanShell/9.9.9',
    });
    window.weibanNotifications = {
      onmessage: null,
      postMessage(value) {
        const request = JSON.parse(value) as { id: string; type: string; owner: string };
        if (request.type === 'disable') {
          void window.recordDisabledOwner(request.owner);
          // A bridge that stops replying must not hold the browser on the confirmation page.
          return;
        }
        this.onmessage?.({ data: JSON.stringify({ id: request.id, ok: true, enabled: false }) });
      },
    };
  });
  return owners;
}

async function signIn(page: Page, name: string, password: string) {
  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill(name);
  await page.getByLabel('密码', { exact: true }).fill(password);
  const response = page.waitForResponse((res) => res.url().endsWith('/api/v1/auth/login'));
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  const { user, session } = AuthResponse.parse(await (await response).json());
  return `${user.userId}:${session.sessionId}`;
}

async function openDeletion(page: Page, name: string, password: string) {
  const owner = await signIn(page, name, password);
  await page.evaluate(() => {
    localStorage.setItem('account-deletion-canary', 'synthetic');
    sessionStorage.setItem('account-deletion-canary', 'synthetic');
  });
  await page.goto('/settings/delete-account');
  await page.getByRole('button', { name: '注销账号', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '输入密码确认注销' });
  await expect(dialog).toBeVisible();
  return { dialog, owner };
}

for (const [layout, name, password, width, height] of [
  ['mobile', 'browser_delete_mobile', 'test06', 390, 844],
  ['desktop', 'browser_delete_desktop', 'test007', 1280, 900],
] as const) {
  test(`真实 API 注销迁移账号 ${layout}，${width}×${height}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    const disabled = await simulateNativePush(page);
    let socket: WebSocketRoute | undefined;
    let calls = 0;
    await page.routeWebSocket(`**${WS_PATH}`, (route) => {
      socket = route;
    });
    const { dialog, owner } = await openDeletion(page, name, password);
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
    await expect(input).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(input).toBeFocused();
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
    await expect.poll(() => disabled).toEqual([owner]);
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
    expect(disabled).toEqual([owner]);
  });
}

test('429 保持登录且不能再次提交', async ({ page }) => {
  const { dialog } = await openDeletion(page, 'browser_layout', 'correct horse battery');
  let calls = 0;
  await page.route('**/api/v1/me', async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    calls++;
    return route.fulfill({
      status: 429,
      json: {
        error: { code: 'account_locked', message: '请 15 分钟后再试', requestId: 'fixture' },
      },
    });
  });
  const input = dialog.getByLabel('密码');
  await input.fill('test06');
  await input.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText('请 15 分钟后再试');
  await input.fill('test06');
  await expect(dialog.getByRole('button', { name: '注销账号' })).toBeDisabled();
  await input.press('Enter');
  expect(calls).toBe(1);
  await expect(dialog).toBeVisible();
  await page.goto('/me');
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
});

test('超时后显示结果未知且不重发', async ({ page }, info) => {
  await page.addInitScript(() => {
    const set = window.setTimeout.bind(window);
    window.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) =>
      set(callback, delay === 20_000 ? 1500 : delay, ...args)) as typeof window.setTimeout;
  });
  const { dialog } = await openDeletion(page, 'browser_layout', 'correct horse battery');
  let calls = 0;
  await page.route('**/api/v1/me', async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    calls++;
    // 模拟已发起但迟迟收不到回执。这个分支没有把 DELETE 发给测试服务器。
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await route.abort().catch(() => {});
  });
  const input = dialog.getByLabel('密码');
  await input.fill('test06');
  await input.press('Enter');
  await expect(dialog.getByRole('alert')).toContainText('请求超时，暂时无法确认注销结果');
  await page.screenshot({ path: info.outputPath('mobile-timeout.png') });
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect(page.getByRole('button', { name: '注销账号', exact: true })).toBeDisabled();
  expect(calls).toBe(1);
  await page.reload();
  await expect(page.getByText('暂时无法确认注销结果。请先检查登录状态。')).toBeVisible();
  const checked = page.waitForResponse(
    (response) => response.request().method() === 'GET' && response.url().endsWith('/api/v1/me'),
  );
  await page.getByRole('button', { name: '检查登录状态' }).click();
  expect((await checked).status()).toBe(200);
  await expect(page.getByRole('button', { name: '注销账号', exact: true })).toBeEnabled();
  await page.goto('/me');
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('account-deletion-canary'))).toBe(
    'synthetic',
  );
  expect(calls).toBe(1);
});

for (const newLogin of ['browser_layout', 'browser_avatar']) {
  test(`另一标签先登录 ${newLogin}，旧注销回执保留新会话`, async ({ page, context }) => {
    const disabled = await simulateNativePush(page);
    const other = await context.newPage();
    await other.goto('/');
    await expect(other.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    const { dialog } = await openDeletion(page, 'browser_layout', 'correct horse battery');
    let started = false;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/v1/me', async (route) => {
      if (route.request().method() !== 'DELETE') return route.continue();
      started = true;
      await wait;
      await route.fulfill({ status: 202, json: { status: 'deleting' } });
    });
    await dialog.getByLabel('密码').fill('correct horse battery');
    await dialog.getByRole('button', { name: '注销账号' }).click();
    try {
      await expect.poll(() => started).toBe(true);
      await other.getByRole('button', { name: '登录', exact: true }).click();
      await other.getByLabel('账号', { exact: true }).fill(newLogin);
      await other.getByLabel('密码', { exact: true }).fill('correct horse battery');
      await other.getByRole('button', { name: '同意并登录', exact: true }).click();
      await expect(other.getByRole('navigation', { name: '主导航' })).toBeVisible();
      await other.evaluate(async () => {
        localStorage.setItem('new-owner-canary', 'new');
        sessionStorage.setItem('new-owner-canary', 'new');
        await caches.open('new-owner-cache');
      });
      const receipt = page.waitForResponse((res) => res.request().method() === 'DELETE');
      release();
      expect((await receipt).status()).toBe(202);
      await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: '账号已注销' })).toHaveCount(0);
      expect(disabled).toEqual([]);
      await other.reload();
      await expect(other.getByRole('navigation', { name: '主导航' })).toBeVisible();
      expect(
        await other.evaluate(async () => [
          localStorage.getItem('new-owner-canary'),
          sessionStorage.getItem('new-owner-canary'),
          (await caches.keys()).includes('new-owner-cache'),
        ]),
      ).toEqual(['new', 'new', true]);
    } finally {
      release();
    }
  });
}

test('丢失真实注销回执，重载后只凭旧会话失效清理且不显示成功', async ({ page }) => {
  const disabled = await simulateNativePush(page);
  // Force the IndexedDB transition lock used by older shells.
  await page.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
  await page.routeWebSocket(`**${WS_PATH}`, () => {});
  const { dialog, owner } = await openDeletion(page, 'browser_delete_lost', 'test08');
  await page.evaluate(() => caches.open('lost-receipt-canary').then(() => {}));
  let calls = 0;
  await page.route('**/api/v1/me', async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    calls++;
    expect((await route.fetch()).status()).toBe(202);
    await route.abort();
  });
  await dialog.getByLabel('密码').fill('test08');
  await dialog.getByRole('button', { name: '注销账号' }).click();
  await expect.poll(() => calls).toBe(1);
  await expect(
    dialog
      .getByText('未收到服务器响应，暂时无法确认注销结果。', { exact: false })
      .or(page.getByRole('button', { name: '登录', exact: true })),
  ).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '账号已注销' })).toHaveCount(0);
  await expect.poll(() => disabled).toEqual([owner]);
  expect(
    await page.evaluate(async () => [
      localStorage.getItem('account-deletion-canary'),
      sessionStorage.getItem('account-deletion-canary'),
      (await caches.keys()).includes('lost-receipt-canary'),
    ]),
  ).toEqual([null, null, false]);
  expect(calls).toBe(1);
});

test('本机无法保存注销意图时保留登录和数据，不发送 DELETE', async ({ page }) => {
  const { dialog } = await openDeletion(page, 'browser_layout', 'correct horse battery');
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (key === 'account-deletion-intent')
        throw new DOMException('fixture', 'QuotaExceededError');
      return put.call(this, value, key);
    };
  });
  let calls = 0;
  await page.route('**/api/v1/me', (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    calls++;
    return route.abort();
  });
  await dialog.getByLabel('密码').fill('correct horse battery');
  await dialog.getByRole('button', { name: '注销账号' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('本机暂时无法保存注销状态，请稍后再试');
  expect(calls).toBe(0);
  expect(await page.evaluate(() => localStorage.getItem('account-deletion-canary'))).toBe(
    'synthetic',
  );
});

for (const fallback of [false, true]) {
  test(`跨标签注销占用、关闭后恢复与过时检查（${fallback ? 'IndexedDB 后备' : 'Web Locks'}）`, async ({
    page,
    context,
  }, info) => {
    if (fallback)
      await context.addInitScript(() =>
        Object.defineProperty(navigator, 'locks', { value: undefined }),
      );
    await context.routeWebSocket(`**${WS_PATH}`, () => {});
    const { dialog } = await openDeletion(page, 'browser_layout', 'correct horse battery');
    const other = await context.newPage();
    await other.goto('/settings/delete-account');
    const open = (tab: Page) => tab.getByRole('button', { name: '注销账号', exact: true });
    const dialogOf = (tab: Page) => tab.getByRole('dialog', { name: '输入密码确认注销' });
    const check = (tab: Page) => tab.getByRole('button', { name: '检查登录状态' });
    const me = (tab: Page) =>
      tab.waitForResponse(
        (response) =>
          response.request().method() === 'GET' && response.url().endsWith('/api/v1/me'),
      );
    const fill = (tab: Page) => dialogOf(tab).getByLabel('密码').fill('correct horse battery');
    const confirm = (tab: Page) => dialogOf(tab).getByRole('button', { name: '注销账号' }).click();
    let calls = 0;
    const held = new Map<Page, () => void>();
    const hold = (tab: Page) =>
      tab.route('**/api/v1/me', async (route) => {
        if (route.request().method() !== 'DELETE') return route.continue();
        calls++;
        await new Promise<void>((resolve) => held.set(tab, resolve));
        await route.abort().catch(() => {});
      });
    await hold(page);
    await hold(other);
    await open(other).click();
    await fill(other);
    await dialog.getByLabel('密码').fill('correct horse battery');
    await confirm(page);
    try {
      await expect.poll(() => calls).toBe(1);
      await confirm(other);
      await expect(dialogOf(other).getByRole('alert')).toContainText('仍在处理');
      await dialogOf(other).getByRole('button', { name: '关闭' }).click();
      await other.reload();
      await expect(open(other)).toBeDisabled();
      for (let read = 0; read < 2; read++) {
        const response = me(other);
        await check(other).click();
        expect((await response).status()).toBe(200);
        await expect(check(other)).toBeEnabled();
        await expect(other.getByRole('alert')).toContainText('仍在处理');
        await expect(open(other)).toBeDisabled();
      }
      await other.screenshot({ path: info.outputPath('deletion-in-progress.png') });
      expect(calls).toBe(1);

      await page.close();
      held.get(page)?.();
      const next = await context.newPage();
      await hold(next);
      await next.goto('/settings/delete-account');
      await expect(check(next)).toBeVisible();
      const fresh = me(next);
      await check(next).click();
      expect((await fresh).status()).toBe(200);
      await expect(open(next)).toBeEnabled();
      expect(calls).toBe(1);
      await open(next).click();
      await fill(next);

      let deliver!: () => void;
      let readStatus = 0;
      const wait = new Promise<void>((resolve) => {
        deliver = resolve;
      });
      await other.route('**/api/v1/me', async (route) => {
        const response = await route.fetch();
        readStatus = response.status();
        await wait;
        await route.fulfill({ response });
      });
      const stale = me(other);
      await check(other).click();
      try {
        await expect.poll(() => readStatus).toBe(200);
        await confirm(next);
        await expect.poll(() => calls).toBe(2);
      } finally {
        deliver();
      }
      expect((await stale).status()).toBe(200);
      await expect(check(other)).toBeEnabled();
      await expect(other.getByRole('alert')).toContainText('请先检查上次注销的结果');
      await expect(open(other)).toBeDisabled();
      expect(calls).toBe(2);
    } finally {
      for (const release of held.values()) release();
    }
  });
}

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
