import { expect, test } from '@playwright/test';

for (const width of [320, 390]) {
  test(`${width}px 文本榜单保留估价，切换后仅用勾选和读屏反馈`, async ({ page }) => {
    await page.setViewportSize({ width, height: 756 });
    await page.emulateMedia({ colorScheme: width === 320 ? 'dark' : 'light' });
    await page.goto('/test/browser-fixtures/web-feedback.html?page=rank');
    if (width === 320)
      await page.evaluate(() =>
        document.documentElement.style.setProperty('--wb-font-scale', '1.35'),
      );
    const rows = page.locator('.rank-row');
    const current = rows.filter({ hasText: '已排名模型' });
    const next = rows.filter({ hasText: '无数据模型' });
    await expect(current).toHaveAttribute('aria-pressed', 'true');
    await expect(current.locator('.rank-summary')).toHaveText('测试厂商 · 约 1.8 积分/条');
    await expect(next).toContainText('价格待估算');
    await expect(page.getByRole('link', { name: /Arena/ })).toBeVisible();
    const more = page.getByRole('button', { name: '榜单说明' });
    await more.press('Enter');
    await expect(page.getByRole('dialog', { name: '榜单说明' })).toContainText('下次回复生效');
    await page.keyboard.press('Tab');
    const close = page
      .getByRole('dialog', { name: '榜单说明' })
      .getByRole('button', { name: '关闭' });
    await expect(close).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(close).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await page.getByRole('tab', { name: '热门榜' }).click();
    await expect(page.getByRole('link', { name: /Arena/ })).toBeHidden();
    await next.click();
    await expect(page.getByRole('status')).toHaveText(/已保存/);
    await expect(page.getByText(/已保存/)).toHaveClass('sr-only');
    await expect(next).toHaveAttribute('aria-pressed', 'true');
    await expect(next.locator('.ink-brand')).toBeVisible();
    await expect(current).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.rank-row .ink-brand')).toHaveCount(1);
    expect(
      await rows.evaluateAll((nodes) => nodes.every((row) => row.scrollWidth <= row.clientWidth)),
    ).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  });
}

for (const width of [320, 390]) {
  test(`${width}px 长榜单滚到底后，分栏仍在顶栏下方，帮助和返回均可点`, async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    await page.setViewportSize({ width, height: width === 320 ? 700 : 844 });
    await page.goto('/test/browser-fixtures/web-feedback.html?page=rank&longRanking=1');
    await expect(page.locator('.rank-row')).toHaveCount(14);
    if (width === 320)
      await page.evaluate(() =>
        document.documentElement.style.setProperty('--wb-font-scale', '1.35'),
      );
    const bar = page.locator('.model-ranking .nav-bar');
    const tabs = page.getByRole('tablist');
    const help = bar.getByRole('button', { name: '榜单说明' });
    const back = bar.getByRole('button', { name: '返回' });
    for (const top of [0, 47]) {
      await cdp.send('Emulation.setSafeAreaInsetsOverride', {
        insets: { top, bottom: top ? 34 : 0 },
      });
      await expect(bar).toHaveCSS('height', `${56 + top}px`);
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
      const bottom = await bar.evaluate((el) => el.getBoundingClientRect().bottom);
      expect(await tabs.evaluate((el) => el.getBoundingClientRect().top)).toBeCloseTo(bottom, 0);
      for (const control of [help, back]) {
        expect(
          await control.evaluate((el) => {
            const { x, y, width, height } = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
          }),
        ).toBe(true);
      }
      await help.click();
      await expect(page.getByRole('dialog', { name: '榜单说明' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(help).toBeFocused();
      await expect(page.getByRole('tab', { name: '模型排行榜' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
    }
    await page.getByRole('tab', { name: '热门榜' }).click();
    await expect(page.getByRole('tab', { name: '热门榜' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await back.click();
    await expect(page.getByRole('heading', { name: '模型配置' })).toBeVisible();
    await cdp.detach();
  });
}

test('保存成功后回读断网仍按回执勾选，不会重复保存', async ({ page }) => {
  await page.goto('/test/browser-fixtures/web-feedback.html?page=rank&saveCase=offlineAfterSave');
  const next = page.getByRole('button', { name: /无数据模型/ });
  await next.click();
  await expect(page.getByRole('alert')).toHaveText('模型已保存，暂时无法刷新配置');
  await expect(next).toHaveAttribute('aria-pressed', 'true');
  await next.click();
  const saves = await page.evaluate(
    () => (window as unknown as { modelSaves: string[] }).modelSaves,
  );
  expect(saves).toEqual(['test/unknown']);
});

test('切换被拒时保留原选择，在出错的行内提示', async ({ page }) => {
  await page.goto('/test/browser-fixtures/web-feedback.html?page=rank&saveCase=rejected');
  const next = page.locator('.rank-row').filter({ hasText: '无数据模型' });
  await next.click();
  await expect(next.getByRole('alert')).toBeVisible();
  await expect(next).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.rank-row[aria-pressed=true]')).toHaveText(/已排名模型/);
  await expect(page.locator('.toast')).toHaveCount(0);
  await expect(page.getByText(/已保存/)).toHaveCount(0);
});
