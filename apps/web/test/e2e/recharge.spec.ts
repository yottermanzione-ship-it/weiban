import { BillingEndpoints, ScanPaymentEndpoints } from '@weiban/contracts';
import { expect, test } from './fixtures.js';

test.use({ hasTouch: true });

test('自定义充值在原行输入，提交时提示错误并按整数分报价', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route(`**${ScanPaymentEndpoints.options.path}`, (route) =>
    route.fulfill({ json: { enabled: false, monitorOnline: false, channels: [] } }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill('browser_other');
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await page.goto('/wallet/recharge');

  const custom = page.getByRole('button', { name: '自定义金额', exact: true });
  const submit = page.getByRole('button', { name: '联系管理员充值', exact: true });
  const preset = page.getByRole('button', { pressed: true }).first();
  await expect(preset).toBeVisible();
  const entry = await custom.boundingBox();
  await custom.focus();
  await custom.press('Enter');
  const input = page.getByRole('textbox', { name: '自定义金额' });
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute('placeholder', '最低5元');
  await expect(input).toHaveCSS('text-align', 'right');
  await expect(page.locator('.recharge-custom-value')).toHaveCSS('box-shadow', 'none');
  const field = await input.boundingBox();
  const price = await page.locator('button.recharge-tier .recharge-price').first().boundingBox();
  expect(entry).not.toBeNull();
  expect(field).not.toBeNull();
  expect(price).not.toBeNull();
  expect(Math.abs(field!.x + field!.width - price!.x - price!.width)).toBeLessThan(1);
  expect(field!.y).toBeGreaterThanOrEqual(entry!.y);
  expect(field!.y + field!.height).toBeLessThanOrEqual(entry!.y + entry!.height);

  const amountAlert = page.locator('.recharge-tiers').getByRole('alert');
  const submitPosition = await submit.boundingBox();
  for (const [amount, message] of [
    ['', '请输入充值金额'],
    ['4.99', '最低充值金额为 5 元'],
    ['5.123', '充值金额最多保留两位小数'],
    ['10000.01', '最高充值金额为 10,000 元'],
    ['5元', '请输入有效的充值金额'],
  ] as const) {
    await input.fill(amount);
    await expect(amountAlert).toHaveCount(0);
    await submit.click();
    await expect(amountAlert).toHaveText(message);
    expect(await submit.boundingBox()).toEqual(submitPosition);
    await expect(input).toHaveAttribute('aria-invalid', 'true');
  }

  await input.fill('5');
  const currency = page.locator('.recharge-currency');
  const singleDigit = await currency.boundingBox();
  await input.pressSequentially('.01');
  await expect(input).toHaveValue('5.01');
  const withDecimals = await currency.boundingBox();
  expect(singleDigit).not.toBeNull();
  expect(withDecimals).not.toBeNull();
  expect(withDecimals!.x).toBeLessThan(singleDigit!.x);
  await expect(amountAlert).toHaveCount(0);
  await expect(page.locator('.recharge-custom-value')).toHaveText('¥');
  await page.locator('.recharge-tiers').getByRole('button').first().click();
  await expect(input).toHaveCount(0);
  await expect(preset).toBeVisible();
  await custom.tap();
  await expect(input).toHaveValue('5.01');
  const quote = page.waitForResponse((response) =>
    response.url().endsWith(BillingEndpoints.quoteRecharge.path),
  );
  await input.press('Enter');
  const response = await quote;
  expect(response.request().postDataJSON()).toEqual({ amountFen: 501 });
  expect(response.ok()).toBe(true);
  await expect(page.getByText('充值金额对应 501 积分')).toBeVisible();
});
