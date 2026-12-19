import { expect, test, type Page } from './fixtures.js';
const safari = (version: string) =>
  `Mozilla/5.0 (iPhone; CPU iPhone OS ${version} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.4 Mobile/15E148 Safari/604.1`;
async function login(page: Page, username = 'browser_guide') {
  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
}
async function openChat(page: Page) {
  await page.goto('/chat');
  await page.getByRole('link', { name: /测试陪伴角色/ }).click();
  await expect(page.getByRole('heading', { name: '测试陪伴角色', exact: true })).toBeVisible();
}
const readGuideMarker = (page: Page) =>
  page.evaluate(() => localStorage.getItem('weiban:home-screen-guide-seen'));

test.describe('iPhone安装状态夹具与真实角色消息/本机一次性记录', () => {
  test.use({ userAgent: safari('16_4') });
  test('登录不打断；收到角色消息后只自动提示一次，设置可再次查看且支持键盘关闭', async ({
    page,
  }, testInfo) => {
    await login(page);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await openChat(page);
    const guide = page.getByRole('dialog', { name: '把微伴添加到主屏幕' });
    await expect(guide).toBeVisible();
    await expect(guide.getByRole('listitem')).toHaveCount(3);
    await expect(guide.getByRole('figure')).toContainText('从主屏幕点「微伴」');
    await expect(guide.getByText('工具栏上有共享按钮时，直接点它。')).toBeVisible();
    const pageMenu = guide.getByText('点地址栏旁边的「···」页面菜单（更多），再点「共享」。');
    await expect(pageMenu).toBeHidden();
    await guide.getByText('工具栏没有共享按钮？', { exact: true }).click();
    await expect(pageMenu).toBeVisible();
    await guide.getByText('没看到「添加到主屏幕」？', { exact: true }).click();
    await expect(guide.getByText(/查看全部.*编辑操作/)).toBeVisible();
    await expect(guide.getByText(/打开.*再点右上角的「添加」/)).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('home-screen-guide.png'), fullPage: true });
    await guide.getByRole('button', { name: '知道了' }).click();
    await expect(guide).toBeHidden();
    await page.reload();
    await expect(page.getByLabel('消息', { exact: true })).toBeVisible();
    await expect(guide).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('weiban:home-screen-guide-seen'))).toBe(
      '1',
    );
    await page.goto('/settings');
    const entry = page.getByRole('button', { name: '添加到主屏幕', exact: true });
    await entry.click();
    await expect(guide).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(guide).toBeHidden();
    await expect(entry).toBeFocused();
  });
  test('主屏幕启动不自动提示、不写首次标记；设置说明已安装', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'standalone', { value: true });
      Object.defineProperty(navigator, 'userAgent', {
        value: navigator.userAgent.replace(' Safari/604.1', ''),
      });
    });
    await login(page);
    await openChat(page);
    await expect(page.getByText(/浏览器历史消息/).first()).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(
      await page.evaluate(() => localStorage.getItem('weiban:home-screen-guide-seen')),
    ).toBeNull();
    await page.goto('/settings');
    await page.getByRole('button', { name: '添加到主屏幕', exact: true }).click();
    await expect(page.getByText('你已从主屏幕打开微伴，可在新消息通知中开启提醒。')).toBeVisible();
  });
});

test.describe('首次聊天同时遇到权限和主屏引导', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  for (const [version, guideTitle] of [
    ['26_0', '把微伴添加到主屏幕'],
    ['16_3', '消息提醒说明'],
  ] as const) {
    test(`iOS ${version} 先处理麦克风，再只显示一次主屏说明`, async ({ page }, testInfo) => {
      await page.addInitScript((ua) => {
        Object.defineProperty(navigator, 'userAgent', { value: ua });
        Reflect.deleteProperty(window, 'Notification');
        const query = navigator.permissions.query.bind(navigator.permissions);
        navigator.permissions.query = async (descriptor) =>
          descriptor.name === 'microphone'
            ? ({ state: 'prompt' } as PermissionStatus)
            : query(descriptor);
      }, safari(version));
      await login(page);
      await page.goto('/chat');
      await page.getByRole('link', { name: /测试陪伴角色/ }).click();
      await expect(page).toHaveURL(/\/chat\/[^/]+$/);

      const mic = page.getByRole('dialog', { name: '开启麦克风' });
      const guide = page.getByRole('dialog', { name: guideTitle });
      // 等真实历史消息进入页面，确保两个触发条件已经相遇。
      await expect(page.getByText(/浏览器历史消息/).first()).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(1);
      await expect(mic).toBeVisible();
      await expect(guide).toBeHidden();
      expect(
        await page.evaluate(() => localStorage.getItem('weiban:home-screen-guide-seen')),
      ).toBeNull();
      await page.screenshot({ path: testInfo.outputPath('first-visit-permission.png') });

      await mic.getByRole('button', { name: '暂不开启' }).click();
      await expect(mic).toHaveCount(0);
      await expect(guide).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(1);
      await expect(guide.getByRole('button', { name: '关闭教程' })).toBeFocused();
      await page.screenshot({ path: testInfo.outputPath('first-visit-guide.png') });
      await page.keyboard.press('Escape');
      await expect(guide).toBeHidden();
      await expect(page.locator('header.wx-chat-head')).toBeFocused();
      await page.reload();
      await expect(page).toHaveURL(/\/chat\/[^/]+$/);
      await expect(page.getByText(/浏览器历史消息/).first()).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    });
  }
});

test.describe('iPhone 触屏首次引导时机', () => {
  test.use({ storageState: { cookies: [], origins: [] }, hasTouch: true });

  test('从我的页面完成权限，手动查看教程，空聊天仍保留自动机会', async ({ page }) => {
    await page.addInitScript((ua) => {
      Object.defineProperty(navigator, 'userAgent', { value: ua });
      Reflect.deleteProperty(window, 'Notification');
      const query = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = async (descriptor) =>
        descriptor.name === 'microphone'
          ? ({ state: 'granted' } as PermissionStatus)
          : query(descriptor);
    }, safari('26_0'));
    await login(page, 'browser_guide_empty_chat');
    await page.locator('[data-guide="nav-me"]').tap();
    await expect(page).toHaveURL(/\/me(?:\?|$)/);
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('permissions-onboarded')))
      .toBe('1');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await readGuideMarker(page)).toBeNull();

    await page.goto('/settings');
    const entry = page.getByRole('button', { name: '添加到主屏幕', exact: true });
    await entry.tap();
    const guide = page.getByRole('dialog', { name: '把微伴添加到主屏幕' });
    const close = guide.getByRole('button', { name: '关闭教程' });
    await expect(close).toBeFocused();
    const more = guide.getByText('工具栏没有共享按钮？', { exact: true });
    await more.tap();
    await expect(guide.getByText(/页面菜单（更多）/)).toBeVisible();
    await more.tap();
    await expect(guide.getByText(/页面菜单（更多）/)).toBeHidden();
    await close.tap();
    await expect(entry).toBeFocused();
    expect(await readGuideMarker(page)).toBeNull();

    await page.goto('/chat');
    await page.getByRole('link', { name: /测试陪伴角色/ }).tap();
    await expect(page).toHaveURL(/\/chat\/[^/]+$/);
    await expect(page.getByLabel('消息', { exact: true })).toBeVisible();
    await expect(page.getByRole('list', { name: '聊天消息' })).toContainText(
      '已通过好友申请，现在可以开始聊天了',
    );
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await readGuideMarker(page)).toBeNull();
  });

  test('触屏进入有首条角色消息的聊天，申请中不弹教程，拒绝后显示一次', async ({ page }) => {
    await page.addInitScript((ua) => {
      Object.defineProperty(navigator, 'userAgent', { value: ua });
      Reflect.deleteProperty(window, 'Notification');
      const query = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = async (descriptor) =>
        descriptor.name === 'microphone'
          ? ({ state: 'prompt' } as PermissionStatus)
          : query(descriptor);
      navigator.mediaDevices.getUserMedia = () =>
        new Promise((_, reject) => {
          Reflect.set(window, 'denyGuideMicrophone', () =>
            reject(new DOMException('未授权', 'NotAllowedError')),
          );
        });
    }, safari('26_0'));
    await login(page);
    await page.goto('/chat');
    await page.getByRole('link', { name: /测试陪伴角色/ }).tap();
    await expect(page).toHaveURL(/\/chat\/[^/]+$/);
    const firstReply = page
      .getByRole('list', { name: '聊天消息' })
      .getByText('浏览器历史消息 0', { exact: true });
    await expect(firstReply).toBeVisible();

    const mic = page.getByRole('dialog', { name: '开启麦克风' });
    await expect(mic).toBeVisible();
    await mic.getByRole('button', { name: '开启麦克风' }).tap();
    await expect(mic).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await readGuideMarker(page)).toBeNull();
    await page.evaluate(() => Reflect.get(window, 'denyGuideMicrophone')());

    const guide = page.getByRole('dialog', { name: '把微伴添加到主屏幕' });
    const close = guide.getByRole('button', { name: '关闭教程' });
    await expect(close).toBeFocused();
    await expect(page.getByRole('dialog')).toHaveCount(1);
    expect(await readGuideMarker(page)).toBe('1');
    await close.tap();
    await expect(page.locator('header.wx-chat-head')).toBeFocused();
    await page.reload();
    await expect(firstReply).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('设置先打开手动教程，较晚返回的权限检查不叠弹层也不记已看', async ({ page }) => {
    await page.addInitScript((ua) => {
      Object.defineProperty(navigator, 'userAgent', { value: ua });
      Reflect.deleteProperty(window, 'Notification');
      const query = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (descriptor) =>
        descriptor.name === 'microphone'
          ? new Promise((resolve) => {
              Reflect.set(window, 'finishGuidePermissionCheck', () =>
                resolve({ state: 'prompt' } as PermissionStatus),
              );
            })
          : query(descriptor);
    }, safari('26_0'));
    await login(page);
    await page.goto('/settings');
    await page.getByRole('heading', { name: '设置', exact: true }).tap();
    await page.waitForFunction(
      () => typeof Reflect.get(window, 'finishGuidePermissionCheck') === 'function',
    );
    const entry = page.getByRole('button', { name: '添加到主屏幕', exact: true });
    await entry.tap();
    const guide = page.getByRole('dialog', { name: '把微伴添加到主屏幕' });
    await expect(guide).toBeVisible();
    await page.evaluate(() => Reflect.get(window, 'finishGuidePermissionCheck')());
    // 等实际点击触发下一轮查询，证明上轮已结束、权限提示仍可正常出现。
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(entry).toBeFocused();
    expect(await readGuideMarker(page)).toBeNull();
    await page.evaluate(() => Reflect.deleteProperty(window, 'finishGuidePermissionCheck'));
    await page.getByRole('heading', { name: '设置', exact: true }).tap();
    await page.waitForFunction(
      () => typeof Reflect.get(window, 'finishGuidePermissionCheck') === 'function',
    );
    await page.evaluate(() => Reflect.get(window, 'finishGuidePermissionCheck')());
    const mic = page.getByRole('dialog', { name: '开启麦克风' });
    await expect(mic).toBeVisible();
    await mic.getByRole('button', { name: '暂不开启' }).tap();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await readGuideMarker(page)).toBeNull();
  });
});
test('iPhone 内置浏览器不自动提示，手动教程先引导打开 Safari', async ({ page }) => {
  await page.addInitScript(
    (ua) => {
      Object.defineProperty(navigator, 'userAgent', { value: ua });
    },
    safari('26_0') + ' MicroMessenger/8.0.68',
  );
  await login(page);
  await openChat(page);
  await expect(page.getByText(/浏览器历史消息/).first()).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.goto('/settings');
  await page.getByRole('button', { name: '添加到主屏幕', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('或复制微伴网页链接到 Safari');
  await page.getByRole('button', { name: '关闭教程' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('电脑可查看 iPhone 教程，使用实际深色与大字体也不横向滚动', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('weiban:scheme', 'dark');
    localStorage.setItem('weiban:font-scale', '1.35');
  });
  await login(page);
  await page.goto('/settings');
  await page.getByRole('button', { name: '添加到主屏幕', exact: true }).click();
  const guide = page.getByRole('dialog', { name: '把微伴添加到主屏幕' });
  await expect(guide).toContainText('这是 iPhone 教程');
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'dark');
  await page.setViewportSize({ width: 320, height: 690 });
  await expect
    .poll(() => guide.evaluate((node) => node.scrollWidth <= node.clientWidth))
    .toBe(true);
});
test.describe('旧iOS版本夹具', () => {
  test.use({ userAgent: safari('16_3') });
  test('旧系统只说明限制，不承诺安装即可推送', async ({ page }) => {
    await login(page);
    await openChat(page);
    const guide = page.getByRole('dialog');
    await expect(guide.getByText('当前系统版本收不到推送，消息会在打开微伴时显示')).toBeVisible();
    await expect(guide.getByRole('listitem')).toHaveCount(0);
    await guide.getByRole('button', { name: '知道了' }).click();
    await expect(guide).toBeHidden();
  });
  test('缺少原生dialog API时仍能阅读并关闭说明', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { value: undefined });
      Object.defineProperty(HTMLDialogElement.prototype, 'close', { value: undefined });
    });
    await login(page);
    await openChat(page);
    const guide = page.getByRole('dialog');
    await expect(guide.getByText('当前系统版本收不到推送，消息会在打开微伴时显示')).toBeVisible();
    await guide.getByRole('button', { name: '知道了' }).click();
    await expect(guide).toBeHidden();
  });
});
