import { devices, type Page } from '@playwright/test';
import sharp from 'sharp';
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

async function mockLongFeed(page: Page) {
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
}

test('朋友圈的同一封面随列表滚动，过分界才显示标题，深处返回仍能恢复', async ({ page }) => {
  await mockLongFeed(page);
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

async function mockTwoColorCover(page: Page) {
  const mediaId = '30000000-0000-4000-8000-000000000042';
  const png = await sharp(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400">' +
        '<rect width="200" height="400" fill="red"/>' +
        '<rect x="200" width="200" height="400" fill="blue"/></svg>',
    ),
  )
    .png()
    .toBuffer();
  await page.route('**/api/v1/me/profile', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), nickname: '我', momentsCoverMediaId: mediaId },
    });
  });
  await page.route('**/api/v1/media/' + mediaId, (route) =>
    route.fulfill({
      json: {
        mediaId,
        purpose: 'moments_cover',
        mimeType: 'image/png',
        sizeBytes: png.length,
        width: 400,
        height: 400,
        url: new URL('/two-color-cover.png', page.url()).href,
        createdAt: '2026-12-03T00:00:00Z',
        urlExpiresAt: '2030-01-01T00:00:00Z',
      },
    }),
  );
  await page.route('**/two-color-cover.png', (route) =>
    route.fulfill({ contentType: 'image/png', body: png }),
  );
}

// Examine actual web content pixels under the navigation controls. A browser screenshot
// does not include the iPhone system clock or its background.
async function readTopCoverPixels(page: Page) {
  const width = await page.evaluate(() => innerWidth);
  const row = await page.screenshot({ clip: { x: 0, y: 4, width, height: 1 }, scale: 'css' });
  return [
    ...(await sharp(row)
      .resize(2, 1, { fit: 'fill', kernel: 'nearest' })
      .removeAlpha()
      .raw()
      .toBuffer()),
  ];
}

for (const mode of ['iPhone 主屏幕', 'iPhone 浏览器', '安卓应用'] as const) {
  test.describe(mode, () => {
    const installedApple = mode === 'iPhone 主屏幕';
    test.use({
      serviceWorkers: 'block',
      userAgent:
        mode === '安卓应用'
          ? devices['Pixel 7'].userAgent + ' WeibanShell/3.0.0'
          : devices['iPhone 15 Pro'].userAgent,
      colorScheme: 'light',
      reducedMotion: 'reduce',
    });

    test('彩色照片在导航后方可见，顶部颜色随展开、收起和返回切换', async ({ page }) => {
      if (installedApple) {
        await page.addInitScript(() => {
          Object.defineProperty(navigator, 'standalone', { value: true });
        });
      }
      await login(page);
      await mockTwoColorCover(page);
      await mockLongFeed(page);
      await page.goto('/me');
      await expect(page.locator('.me-head')).toBeVisible();
      await expect(page.locator('html')).not.toHaveAttribute('data-boot', /.*/);

      // Observe each actual assignment, including transient colors overwritten within one frame.
      const writes = await page.evaluateHandle(() => {
        const values: string[] = [];
        const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!;
        const write = meta.setAttribute.bind(meta);
        meta.setAttribute = (name, value) => {
          if (name === 'content' && document.documentElement.dataset.backdrop === 'moments') {
            values.push(value);
          }
          write(name, value);
        };
        return values;
      });
      await page.getByRole('link', { name: '朋友圈', exact: true }).click();
      const feed = page.locator('.moments-feed');
      const nav = feed.locator('.nav-bar');
      const list = feed.getByRole('list', { name: '朋友圈', exact: true });
      const meta = page.locator('meta[name="theme-color"]').first();
      await expect(list.getByText('合成滚动测试 0', { exact: true })).toBeVisible();
      await feed
        .getByRole('img', { name: '朋友圈封面' })
        .evaluate((img: HTMLImageElement) => img.decode());
      // For the fixture nickname 我, the preset starts at #9A8C98 under a 5% black shade.
      const firstCoverColor = 'rgb(146, 133, 144)';
      expect((await writes.jsonValue())[0]).toBe(firstCoverColor);
      await expect(meta).not.toHaveAttribute('content', firstCoverColor);
      expect(await writes.jsonValue()).not.toContain('#EDEDED');
      const photoTint = await meta.getAttribute('content');
      expect(photoTint).toMatch(/^rgb\(/);
      const expandedNav = installedApple ? photoTint! : 'rgba(0, 0, 0, 0)';
      await expect(nav).toHaveCSS('background-color', expandedNav);
      const colors = await readTopCoverPixels(page);
      expect(colors[0]).toBeGreaterThan(200);
      expect(colors[2]).toBeLessThan(30);
      expect(colors[3]).toBeLessThan(30);
      expect(colors[5]).toBeGreaterThan(200);

      await list.evaluate((el) => {
        el.scrollTop = 520;
      });
      await expect(nav.getByRole('heading', { name: '朋友圈' })).toBeVisible();
      await expect(nav).toHaveCSS('background-color', 'rgb(255, 255, 255)');
      await expect(meta).toHaveAttribute('content', '#FFFFFF');
      await list.evaluate((el) => {
        el.scrollTop = 0;
      });
      await expect(nav.getByRole('heading', { name: '朋友圈' })).toHaveCount(0);
      await expect(nav).toHaveCSS('background-color', expandedNav);
      await expect(meta).toHaveAttribute('content', photoTint!);
      expect(await readTopCoverPixels(page)).toEqual(colors);

      await nav.getByRole('button', { name: '返回' }).click();
      await expect(page.locator('html')).toHaveAttribute('data-backdrop', 'me');
      await expect(meta).toHaveAttribute('content', '#FFFFFF');
      await page.getByRole('link', { name: '通讯录', exact: true }).click();
      await expect(meta).toHaveAttribute('content', '#EDEDED');
      await writes.dispose();
    });
  });
}
