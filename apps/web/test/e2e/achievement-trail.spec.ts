import { expect, test, type Page } from './fixtures.js';
import { GrowthCardEndpoints, type Achievement } from '@weiban/contracts';
import { loginUser } from './persona-ui.js';

const endpoint = '**' + GrowthCardEndpoints.listAchievements.path;
const key = 'wb.seen.achievements.';
const obtained = '2025-01-02T03:04:05.000Z';
const record = (page: Page) =>
  page.evaluate((prefix) => {
    const name = Object.keys(localStorage).find((k) => k.startsWith(prefix));
    return name ? (JSON.parse(localStorage.getItem(name)!) as Record<number, string>) : null;
  }, key);
async function harness(page: Page) {
  const now = new Set<number>();
  let fail = false;
  const changed = () =>
    page.evaluate(() =>
      window.dispatchEvent(
        new CustomEvent('weiban:update', {
          detail: { type: 'data.changed', data: { section: 'achievements' } },
        }),
      ),
    );
  await page.route(endpoint, async (route) => {
    if (fail) return route.abort();
    const response = await route.fetch();
    const result = (await response.json()) as { items: Achievement[] };
    expect(result.items.some((a) => a.no === 34)).toBe(true);
    for (const a of result.items) a.unlockedAt = now.has(a.no) ? obtained : null;
    await route.fulfill({ response, json: result });
  });
  await loginUser(page);
  await expect.poll(() => record(page)).toEqual({});
  return {
    now,
    changed,
    fail: (value: boolean) => {
      fail = value;
    },
  };
}
test('同秒新增成就从发现、小程序和搜索都能找到，打开滚动到新项，返回才消点', async ({ page }) => {
  const fixture = await harness(page);
  fixture.now.add(34);
  await fixture.changed();
  const discover = page.locator('.tabbar a[href="/discover"]');
  await expect(discover.locator('.tab-dot')).toBeVisible();
  await discover.click();
  const entry = page.locator('[data-guide="miniapps-entry"]');
  await expect(entry.locator('.red-dot')).toBeVisible();
  await entry.click();
  const target = page.locator('[data-app="achievements"]').last();
  await expect(target.locator('.red-dot')).toBeVisible();
  const search = page.getByLabel('搜索小程序');
  await search.fill('成就');
  await expect(
    page.getByText('成就', { exact: true }).locator('..').locator('.red-dot'),
  ).toBeVisible();
  await search.fill('');
  await target.click();
  const cell = page.locator('.badge-cell[data-unread="34"]');
  await expect(cell).toBeFocused();
  await expect(cell).toBeInViewport({ ratio: 0.7 });
  await cell.click();
  await expect(page.getByRole('dialog')).toContainText('获得于');
  await page.getByRole('button', { name: '知道了' }).click();
  expect(await record(page)).toEqual({});
  await page.getByRole('button', { name: '关闭小程序' }).click();
  await expect.poll(() => record(page)).toEqual({ '34': obtained });
  await expect(target.locator('.red-dot')).toHaveCount(0);
  fixture.now.add(33);
  await fixture.changed();
  await expect(target.locator('.red-dot')).toBeVisible();
  await target.click();
  await expect(page.locator('.badge-cell[data-unread="33"]')).toBeFocused();
  await expect(cell).toHaveCount(0);
});
test('加载失败或直接离开不清空未读，重试后仍能定位', async ({ page }) => {
  const fixture = await harness(page);
  fixture.now.add(30);
  fixture.fail(true);
  await page.goto('/services/achievements');
  await expect(page.getByText('加载失败', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '关闭小程序' }).click();
  await expect(page).not.toHaveURL(/\/services\/achievements/);
  expect(await record(page)).toEqual({});
  await page.goto('/services/achievements');
  const retry = page.getByRole('button', { name: '重试', exact: true });
  await expect(retry).toBeVisible();
  fixture.fail(false);
  await retry.click();
  await expect(page.locator('.badge-cell[data-unread="30"]')).toBeFocused();
});
test('只消除确实出现在屏幕上的新成就，保留当前屏幕外的另一枚', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 570 });
  const fixture = await harness(page);
  fixture.now.add(1);
  fixture.now.add(34);
  await page.goto('/services/achievements');
  const first = page.locator('.badge-cell[data-unread="1"]');
  await expect(first).toBeFocused();
  await expect(page.locator('.badge-cell[data-unread="34"]')).not.toBeInViewport();
  await first.click();
  await page.getByRole('button', { name: '知道了' }).click();
  await page.getByRole('button', { name: '关闭小程序' }).click();
  await expect.poll(() => record(page)).toEqual({ '1': obtained });
  await page.goto('/services/achievements');
  await expect(page.locator('.badge-cell[data-unread="34"]')).toBeFocused();
});
