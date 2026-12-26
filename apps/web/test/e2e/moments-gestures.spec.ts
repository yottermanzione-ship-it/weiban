import { devices, type CDPSession, type Locator, type Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { loginUser } from './persona-ui.js';

const mediaId = '30000000-0000-4000-8000-000000000001';
const fixtureDate = '2026-12-03T00:00:00Z';

async function prepareTimeline(page: Page) {
  let lastPage = 0;
  await page.route('**/api/v1/moments/feed*', async (route) => {
    const cursor = Number(new URL(route.request().url()).searchParams.get('cursor') ?? 0);
    lastPage = Math.max(lastPage, cursor);
    const items = Array.from({ length: 10 }, (_, index) => {
      const i = cursor * 10 + index;
      return {
        postId: '10000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
        author: { kind: 'user', refId: '20000000-0000-4000-8000-000000000001' },
        text: '手势验证 ' + i + '。' + '这是一条换行的合成动态。'.repeat(i % 8),
        images: i % 4 === 1 ? [{ mediaId, width: null, height: null }] : [],
        link: null,
        visibility: null,
        likes: [],
        comments: [],
        likedByMe: false,
        createdAt: fixtureDate,
      };
    });
    await route.fulfill({ json: { items, nextCursor: cursor < 6 ? String(cursor + 1) : null } });
  });
  await page.route('**/api/v1/media/' + mediaId, async (route) => {
    await route.fulfill({
      json: {
        mediaId,
        purpose: 'moments_image',
        mimeType: 'image/png',
        sizeBytes: 68,
        width: 1,
        height: 1,
        url: new URL('/gesture-preview.png', page.url()).href,
        createdAt: fixtureDate,
        urlExpiresAt: '2030-01-01T00:00:00Z',
      },
    });
  });
  await page.route('**/gesture-preview.png', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKMMAAAAASUVORK5CYII=',
        'base64',
      ),
    });
  });
  await loginUser(page);
  await page.goto('/moments');
  const feed = page.locator('.moments-feed');
  const list = feed.getByRole('list', { name: '朋友圈', exact: true });
  await expect(list.getByText('手势验证 0。', { exact: true })).toBeVisible();
  await expect(page.locator('#boot-splash')).toBeHidden();
  return { list, nav: feed.locator('.nav-bar'), lastPage: () => lastPage };
}

function scrollTop(list: Locator) {
  return list.evaluate((elt) => {
    if (!(elt instanceof HTMLElement)) throw new Error('朋友圈缺少 HTML 列表');
    for (let node: HTMLElement | null = elt; node; node = node.parentElement) {
      if (
        node.scrollHeight > node.clientHeight &&
        /auto|scroll/.test(getComputedStyle(node).overflowY)
      )
        return node.scrollTop;
    }
    throw new Error('朋友圈没有可滚动的内容区');
  });
}

/** Send input through the browser compositor so hit testing chooses the scroll container. */
async function drag(session: CDPSession, x: number, fromY: number, toY: number, measure?: Locator) {
  const point = (y: number) => [{ x, y, radiusX: 4, radiusY: 4, force: 1 }];
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(fromY) });
  // 前一次甩动可能仍在合成线程上滚动。按住导航栏取消惯性，等本帧提交，
  // 再取反向拖动的起点；不改动滚动位置，也不等反向移动后再取样。
  if (measure) {
    await measure.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  }
  const start = measure ? await scrollTop(measure) : undefined;
  for (let step = 1; step <= 6; step++) {
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: point(fromY + ((toY - fromY) * step) / 6),
    });
    await new Promise((resolve) => setTimeout(resolve, 12));
  }
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  return start;
}

test.use({ hasTouch: true, viewport: { width: 402, height: 812 }, deviceScaleFactor: 1 });

test('相机和返回在封面上是白色，跨入正文后跟随正文颜色', async ({ page }) => {
  const { nav } = await prepareTimeline(page);
  const feed = page.locator('.moments-feed');
  const back = nav.getByRole('button', { name: '返回' });
  const camera = nav.getByRole('button', { name: '发朋友圈' });
  await expect(back).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect(camera).toHaveCSS('color', 'rgb(255, 255, 255)');
  await feed.evaluate((el) => {
    const cover = el.querySelector('.moments-cover')!;
    const scroller = el.querySelector('.virtual-list')!;
    scroller.scrollTop = cover.getBoundingClientRect().height - 10;
  });
  await expect(feed).toHaveAttribute('data-controls', 'body');
  await expect(feed).toHaveAttribute('data-header', 'cover');
  await expect(back).not.toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect(camera).toHaveCSS('color', await back.evaluate((el) => getComputedStyle(el).color));
  await expect(camera).toHaveCSS('filter', 'none');
});

test('朋友圈来回甩动，手指从标题与导航留白开始也能正常带动列表', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', '触摸输入使用 Chromium CDP');
  const { list, nav, lastPage } = await prepareTimeline(page);
  const session = await page.context().newCDPSession(page);
  await expect(list).toHaveCSS('overscroll-behavior-y', 'none');
  await expect
    .poll(() =>
      list.evaluate((root) => {
        const edge = getComputedStyle(document.documentElement)
          .getPropertyValue('--wb-cover-edge')
          .trim();
        return !!edge && getComputedStyle(root).backgroundColor === edge;
      }),
    )
    .toBe(true);
  for (const x of [201, 89, 201]) {
    await drag(session, 198, 670, 170);
    await expect.poll(() => scrollTop(list)).toBeGreaterThan(370);
    await expect(nav.getByRole('heading', { name: '朋友圈' })).toBeVisible();
    const bounds = (await nav.boundingBox())!;
    const navY = Math.round(bounds.y + bounds.height / 2);
    const before = await drag(session, x, navY, navY + 225, list);
    if (before === undefined) throw new Error('未取到反向拖动起点');
    expect(before).toBeGreaterThan(370);
    await expect.poll(() => scrollTop(list)).toBeLessThan(before - 60);
  }
  await expect.poll(lastPage).toBeGreaterThan(0);
  await nav.getByRole('button', { name: '发朋友圈' }).click();
  await expect(page.getByRole('menuitem', { name: '从相册选择' })).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await nav.getByRole('button', { name: '返回' }).click();
  await expect(page.locator('.moments-feed')).toHaveCount(0);
});

test.describe('可绘制的苹果安全区', () => {
  test.use({ userAgent: devices['iPhone 15 Pro'].userAgent, isMobile: true });
  test('收起后的朋友圈标题位于系统保留区下方，已经内缩的页面不会再留一道空白', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', '用 Chromium 的安全区环境变量控制两种显示布局');
    const session = await page.context().newCDPSession(page);
    const safeArea = (top: number) =>
      session.send('Emulation.setSafeAreaInsetsOverride', {
        insets: { top, bottom: 34, left: 0, right: 0 },
      });
    await safeArea(62);
    const { nav, list } = await prepareTimeline(page);
    await drag(session, 180, 680, 120);
    await expect.poll(() => scrollTop(list)).toBeGreaterThan(370);
    const title = nav.getByRole('heading', { name: '朋友圈', exact: true });
    await expect(title).toBeVisible();
    const titleTop = async () => (await title.boundingBox())!.y;
    await expect.poll(titleTop).toBeGreaterThanOrEqual(62);
    await safeArea(0);
    await expect.poll(titleTop).toBeLessThan(56);
    await expect(title).toHaveCSS('filter', 'none');
  });
});
