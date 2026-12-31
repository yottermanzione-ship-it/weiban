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
  await button('返回修改手机号或验证码').click();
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
