import { expect, test, type Page } from './fixtures.js';

const username = 'browser_chat_free_unpaid',
  password = 'correct horse battery';
const phone = '19900006201';
const ticket = 'a'.repeat(64);
const challengeId = '019c0000-0000-7000-8000-000000000021';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const field = (page: Page, name: string) => page.getByLabel(name, { exact: true });
async function setup(page: Page, state: { required: boolean; bound: boolean }) {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.25'));
  await page.route('**/api/v1/auth/phone/status', (route) =>
    route.fulfill({
      json: {
        mode: 'aliyun',
        environment: 'test',
        registration: true,
        passwordReset: true,
        signature: '演练',
        bindingPolicy: {
          requiredAt: '2027-01-06T16:00:00.000Z',
          required: state.required,
          secondsUntilRequired: state.required ? 0 : 600,
        },
      },
    }),
  );
  await page.route('**/api/v1/me/phone', (route) =>
    route.fulfill({ json: { maskedPhone: state.bound ? '199****6201' : null } }),
  );
  await page.goto('/');
  await button(page, '登录').click();
  await expect(page.getByRole('heading', { name: '手机号登录' })).toBeVisible();
  await button(page, '用微伴号登录').click();
  await field(page, '账号').fill(username);
  await field(page, '密码').fill(password);
  await button(page, '同意并登录').click();
}
test('绑号公告只给未绑定者，可跳转到原账号，绑定后不再出现', async ({ page }, info) => {
  const state = { required: false, bound: false };
  const actions: string[] = [];
  await page.route('**/api/v1/me/phone/*', async (route) => {
    const body = route.request().postDataJSON();
    if (route.request().url().endsWith('/code')) {
      actions.push('code');
      expect(body).toEqual({ phone, password });
      return route.fulfill({
        json: { challengeId, expiresInSeconds: 300, resendAfterSeconds: 60 },
      });
    }
    expect(body).toEqual({ challengeId, phone, code: '123456' });
    actions.push('bind');
    state.bound = true;
    return route.fulfill({ json: { maskedPhone: '199****6201' } });
  });
  await setup(page, state);
  const dialog = page.getByRole('dialog').filter({ hasText: '请绑定手机号' });
  await expect(dialog).toContainText('1月7日');
  await expect(dialog).toContainText('账号与安全');
  await page.screenshot({ path: info.outputPath('binding-notice.png') });
  await button(page, '去绑定').click();
  await expect(page).toHaveURL(/settings\/phone/);
  await expect(page.getByRole('heading', { name: '绑定手机号' })).toBeVisible();
  expect(actions).toEqual([]);
  await field(page, '手机号').fill(phone);
  await field(page, '密码').fill(password);
  await button(page, '发送验证码').click();
  await field(page, '验证码').fill('123456');
  await button(page, '确认绑定').click();
  await expect(page).toHaveURL(/settings\/security/);
  await expect(page.getByText('199****6201', { exact: true })).toBeVisible();
  await page.goto('/chat');
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(actions).toEqual(['code', 'bind']);
});
test('提醒可推迟，到期旧会话只能绑定或退出，换设备已绑刷新后放行', async ({ page }) => {
  const state = { required: false, bound: false };
  await setup(page, state);
  await button(page, '稍后再说').click();
  await page.goto('/settings/security');
  const row = page.getByRole('link', { name: /手机号.*去绑定/ });
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.getByRole('heading', { name: '绑定手机号' })).toBeVisible();
  await page.goto('/chat');
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await expect(page.getByText('请绑定手机号')).not.toBeVisible();
  state.required = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('heading', { name: '绑定手机号' })).toBeVisible();
  await expect(button(page, '退出登录')).toBeVisible();
  await expect(button(page, '返回')).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: '主导航' })).toHaveCount(0);
  state.bound = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
});
test('未绑定的密码登录需要本人点发码，密码和短期凭证不进入页面存储', async ({ page }, info) => {
  const state = { required: true, bound: false };
  const events: string[] = [];
  await page.route('**/api/v1/auth/login', (route) =>
    route.fulfill({
      status: 403,
      json: {
        error: {
          code: 'forbidden',
          requestId: 'fake',
          message: '请先绑定手机号',
          details: { reason: 'phone_binding_required' },
        },
      },
    }),
  );
  await page.route('**/api/v1/auth/phone/bind-login/code', async (route) => {
    events.push('challenge');
    expect(route.request().postDataJSON()).toEqual({ username, password, phone });
    return route.fulfill({
      json: { ticket, challengeId, expiresInSeconds: 300, resendAfterSeconds: 60 },
    });
  });
  await page.route('**/api/v1/auth/phone/bind-login', async (route) => {
    events.push('verified');
    expect(route.request().postDataJSON()).toEqual({
      ticket,
      challengeId,
      phone,
      code: '123456',
      device: expect.any(Object),
    });
    state.bound = true;
    // 仅测试站本机夹具提供普通账号登录结果。
    const session = await page.request.post('/api/v1/auth/login', {
      data: { username, password, device: route.request().postDataJSON().device, kind: 'app' },
    });
    expect(session.ok()).toBe(true);
    return route.fulfill({ response: session });
  });
  await setup(page, state);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('请先绑定手机号');
  await page.screenshot({ path: info.outputPath('binding-required.png') });
  await dialog.getByRole('button', { name: '去绑定' }).click();
  await expect(page.getByRole('heading', { name: '绑定手机号' })).toBeVisible();
  await expect(field(page, '密码')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('binding-form.png') });
  expect(events).toEqual([]);
  await field(page, '手机号').fill(phone);
  await button(page, '发送验证码').click();
  await expect(page.getByText(/微伴验证码由【演练】代发/)).toBeVisible();
  await field(page, '验证码').fill('123456');
  const saved = await page.evaluate(() =>
    JSON.stringify([localStorage, sessionStorage, history.state, location.href]),
  );
  for (const text of [phone, password, ticket, '123456']) expect(saved).not.toContain(text);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);
  await button(page, '绑定并登录').click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  expect(events).toEqual(['challenge', 'verified']);
});

test('4403 后复查失败保留限制和旧会话，重载不重连，重试并确认绑定才恢复', async ({ page }) => {
  let cut: () => Promise<void> = () => Promise.reject(Error('missing socket'));
  let sockets = 0;
  await page.routeWebSocket('**/api/v1/ws', (ws) => {
    sockets++;
    cut = () => ws.close({ code: 4403, reason: 'Phone binding required' });
  });
  const state = { required: false, bound: false };
  await setup(page, state);
  await button(page, '稍后再说').click();
  await expect.poll(() => sockets).toBe(1);
  await page.route('**/api/v1/auth/phone/status', (route) => route.abort('failed'));
  await cut();
  const exit = button(page, '退出登录');
  await expect(exit).toBeVisible();
  await expect(button(page, '重试')).toBeVisible();
  await expect(page.getByRole('navigation', { name: '主导航' })).toHaveCount(0);
  await page.reload();
  await expect(exit).toBeVisible();
  await expect(page.locator('#boot-splash')).toHaveCount(0, { timeout: 5000 });
  await expect(button(page, '重试')).toBeVisible();
  expect(sockets).toBe(1);
  await page.unroute('**/api/v1/auth/phone/status');
  await page.route('**/api/v1/auth/phone/status', (route) =>
    route.fulfill({
      json: {
        mode: 'aliyun',
        environment: 'test',
        signature: '演练',
        registration: true,
        bindingPolicy: {
          required: true,
          requiredAt: '2027-01-06T16:00:00.000Z',
          secondsUntilRequired: 0,
        },
      },
    }),
  );
  await button(page, '重试').click();
  await expect(page.getByRole('heading', { name: '绑定手机号' })).toBeVisible();
  expect(sockets).toBe(1);
  state.bound = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await expect.poll(() => sockets).toBe(2);
});
test('受保护接口明确要求绑号时，旧的绑定结果失效；退出不影响下个会话', async ({ page }) => {
  const state = { required: false, bound: true };
  await setup(page, state);
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await page.route(
    '**/api/v1/me/sessions',
    (route) =>
      route.fulfill({
        status: 403,
        json: {
          error: {
            code: 'forbidden',
            message: '请先绑定手机号',
            details: { reason: 'phone_binding_required' },
            requestId: 'fake',
          },
        },
      }),
    { times: 1 },
  );
  state.bound = false;
  await page.goto('/settings/security');
  await expect(button(page, '退出登录')).toBeVisible();
  await expect(page.getByRole('heading', { name: '绑定手机号' })).toBeVisible();
  await button(page, '退出登录').click();
  await expect(button(page, '登录')).toBeVisible();
  state.bound = true;
  await button(page, '登录').click();
  await button(page, '用微伴号登录').click();
  await field(page, '账号').fill('browser_other');
  await field(page, '密码').fill(password);
  await button(page, '同意并登录').click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await expect(button(page, '退出登录')).toHaveCount(0);
});

test('到期后首次核对绑定状态，即使查询未返回也不等待暂停的聊天同步', async ({ page }) => {
  const state = { required: false, bound: false };
  await setup(page, state);
  await button(page, '稍后再说').click();
  state.required = true;
  let syncs = 0;
  await page.route('**/api/v1/sync/**', (route) => {
    syncs++;
    return route.continue();
  });
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route('**/api/v1/me/phone', async (route) => {
    await pending;
    await route.fulfill({ json: { maskedPhone: null } });
  });
  try {
    const query = page.waitForRequest('**/api/v1/me/phone');
    await page.reload();
    await query;
    await expect(page.getByText('正在核对账号…')).toBeVisible();
    await expect(page.locator('#boot-splash')).toHaveCount(0, { timeout: 5000 });
    await expect(page.getByText('正在核对账号…')).toBeVisible();
    await expect(button(page, '退出登录')).toBeVisible();
    await expect(button(page, '重试')).toBeVisible();
    expect(syncs).toBe(0);
    await expect(page.getByRole('navigation', { name: '主导航' })).toHaveCount(0);
  } finally {
    resume();
  }
  await expect(page.getByRole('heading', { name: '绑定手机号' })).toBeVisible();
  await expect(button(page, '退出登录')).toBeVisible();
});

test('登录方式未返回时可切换微伴号，原账号要求绑定时重新读取策略', async ({ page }) => {
  let sends = 0;
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route('**/api/v1/auth/phone/status', async (route) => {
    await pending;
    return route.fulfill({
      status: 503,
      json: { error: { code: 'service_unavailable', message: '稍后再试', requestId: 'test' } },
    });
  });
  await page.route('**/api/v1/auth/login', (route) =>
    route.fulfill({
      status: 403,
      json: {
        error: {
          code: 'forbidden',
          requestId: 'test',
          message: '请先绑定手机号',
          details: { reason: 'phone_binding_required' },
        },
      },
    }),
  );
  await page.route('**/api/v1/auth/phone/bind-login/code', (route) => {
    sends++;
    return route.abort();
  });
  try {
    await page.goto('/');
    await button(page, '登录').click();
    await expect(page.getByText('正在打开…')).toBeVisible();
    await button(page, '用微伴号登录').click();
    await field(page, '账号').fill(username);
    await field(page, '密码').fill(password);
  } finally {
    resume();
  }
  await button(page, '同意并登录').click();
  await page.getByRole('dialog').getByRole('button', { name: '去绑定' }).click();
  await expect(button(page, '重新加载')).toBeVisible();
  await page.route('**/api/v1/auth/phone/status', (route) =>
    route.fulfill({
      json: { mode: 'aliyun', environment: 'test', signature: '演练', registration: true },
    }),
  );
  await button(page, '重新加载').click();
  await expect(field(page, '手机号')).toBeVisible();
  await expect(button(page, '绑定并登录')).toBeDisabled();
  expect(sends).toBe(0);
});
