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
  await button('用手机号登录').click();
  await expect(page.getByRole('heading', { name: '手机号登录' })).toBeVisible();
  await expect(button('返回')).toHaveCount(1);
  const phone = page.getByLabel('手机号', { exact: true });
  await phone.fill('+86 199 0000 0007');
  await phone.press('Enter');
  expect(sends).toBe(0);
  await expect(button('同意并登录')).toBeDisabled();
  await button('发送验证码').click();
  await expect(page.getByText(/短信签名为【测试签名】/)).toBeVisible();
  await expect(page.getByRole('button', { name: /秒后重发/ })).toBeDisabled();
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
