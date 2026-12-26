import { expect, test, type Page } from '@playwright/test';
const fixture = '/test/browser-fixtures/onboarding-live.html?page=tabs';
const content = (page: Page) => page.locator('.route-frame > .route-content');
async function ready(page: Page) {
  await page.goto(fixture);
  await expect(content(page).locator('.contacts-count')).toHaveText('80 个朋友');
}
async function top(page: Page, value: number) {
  return page.evaluate((y) => {
    window.scrollTo({ top: y, behavior: 'instant' });
    return window.scrollY;
  }, value);
}
async function expectTop(page: Page, value: number) {
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeCloseTo(value, 0);
}
function tab(page: Page, name: string) {
  return page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name, exact: true });
}

test('通讯录下滑后切到发现：朋友圈从顶部完整显示，不继承通讯录偏移', async ({ page }) => {
  await ready(page);
  expect(await top(page, 1200)).toBeGreaterThan(1100);
  await tab(page, '发现').click();
  await expectTop(page, 0);
  await expect(content(page).getByRole('link', { name: '朋友圈', exact: true })).toBeInViewport({
    ratio: 1,
  });
});
test('通讯录和发现分别记住本页位置，来回切换互不污染', async ({ page }) => {
  await ready(page);
  await top(page, 950);
  await tab(page, '发现').click();
  await expectTop(page, 0);
  const own = await top(page, 60);
  expect(own).toBeGreaterThan(10);
  await tab(page, '通讯录').click();
  await expectTop(page, 950);
  await tab(page, '发现').click();
  await expectTop(page, own);
});
test('切到微伴仍固定标题栏，聊天虚拟列表保持自己的滚动', async ({ page }) => {
  await ready(page);
  await top(page, 1400);
  await tab(page, '微伴').click();
  await expectTop(page, 0);
  await expect(content(page).locator('.chat-list-head')).toBeInViewport({ ratio: 1 });
  const list = content(page).locator('.virtual-list');
  await expect(list).toBeVisible();
  await list.evaluate((element) => {
    element.scrollTop = 600;
  });
  await tab(page, '发现').click();
  await expectTop(page, 0);
  await tab(page, '微伴').click();
  await expectTop(page, 0);
  // Route restoration only writes window coordinates, never the inner message/conversation list.
  await expect(content(page).locator('.chat-list-head')).toBeInViewport({ ratio: 1 });
});
test('从通讯录打开二级页后返回，恢复通讯录原位置', async ({ page }) => {
  await ready(page);
  await top(page, 900);
  const visible = await content(page)
    .locator('.contact-row')
    .evaluateAll((rows) =>
      rows.findIndex((row) => {
        const box = row.getBoundingClientRect();
        return box.top > 90 && box.bottom < window.innerHeight - 80;
      }),
    );
  expect(visible).toBeGreaterThanOrEqual(0);
  const before = await page.evaluate(() => window.scrollY);
  await content(page).locator('.contact-row').nth(visible).click();
  await expect(content(page).getByRole('heading', { name: '角色资料' })).toBeVisible();
  await expectTop(page, 0);
  await top(page, 350);
  await page.evaluate(() => (window as unknown as { tabFixtureBack(): void }).tabFixtureBack());
  await expect(content(page).locator('.contacts-count')).toHaveText('80 个朋友');
  await expectTop(page, before);
});

for (const nativeInert of [true, false]) {
  test(`退场副本不会抢走焦点，快速返回仍可操作（${nativeInert ? '原生 inert' : '旧 WebView'}）`, async ({
    page,
  }) => {
    if (!nativeInert) {
      await page.addInitScript(() => Reflect.deleteProperty(HTMLElement.prototype, 'inert'));
    }
    await page.goto('/test/browser-fixtures/route-motion.html');
    await expect(content(page).getByRole('heading', { name: '列表' })).toBeVisible();
    expect(await page.evaluate(() => 'inert' in HTMLElement.prototype)).toBe(nativeInert);
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));

    const detail = content(page).getByRole('link', { name: '打开详情' });
    await detail.evaluate((link) => (link as HTMLElement).click());
    const picture = page.locator('.route-picture');
    const copy = picture.locator('a[href="/detail"]');
    await expect(copy).toBeAttached();
    await expect(picture).toHaveAttribute('aria-hidden', 'true');
    await expect(copy).toHaveCSS('pointer-events', 'none');
    const takesFocus = await copy.evaluate((link) => {
      (link as HTMLElement).focus();
      return document.activeElement === link;
    });
    expect(takesFocus).toBe(false);
    if (!nativeInert) await expect(copy).toHaveAttribute('tabindex', '-1');
    await page.keyboard.press('Tab');
    expect(await picture.evaluate((element) => element.contains(document.activeElement))).toBe(
      false,
    );

    const back = content(page).getByRole('button', { name: '返回', exact: true });
    const field = content(page).getByRole('textbox', { name: '备注' });
    await field.fill('合成输入');
    await expect(field).toHaveValue('合成输入');
    await back.focus();
    await expect(back).toBeFocused();
    await back.press('Enter');
    await expect(detail).toBeAttached();
    await expect(picture).toHaveCount(1);
    await expect(picture).toContainText('详情页');
    await detail.focus();
    await expect(detail).toBeFocused();
    await page.clock.runFor(250);
    await expect(picture).toHaveCount(0);
    await expect(detail).toBeFocused();
  });
}

test('桌面宽屏切换Tab也隔离窗口滚动，页面刷新不沿用上一页偏移', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await ready(page);
  await top(page, 1700);
  await tab(page, '发现').click();
  await expectTop(page, 0);
  await expect(content(page).getByRole('link', { name: '朋友圈', exact: true })).toBeInViewport({
    ratio: 1,
  });
  await ready(page);
  await expectTop(page, 0);
});
