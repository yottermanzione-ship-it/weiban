import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { selectWheelDate } from './persona-ui.js';

async function login(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill('browser_user');
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  const navigation = page.getByRole('navigation', { name: '主导航' });
  const onboarding = page.getByRole('heading', { name: 'TA 该怎么称呼你？' });
  await expect(navigation.or(onboarding)).toBeVisible();
  if (await onboarding.isVisible()) {
    await page.getByLabel('昵称', { exact: true }).fill('搜索测试用户');
    await page.getByRole('button', { name: '下一步', exact: true }).click();
    await page.getByRole('button', { name: /测试陪伴角色/ }).click();
    await expect(page).toHaveURL(/\/chat\//);
  }
}

test('全局搜索区分部分失败与无结果，重试只补失败的类别', async ({ page }) => {
  await login(page);
  await page.goto('/search');
  const term = '周末计划';
  let chatUnavailable = true;
  let favoritesUnavailable = false;
  let chatCalls = 0;
  let favoriteCalls = 0;
  const groupId = '20000000-0000-4000-8000-000000000001';
  await page.route('**/api/v1/search?*', (route) => {
    chatCalls++;
    const q = new URL(route.request().url()).searchParams.get('q');
    return chatUnavailable
      ? route.fulfill({ status: 503, json: { code: 'unavailable', message: '稍后重试' } })
      : route.fulfill({
          json: {
            characterIds: [],
            groupConversationIds: q === '另一条消息' ? [groupId] : [],
            messages: [],
          },
        });
  });
  await page.route('**/api/v1/library/favorites?*', (route) => {
    favoriteCalls++;
    return favoritesUnavailable
      ? route.fulfill({ status: 503, json: { code: 'unavailable', message: '稍后重试' } })
      : route.fulfill({ json: { items: [], nextCursor: null } });
  });
  await page.route('**/api/v1/moments/feed?*', (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } }),
  );
  const input = page.getByPlaceholder('搜索', { exact: true });
  await input.fill(term);
  await expect(page.getByText('角色、群聊和聊天记录暂未加载')).toBeVisible();
  await expect(page.getByText(/没有找到/)).toHaveCount(0);
  expect(favoriteCalls).toBe(1);
  chatUnavailable = false;
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.getByText('没有找到「周末计划」相关结果')).toBeVisible();
  expect(chatCalls).toBe(2);
  expect(favoriteCalls).toBe(1);

  favoritesUnavailable = true;
  await input.fill('另一条消息');
  await expect(page.getByText('收藏暂未加载')).toBeVisible();
  await expect(page.locator(`a[href="/chat/${groupId}"]`)).toBeVisible();
  await page.getByRole('button', { name: '清除', exact: true }).click();
  await expect(page.getByText('搜索指定内容', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  await expect(page.locator(`a[href="/chat/${groupId}"]`)).toHaveCount(0);
});

test('断网只显示一次提示，底栏保持可操作，重置说明可滚动且两个确认阶段都能取消', async ({
  page,
  context,
}) => {
  await login(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.35'));
  await page.goto('/chat');
  await page.getByRole('link', { name: /测试陪伴角色/ }).click();
  const draft = page.getByLabel('消息', { exact: true });
  await draft.fill('暂不发送');
  await draft.blur();
  try {
    await context.setOffline(true);
    await expect(page.getByText(/网络暂不可用/)).toHaveCount(1);
    await expect(draft).toBeInViewport({ ratio: 0.98 });
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeInViewport({
      ratio: 0.98,
    });
  } finally {
    await context.setOffline(false);
  }
  await expect(draft).toHaveValue('暂不发送');
  await page.getByRole('link', { name: '聊天信息', exact: true }).click();
  const action = page.getByRole('button', { name: '重置角色', exact: true });
  await action.click();
  const first = page.getByRole('dialog', { name: '重置角色？' });
  const cancel = first.getByRole('button', { name: '取消' });
  const next = first.getByRole('button', { name: '继续' });
  const preserve = first.getByRole('checkbox', { name: '保留自定义人设' });
  await expect(cancel).toBeFocused();
  await expect(first.getByText('清除的内容无法恢复')).toBeInViewport({ ratio: 0.98 });
  await expect(next).toBeInViewport({ ratio: 0.98 });
  // 新增保留人设后，按 DOM 顺序反向先到复选框，再从头绕回末尾；双向都不能离开弹窗。
  await page.keyboard.press('Shift+Tab');
  await expect(preserve).toBeFocused();
  await expect(preserve).not.toBeChecked();
  await page.keyboard.press('Shift+Tab');
  await expect(next).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(preserve).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(next).toBeFocused();
  await first.locator('.dialog-body').evaluate((e) => {
    e.scrollTop = e.scrollHeight;
  });
  await expect(cancel).toBeInViewport({ ratio: 0.98 });
  await next.click();
  const second = page.getByRole('dialog', { name: '再次确认重置' });
  await expect(second.getByRole('button', { name: '取消' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(second).toHaveCount(0);
  await expect(action).toBeFocused();
});

test('心愿单长标题不挡返回，人设卡只有一条导航', async ({ page }) => {
  await login(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.2'));
  await page.goto('/play/wishlists');
  const row = page.locator('a[href^="/play/wishlists/"]').first();
  await row.click();
  await expect(page).toHaveURL(/\/play\/wishlists\/.+/);
  const characterId = new URL(page.url()).pathname.split('/').pop();
  const back = page.getByRole('button', { name: '返回', exact: true });
  await expect(back).toBeVisible();
  await back.click();
  await expect(page).toHaveURL(/\/play\/wishlists$/);
  await page.goto('/characters/' + characterId + '/persona');
  await expect(page.getByRole('heading', { name: 'TA 的人设' })).toBeVisible();
  await expect(page.locator('header .nav-bar-back,header.topbar')).toHaveCount(1);
});

test('会话图片、链接和日期定位使用真实服务器接口', async ({ page }) => {
  await login(page);
  await page.goto('/chat');
  await page.getByRole('link', { name: /测试陪伴角色/ }).click();
  await expect(page.getByRole('heading', { name: '测试陪伴角色' })).toBeVisible();
  const conversationId = new URL(page.url()).pathname.split('/')[2];
  // 其他流程会真实清空同一账号的历史；本用例自行准备仍可见的消息。
  await page.getByLabel('消息', { exact: true }).fill('日期定位独立测试消息');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.wx-bubble').filter({ hasText: '日期定位独立测试消息' })).toHaveCount(
    1,
  );
  // 同一条消息必须真正送达，不能把发送队列里的临时气泡当成搜索准备完成。
  const sent = page.locator('.wx-msg-row.mine').filter({ hasText: '日期定位独立测试消息' });
  await expect(sent.getByText('已送达', { exact: true })).toBeVisible({ timeout: 15000 });
  await page.goto(`/chat/${conversationId}/search`);
  await expect(page.getByRole('button', { name: '搜索', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '取消', exact: true })).toHaveCount(0);
  for (const [label, type] of [
    ['图片', 'image'],
    ['链接', 'link'],
  ] as const) {
    const response = page.waitForResponse((r) => {
      const url = new URL(r.url());
      return (
        url.pathname.endsWith('/messages/by-type') && url.searchParams.get('contentType') === type
      );
    });
    await page.getByRole('button', { name: label, exact: true }).click();
    expect((await response).status()).toBe(200);
    await page.getByRole('button', { name: '‹ 快速查找', exact: true }).click();
  }
  await page.getByRole('button', { name: '日期', exact: true }).click();
  const response = page.waitForResponse((r) =>
    new URL(r.url()).pathname.endsWith('/messages/locate'),
  );
  await page.getByLabel('选择日期').click();
  await selectWheelDate(page, '选择日期', '2026-10-05');
  const result = await response;
  expect(result.status()).toBe(200);
  const target = (await result.json()) as { seq: number | null };
  expect(target.seq).not.toBeNull();
  // 定位参数被聊天页消费后清除，验证实际消息高亮而非短暂的URL。
  await expect(page.locator('.flash-row')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/chat/${conversationId}$`));
});
