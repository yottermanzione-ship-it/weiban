import { expect, test, type Page } from './fixtures.js';
import { loginUser } from './persona-ui.js';

async function checkConfirmation(page: Page, title: string, text: string, action: string) {
  const dialog = page.getByRole('dialog', { name: title, exact: true });
  await expect(dialog).toHaveAccessibleDescription(text);
  await expect(dialog).toBeFocused();
  await expect(dialog.getByRole('button')).toHaveText(['取消', action]);
  await expect(dialog.locator('.dialog-body p')).toHaveText([text]);
  await expect(dialog).not.toContainText(/第三方|上下文|资源|质量/);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  // 等缩放动画结束后再量实际触控区域，保持 52px 的判定标准。
  await dialog.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((animation) => animation.finished));
  });
  const metrics = await dialog.evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    const rows = Array.from(
      el.querySelectorAll('.dialog-body strong,.dialog-body p,.dialog-actions button'),
    );
    const buttons = Array.from(el.querySelectorAll('button'), (b) => b.getBoundingClientRect());
    const body = el.querySelector('.dialog-body')!;
    return {
      lines: rows.map((row) => {
        const range = document.createRange();
        range.selectNodeContents(row);
        return new Set(Array.from(range.getClientRects(), (r) => Math.round(r.top))).size;
      }),
      fits:
        bounds.left >= 0 &&
        bounds.right <= innerWidth + 1 &&
        bounds.top >= 0 &&
        bounds.bottom <= innerHeight + 1 &&
        body.scrollHeight <= body.clientHeight + 1 &&
        [el, body, ...rows].every((row) => row.scrollWidth <= row.clientWidth + 1),
      gap: parseFloat(getComputedStyle(body).rowGap),
      widths: buttons.map((r) => r.width),
      heights: buttons.map((r) => r.height),
    };
  });
  expect(metrics.lines).toEqual([1, 1, 1, 1]);
  expect(metrics.fits).toBe(true);
  expect(metrics.gap).toBe(8);
  expect(Math.abs(metrics.widths[0]! - metrics.widths[1]!)).toBeLessThanOrEqual(1);
  expect(Math.min(...metrics.heights)).toBeGreaterThanOrEqual(52);
  return dialog;
}

test('短确认在窄屏、特大字和深色模式下不拆句，取消不写入，通用说明在隐私页', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  await loginUser(page);
  let selected = false;
  let writes = 0;
  await page.route('**/api/v1/model/free-chat', (route) => {
    if (route.request().method() !== 'GET') writes++;
    return route.fulfill({
      json: {
        selected,
        state: 'ready',
        unlimited: true,
        remaining: 0,
        resetAt: '2030-01-01T00:00:00Z',
      },
    });
  });
  await page.goto('/models');
  const toggle = page.getByRole('switch', { name: 'V1 Free' });
  await expect(toggle).toBeEnabled();
  await expect(page.locator('#boot-splash')).toHaveCount(0);
  const verifySizes = async (title: string, message: string, action: string, name: string) => {
    for (const [width, scale, scheme] of [
      [390, 1, 'light'],
      [320, 1.35, 'dark'],
      [360, 1.2, 'light'],
      [430, 1.35, 'light'],
    ] as const) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 820 });
      await page.evaluate(
        ({ scale, scheme }) => {
          document.documentElement.style.setProperty('--wb-font-scale', String(scale));
          document.documentElement.dataset.scheme = scheme;
        },
        { scale, scheme },
      );
      const dialog = await checkConfirmation(page, title, message, action);
      if (width === 390 || width === 320)
        await page.screenshot({
          path: info.outputPath(name + '-' + width + '.png'),
          animations: 'disabled',
        });
      await expect(dialog).toBeVisible();
    }
  };
  await toggle.click();
  await verifySizes('开启 V1 Free？', '图文单聊不扣积分。', '开启', 'enable');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '取消', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeFocused();
  selected = true;
  await page.evaluate(() => window.dispatchEvent(new Event('weiban:free-model-changed')));
  await expect(toggle).toBeChecked();
  await toggle.click();
  await verifySizes('恢复原模型？', '新回复按原模型计费。', '恢复', 'restore');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(toggle).toBeChecked();
  // 在最窄屏与最大字号下，问号面板依然按完整短语换行。
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole('button', { name: '免费聊天说明' }).click();
  const help = page.getByRole('dialog', { name: '免费聊天说明' });
  await expect(help).toContainText('额度用完即停，不自动转付费');
  const phrases = help.locator('.phrase');
  await expect(phrases.first()).toBeVisible();
  expect(
    await phrases.evaluateAll((nodes) =>
      nodes.every((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getClientRects().length === 1 && node.scrollWidth <= node.clientWidth + 1;
      }),
    ),
  ).toBe(true);
  await expect(help.getByText(/额度用完即停/)).toBeInViewport({ ratio: 0.99 });
  await page.screenshot({ path: info.outputPath('help-320.png'), animations: 'disabled' });
  await help.getByRole('button', { name: '关闭' }).click();
  await page.goto('/models/scenario/chat');
  await expect(toggle).toBeChecked();
  await page.locator('.rank-row:enabled').first().click();
  await verifySizes('切换聊天模型？', '新回复按所选模型计费。', '切换', 'switch');
  await page.keyboard.press('Escape');
  await expect(toggle).toBeChecked();
  expect(writes).toBe(0);
  await page.goto('/settings/privacy');
  await page.getByRole('button', { name: '聊天数据与模型' }).click();
  await expect(page.getByRole('dialog', { name: '聊天数据与模型' })).toContainText('免费或付费');
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '聊天数据与模型' })).toHaveCount(0);
});
