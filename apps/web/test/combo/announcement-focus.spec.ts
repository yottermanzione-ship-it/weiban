import { expect, test, type Page } from '../e2e/fixtures.js';

// These scenarios exercise the #208 pending, rejected and unknown read states.
const first = '019f7f00-0000-7000-8000-000000000091';
const second = '019f7f00-0000-7000-8000-000000000092';
const titles = ['公告焦点测试一', '公告焦点测试二'];
const modals = '.dialog-scrim [role=dialog], dialog[open]';

test.use({ hasTouch: true });

function gate() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  return { pending, release };
}

async function setup(page: Page, firstResult: 'success' | 'rejected' | 'lost') {
  await page.clock.install();
  await page.addInitScript((selector) => {
    localStorage.setItem('permissions-onboarded', '1');
    let max = 0;
    new MutationObserver(() => {
      max = Math.max(max, document.querySelectorAll(selector).length);
    }).observe(document, { childList: true, subtree: true, attributes: true });
    Reflect.set(window, 'maxAnnouncementModals', () => max);
  }, modals);
  const list = gate();
  const receipt = gate();
  const requests: unknown[] = [];
  const read = new Set<string>();
  let listRequests = 0;
  await page.route('**/api/v1/announcements?*', async (route) => {
    await list.pending;
    listRequests++;
    const items = [first, second].map((announcementId, index) => {
      const time = `2026-12-17T00:00:0${index}.000Z`;
      return {
        announcementId,
        title: titles[index],
        body: `合成公告，第 ${listRequests} 次列表`,
        popup: true,
        pinned: false,
        platforms: [],
        startsAt: null,
        endsAt: null,
        publishedAt: time,
        updatedAt: time,
        readAt: read.has(announcementId) ? time : null,
      };
    });
    await route.fulfill({
      json: { items, unreadCount: items.filter((item) => !item.readAt).length },
    });
  });
  await page.route('**/api/v1/announcements/read', async (route) => {
    const payload = route.request().postDataJSON();
    requests.push(payload);
    if (requests.length === 1) {
      await receipt.pending;
      if (firstResult === 'lost') return route.abort('failed');
      if (firstResult === 'rejected') {
        return route.fulfill({
          status: 403,
          json: {
            error: {
              code: 'forbidden',
              message: 'Synthetic rejection',
              requestId: 'focus-fixture',
            },
          },
        });
      }
    }
    for (const id of payload.announcementIds) read.add(id);
    await route.fulfill({ status: 204 });
  });

  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).tap();
  await page.getByLabel('账号', { exact: true }).fill('browser_guide');
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).tap();
  const nav = page.getByRole('navigation', { name: '主导航' });
  await expect(nav).toBeVisible();
  const returnFocus = nav.locator('[data-guide="nav-me"]');
  await returnFocus.focus();
  list.release();
  const firstDialog = page.getByRole('dialog', { name: titles[0] });
  const secondDialog = page.getByRole('dialog', { name: titles[1] });
  const firstConfirm = firstDialog.getByRole('button', { name: '知道了' });
  const secondConfirm = secondDialog.getByRole('button', { name: '知道了' });
  await expect(firstConfirm).toBeFocused();
  expect(requests).toEqual([]);
  await page.keyboard.press('Enter');
  await expect(firstConfirm).toBeDisabled();
  await expect(firstDialog).toBeFocused();
  await expect(page.locator(modals)).toHaveCount(1);
  await expect(secondDialog).toHaveCount(0);
  await expect.poll(() => requests).toEqual([{ announcementIds: [first] }]);
  await page.keyboard.press('Enter');
  expect(requests).toEqual([{ announcementIds: [first] }]);
  receipt.release();
  return { firstDialog, secondConfirm, requests, returnFocus };
}

test('两条公告交接焦点，完成后回到原入口', async ({ page }) => {
  const { secondConfirm, requests, returnFocus } = await setup(page, 'success');
  await expect(secondConfirm).toBeFocused();
  expect(requests).toEqual([{ announcementIds: [first] }]);
  await page.keyboard.press('Enter');
  await expect(page.locator(modals)).toHaveCount(0);
  await expect(returnFocus).toBeFocused();
  expect(requests).toEqual([{ announcementIds: [first] }, { announcementIds: [second] }]);
  expect(await page.evaluate(() => Reflect.get(window, 'maxAnnouncementModals')())).toBe(1);
});

test('拒绝后聚焦重试，正文刷新时保留稍后按钮的焦点', async ({ page }) => {
  const { firstDialog, secondConfirm, requests, returnFocus } = await setup(page, 'rejected');
  await expect(firstDialog.getByRole('button', { name: '重试标记已读' })).toBeFocused();
  const later = firstDialog.getByRole('button', { name: '稍后' });
  await page.keyboard.press('Tab');
  await expect(later).toBeFocused();
  await page.clock.fastForward(16_000);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(firstDialog.getByText('合成公告，第 2 次列表')).toBeVisible();
  await expect(later).toBeFocused();
  expect(requests).toEqual([{ announcementIds: [first] }]);
  await later.tap();
  await expect(secondConfirm).toBeFocused();
  await secondConfirm.tap();
  await expect(page.locator(modals)).toHaveCount(0);
  await expect(returnFocus).toBeFocused();
  expect(requests).toEqual([{ announcementIds: [first] }, { announcementIds: [second] }]);
  expect(await page.evaluate(() => Reflect.get(window, 'maxAnnouncementModals')())).toBe(1);
});

test('回执丢失先检查，仍未读时手动重试，第二条再接到焦点', async ({ page }) => {
  const { firstDialog, secondConfirm, requests, returnFocus } = await setup(page, 'lost');
  await expect(firstDialog.getByRole('button', { name: '检查已读状态' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(firstDialog.getByRole('button', { name: '重试标记已读' })).toBeFocused();
  expect(requests).toEqual([{ announcementIds: [first] }]);
  await page.keyboard.press('Enter');
  await expect(secondConfirm).toBeFocused();
  expect(requests).toEqual([{ announcementIds: [first] }, { announcementIds: [first] }]);
  await secondConfirm.tap();
  await expect(page.locator(modals)).toHaveCount(0);
  await expect(returnFocus).toBeFocused();
  expect(requests).toEqual([
    { announcementIds: [first] },
    { announcementIds: [first] },
    { announcementIds: [second] },
  ]);
  expect(await page.evaluate(() => Reflect.get(window, 'maxAnnouncementModals')())).toBe(1);
});
