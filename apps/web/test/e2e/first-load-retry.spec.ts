import { expect, test } from './fixtures.js';
import { loginUser } from './persona-ui.js';

test('首屏读取失败只给一个重试入口，再次读取成功后清掉错误', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.35'));
  await loginUser(page, 'browser_avatar');
  for (const [url, endpoint, after] of [
    ['/moments', 'moments/feed', '暂时没有动态'],
    ['/me/moments', 'moments/me', '你还没有发过朋友圈'],
    ['/me/favorites', 'library/favorites', '还没有收藏'],
  ] as const) {
    const pattern = '**/api/v1/' + endpoint + '**';
    let count = 0;
    await page.route(pattern, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      count++;
      return count === 1
        ? route.fulfill({
            status: 503,
            json: {
              error: {
                code: 'internal_error',
                message: '暂时无法读取',
                requestId: 'local-first-read',
              },
            },
          })
        : route.fulfill({ json: { items: [], nextCursor: null } });
    });
    await page.goto(url);
    const retry = page.getByRole('button', { name: /重试/ });
    await expect(retry).toHaveCount(1);
    await expect(retry).toBeInViewport();
    await expect(page.getByText(after, { exact: true })).toHaveCount(0);
    expect(count).toBe(1);
    await retry.click();
    await expect(page.getByText(after, { exact: true })).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(count).toBe(2);
    await page.unroute(pattern);
  }
});
