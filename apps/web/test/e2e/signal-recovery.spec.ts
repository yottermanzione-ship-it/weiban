import { expect, test, type Page } from './fixtures.js';
import type { Announcement } from '@weiban/contracts';

const notice: Announcement = {
  announcementId: '019f7f00-0000-7000-8000-000000000099',
  title: '模拟公告已恢复',
  body: '此内容仅在本地测试中展示。',
  popup: false,
  pinned: false,
  platforms: [],
  startsAt: null,
  endsAt: null,
  publishedAt: '2026-12-17T00:00:00.000Z',
  updatedAt: '2026-12-17T00:00:00.000Z',
  readAt: null,
};

async function login(page: Page, account = 'browser_avatar') {
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill(account);
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
}

function holdResponse() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('permissions-onboarded', '1'));
  await page.goto('/');
});

for (const [name, viewport] of [
  ['手机', { width: 390, height: 844 }],
  ['桌面', { width: 1280, height: 900 }],
] as const) {
  test.describe(name, () => {
    test.use({ viewport });
    test('公告失败后留在原页重试，风暴期间不重复消费或回传日志故障', async ({ page }, testInfo) => {
      let reads = 0;
      let consumes = 0;
      let marks = 0;
      const reports: string[] = [];
      let recovered = false;
      await page.route('**/api/v1/announcements?*', async (route) => {
        reads++;
        if (!recovered) return route.abort('failed');
        return route.fulfill({
          json: { unreadCount: 1, items: [notice] },
        });
      });
      await page.route('**/api/v1/announcements/read', async (route) => {
        marks++;
        await route.fulfill({ status: 204 });
      });
      await page.route('**/api/v1/billing/ecology-insufficient-notice/consume', async (route) => {
        consumes++;
        await route.abort('failed');
      });
      await page.route('**/api/v1/**/client-logs', async (route) => {
        reports.push(route.request().postData() ?? '');
        await route.abort('failed');
      });
      await login(page);
      await page.getByRole('link', { name: '我', exact: true }).click();
      await page.getByRole('link', { name: '设置', exact: true }).click();
      await page.getByRole('link', { name: '关于微伴', exact: true }).click();
      await page.getByRole('link', { name: '公告', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('公告加载失败');
      await page.screenshot({ path: testInfo.outputPath('公告加载失败.png') });
      await page.evaluate(() => {
        for (let i = 0; i < 12; i++) {
          window.dispatchEvent(new Event('focus'));
          document.dispatchEvent(new Event('visibilitychange'));
          window.dispatchEvent(new Event('online'));
        }
        window.dispatchEvent(new Event('pagehide'));
      });
      await expect
        .poll(() => reports.filter((report) => report.includes('api_failure')).length)
        .toBeGreaterThan(0);
      expect(reads).toBe(1);
      expect(consumes).toBe(1);
      expect(reports.join('')).not.toMatch(
        /api\/v1\/(?:me\/)?client-logs|browser_avatar|correct horse battery|模拟公告已恢复/,
      );
      recovered = true;
      await page.getByRole('button', { name: '重试' }).click();
      await expect(page.getByText('模拟公告已恢复')).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect.poll(() => marks).toBe(1);
      expect(reads).toBe(2);
      expect(consumes).toBe(1);
      await page.screenshot({ path: testInfo.outputPath('公告恢复.png') });
    });

    test('额度提醒失败后跳过离线，下一次有效回前台只消费并展示一次', async ({ page }, testInfo) => {
      await page.clock.install();
      let consumes = 0;
      await page.route('**/api/v1/billing/ecology-insufficient-notice/consume', async (route) => {
        consumes++;
        if (consumes === 1) return route.abort('failed');
        return route.fulfill({
          json: {
            notice: {
              message: '合成数据 · 角色生态积分不足',
              insufficientSince: '2026-12-17T00:00:00.000Z',
            },
          },
        });
      });
      function foreground() {
        return page.evaluate(() => {
          window.dispatchEvent(new Event('focus'));
          document.dispatchEvent(new Event('visibilitychange'));
        });
      }
      const failed = page.waitForEvent('requestfailed', {
        predicate: (request) => request.url().endsWith('/ecology-insufficient-notice/consume'),
      });
      await login(page);
      await failed;
      // Simulate connectivity without blocking unrelated HTTP or changing account state.
      await page.evaluate(() =>
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false }),
      );
      await page.clock.fastForward(61_000);
      await foreground();
      expect(consumes).toBe(1);
      await page.evaluate(() => Reflect.deleteProperty(navigator, 'onLine'));
      await foreground();
      const notice = page.getByText('合成数据 · 角色生态积分不足');
      await expect(notice).toBeVisible();
      await foreground();
      await expect(notice).toHaveCount(1);
      expect(consumes).toBe(2);
      await page.screenshot({ path: testInfo.outputPath('额度提醒恢复.png') });
    });
  });
}

test('晚到的公告列表不会重新弹出刚读过的公告，后续合法重置仍可再提示', async ({ page }) => {
  await page.clock.install();
  let reads = 0;
  let marks = 0;
  const stale = holdResponse();
  const payload = { unreadCount: 1, items: [{ ...notice, popup: true }] };
  await page.route('**/api/v1/announcements?*', async (route) => {
    if (++reads !== 2) return route.fulfill({ json: payload });
    await stale.pending;
    // A visible change confirms the old snapshot has already been applied.
    await route.fulfill({
      json: { ...payload, items: [{ ...payload.items[0], title: '晚到快照里的旧未读' }] },
    });
  });
  await page.route('**/api/v1/announcements/read', (route) => {
    marks++;
    return route.fulfill({ status: 204 });
  });
  await login(page);
  const popup = page.getByRole('dialog', { name: notice.title });
  await expect(popup).toBeVisible();
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.clock.fastForward(16_000);
  await refresh();
  await expect.poll(() => reads).toBe(2);
  const mark = page.waitForResponse((response) => response.url().endsWith('/announcements/read'));
  await popup.getByRole('button', { name: '知道了' }).click();
  await mark;
  const staleResponse = page.waitForResponse((response) =>
    response.url().includes('/api/v1/announcements?'),
  );
  stale.release();
  await (await staleResponse).finished();
  await page.getByRole('link', { name: '我', exact: true }).click();
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.getByRole('link', { name: '关于微伴', exact: true }).click();
  await page.getByRole('link', { name: '公告', exact: true }).click();
  await expect(page.getByText('晚到快照里的旧未读')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(marks).toBe(1);
  // The list marks active announcements as read, so return before testing a real reset.
  await page.getByRole('button', { name: '返回', exact: true }).click();
  await page.clock.fastForward(16_000);
  await refresh();
  await expect.poll(() => reads).toBe(3);
  await expect(popup).toBeVisible();
});

test('会话切换后忽略旧公告和额度提醒的迟到回包', async ({ page }) => {
  const stale = holdResponse();
  let announcements = 0;
  let consumes = 0;
  let oldReplies = 0;
  await page.route('**/api/v1/announcements?*', async (route) => {
    const first = ++announcements === 1;
    if (first) await stale.pending;
    await route.fulfill({
      json: {
        unreadCount: Number(first),
        items: first ? [{ ...notice, popup: true, title: '旧会话合成公告' }] : [],
      },
    });
    if (first) oldReplies++;
  });
  await page.route('**/api/v1/billing/ecology-insufficient-notice/consume', async (route) => {
    const first = ++consumes === 1;
    if (first) await stale.pending;
    await route.fulfill({
      json: {
        notice: {
          message: first ? '旧会话合成提醒' : '当前会话合成提醒',
          insufficientSince: '2026-12-17T00:00:00.000Z',
        },
      },
    });
    if (first) oldReplies++;
  });
  await login(page);
  await expect.poll(() => [announcements, consumes]).toEqual([1, 1]);
  await page.getByRole('link', { name: '我', exact: true }).click();
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await page
    .getByRole('dialog', { name: '退出登录？' })
    .getByRole('button', { name: '退出登录', exact: true })
    .click();
  await login(page, 'browser_other');
  await expect.poll(() => [announcements, consumes]).toEqual([2, 2]);
  await expect(page.getByText('当前会话合成提醒')).toBeVisible();
  stale.release();
  await expect.poll(() => oldReplies).toBe(2);
  await page.getByRole('link', { name: '我', exact: true }).click();
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.getByRole('link', { name: '关于微伴', exact: true }).click();
  await page.getByRole('link', { name: '公告', exact: true }).click();
  await expect(page.getByText('暂时没有公告')).toBeVisible();
  await expect(page.getByText(/旧会话合成(公告|提醒)/)).toHaveCount(0);
});
