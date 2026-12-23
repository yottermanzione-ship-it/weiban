import { expect, test } from '@playwright/test';

for (const [width, scheme] of [
  [390, 'light'],
  [320, 'dark'],
] as const) {
  test(`小程序的 10 个圆形图标在 ${width}px 可辨认，搜索和整理共用同一图标`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 700 : 844 });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.addInitScript(() =>
      localStorage.setItem(
        'weiban:miniapps:recent',
        JSON.stringify([
          'reminders',
          'focus',
          'letters',
          'wishlist',
          'daily',
          'pets',
          'achievements',
          'cards',
        ]),
      ),
    );
    await page.route(/\/api\/v1\/(?:me\/)?client-logs$/, (r) => r.fulfill({ status: 204 }));
    await page.goto('/test/browser-fixtures/onboarding-live.html?start=miniapps');
    await expect(page.getByRole('heading', { name: '小程序', exact: true })).toBeVisible();
    await page.evaluate((s) => {
      document.documentElement.dataset.scheme = s;
      document.documentElement.style.setProperty('--wb-font-scale', s === 'dark' ? '1.35' : '1');
    }, scheme);
    const mine = page.locator('.miniapp-card:not(.miniapp-recent) [data-app]');
    await expect(mine).toHaveCount(10);
    await expect(mine.locator('svg.miniapp-art > circle:first-child[r="24"]')).toHaveCount(10);
    await expect(mine.locator('linearGradient')).toHaveCount(0);
    await page.evaluate(() => document.fonts.ready);
    const boxes = await mine.evaluateAll((items) =>
      items.map((item) => {
        const label = item.querySelector('small')!;
        const icon = item.querySelector('.miniapp-art')!.getBoundingClientRect();
        return {
          name: label.textContent,
          icon: icon.width,
          aspect: icon.width / icon.height,
          overflow: label.scrollWidth > label.clientWidth + 1,
        };
      }),
    );
    expect(boxes.filter((item) => item.icon !== 48 || item.overflow || item.aspect !== 1)).toEqual(
      [],
    );
    const pet = mine.filter({ hasText: '宠物' });
    const art = await pet.locator('svg').evaluate((e) => e.innerHTML);
    expect(
      await page.locator('.miniapp-recent [data-app="pets"] svg').evaluate((e) => e.innerHTML),
    ).toBe(art);
    await page.getByRole('button', { name: '整理', exact: true }).click();
    await expect(mine.first()).toHaveClass(/wiggle/);
    await page.getByRole('button', { name: '完成', exact: true }).click();
    await page.getByLabel('搜索小程序').fill('TA');
    const row = page.locator('.menu-row:has(.miniapp-art)').nth(1);
    await expect(row).toBeVisible();
    const offset = await row.evaluate((el) => {
      const label = el.querySelector('.menu-text')!.getBoundingClientRect();
      const inset = parseFloat(getComputedStyle(el, '::before').left);
      return label.x - el.getBoundingClientRect().x - inset;
    });
    expect(offset).toBeCloseTo(0, 1);
    await page.getByLabel('搜索小程序').fill('宠物');
    const match = page.locator('.menu-group .miniapp-art');
    await expect(match).toHaveCount(1);
    expect(await match.evaluate((e) => e.innerHTML)).toBe(art);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  });
}
