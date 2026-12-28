import { expect, test } from '@playwright/test';
import sharp from 'sharp';

test('直连开启时原图标记只随主动点开的大图发出，列表只请求一张微伴缩图', async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'userAgent', { value: 'WeibanShell/3 WeibanPublicPhotos/1' }),
  );
  const calls: string[] = [];
  const body = await sharp({
    create: { width: 90, height: 180, channels: 3, background: '#7ebea1' },
  })
    .png()
    .toBuffer();
  await page.route('**/api/v1/client-logs', (route) => route.fulfill({ status: 204 }));
  await page.route('https://**/*', (route) => {
    const u = new URL(route.request().url());
    calls.push(u.hostname + u.search);
    return route.fulfill({
      body,
      contentType: 'image/png',
      headers: { 'Access-Control-Allow-Origin': '*' },
    });
  });
  await page.goto('/test/browser-fixtures/moments-prices.html?photos&tall&native');
  const tile = page.locator('.remote-photo');
  await expect
    .poll(() => tile.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(90);
  expect(calls).toEqual(['app.weiban.online?token=fixtureMini']);
  await tile.getByRole('button', { name: '查看图片' }).click();
  await expect
    .poll(() => calls.filter((c) => c.includes('wb=1')))
    .toEqual(['app.weiban.online?token=fixtureMain&wb=1']);
  expect(calls.filter((c) => !c.startsWith('app.weiban.online?'))).toHaveLength(0);
});

for (const width of [320, 390]) {
  test(`微博单张横竖原比例、九张混排，仅看大图时取大图，失效可看原帖 ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const calls: string[] = [];
    await page.route('**/api/v1/client-logs', (route) => route.fulfill({ status: 204 }));
    await page.route('**/test-photo/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      calls.push(path);
      const index = Number(path.split('/')[2]!.slice(-1));
      if (index === 8) return route.fulfill({ status: 404, body: 'unavailable' });
      const w = path.endsWith('/large') ? 560 : 90;
      const h = page.url().includes('wide') || index === 1 ? w / 2 : index === 0 ? w * 2 : w;
      const body = await sharp({
        create: { width: w, height: h, channels: 3, background: '#418978' },
      })
        .png()
        .toBuffer();
      return route.fulfill({ status: 200, contentType: 'image/png', body });
    });
    const base = '/test/browser-fixtures/moments-prices.html?photos';
    for (const orientation of ['tall', 'wide']) {
      calls.length = 0;
      await page.goto(base + '&' + orientation);
      const photo = page.locator('.remote-photo');
      await expect(photo.locator('img')).toHaveJSProperty('complete', true);
      await expect
        .poll(() => photo.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBe(90);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatch(/\/thumb$/);
      const rect = (await photo.boundingBox())!;
      expect(rect.width / rect.height).toBeCloseTo(orientation === 'wide' ? 2 : 0.5, 1);
      await expect(photo.locator('img')).toHaveCSS('object-fit', 'contain');
      await photo.getByRole('button', { name: '查看图片' }).click();
      await expect.poll(() => calls.filter((r) => r.endsWith('/large')).length).toBe(1);
      const original = page.locator(
        '.viewer-stage .viewer-image img:not(.viewer-thumb-placeholder)',
      );
      await expect(original).toBeVisible();
      await expect
        .poll(() => original.evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBe(560);
      await page.keyboard.press('Escape');
      await expect(page.locator('.viewer-stage')).toHaveCount(0);
    }
    calls.length = 0;
    await page.goto(base);
    const photos = page.locator('.remote-photo');
    await expect(photos).toHaveCount(9);
    await photos.last().scrollIntoViewIfNeeded();
    const source = page.getByRole('link', { name: '配图暂不可用，查看微博原帖' });
    await expect(source).toHaveAttribute('href', 'https://weibo.com/1/test');
    await expect(source).toBeVisible();
    await expect(source).toHaveCSS('display', 'flex');
    expect(calls.every((c) => c.endsWith('/thumb'))).toBe(true);
    const tiles = await photos.evaluateAll((nodes) =>
      nodes.map((n) => {
        const { left, right, width, height } = n.getBoundingClientRect();
        return {
          left,
          right,
          width,
          height,
          fit: n.querySelector('img')
            ? getComputedStyle(n.querySelector('img')!).objectFit
            : 'contain',
        };
      }),
    );
    for (const t of tiles) {
      expect(t.left).toBeGreaterThanOrEqual(0);
      expect(t.right).toBeLessThanOrEqual(width);
      expect(t.fit).toBe('contain');
      expect(t.height).toBeGreaterThanOrEqual(44);
    }
    await photos.nth(3).getByRole('button').click();
    await expect(page.getByText('4 / 9')).toBeVisible();
  });
}
