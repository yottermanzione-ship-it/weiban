import type { Locator } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { loginUser } from './persona-ui.js';

async function oneLine(label: Locator) {
  await expect(label).toBeVisible();
  await expect
    .poll(() =>
      label.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const text = Array.from(range.getClientRects()).filter((rect) => rect.width > 0);
        const bounds = element.getBoundingClientRect();
        return (
          text.length > 0 &&
          text.every(
            (r) =>
              Math.abs(r.top - text[0]!.top) < 1 &&
              r.left >= Math.max(0, bounds.left) - 1 &&
              r.right <= Math.min(innerWidth, bounds.right) + 1,
          )
        );
      }),
    )
    .toBe(true);
}

test('窄屏大字完整显示微伴号操作、状态和聊天记录入口，选定类别后搜索框接收输入', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.35'));
  await loginUser(page, 'browser_avatar');
  await page.goto('/profile/alias');
  await expect(page.getByRole('heading', { name: /微伴号/ })).toContainText('browser_avatar');
  const edit = page.getByRole('button', { name: '修改微伴号', exact: true });
  await expect(edit).toBeEnabled();
  await oneLine(edit);
  await oneLine(page.getByText('每 7 天可修改一次。', { exact: true }));
  await page.goto('/me/status');
  for (const text of ['有点低落', '元气满满', '胡思乱想']) {
    await oneLine(page.getByText(text, { exact: true }));
  }
  await page.goto('/search');
  const history = page.getByRole('button', { name: '聊天记录', exact: true });
  await oneLine(history);
  await history.click();
  await expect(page.getByRole('button', { name: '取消只搜聊天记录' })).toBeVisible();
  await expect(page.getByPlaceholder('搜索', { exact: true })).toBeFocused();
});
