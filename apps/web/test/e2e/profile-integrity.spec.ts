import { expect, test, type Page } from './fixtures.js';
import {
  BillingEndpoints,
  MembershipOfferEndpoints,
  ScanPaymentEndpoints,
} from '@weiban/contracts';

const unavailable = {
  status: 503,
  json: {
    error: {
      code: 'service_unavailable',
      message: '暂时无法读取',
      requestId: 'fixture-unavailable',
    },
  },
};
const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
async function signIn(page: Page) {
  await page.goto('/');
  await button(page, '登录').click();
  await page.getByLabel('账号', { exact: true }).fill('browser_layout');
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await button(page, '同意并登录').click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
}

test('充值区分未读到、未开放、设备离线、无渠道和已开放，二次核对失败不下单', async ({ page }) => {
  await signIn(page);
  let stage = 0,
    orders = 0;
  await page.route('**' + ScanPaymentEndpoints.options.path, (r) =>
    stage === 0
      ? r.fulfill(unavailable)
      : r.fulfill({
          json: {
            enabled: stage > 1,
            monitorOnline: stage > 2,
            channels: stage === 3 ? [] : ['wechat'],
          },
        }),
  );
  await page.route('**' + ScanPaymentEndpoints.create.path, (r) => {
    if (r.request().method() === 'POST') {
      orders++;
      return r.abort();
    }
    return r.continue();
  });
  await page.goto('/wallet/recharge');
  await expect(button(page, '暂时无法确认支付方式')).toBeDisabled();
  await expect(page.getByText(/联系管理员充值/)).toHaveCount(0);
  for (const text of ['在线支付暂未开放', '收款设备暂时离线', '暂时没有可用支付方式', '扫码充值']) {
    const reload = button(page, stage === 0 ? '重试' : '重新查询');
    stage++;
    await reload.click();
    if (stage === 4) await expect(button(page, text)).toBeEnabled();
    else await expect(button(page, text)).toBeDisabled();
  }
  stage = 0;
  await button(page, '扫码充值').click();
  await expect(page.getByRole('dialog').getByText('暂时无法确认支付方式')).toBeVisible();
  await expect(button(page, '微信扫码付款')).toHaveCount(0);
  stage = 4;
  await button(page, '重新查询').click();
  await expect(button(page, '微信扫码付款')).toBeEnabled();
  expect(orders).toBe(0);
});

test('会员按分显示价格，支付能力未知时不起单', async ({ page }) => {
  await signIn(page);
  let online = false;
  await page.route('**' + ScanPaymentEndpoints.options.path, (r) =>
    online
      ? r.fulfill({ json: { enabled: true, monitorOnline: true, channels: ['alipay'] } })
      : r.fulfill(unavailable),
  );
  await page.route('**' + MembershipOfferEndpoints.getOffer.path, async (r) => {
    const response = await r.fetch();
    const data = await response.json();
    data.plans[0].priceFen = 4799;
    data.plans[0].firstPriceFen = 4799;
    await r.fulfill({ response, json: data });
  });
  await page.goto('/membership');
  const plan = page.locator('.membership-page .recharge-tier').first();
  await expect(plan).toContainText('¥47.99');
  await expect(plan).toBeDisabled();
  await expect(page.getByText(/联系管理员/)).toHaveCount(0);
  online = true;
  await button(page, '重试').click();
  await plan.click();
  await expect(page.getByRole('dialog')).toContainText('¥47.99');
});

test('余额未知时不能注销，钱包只对真实欠费显示“积分不足”', async ({ page }) => {
  await signIn(page);
  let error = true,
    points = 10;
  await page.route('**' + BillingEndpoints.getWallet.path, async (r) => {
    if (error) return r.fulfill(unavailable);
    const response = await r.fetch(),
      json = await response.json();
    Object.assign(json, {
      availablePoints: points,
      balancePoints: points,
      balanceMicros: points * 10000,
      availableMicros: points * 10000,
      hasRecharged: false,
      lowBalanceThresholdPoints: 500,
    });
    return r.fulfill({ response, json });
  });
  await page.goto('/settings/delete-account');
  await expect(page.getByText(/无法确认剩余积分/)).toBeVisible();
  await expect(button(page, '注销账号')).toBeDisabled();
  error = false;
  await button(page, '重试').click();
  await expect(button(page, '注销账号')).toBeEnabled();
  await expect(page.getByText(/剩余积分/)).toContainText('10');
  for (const balance of [10, 0, -1]) {
    points = balance;
    await page.goto('/wallet');
    await expect(page.locator('.wallet-number')).toHaveText(points < 0 ? '−1' : String(points));
    await expect(page.getByText('积分不足', { exact: true })).toHaveCount(points < 0 ? 1 : 0);
  }
});
