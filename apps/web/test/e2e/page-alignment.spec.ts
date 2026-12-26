import { test, expect } from './fixtures.js';
import { loginUser } from './persona-ui.js';

for (const [width, height, scale] of [
  [390, 844, 1],
  [320, 700, 1.35],
] as const) {
  test(`${width}px 顶栏居中、文字分栏切换不跳动，底部确认位置一致`, async ({ page }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width, height });
    await page.addInitScript(
      (value) => localStorage.setItem('weiban:font-scale', String(value)),
      scale,
    );
    await loginUser(page, 'browser_layout');
    await page.goto('/support');
    const nav = page.locator('header.nav-bar');
    await expect(nav).toHaveCSS('height', '56px');
    const title = (await nav.getByRole('heading', { name: '帮助与反馈' }).boundingBox())!;
    expect(title.x + title.width / 2).toBeCloseTo(width / 2, 0);
    const left = (await nav.locator('.back-arrow').boundingBox())!;
    expect(left.x).toBe(16);
    expect(left.y + left.height / 2).toBeCloseTo(28, 0);
    const feedback = nav.getByRole('link', { name: '反馈', exact: true });
    await expect(feedback).toHaveCSS('padding-right', '16px');
    await feedback.click();
    await expect(page).toHaveURL(/\/support\/new$/);
    for (const path of ['/groups/new', '/moments/new']) {
      await page.goto(path);
      const cancel = nav.getByRole('button', { name: '取消', exact: true });
      await expect(cancel).toBeVisible();
      const leftText = await cancel.evaluate((el) => {
        const text = document.createRange();
        text.selectNodeContents(el);
        return { x: text.getBoundingClientRect().x, height: el.getBoundingClientRect().height };
      });
      expect(leftText.x).toBe(16);
      expect(leftText.height).toBeGreaterThanOrEqual(44);
    }
    await page.goto('/plaza');
    const custom = nav.getByRole('tab', { name: '自定义角色' });
    await custom.click();
    const works = nav.getByRole('link', { name: '我发布的' });
    await expect(works).toBeVisible();
    const tab = (await custom.boundingBox())!;
    expect(tab.x + tab.width).toBeLessThanOrEqual((await works.boundingBox())!.x);
    await page.goto('/search');
    const records = page.getByRole('button', { name: '聊天记录', exact: true });
    await expect(records).toBeVisible();
    const spacing = await records.evaluate((el) => {
      const text = document.createRange();
      text.selectNodeContents(el);
      return text.getBoundingClientRect().x - el.getBoundingClientRect().x;
    });
    expect(spacing).toBeGreaterThanOrEqual(8);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.goto('/sticker-store');
    const tabs = nav.getByRole('tab');
    await expect(tabs).toHaveCount(2);
    await page.evaluate(() => document.fonts.ready);
    let originalLayout;
    for (const i of [0, 1]) {
      await page.evaluate(() => (document.documentElement.dataset.scheme = 'light'));
      await tabs.nth(i).click();
      await expect(tabs.nth(i)).toHaveCSS('font-weight', '600');
      await page.evaluate(() => (document.documentElement.dataset.scheme = 'dark'));
      await expect(tabs.nth(i)).toHaveCSS('font-weight', '500');
      await expect(tabs.nth(1 - i)).toHaveCSS('font-weight', '400');
      await page.evaluate(() => document.fonts.ready);
      const lines = await tabs.evaluateAll((buttons) =>
        buttons.map((b) => {
          const label = b.querySelector<HTMLElement>('.tab-label')!;
          const line = label.getBoundingClientRect();
          const box = b.getBoundingClientRect();
          const transform = new DOMMatrix(getComputedStyle(label).transform);
          return {
            layout: {
              x: box.x,
              y: box.y,
              width: box.width,
              height: box.height,
              lineTop: label.offsetTop,
              lineHeight: label.offsetHeight,
            },
            buttonCenter: box.y + box.height / 2,
            inkCenter: line.y + line.height / 2,
            scaleY: transform.d,
            overflow: b.scrollWidth > b.clientWidth || label.scrollWidth > label.clientWidth,
          };
        }),
      );
      // 切换时按钮和行盒不移动。视觉补偿仅作用于文字，不能拿补偿后的两段字做浮点全等比较。
      const layout = lines.map((line) => line.layout);
      originalLayout ??= layout;
      expect(layout).toEqual(originalLayout);
      expect(lines[0]!.layout.lineTop).toBe(lines[1]!.layout.lineTop);
      expect(lines[0]!.layout.lineHeight).toBe(lines[1]!.layout.lineHeight);
      for (const [index, line] of lines.entries()) {
        expect(line.buttonCenter).toBe(28);
        expect(line.overflow).toBe(false);
        const base = index === 0 ? 1.01 : 0.987;
        expect(line.scaleY).toBeCloseTo(base - (index === i ? 0.015 : 0), 4);
        expect(Math.abs(line.inkCenter - line.buttonCenter)).toBeLessThan(0.5);
      }
      expect(Math.abs(lines[0]!.inkCenter - lines[1]!.inkCenter)).toBeLessThan(0.5);
    }
    for (const [path, action] of [
      ['/profile/alias', '修改微伴号'],
      ['/profile/alias/edit', '确定'],
      ['/coming-soon/example', '返回'],
    ] as const) {
      await page.goto(path);
      const button = page.getByRole('button', { name: action, exact: true }).last();
      await expect(button).toBeVisible();
      const box = (await button.boundingBox())!;
      expect(box.width).toBe(184);
      expect(box.height).toBeGreaterThanOrEqual(48);
      expect(box.y + box.height).toBeCloseTo(height - 76, 0);
      expect(box.x + box.width / 2).toBe(width / 2);
    }
    await expect(nav.getByRole('heading')).toHaveText('暂未开放');
    await expect(page.getByText('该功能暂未开放', { exact: true })).toBeVisible();
    const lines = await page
      .locator('.empty-desc')
      .evaluate(
        (el) => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight),
      );
    expect(lines).toBeCloseTo(2, 1);
    await page.goto('/role-requests');
    const start = page.getByRole('link', { name: '提交新申请' });
    await expect(start).toBeVisible();
    expect((await start.boundingBox())!.width).toBe(184);
    expect((await start.boundingBox())!.y).toBeGreaterThan(
      (await page.getByText('我的申请', { exact: true }).boundingBox())!.y,
    );
    await start.click();
    await expect(page).toHaveURL(/\/role-requests\/new$/);
    await expect(page.locator('.action-footer > button.primary')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  });
}

test('顶部 47px 和底部 34px 安全区只计算一次，短页操作不遮挡', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', '使用 Chromium 安全区模拟');
  await loginUser(page, 'browser_layout');
  const client = await page.context().newCDPSession(page);
  await client.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34 } });
  for (const path of [
    '/support',
    '/play/reminders/new',
    '/profile/alias',
    '/coming-soon/example',
  ]) {
    await page.goto(path);
    const nav = page.locator('main > .nav-bar, main > .form-page-bar').first();
    await expect(nav).toHaveCSS('height', '103px');
    await page.waitForFunction(
      () =>
        !document.documentElement.hasAttribute('data-boot') &&
        !document.querySelector('#boot-splash'),
    );
    await expect.poll(async () => (await nav.boundingBox())?.y).toBe(0);
    const arrow = (await nav.locator('.back-arrow').boundingBox())!;
    expect(arrow.y + arrow.height / 2).toBeCloseTo(75, 0);
    if (path === '/support') {
      const button = (await nav.getByRole('link', { name: '反馈' }).boundingBox())!;
      expect(button.y + button.height / 2).toBeCloseTo(75, 0);
    }
    if (path === '/coming-soon/example' || path === '/profile/alias') {
      const box = (await page.locator('.action-footer .primary').boundingBox())!;
      expect(box.y + box.height).toBeCloseTo(page.viewportSize()!.height - 110, 0);
    }
  }
});

test('聊天首屏大字昵称居中，安全区不占用操作高度', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', '使用 Chromium 安全区模拟');
  await page.setViewportSize({ width: 320, height: 700 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.35'));
  await loginUser(page, 'browser_avatar');
  const client = await page.context().newCDPSession(page);
  await client.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34 } });
  await page
    .getByRole('link', { name: /测试陪伴角色/ })
    .first()
    .click();
  const header = page.locator('.wx-chat-head');
  const name = header.locator('.wx-chat-name');
  await expect(name).toHaveText('测试陪伴角色');
  await page.evaluate(() => document.fonts.ready);
  await expect(header).toHaveCSS('height', '103px');
  // 列表进入私聊是横向推入，等整条顶栏归位后再量文字和箭头。
  await expect
    .poll(async () => {
      const position = await header.boundingBox();
      return [position?.x, position?.y];
    })
    .toEqual([0, 0]);
  const box = (await header.locator('h1').boundingBox())!;
  expect(box.x + box.width / 2).toBeCloseTo(160, 0);
  expect(box.y + box.height / 2).toBeCloseTo(75, 0);
  expect(await name.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const arrow = (await header.locator('.back-arrow').boundingBox())!;
  expect(arrow.x).toBe(16);
  expect(arrow.y + arrow.height / 2).toBeCloseTo(75, 0);
  await header.getByRole('link', { name: '聊天信息' }).click();
  await expect(page).toHaveURL(/\/chat\/[^/]+\/settings$/);
});
