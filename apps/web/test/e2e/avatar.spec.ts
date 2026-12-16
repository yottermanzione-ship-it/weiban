import { expect, test } from './fixtures.js';
test('角色默认头像不随备注改变；实际私有头像裁剪、失败回退和恢复', async ({ page }) => {
  // 需要等一轮已鉴权的 25 秒同步，再完成上传和恢复断言。
  test.setTimeout(60_000);
  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill('browser_avatar');
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await page.goto('/contacts');
  await page.getByRole('link', { name: /测试陪伴角色/ }).click();
  const profilePath = new URL(page.url()).pathname;
  const sources = page.getByRole('menu');
  const avatar = page.getByRole('img', { name: '测试陪伴角色头像', exact: true });
  await expect(avatar).toBeVisible();
  await expect(avatar).toContainText('测试');
  // The profile and contact list can finish loading between locator resolution and
  // evaluation. A detached avatar has no computed style; never use that as the
  // reference color for the canonical-name invariant.
  let originalColor = '';
  await expect
    .poll(async () => {
      originalColor = await avatar.evaluate((element) =>
        element.isConnected ? getComputedStyle(element).backgroundColor : '',
      );
      return originalColor;
    })
    .toMatch(/^rgb\(\d+, \d+, \d+\)$/);
  await page.getByRole('link', { name: '设置备注和头像', exact: true }).click();
  await page.getByLabel('备注名').fill('王一博');
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page).toHaveURL(profilePath);
  await page.goto(profilePath);
  await expect(avatar).toBeVisible();
  await page.getByRole('button', { name: '设置头像', exact: true }).click();
  await expect(sources.getByRole('menuitem', { name: '恢复默认头像', exact: true })).toHaveCount(0);
  await sources.getByRole('button', { name: '取消', exact: true }).click();
  await expect(avatar).toContainText('测试');
  await expect
    .poll(() => avatar.evaluate((element) => getComputedStyle(element).backgroundColor))
    .toBe(originalColor);
  const purposes: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/media?'))
      purposes.push(new URL(request.url()).searchParams.get('purpose')!);
  });
  await page.getByRole('button', { name: '设置头像', exact: true }).click();
  await page.getByLabel('头像', { exact: true }).setInputFiles({
    name: 'private-avatar.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGqoAAAAASUVORK5CYII=',
      'base64',
    ),
  });
  await page.waitForFunction(
    () =>
      document.querySelector('canvas')?.getContext('2d')?.getImageData(250, 250, 1, 1).data[3] ===
      255,
  );
  const upload = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).searchParams.get('purpose') === 'contact_avatar',
  );
  await page.getByRole('button', { name: '完成', exact: true }).click();
  const { mediaId } = (await (await upload).json()) as { mediaId: string };
  await expect(page.getByRole('status')).toContainText('已设置，只有你能看到');
  expect(purposes).toEqual(['contact_avatar']);
  await expect(avatar.locator('img')).toHaveJSProperty('naturalWidth', 512);
  const content = `**/api/v1/media/${mediaId}/content?**`;
  const failedUrls = new Set<string>();
  await page.route(content, (route) => {
    failedUrls.add(route.request().url());
    return route.fulfill({ status: 404, body: '' });
  });
  await page.reload();
  await expect.poll(() => failedUrls.size).toBeGreaterThan(0);
  await expect(avatar).toContainText('测试');
  await expect(avatar.locator('img')).toHaveCount(0);
  // 完整等过一次正常同步，损坏图片也只尝试原签名和一次重新签名。
  await page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/v1/sync/state',
  );
  expect(failedUrls.size).toBeLessThanOrEqual(2);
  await page.unroute(content);
  await page.reload();
  await expect(avatar.locator('img')).toHaveJSProperty('naturalWidth', 512);
  await page.getByRole('button', { name: '设置头像', exact: true }).click();
  await expect(sources.getByRole('menuitem', { name: '从相册选择', exact: true })).toBeVisible();
  await expect(sources.getByRole('menuitem', { name: '拍照', exact: true })).toBeVisible();
  await sources.getByRole('menuitem', { name: '恢复默认头像', exact: true }).click();
  await expect(sources).toHaveCount(0);
  await expect(page.getByRole('status')).toContainText('已恢复默认头像');
  await expect(page.getByRole('menuitem', { name: '恢复默认头像', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '设置头像', exact: true }).click();
  await expect(sources.getByRole('menuitem', { name: '恢复默认头像', exact: true })).toHaveCount(0);
  await sources.getByRole('button', { name: '取消', exact: true }).click();
  await expect(avatar).toContainText('测试');
  await expect
    .poll(() => avatar.evaluate((element) => getComputedStyle(element).backgroundColor))
    .toBe(originalColor);
  await page.getByRole('link', { name: '设置备注和头像', exact: true }).click();
  await page.getByLabel('备注名').fill('');
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page).toHaveURL(profilePath);
});
