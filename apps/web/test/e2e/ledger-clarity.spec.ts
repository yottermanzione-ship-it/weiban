import type { LedgerEntry } from '@weiban/contracts';
import { expect, test } from './fixtures.js';
import { loginUser } from './persona-ui.js';

test('积分钱包按实际入账来源显示，分页失败保留完整日合计，未关联角色不会查询虚构角色', async ({
  page,
}) => {
  await loginUser(page);
  const entry = (
    n: number,
    type: LedgerEntry['type'],
    pts: number,
    patch: Partial<LedgerEntry> = {},
  ): LedgerEntry => ({
    entryId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    type,
    points: pts,
    amountMicros: pts * 10000,
    balanceAfterMicros: 2530000,
    balanceAfterPoints: 253,
    createdAt: '2026-11-27T12:00:00.000Z',
    category: null,
    modelKey: null,
    characterId: null,
    note: null,
    ...patch,
  });
  const recharge = entry(1, 'admin_grant', 120, {
    creditSource: 'scan_recharge',
    note: '扫码充值',
  });
  const gift = entry(2, 'admin_grant', 150, {
    creditSource: 'membership_bonus',
    note: '开通 PRO+ 月卡赠送',
  });
  const fee = entry(3, 'charge', -17, { category: 'service' });
  let failNext = true;
  let leakedCursor = false;
  await page.route('**/api/v1/billing/ledger?*', async (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get('type') === 'topup') {
      if (query.has('cursor')) leakedCursor = true;
      return route.fulfill({ json: { items: [recharge, gift], nextCursor: null, tailDay: null } });
    }
    if (query.has('cursor')) {
      if (failNext) {
        failNext = false;
        return route.fulfill({
          status: 503,
          json: { error: { code: 'server_error', message: '暂时无法加载' } },
        });
      }
      return route.fulfill({ json: { items: [gift], nextCursor: null, tailDay: null } });
    }
    return route.fulfill({
      json: {
        items: [recharge, fee],
        nextCursor: 'next',
        tailDay: { date: '2026-11-27', count: 3, spentPoints: 17, addedPoints: 270 },
      },
    });
  });
  await page.goto('/ledger');
  await expect(page.getByText('扫码充值', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: /已显示 2\/3 笔.*消耗 17.*增加 270/ }),
  ).toBeVisible();
  await expect(page.getByText('未关联角色 · 服务费')).toBeVisible();
  await page.getByRole('button', { name: '查看更多' }).click();
  await expect(page.getByRole('button', { name: '重试' })).toBeVisible();
  await expect(page.getByText('扫码充值', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '重试' }).click();
  await expect(page.getByText('会员赠送', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: /显示 2\/3 笔/ })).toHaveCount(0);
  await page.getByRole('tab', { name: '增加' }).click();
  await expect(page.getByText('会员赠送', { exact: true })).toBeVisible();
  await expect(page.getByText('未关联角色 · 服务费')).toHaveCount(0);
  expect(leakedCursor).toBe(false);

  let invalidLookup = 0;
  page.on('request', (req) => {
    if (new URL(req.url()).pathname.includes('/characters/none')) invalidLookup++;
  });
  await page.route('**/api/v1/billing/usage-summary?*', (route) => {
    const group = new URL(route.request().url()).searchParams.get('groupBy');
    return route.fulfill({
      json: {
        rows: [
          {
            key: group === 'category' ? 'service' : 'none',
            amountMicros: 170000,
            points: 17,
            calls: 1,
          },
        ],
        totalMicros: 170000,
        totalPoints: 17,
      },
    });
  });
  await page.goto('/usage');
  await expect(page.getByText('未关联角色', { exact: true })).toBeVisible();
  await expect(page.getByText('服务费', { exact: true })).toBeVisible();
  await expect(page.getByText('积分 · 共 1 笔消耗')).toBeVisible();
  expect(invalidLookup).toBe(0);
});
