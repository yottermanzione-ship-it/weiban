import { expect, test } from './fixtures.js';
import { loginUser } from './persona-ui.js';

test('大字号聊天信息仍然一行展示模型，头像和名字横向对齐，记忆说明可操作', async ({ page }) => {
  await loginUser(page, 'browser_avatar');
  await page.setViewportSize({ width: 320, height: 680 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.35'));
  await page.goto('/chat');
  const row = page.locator('a[href^="/chat/"]').first();
  await page.goto((await row.getAttribute('href')) + '/settings');
  const member = page.locator('.direct-settings .member-cell').first();
  const name = member.locator('small');
  await expect(name).toBeVisible();
  const avatar = (await member.locator(':scope > :first-child').boundingBox())!;
  const label = (await name.boundingBox())!;
  expect(label.x).toBeGreaterThan(avatar.x + avatar.width);
  expect(label.y + label.height / 2).toBeCloseTo(avatar.y + avatar.height / 2, 0);
  const model = page.getByRole('link', { name: /聊天模型/ });
  await expect(model.locator('.menu-value')).toHaveCSS('white-space', 'nowrap');
  await expect(model.getByText('聊天模型', { exact: true })).toBeInViewport();
  await expect(page.locator('.inline-hint')).toContainText('一句一条');
  const id = await member.getAttribute('href');
  await page.goto(id + '/memories');
  const range = page.getByText('查看 TA 能记住的范围', { exact: true });
  await range.click();
  await expect(page.getByText('每次按话题回想', { exact: true })).toBeVisible();
  await range.click();
  await expect(page.getByText('每次按话题回想', { exact: true })).toBeHidden();
  await page.getByText('如何编辑和删除记忆', { exact: true }).click();
  await expect(page.locator('.memory-help')).toContainText('删除这条记忆');
  await expect(page.getByRole('button', { name: '添加记忆' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('周期整行入口能操作选择器，取消不写，确认后重进保持正确天数', async ({ page }) => {
  await loginUser(page, 'browser_other');
  await page.goto('/services/period/settings');
  const line = page.locator('.choice-line').first();
  await expect(line).toContainText('周期长度');
  await line.click();
  const modal = page.getByRole('dialog', { name: '平时的周期长度' });
  await expect(modal).toBeVisible();
  await modal.getByRole('button', { name: '取消' }).click();
  await expect(line).toContainText('28 天');
  await line.click();
  const next = modal.getByRole('option', { name: '31 天', exact: true });
  await next.evaluate((el) => {
    const col = el.parentElement!;
    col.scrollTop = Array.from(col.children).indexOf(el) * el.getBoundingClientRect().height;
  });
  await expect(next).toHaveAttribute('aria-selected', 'true');
  await modal.getByRole('button', { name: '确定' }).click();
  await expect(line).toContainText('31 天');
  await page.reload();
  await expect(line).toContainText('31 天');
  await expect(page.locator('.choice-line').last()).toContainText('5 天');
});
