import { test, expect } from './fixtures.js';
import { loginUser } from './persona-ui.js';
import { PlazaEndpoints } from '@weiban/contracts';
import sharp from 'sharp';

test('举报理由整行可点，只提交所选目标和说明，缺失对象时禁止提交', async ({ page }) => {
  await loginUser(page, 'browser_avatar');
  await page.setViewportSize({ width: 320, height: 700 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.35'));
  const writes: unknown[] = [];
  await page.route('**' + PlazaEndpoints.report.path, (route) => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  await page.goto('/plaza/report');
  await page.getByText('其他', { exact: true }).click();
  const submit = page.getByRole('button', { name: '提交', exact: true });
  await expect(submit).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('找不到举报对象');
  const id = '918fb3c7-d6af-4503-9fa4-84f25408329a';
  for (const kind of ['work', 'comment']) {
    await page.goto('/plaza/report?' + kind + '=' + id);
    await expect(submit).toBeDisabled();
    await page.getByText('肖像、隐私或版权受到侵犯', { exact: true }).click();
    await expect(page.getByRole('radio', { name: /侵犯他人权益/ })).toBeChecked();
    const radio = page.getByRole('radio', { name: /角色信息违规/ });
    await page.getByText('如把未成年角色标为成年，或将真人标为原创', { exact: true }).click();
    await expect(radio).toBeChecked();
    await expect(page.getByRole('radio', { name: /侵犯他人权益/ })).not.toBeChecked();
    await page.getByRole('textbox', { name: /补充说明/ }).fill('  合成测试  ');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    const sent = page.waitForResponse((r) => r.url().endsWith(PlazaEndpoints.report.path));
    await submit.click();
    await sent;
    expect(writes.at(-1)).toEqual({
      target: { kind, [kind + 'Id']: id },
      reason: 'hard_boundary',
      note: '合成测试',
    });
    await expect(page).not.toHaveURL(new RegExp('/plaza/report\\?' + kind + '='));
  }
  expect(writes).toHaveLength(2);
});

test('会员表不把公开渠道写成付费专属，链接进入真实的插件状态页', async ({ page }) => {
  await loginUser(page, 'browser_avatar');
  await page.goto('/membership');
  await expect(page.getByRole('table')).not.toContainText('接入 QQ / 微信');
  await page.getByRole('link', { name: /微信与 QQ 接入/ }).click();
  await expect(page).toHaveURL(/\/settings\/plugins$/);
  await expect(page.getByRole('button', { name: /微信接入/ })).toBeVisible();
});

test('微伴角色详情点赞后变实心，取消后恢复空心，评论入口可以跳转', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.35'));
  await loginUser(page, 'browser_avatar');
  await page.goto('/plaza');
  await page.locator('.official-entry').first().click();
  const side = page.locator('.official-page .persona-head-aside');
  const like = side.getByRole('button', { name: /点赞/ });
  const comments = side.getByRole('button', { name: /条评论/ });
  const heart = like.locator('svg');
  await expect(heart).toHaveAttribute('fill', 'none');
  const start = (await like.boundingBox())!;
  const end = (await comments.boundingBox())!;
  expect(start.height).toBeGreaterThanOrEqual(44);
  expect(end.height).toBeGreaterThanOrEqual(44);
  expect(start.x).toBe(end.x);
  expect(start.y + start.height).toBeLessThanOrEqual(end.y);
  await like.click();
  await expect(like).toHaveAttribute('aria-pressed', 'true');
  await expect(heart).toHaveAttribute('fill', 'currentColor');
  await like.click();
  await expect(like).toHaveAttribute('aria-pressed', 'false');
  await expect(heart).toHaveAttribute('fill', 'none');
  await comments.click();
  await expect(page.locator('#official-comments')).toBeInViewport();
  await page.route('**' + PlazaEndpoints.getMyProfile.path, (route) =>
    route.fulfill({
      json: {
        authorId: '0199f0a0-0000-7000-8000-000000009011',
        nickname: '测试作者',
        avatarMediaId: null,
        avatarUrl: null,
        bannedUntil: null,
      },
    }),
  );
  await page.getByRole('button', { name: '说点什么…' }).click();
  const form = page.locator('.stacked-composer');
  const send = form.getByRole('button', { name: '发送', exact: true });
  await expect(send).toBeDisabled();
  await form.getByRole('textbox').fill('评论预览');
  await expect(send).toBeEnabled();
  // Playwright 点击时会自动滚动，先核对用户能否直接点到发送。
  await expect
    .poll(() =>
      send.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      }),
    )
    .toBe(true);
  expect((await send.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect((await send.locator('span').boundingBox())!.height).toBeLessThanOrEqual(36);
  expect(await form.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await form.getByRole('button', { name: '取消', exact: true }).click();
  await expect(form).toHaveCount(0);
});

test('小屏大字的再次查找和反馈截图移除不挤占旁边内容，不缩小主提交', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.35'));
  await loginUser(page, 'browser_avatar');
  const queries: string[] = [];
  await page.route('**/api/v1/search/character-candidates', (route) => {
    queries.push(route.request().postDataJSON().query);
    return route.fulfill({ json: { items: [] } });
  });
  await page.goto('/plaza?tab=official');
  await page.getByPlaceholder('搜索名字、别名或作品').fill('虚构演员');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await page.getByRole('button', { name: '查找公开人物或作品' }).click();
  await page.getByLabel('补充作品或职业').fill('远行');
  const again = page.getByRole('button', { name: '再查一次' });
  await expect(again).toBeEnabled();
  expect((await again.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect((await again.locator('span').boundingBox())!.height).toBeLessThanOrEqual(36);
  await again.click();
  await expect.poll(() => queries.length).toBe(2);
  expect(queries[1]).toContain('远行');
  await page.goto('/support/new');
  const buffer = await sharp({
    create: { width: 120, height: 105, channels: 3, background: '#86bb95' },
  })
    .png()
    .toBuffer();
  await page.locator('.support-upload-input').setInputFiles(
    Array.from({ length: 4 }, (_, i) => ({
      name: 'demo-' + i + '.png',
      mimeType: 'image/png',
      buffer,
    })),
  );
  const grid = page.locator('.feedback-screenshots');
  const remove = grid.getByRole('button', { name: '移除' });
  await expect(remove).toHaveCount(4);
  await expect(remove.first()).toBeEnabled();
  await expect
    .poll(() =>
      grid
        .getByRole('img')
        .evaluateAll((images) => images.every((img) => (img as HTMLImageElement).naturalWidth > 0)),
    )
    .toBe(true);
  expect(
    await remove.evaluateAll(
      (buttons) => new Set(buttons.map((b) => b.getBoundingClientRect().top)).size,
    ),
  ).toBe(1);
  expect(await grid.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect((await remove.first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect((await remove.first().locator('span').boundingBox())!.height).toBeLessThanOrEqual(36);
  await remove.first().click();
  await expect(remove).toHaveCount(3);
  expect(
    (await page.locator('.action-footer button.primary').boundingBox())!.height,
  ).toBeGreaterThanOrEqual(48);
});
