import { expect, test, type Page } from './fixtures.js';
import { loginUser } from './persona-ui.js';

async function openWriter(page: Page) {
  await page.getByRole('button', { name: '写信', exact: true }).click();
  await page.getByRole('radio').first().click();
  const editor = page.getByRole('textbox', { name: '信的正文' });
  await expect(editor).toBeEditable();
  return editor;
}

test('慢信系统返回可继续、完整保存或放弃，保存失败仍保留正文', async ({ page }) => {
  await loginUser(page, 'browser_layout');
  await page.goto('/play/letters');
  const editor = await openWriter(page);
  const writer = page.url();
  const body = '信'.repeat(1962) + crypto.randomUUID() + '💚';
  await editor.fill(body + '💚');
  await page.evaluate(() => history.back());
  await expect(page.getByRole('menuitem', { name: '保存草稿' })).toBeDisabled();
  await page.getByRole('button', { name: '继续写' }).click();
  await expect(editor).toHaveValue(body + '💚');

  await editor.fill(body);
  await page.route(
    '**/api/v1/play/letter-drafts/*',
    (route) =>
      route.fulfill({ status: 503, json: { code: 'unavailable', message: '测试保存中断' } }),
    { times: 1 },
  );
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('menuitem', { name: '保存草稿', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(editor).toHaveValue(body);
  await page.evaluate(() => history.back());
  await page.getByRole('menuitem', { name: '保存草稿', exact: true }).click();
  await expect(page).toHaveURL(/\/play\/letters$/);
  await openWriter(page);
  await expect(editor).toHaveValue(body);

  await editor.fill('本次放弃的修改');
  await page.evaluate(() => history.back());
  await page.getByRole('menuitem', { name: '不保存' }).click();
  await expect(page).toHaveURL(/\/play\/letters$/);
  await page.goto(writer);
  await expect(editor).toHaveValue(body);
  await editor.fill('');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('menuitem', { name: '不保存' }).click();
  await expect(page).toHaveURL(/\/play\/letters$/);
});

test('慢信寄出后丢失回执，保留修改并区分重试和明确寄出另一封', async ({ page }) => {
  await loginUser(page, 'browser_avatar');
  await page.goto('/play/letters');
  const editor = await openWriter(page);
  const ids: string[] = [];
  const sent: string[] = [];
  await page.route('**/api/v1/play/letters', async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    const result = await response.json();
    ids.push(route.request().postDataJSON().clientRequestId);
    sent.push(result.letter.letterId);
    if (ids.length === 1) {
      await route.fulfill({ status: 503, json: { code: 'unavailable', message: '测试回执丢失' } });
    } else await route.fulfill({ response });
  });
  await editor.fill('第一封信');
  const send = page.getByRole('button', { name: '寄出', exact: true });
  await send.click();
  await expect(page.getByRole('alert')).toBeVisible();
  await editor.fill('收到失败提示后改写的第二封信');
  await send.click();
  await expect(page.getByRole('alert')).toContainText('上一封信已经寄出');
  await expect(editor).toHaveValue('收到失败提示后改写的第二封信');
  expect(ids[1]).toBe(ids[0]);
  expect(sent[1]).toBe(sent[0]);
  await send.click();
  await expect(page).toHaveURL(/\/chat\//);
  expect(ids).toHaveLength(3);
  expect(ids[2]).not.toBe(ids[0]);
  expect(sent[2]).not.toBe(sent[0]);
});

test('保存期间会话失效会先回登录页，旧账号迟到的回执不会跳走新账号', async ({ page }) => {
  await loginUser(page, 'browser_guide_scenario');
  await page.goto('/play/letters');
  const editor = await openWriter(page);
  const writer = page.url();
  const oldBody = '只有原账号能看到 ' + crypto.randomUUID();
  await editor.fill(oldBody);
  let deliver: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    deliver = resolve;
  });
  await page.route('**/api/v1/play/letter-drafts/*', async (route) => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await page.evaluate(() => history.back());
  const saving = page.waitForRequest(
    (req) => req.method() === 'PUT' && req.url().includes('/play/letter-drafts/'),
  );
  await page.getByRole('menuitem', { name: '保存草稿' }).click();
  await saving;
  let expired = false;
  await page.route('**/api/v1/**', async (route) => {
    if (!expired && route.request().method() === 'GET') {
      expired = true;
      await route.fulfill({
        status: 401,
        json: {
          error: { code: 'unauthenticated', message: '请重新登录', requestId: 'synthetic-expiry' },
        },
      });
    } else await route.fallback();
  });
  await page.evaluate(() => window.dispatchEvent(new Event('weiban:settings-updated')));
  try {
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(editor).toHaveCount(0);
    await page.getByLabel('账号', { exact: true }).fill('browser_guide');
    await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
    await page.getByRole('button', { name: '同意并登录', exact: true }).click();
    await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  } finally {
    deliver();
  }
  await expect(page).toHaveURL(/\/chat$/);
  await page.goto(writer);
  await expect(editor).toBeEditable();
  await expect(editor).not.toHaveValue(oldBody);
});
