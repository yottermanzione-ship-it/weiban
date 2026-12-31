import { expect, test } from './fixtures.js';

test('找回密码先验证绑定手机，再录入两遍新密码。凭证不会在返回后保留', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 692 });
  const path = '/api/v1/auth/phone/';
  const phone = '19900005429';
  const challengeId = '019c0000-0000-7000-8000-000000000004';
  const ticket = 'a'.repeat(64);
  const actions: string[] = [];
  await page.route('**' + path + '**', async (route) => {
    const req = route.request();
    const op = new URL(req.url()).pathname.slice(path.length);
    if (op === 'status')
      return route.fulfill({
        json: {
          mode: 'aliyun',
          environment: 'test',
          signature: '测试签名',
          passwordReset: true,
          registration: true,
        },
      });
    actions.push(op);
    if (op === 'password/code') {
      expect(req.postDataJSON()).toEqual({ phone });
      return route.fulfill({
        json: { challengeId, expiresInSeconds: 300, resendAfterSeconds: 60 },
      });
    }
    if (op === 'password/verify') {
      expect(req.postDataJSON()).toEqual({ phone, challengeId, code: '123456' });
      return route.fulfill({ json: { ticket, validSeconds: 300 } });
    }
    if (op === 'password/reset') {
      expect(req.postDataJSON()).toEqual({
        phone,
        challengeId,
        ticket,
        password: 'sample-reset-1234',
        confirmation: 'sample-reset-1234',
      });
      return route.fulfill({ status: 204 });
    }
    return route.abort();
  });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const field = (name: string) => page.getByLabel(name, { exact: true });
  await page.goto('/');
  await button('登录').click();
  await button('找回密码').click();
  await expect(field('新密码')).toHaveCount(0);
  expect(actions).toEqual([]);
  await field('手机号').fill(phone);
  await button('发送验证码').click();
  await expect(page.getByText(/微伴验证码由【测试签名】代发。5 分钟内有效/)).toBeVisible();
  await expect(button('下一步')).toBeDisabled();
  await field('验证码').fill('123456');
  await button('下一步').click();
  await field('新密码').fill('sample-reset-1234');
  await field('确认密码').fill('sample-reset-5678');
  await button('确认修改').click();
  await expect(page.getByRole('alert')).toContainText('两次输入的密码不一致');
  expect(actions).toEqual(['password/code', 'password/verify']);
  const saved = await page.evaluate(() =>
    JSON.stringify([localStorage, sessionStorage, history.state, location.href]),
  );
  for (const text of [phone, ticket, 'sample-reset-1234', 'sample-reset-5678'])
    expect(saved).not.toContain(text);
  await field('确认密码').fill('sample-reset-1234');
  await button('确认修改').click();
  await expect(page.getByRole('heading', { name: '手机号登录' })).toBeVisible();
  await button('找回密码').click();
  await expect(field('手机号')).toHaveValue('');
  await expect(field('新密码')).toHaveCount(0);
  expect(actions).toEqual(['password/code', 'password/verify', 'password/reset']);
});
