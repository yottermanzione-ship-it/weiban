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

async function openAbout(page: Page) {
  await page.getByRole('link', { name: /^(有新内容 )?我$/ }).click();
  await page.getByRole('link', { name: /^(有新内容 )?设置( 有新内容)?$/ }).click();
  await page.getByRole('link', { name: /^(有新内容 )?关于微伴( 有新内容)?$/ }).click();
}

function foreground(page: Page) {
  return page.evaluate(() => {
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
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
    test('检查普通编辑过的公告后，等用户手动重试才再次写入', async ({ page }, testInfo) => {
      let reads = 0;
      let writes = 0;
      const edited = {
        ...notice,
        title: '合成公告普通编辑',
        updatedAt: '2026-12-17T00:01:00.000Z',
      };
      await page.route('**/api/v1/announcements?*', (route) =>
        route.fulfill({ json: { unreadCount: 1, items: [++reads === 1 ? notice : edited] } }),
      );
      await page.route('**/api/v1/announcements/read', (route) => {
        expect(route.request().postDataJSON()).toEqual({
          announcementIds: [notice.announcementId],
        });
        return ++writes === 1 ? route.abort('failed') : route.fulfill({ status: 204 });
      });
      await login(page);
      await openAbout(page);
      await page.getByRole('link', { name: '公告' }).click();
      await expect(page.getByRole('alert')).toHaveText('已读结果未知，请先检查。');
      await page.getByRole('button', { name: '检查已读状态' }).click();
      await expect(page.getByText(edited.title)).toBeVisible();
      await expect(page.getByRole('alert')).toHaveText('有公告仍未读。');
      expect(reads).toBe(2);
      expect(writes).toBe(1);
      await page.screenshot({ path: testInfo.outputPath('普通编辑后等待手动已读.png') });
      await page.getByRole('button', { name: '重试标记已读' }).click();
      await expect(page.getByRole('alert')).toHaveCount(0);
      expect(writes).toBe(2);
      await page.getByRole('button', { name: '返回', exact: true }).click();
      const entry = page.getByRole('link', { name: '公告' });
      await expect(entry).toBeVisible();
      await expect(entry.locator('[aria-label="有新内容"]')).toHaveCount(0);
    });

    test('拒绝已读会保留未读红点，手工重试成功才清除', async ({ page }, testInfo) => {
      await page.clock.install();
      let reads = 0;
      let marks = 0;
      const refresh = holdResponse();
      const rejection = holdResponse();
      const getFirst = name === '桌面';
      await page.route('**/api/v1/announcements?*', async (route) => {
        const n = ++reads;
        if (n === 2) await refresh.pending;
        await route.fulfill({
          json: {
            unreadCount: 1,
            items: [{ ...notice, popup: true, body: n === 2 ? '第二次列表仍未读' : notice.body }],
          },
        });
      });
      await page.route('**/api/v1/announcements/read', async (route) => {
        if (++marks > 1) return route.fulfill({ status: 204 });
        await rejection.pending;
        await route.fulfill({
          status: 403,
          json: {
            error: {
              code: 'forbidden',
              message: 'SYNTHETIC_REJECTION_CANARY',
              requestId: 'fixture-read-rejected',
            },
          },
        });
      });
      await login(page);
      const popup = page.getByRole('dialog', { name: notice.title });
      await expect(popup).toBeVisible();
      await page.clock.fastForward(16_000);
      await foreground(page);
      await expect.poll(() => reads).toBe(2);
      await popup.getByRole('button', { name: '知道了' }).click();
      await expect(popup.getByRole('button', { name: '知道了' })).toBeDisabled();
      if (getFirst) {
        refresh.release();
        await expect(popup.getByText('第二次列表仍未读')).toBeVisible();
        expect(marks).toBe(1);
      }
      rejection.release();
      await expect(popup.getByRole('alert')).toHaveText('公告仍未读，可重试或稍后处理。');
      if (!getFirst) {
        refresh.release();
        await expect(popup.getByText('第二次列表仍未读')).toBeVisible();
      }
      await expect(page.getByText('SYNTHETIC_REJECTION_CANARY')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('公告已读被拒绝.png') });
      await popup.getByRole('button', { name: '稍后' }).click();
      await openAbout(page);
      const entry = page.getByRole('link', { name: '公告' });
      await expect(entry.locator('[aria-label="有新内容"]')).toHaveCount(1);
      await entry.click();
      await expect(page.getByRole('alert')).toHaveText('有公告仍未读。');
      await page.clock.fastForward(16_000);
      await foreground(page);
      await expect(page.getByText(notice.body)).toBeVisible();
      await expect(popup).toHaveCount(0);
      expect(marks).toBe(1);
      await page.getByRole('button', { name: '重试标记已读' }).click();
      await expect(page.getByRole('alert')).toHaveCount(0);
      expect(marks).toBe(2);
      await page.getByRole('button', { name: '返回', exact: true }).click();
      await expect(entry).toBeVisible();
      await expect(entry.locator('[aria-label="有新内容"]')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('重试后清除未读.png') });
    });

    test('已读回执丢失后先查服务器，确认已读时不再提交', async ({ page }, testInfo) => {
      let reads = 0;
      let marks = 0;
      const writeApplied = name === '手机';
      await page.route('**/api/v1/announcements?*', (route) => {
        const read = ++reads > 1 && writeApplied;
        return route.fulfill({
          json: {
            unreadCount: read ? 0 : 1,
            items: [{ ...notice, readAt: read ? notice.updatedAt : null }],
          },
        });
      });
      await page.route('**/api/v1/announcements/read', (route) => {
        return ++marks === 1 ? route.abort('failed') : route.fulfill({ status: 204 });
      });
      await login(page);
      await openAbout(page);
      const entry = page.getByRole('link', { name: '公告' });
      await expect(entry.locator('[aria-label="有新内容"]')).toHaveCount(1);
      await entry.click();
      await expect(page.getByRole('alert')).toHaveText('已读结果未知，请先检查。');
      expect(marks).toBe(1);
      await page.screenshot({ path: testInfo.outputPath('公告已读回执未知.png') });
      await page.getByRole('button', { name: '检查已读状态' }).click();
      if (!writeApplied) {
        await expect(page.getByRole('alert')).toHaveText('有公告仍未读。');
        expect(marks).toBe(1);
        await page.getByRole('button', { name: '重试标记已读' }).click();
      }
      await expect(page.getByRole('alert')).toHaveCount(0);
      expect(reads).toBe(2);
      expect(marks).toBe(writeApplied ? 1 : 2);
      await page.getByRole('button', { name: '返回' }).click();
      await expect(entry).toBeVisible();
      await expect(entry.locator('[aria-label="有新内容"]')).toHaveCount(0);
    });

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
    if (++reads === 1) return route.fulfill({ json: payload });
    if (reads === 3)
      return route.fulfill({
        json: {
          unreadCount: 1,
          items: [{ ...payload.items[0], updatedAt: '2026-12-17T00:05:00.000Z' }],
        },
      });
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

test('公告列表先返回旧未读，之后成功已读的回执仍清除弹窗和红点', async ({ page }) => {
  await page.clock.install();
  let reads = 0;
  let marks = 0;
  const refresh = holdResponse();
  const mark = holdResponse();
  await page.route('**/api/v1/announcements?*', async (route) => {
    const first = ++reads === 1;
    if (!first) await refresh.pending;
    await route.fulfill({
      json: {
        unreadCount: 1,
        items: [
          {
            ...notice,
            popup: true,
            body: first ? notice.body : '新收到的列表显示旧未读',
          },
        ],
      },
    });
  });
  await page.route('**/api/v1/announcements/read', async (route) => {
    marks++;
    await mark.pending;
    await route.fulfill({ status: 204 });
  });
  await login(page);
  const popup = page.getByRole('dialog', { name: notice.title });
  await expect(popup).toBeVisible();
  await page.clock.fastForward(16_000);
  await foreground(page);
  await expect.poll(() => reads).toBe(2);
  await popup.getByRole('button', { name: '知道了' }).click();
  refresh.release();
  await expect(popup.getByText('新收到的列表显示旧未读')).toBeVisible();
  await expect(popup.getByRole('button', { name: '知道了' })).toBeDisabled();
  expect(marks).toBe(1);
  mark.release();
  await expect(popup).toHaveCount(0);
  await openAbout(page);
  const entry = page.getByRole('link', { name: '公告' });
  await expect(entry).toBeVisible();
  await expect(entry.locator('[aria-label="有新内容"]')).toHaveCount(0);
});

test('列表先返回编辑和新公告，迟到的拒绝仍只拦住同一 ID', async ({ page }) => {
  await page.clock.install();
  const posted = holdResponse();
  const edited = { ...notice, title: '普通编辑未读公告', updatedAt: '2026-12-17T00:01:00.000Z' };
  const added = {
    ...notice,
    title: '同时出现的新公告',
    announcementId: '019f7f00-0000-7000-8000-000000000100',
  };
  let reads = 0;
  const writes: string[][] = [];
  await page.route('**/api/v1/announcements?*', (route) => {
    const items = ++reads === 1 ? [notice] : [edited, added];
    return route.fulfill({ json: { unreadCount: items.length, items } });
  });
  await page.route('**/api/v1/announcements/read', async (route) => {
    writes.push(route.request().postDataJSON().announcementIds);
    if (writes.length > 1) return route.fulfill({ status: 204 });
    await posted.pending;
    return route.fulfill({
      status: 403,
      json: {
        error: { code: 'forbidden', message: 'synthetic', requestId: 'edited-read-rejected' },
      },
    });
  });
  await login(page);
  await openAbout(page);
  await page.getByRole('link', { name: '公告' }).click();
  await expect.poll(() => writes).toEqual([[notice.announcementId]]);
  await page.clock.fastForward(16_000);
  await foreground(page);
  await expect(page.getByText(edited.title)).toBeVisible();
  await expect(page.getByText(added.title)).toBeVisible();
  await expect.poll(() => writes).toEqual([[notice.announcementId], [added.announcementId]]);
  posted.release();
  await expect(page.getByRole('alert')).toHaveText('有公告仍未读。');
  await page.getByRole('button', { name: '重试标记已读' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(writes).toEqual([
    [notice.announcementId],
    [added.announcementId],
    [notice.announcementId],
  ]);
});

for (const getFirst of [true, false]) {
  test(`修订变化与旧 204 交错时先核对服务端已读（${getFirst ? '列表先到' : '204 先到'}）`, async ({
    page,
  }) => {
    await page.clock.install();
    const refresh = holdResponse();
    const posted = holdResponse();
    const original = { ...notice, popup: true };
    const edited = { ...original, title: '旧已读期间编辑', updatedAt: '2026-12-17T00:01:00.000Z' };
    let reads = 0;
    let writes = 0;
    await page.route('**/api/v1/announcements?*', async (route) => {
      const n = ++reads;
      if (n === 2) await refresh.pending;
      const item = n === 1 ? original : { ...edited, readAt: n > 2 ? edited.updatedAt : null };
      return route.fulfill({ json: { unreadCount: item.readAt ? 0 : 1, items: [item] } });
    });
    await page.route('**/api/v1/announcements/read', async (route) => {
      writes++;
      await posted.pending;
      return route.fulfill({ status: 204 });
    });
    await login(page);
    const initialPopup = page.getByRole('dialog', { name: original.title });
    await initialPopup.getByRole('button', { name: '知道了' }).click();
    await expect.poll(() => writes).toBe(1);
    await page.clock.fastForward(16_000);
    await foreground(page);
    await expect.poll(() => reads).toBe(2);
    const editedPopup = page.getByRole('dialog', { name: edited.title });
    if (getFirst) {
      refresh.release();
      await expect(editedPopup.getByRole('button', { name: '知道了' })).toBeDisabled();
      posted.release();
    } else {
      posted.release();
      await expect(initialPopup).toHaveCount(0);
      refresh.release();
    }
    await expect(editedPopup.getByRole('alert')).toHaveText('已读结果未知，请先检查。');
    await editedPopup.getByRole('button', { name: '检查已读状态' }).click();
    await expect(editedPopup).toHaveCount(0);
    expect(reads).toBe(3);
    expect(writes).toBe(1);
  });
}

for (const stateAtExpiry of ['可见且在线', '隐藏', '离线'] as const) {
  test(`冷却内的恢复信号只合并一次，到期页面${stateAtExpiry}`, async ({ page }) => {
    await page.clock.install();
    let consumes = 0;
    const firstFailure = page.waitForEvent('requestfailed', {
      predicate: (request) => request.url().endsWith('/ecology-insufficient-notice/consume'),
    });
    await page.route('**/api/v1/billing/ecology-insufficient-notice/consume', (route) => {
      if (++consumes === 1) return route.abort('failed');
      return route.fulfill({
        json: { notice: { message: '合成额度提醒已恢复', insufficientSince: notice.updatedAt } },
      });
    });
    await login(page);
    await firstFailure;
    await page.clock.fastForward(10_000);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      for (let i = 0; i < 5; i++) window.dispatchEvent(new Event('focus'));
    });
    expect(consumes).toBe(1);
    await page.evaluate((state) => {
      if (state === '隐藏')
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      if (state === '离线')
        Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    }, stateAtExpiry);
    await page.clock.fastForward(51_000);
    if (stateAtExpiry !== '可见且在线') {
      expect(consumes).toBe(1);
      await page.evaluate(() => {
        Reflect.deleteProperty(document, 'visibilityState');
        Reflect.deleteProperty(navigator, 'onLine');
      });
      await foreground(page);
    }
    await expect(page.getByText('合成额度提醒已恢复')).toBeVisible();
    expect(consumes).toBe(2);
    await page.clock.fastForward(120_000);
    await expect(page.getByText('合成额度提醒已恢复')).toHaveCount(0);
    expect(consumes).toBe(2);
  });
}

test('另一端在冷却期间消费提醒，到期检查不重放旧提醒', async ({ page }) => {
  await page.clock.install();
  let consumes = 0;
  const quotaNotice = {
    message: '另一端已收到的合成额度提醒',
    insufficientSince: notice.updatedAt,
  };
  let consumedElsewhere = false;
  await page.route('**/api/v1/billing/ecology-insufficient-notice/consume', (route) => {
    if (++consumes === 1) return route.abort('failed');
    return route.fulfill({ json: { notice: consumedElsewhere ? null : quotaNotice } });
  });
  const firstFailure = page.waitForEvent('requestfailed', {
    predicate: (request) => request.url().endsWith('/ecology-insufficient-notice/consume'),
  });
  await login(page);
  await firstFailure;
  await page.clock.fastForward(10_000);
  await foreground(page);
  expect(consumes).toBe(1);
  consumedElsewhere = true;
  const refreshed = page.waitForResponse(
    (response) => response.url().endsWith('/ecology-insufficient-notice/consume') && response.ok(),
  );
  await page.clock.fastForward(51_000);
  await (await refreshed).finished();
  await page.clock.fastForward(120_000);
  await expect(page.getByText(quotaNotice.message)).toHaveCount(0);
  expect(consumes).toBe(2);
});

test('退出旧会话会取消额度恢复定时和迟到的公告已读错误', async ({ page }) => {
  await page.clock.install();
  const posted = holdResponse();
  let marks = 0;
  let consumes = 0;
  const firstFailure = page.waitForEvent('requestfailed', {
    predicate: (request) => request.url().endsWith('/ecology-insufficient-notice/consume'),
  });
  await page.route('**/api/v1/billing/ecology-insufficient-notice/consume', (route) => {
    if (++consumes === 1) return route.abort('failed');
    return route.fulfill({ json: { notice: null } });
  });
  await page.route('**/api/v1/announcements?*', (route) =>
    route.fulfill({ json: { unreadCount: 1, items: [notice] } }),
  );
  await page.route('**/api/v1/announcements/read', async (route) => {
    if (++marks > 1) return route.fulfill({ status: 204 });
    await posted.pending;
    await route.fulfill({
      status: 403,
      json: { error: { code: 'forbidden', message: 'old', requestId: 'fixture-read-old' } },
    });
  });
  await login(page);
  await firstFailure;
  await page.clock.fastForward(10_000);
  await foreground(page);
  await openAbout(page);
  await page.getByRole('link', { name: '公告' }).click();
  await expect.poll(() => marks).toBe(1);
  await page.getByRole('button', { name: '返回' }).click();
  await page.getByRole('button', { name: '返回' }).click();
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await page
    .getByRole('dialog', { name: '退出登录？' })
    .getByRole('button', { name: '退出登录', exact: true })
    .click();
  await login(page, 'browser_other');
  await openAbout(page);
  await page.getByRole('link', { name: '公告' }).click();
  await expect.poll(() => marks).toBe(2);
  const late = page.waitForResponse(
    (resp) => resp.url().endsWith('/announcements/read') && resp.status() === 403,
  );
  posted.release();
  await late;
  await page.clock.fastForward(51_000);
  expect(consumes).toBe(2);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('已读接口明确未登录时退出当前会话，匿名页面不再提交', async ({ page }) => {
  let marks = 0;
  await page.route('**/api/v1/announcements?*', (route) =>
    route.fulfill({ json: { unreadCount: 1, items: [{ ...notice, popup: true }] } }),
  );
  await page.route('**/api/v1/announcements/read', (route) => {
    marks++;
    return route.fulfill({
      status: 401,
      json: {
        error: {
          code: 'unauthenticated',
          message: 'SYNTHETIC_SESSION_CANARY',
          requestId: 'fixture-session-expired',
        },
      },
    });
  });
  await login(page);
  await page
    .getByRole('dialog', { name: notice.title })
    .getByRole('button', { name: '知道了' })
    .click();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  await foreground(page);
  await expect(page.getByRole('dialog', { name: notice.title })).toHaveCount(0);
  await expect(page.getByText('SYNTHETIC_SESSION_CANARY')).toHaveCount(0);
  expect(marks).toBe(1);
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
