import { devices, type Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

async function login(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill('browser_user');
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  const welcome = page.getByRole('heading', { name: 'TA 该怎么称呼你？' });
  await expect(welcome.or(page.getByRole('navigation', { name: '主导航' }))).toBeVisible();
  if (await welcome.isVisible()) {
    await page.getByLabel('昵称', { exact: true }).fill('布局检查');
    await page.getByRole('button', { name: '下一步', exact: true }).click();
    await page.getByRole('button', { name: /测试陪伴角色/ }).click();
    await expect(page).toHaveURL(/\/chat\//);
  }
}

test('四个主页顶部对齐且我页同步白色系统栏', async ({ page }) => {
  await page.addInitScript(() => {
    const messages: unknown[] = [];
    Object.assign(window, {
      nativeThemes: messages,
      weibanDevice: {
        onmessage: null,
        postMessage(raw: string) {
          messages.push(JSON.parse(raw));
        },
      },
    });
  });
  await login(page);
  await page.goto('/chat');
  await expect(page.locator('.chat-list-head')).toBeVisible();
  await expect.poll(async () => (await page.locator('.chat-list-head').boundingBox())?.y).toBe(0);
  await page.getByRole('link', { name: '通讯录', exact: true }).click();
  await expect(page).toHaveURL(/\/contacts$/);
  await expect(page.getByRole('heading', { name: '通讯录', exact: true })).toBeVisible();
  await expect.poll(async () => (await page.locator('.nav-bar').boundingBox())?.y).toBe(0);
  await page.getByRole('link', { name: '发现', exact: true }).click();
  // Both pages have .nav-bar: wait for the destination before measuring, not the old header.
  await expect(page).toHaveURL(/\/discover$/);
  await expect(page.getByRole('heading', { name: '发现', exact: true })).toBeVisible();
  await expect.poll(async () => (await page.locator('.nav-bar').boundingBox())?.y).toBe(0);
  await page.getByRole('link', { name: '我', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-backdrop', 'me');
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll('meta[name="theme-color"]')).map((x) =>
          x.getAttribute('content'),
        ),
      ),
    )
    .toContain('#FFFFFF');
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { nativeThemes: { type: string; surface?: string }[] }).nativeThemes
            .filter((x) => x.type === 'theme')
            .at(-1)?.surface,
      ),
    )
    .toBe('white');
  await page.getByRole('link', { name: '通讯录', exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
      ),
    )
    .toBe('#EDEDED');
  await page.goto('/settings');
  await expect(page.getByRole('button', { name: '检查更新', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '更新版本', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '更新版本', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).click();
});

test.describe('苹果网页顶部', () => {
  test.use({
    userAgent: devices['iPhone 15 Pro'].userAgent,
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  test('个人页和系统着色衔接，朋友圈保留导航位置，离开封面恢复页面颜色', async ({ page }) => {
    await login(page);
    await page.goto('/me');
    await expect(page.locator('.app-shell')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(page.locator('.me-head')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(page.locator('.me-head')).toHaveCSS('position', 'sticky');
    await expect(page.locator('.me-page')).toHaveCSS('background-color', 'rgb(237, 237, 237)');
    await page.getByRole('link', { name: '朋友圈', exact: true }).click();
    const cover = page.locator('.moments-cover');
    await expect(cover).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-backdrop', 'moments');
    const geometry = await page.locator('.moments-feed').evaluate((feed) => {
      const rect = (s: string) => feed.querySelector(s)!.getBoundingClientRect();
      return {
        top: rect('.moments-cover').top,
        back: [rect('.nav-bar-back').left, rect('.nav-bar-back').top],
        camera: [
          innerWidth - rect('.nav-bar-side.end button').right,
          rect('.nav-bar-side.end button').top,
        ],
        edge: getComputedStyle(document.documentElement).getPropertyValue('--wb-cover-edge').trim(),
      };
    });
    expect(geometry.top).toBe(0);
    expect(geometry.back).toEqual([0, 0]);
    expect(geometry.camera).toEqual([4, 4]);
    await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute(
      'content',
      geometry.edge,
    );
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-backdrop', 'me');
    await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute(
      'content',
      '#FFFFFF',
    );
  });
});

test('朋友圈的同一封面随列表滚动，过分界才显示标题，深处返回仍能恢复', async ({ page }) => {
  await page.route('**/api/v1/moments/feed*', (route) =>
    route.fulfill({
      json: {
        items: Array.from({ length: 36 }, (_, i) => ({
          postId: '10000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
          author: { kind: 'user', refId: '20000000-0000-4000-8000-000000000001' },
          text: '合成滚动测试 ' + i,
          images: [],
          link: null,
          visibility: null,
          likes: [],
          comments: [],
          likedByMe: false,
          createdAt: '2026-12-03T00:00:00Z',
        })),
        nextCursor: null,
      },
    }),
  );
  await login(page);
  await page.goto('/moments');
  const feed = page.locator('.moments-feed');
  const nav = feed.locator('.nav-bar');
  const title = nav.getByRole('heading', { name: '朋友圈', exact: true });
  const list = feed.getByRole('list', { name: '朋友圈', exact: true });
  const cover = feed.locator('.moments-cover');
  await expect(list.getByText('合成滚动测试 0', { exact: true })).toBeVisible();
  const camera = nav.getByRole('button', { name: '发朋友圈' });
  const button = await camera.boundingBox();
  const edge = () => page.locator('meta[name="theme-color"]').first().getAttribute('content');
  await expect(page.locator('html')).not.toHaveAttribute('data-boot', /.*/);
  await expect.poll(edge).toMatch(/^rgb\(/);
  const initial = await edge();
  const threshold = (await cover.boundingBox())!.height;
  const scroll = (y: number) =>
    list.evaluate((el, at) => {
      el.scrollTop = at;
    }, y);
  await scroll(threshold - 10);
  await expect.poll(async () => (await cover.boundingBox())?.y).toBe(-(threshold - 10));
  await expect(nav).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(title).toHaveCount(0);
  await expect.poll(edge).not.toBe(initial);
  expect(await camera.boundingBox()).toEqual(button);
  await scroll(threshold + 2);
  await expect(title).toBeVisible();
  await expect(nav).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect.poll(edge).toBe('#FFFFFF');
  await scroll(3500);
  await expect(cover).not.toBeInViewport();
  await expect(title).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-backdrop', 'moments');
  expect(await camera.boundingBox()).toEqual(button);
  await camera.click();
  await expect(page.getByRole('menuitem', { name: '从相册选择' })).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await scroll(0);
  await expect(title).toHaveCount(0);
  await expect.poll(edge).toBe(initial);
  expect(await camera.boundingBox()).toEqual(button);
});
