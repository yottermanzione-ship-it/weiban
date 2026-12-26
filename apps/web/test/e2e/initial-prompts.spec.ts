import { expect, test, type Page } from './fixtures.js';

const announcement = {
  announcementId: '019f7f00-0000-7000-8000-000000000099',
  title: '弹窗顺序测试公告',
  body: '本机合成公告正文',
  popup: true,
  pinned: false,
  platforms: [],
  startsAt: null,
  endsAt: null,
  publishedAt: '2026-12-17T00:00:00.000Z',
  updatedAt: '2026-12-17T00:00:00.000Z',
  readAt: null,
};
const modalNodes = '.dialog-scrim [role=dialog], dialog[open]';
const guideMarker = 'weiban:home-screen-guide-seen';
const micName = '开启麦克风';
const guideName = '把微伴添加到主屏幕';

test.use({ storageState: { cookies: [], origins: [] }, hasTouch: true });

async function setup(page: Page, permissionsDone = false) {
  await page.addInitScript(
    ({ permissionsDone, modalNodes }) => {
      Object.defineProperty(navigator, 'userAgent', {
        value:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
      });
      if (permissionsDone) localStorage.setItem('permissions-onboarded', '1');
      Reflect.deleteProperty(window, 'Notification');
      let queries = 0;
      let maxModals = 0;
      const query = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = async (descriptor) => {
        if (descriptor.name !== 'microphone') return query(descriptor);
        queries++;
        return { state: 'prompt' } as PermissionStatus;
      };
      new MutationObserver(() => {
        maxModals = Math.max(maxModals, document.querySelectorAll(modalNodes).length);
      }).observe(document, { childList: true, subtree: true, attributes: true });
      Reflect.set(window, 'promptObservation', () => ({ queries, maxModals }));
    },
    { permissionsDone, modalNodes },
  );

  let delivered = false;
  let send!: () => void;
  const waiting = new Promise<void>((resolve) => (send = resolve));
  const reads: unknown[] = [];
  await page.route('**/api/v1/announcements**', async (route) => {
    if (route.request().method() === 'POST') {
      reads.push(route.request().postDataJSON());
      await route.fulfill({ status: 204 });
      return;
    }
    await waiting;
    delivered = true;
    const item = reads.length ? { ...announcement, readAt: announcement.updatedAt } : announcement;
    await route.fulfill({ json: { unreadCount: reads.length ? 0 : 1, items: [item] } });
  });

  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).tap();
  await page.getByLabel('账号', { exact: true }).fill('browser_guide');
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).tap();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  const deliver = async () => {
    const response = page.waitForResponse(
      (response) => response.url().includes('/announcements?') && response.status() === 200,
    );
    send();
    await (await response).finished();
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    expect(delivered).toBe(true);
  };
  return { deliver, reads };
}

async function enterChat(page: Page) {
  await page.getByRole('link', { name: /测试陪伴角色/ }).tap();
  await expect(page).toHaveURL(/\/chat\/[^/]+$/);
  await expect(
    page.getByRole('list', { name: '聊天消息' }).getByText('浏览器历史消息 0', { exact: true }),
  ).toBeVisible();
}

test('权限说明在先：等用户稍后处理，并展示教程和晚到的公告', async ({ page }, info) => {
  const { deliver, reads } = await setup(page);
  await enterChat(page);
  const mic = page.getByRole('dialog', { name: micName });
  const guide = page.getByRole('dialog', { name: guideName });
  const notice = page.getByRole('dialog', { name: announcement.title });
  const modals = page.locator(modalNodes);
  const micButton = mic.getByRole('button', { name: micName });
  await expect(micButton).toBeFocused();
  await deliver();
  await page.screenshot({ path: info.outputPath('late-announcement-waiting.png') });
  await expect(modals).toHaveCount(1);
  await expect(micButton).toBeFocused();
  await expect(notice).toHaveCount(0);
  expect(reads).toEqual([]);
  expect(await page.evaluate((key) => localStorage.getItem(key), guideMarker)).toBeNull();

  await mic.getByRole('button', { name: '暂不开启' }).tap();
  await expect(guide.getByRole('button', { name: '关闭教程' })).toBeFocused();
  await expect(modals).toHaveCount(1);
  expect(reads).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(guide).toBeHidden();
  const acknowledge = notice.getByRole('button', { name: '知道了' });
  await expect(acknowledge).toBeFocused();
  await expect(modals).toHaveCount(1);
  expect(reads).toEqual([]);
  await page.screenshot({ path: info.outputPath('late-announcement-delivered.png') });
  await acknowledge.tap();
  await expect(modals).toHaveCount(0);
  await expect(page.locator('header.wx-chat-head')).toBeFocused();
  await expect.poll(() => reads).toEqual([{ announcementIds: [announcement.announcementId] }]);
  expect(await page.evaluate(() => Reflect.get(window, 'promptObservation')().maxModals)).toBe(1);
});

test('公告在先：知道了的触屏点击完成已读，后续导航才开始检查麦克风', async ({ page }, info) => {
  const { deliver, reads } = await setup(page);
  await deliver();
  const notice = page.getByRole('dialog', { name: announcement.title });
  const acknowledge = notice.getByRole('button', { name: '知道了' });
  const modals = page.locator(modalNodes);
  await expect(acknowledge).toBeFocused();
  await expect(modals).toHaveCount(1);
  expect(reads).toEqual([]);
  await page.screenshot({ path: info.outputPath('early-announcement.png') });
  await acknowledge.tap();
  await expect(modals).toHaveCount(0);
  await expect.poll(() => reads).toEqual([{ announcementIds: [announcement.announcementId] }]);
  expect(await page.evaluate(() => Reflect.get(window, 'promptObservation')().queries)).toBe(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), guideMarker)).toBeNull();
  await enterChat(page);
  await expect(page.getByRole('dialog', { name: micName })).toBeVisible();
  await page.keyboard.press('Escape');
  const guide = page.getByRole('dialog', { name: guideName });
  await expect(guide).toBeVisible();
  await guide.getByRole('button', { name: '关闭教程' }).tap();
  await expect(page.locator('header.wx-chat-head')).toBeFocused();
  expect(await page.evaluate(() => Reflect.get(window, 'promptObservation')().maxModals)).toBe(1);
});

test('教程在先：返回聊天列表释放教程，仍显示未读公告', async ({ page }) => {
  const { deliver, reads } = await setup(page, true);
  await enterChat(page);
  const guide = page.getByRole('dialog', { name: guideName });
  const notice = page.getByRole('dialog', { name: announcement.title });
  await expect(guide.getByRole('button', { name: '关闭教程' })).toBeFocused();
  await deliver();
  await expect(notice).toHaveCount(0);
  expect(reads).toEqual([]);
  await page.goBack();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(guide).toHaveCount(0);
  await expect(notice.getByRole('button', { name: '知道了' })).toBeFocused();
  expect(reads).toEqual([]);
  expect(await page.evaluate(() => Reflect.get(window, 'promptObservation')().maxModals)).toBe(1);
  await page.reload();
  await expect(notice.getByRole('button', { name: '知道了' })).toBeFocused();
  expect(reads).toEqual([]);
});
