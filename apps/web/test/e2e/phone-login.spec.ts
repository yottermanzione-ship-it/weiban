import { expect, test } from './fixtures.js';
// 页面只在点击后请求验证码。模拟供应商回复，不访问任何真实短信服务。
test('手机号登录的窄屏大字、返回与重复点击', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 690 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.35'));
  let sends = 0,
    verifies = 0;
  await page.route('**/api/v1/auth/phone/status', (route) =>
    route.fulfill({ json: { mode: 'aliyun', environment: 'test', signature: '测试签名' } }),
  );
  await page.route('**/api/v1/auth/phone/code', (route) => {
    sends++;
    expect(route.request().postDataJSON()).toEqual({ phone: '19900000007' });
    return route.fulfill({
      json: {
        challengeId: '019c0000-0000-7000-8000-000000000001',
        expiresInSeconds: 300,
        resendAfterSeconds: 60,
      },
    });
  });
  await page.route('**/api/v1/auth/phone/login', (route) => {
    verifies++;
    expect(route.request().postDataJSON()).toMatchObject({
      phone: '19900000007',
      code: '123456',
      challengeId: '019c0000-0000-7000-8000-000000000001',
    });
    return route.abort();
  });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.goto('/');
  await button('登录').click();
  await expect(page.getByRole('heading', { name: '手机号登录' })).toBeVisible();
  await expect(button('返回')).toHaveCount(1);
  const phone = page.getByLabel('手机号', { exact: true });
  await phone.fill('+86 199 0000 0007');
  await phone.press('Enter');
  expect(sends).toBe(0);
  await expect(button('同意并登录')).toBeDisabled();
  await button('发送验证码').click();
  await expect(page.getByText(/微伴验证码由【测试签名】代发。5 分钟内有效/)).toBeVisible();
  await expect(page.getByRole('button', { name: /秒后再试/ })).toBeDisabled();
  await page.getByLabel('验证码', { exact: true }).fill('123456');
  await button('同意并登录').click();
  await expect(page.getByRole('alert')).toBeVisible();
  expect(verifies).toBe(1);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);
  await phone.fill('19900000008');
  await expect(button('同意并登录')).toBeDisabled();
  await button('用微伴号登录').click();
  await expect(page.getByLabel('账号', { exact: true })).toBeVisible();
  expect(sends).toBe(1);
});
test('注册入口使用独立的注册流程，手机号无需先绑微伴号，切换用途会清空验证码', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 690 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.35'));
  let sends = 0,
    creates = 0,
    other = 0;
  await page.route('**/api/v1/auth/phone/**', async (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    if (path.endsWith('/status'))
      return route.fulfill({
        json: { mode: 'aliyun', environment: 'test', registration: true, signature: '测试签名' },
      });
    if (path.endsWith('/register/code')) {
      sends++;
      expect(req.postDataJSON()).toEqual({ phone: '19900004020' });
      return route.fulfill({
        json: {
          challengeId: '019c0000-0000-7000-8000-000000000002',
          expiresInSeconds: 300,
          resendAfterSeconds: 60,
        },
      });
    }
    if (path.endsWith('/register')) {
      creates++;
      const body = req.postDataJSON();
      expect(body).toMatchObject({
        phone: '19900004020',
        password: 'ui-case-0815',
        code: '123456',
        challengeId: '019c0000-0000-7000-8000-000000000002',
        device: { platform: 'web' },
      });
      expect(body).not.toHaveProperty('username');
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'conflict',
            message: '该手机号已绑定账号，请用手机号登录。',
            requestId: 'test-registration-conflict',
          },
        },
      });
    }
    other++;
    return route.abort();
  });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.goto('/');
  await button('注册').click();
  await expect(button('用微伴号注册')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '手机号注册' })).toBeVisible();
  await button('返回').click();
  await button('注册').click();
  await expect(page.getByRole('heading', { name: '手机号注册' })).toBeVisible();
  await page.getByLabel('手机号', { exact: true }).fill('19900004020');
  await expect(page.getByLabel('账号', { exact: true })).toHaveCount(0);
  await expect(button('下一步')).toBeDisabled();
  await expect(page.locator('input')).toHaveCount(2);
  await expect(button('用微伴号登录')).toBeVisible();
  expect(sends).toBe(0);
  await button('发送验证码').click();
  await expect(page.getByRole('button', { name: /秒后重发/ })).toBeDisabled();
  await page.getByLabel('验证码', { exact: true }).fill('123456');
  await expect(page.getByText(/微伴验证码由【测试签名】代发/)).toBeVisible();
  await button('下一步').click();
  expect(creates).toBe(0);
  await expect(button('同意并注册')).toBeDisabled();
  await page.getByLabel('密码', { exact: true }).fill('temporary');
  await button('返回').click();
  await expect(page.getByLabel('验证码', { exact: true })).toHaveValue('123456');
  await button('下一步').click();
  await expect(page.getByLabel('密码', { exact: true })).toHaveValue('');
  await page.getByLabel('密码', { exact: true }).fill('ui-case-0815');
  await button('同意并注册').click();
  await expect(page.getByRole('alert')).toContainText('已绑定账号');
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);
  await button('已有账号，登录').click();
  await expect(page.getByRole('heading', { name: '手机号登录' })).toBeVisible();
  await expect(page.getByLabel('验证码', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('密码', { exact: true })).toHaveCount(0);
  await expect(button('同意并登录')).toBeDisabled();
  await expect(page.getByRole('button', { name: /秒后再试/ })).toBeDisabled();
  await button('注册').click();
  await expect(page.getByLabel('密码', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('验证码', { exact: true })).toHaveValue('');
  await expect(page.getByRole('button', { name: /秒后重发/ })).toBeDisabled();
  expect({ sends, creates, other }).toEqual({ sends: 1, creates: 1, other: 0 });
});
test('未开放注册能力的旧站不能把手机号登录当作手机号注册', async ({ page }) => {
  await page.route('**/api/v1/auth/phone/status', (route) =>
    route.fulfill({ json: { mode: 'aliyun', environment: 'test', signature: '旧版' } }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: '注册', exact: true }).click();
  await expect(page.getByRole('heading', { name: '注册微伴号' })).toBeVisible();
  await expect(page.getByRole('button', { name: /用手机号/ })).toHaveCount(0);
  await page.getByRole('button', { name: '已有账号，登录' }).click();
  await expect(page.getByRole('heading', { name: '手机号登录' })).toBeVisible();
});

test('注册错码回到第一步，过期不再提交，找回密码与注册共用发码间隔', async ({ page }) => {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const field = (name: string) => page.getByLabel(name, { exact: true });
  let submits = 0;
  let sends = 0;
  await page.route('**/api/v1/auth/phone/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/status'))
      return route.fulfill({
        json: {
          mode: 'aliyun',
          environment: 'test',
          signature: null,
          registration: true,
          passwordReset: true,
        },
      });
    if (path.endsWith('/register/code')) {
      sends++;
      return route.fulfill({
        json: {
          challengeId: '019c0000-0000-7000-8000-000000000043',
          expiresInSeconds: 300,
          resendAfterSeconds: 60,
        },
      });
    }
    if (path.endsWith('/register')) {
      submits++;
      return route.fulfill({
        status: 400,
        json: {
          error: {
            code: 'bad_request',
            message: '验证码不正确或已过期，请重试',
            requestId: 'test',
          },
        },
      });
    }
    return route.abort();
  });
  await page.goto('/');
  await button('注册').click();
  await field('手机号').fill('19900004020');
  await button('发送验证码').click();
  await expect(page.getByText(/微伴验证码 5 分钟内有效/)).toBeVisible();
  await field('验证码').fill('123456');
  await button('下一步').click();
  await field('密码').fill('temporary-pass');
  await button('同意并注册').click();
  await expect(page.getByRole('alert')).toContainText('验证码不正确');
  await expect(field('验证码')).toHaveValue('');
  await field('验证码').fill('654321');
  await button('下一步').click();
  await expect(field('密码')).toHaveValue('');
  await field('密码').fill('temporary-pass');
  await page.clock.setFixedTime(new Date(Date.now() + 360000));
  await button('同意并注册').click();
  await expect(page.getByRole('alert')).toContainText('验证码已过期');
  await expect(button('下一步')).toBeDisabled();
  await page.clock.setFixedTime(new Date());
  await button('已有账号，登录').click();
  await button('找回密码').click();
  await expect(page.getByRole('button', { name: /秒后再试/ })).toBeDisabled();
  expect({ submits, sends }).toEqual({ submits: 1, sends: 1 });
});
