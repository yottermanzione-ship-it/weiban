import { randomUUID } from 'node:crypto';
import type { ChannelCharacter, ChannelState } from '@weiban/contracts';
import { expect, test } from './fixtures.js';

const managerUrl = 'https://q.qq.com/qqbot/openclaw/index.html';

test.use({ trace: 'off' });

test('QQ 官方网址先于表单，打开后可返回，配对后保留已绑定状态', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  // 其他接口走本地测试服务。仅模拟 QQ 通道状态和 QQ 外部页面，不接触 QQ 账号。
  let character: ChannelCharacter | undefined;
  let qq: ChannelState | undefined;
  let connected = false;
  const testSecret = randomUUID();
  await page.route('**/api/v1/channels', async (route) => {
    const response = await route.fetch();
    const data: { items: ChannelState[]; characters: ChannelCharacter[] } = await response.json();
    character = data.characters.find((item) => item.name === '测试陪伴角色');
    qq ??= data.items.find((item) => item.channel === 'qq');
    if (!qq) throw new Error('本地夹具缺少 QQ 接入状态');
    qq = { ...qq, integration: 'live' };
    await route.fulfill({
      response,
      json: { ...data, items: data.items.map((item) => (item.channel === 'qq' ? qq : item)) },
    });
  });
  await page.route('**/api/v1/channels/qq/binding', async (route) => {
    const request = route.request();
    const body = request.postDataJSON();
    connected =
      request.method() === 'POST' &&
      body.characterId === character?.characterId &&
      body.appSecret === testSecret &&
      body.appId === '1234500000';
    if (!connected || !qq || !character) {
      await route.fulfill({ status: 400, json: {} });
      return;
    }
    qq = {
      ...qq,
      status: 'pending',
      characterId: character.characterId,
      characterName: character.name,
    };
    await route.fulfill({
      json: {
        binding: qq,
        pairingCode: '001122AABB',
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      },
    });
  });
  await context.route(managerUrl, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>QQ 管理页夹具</title>' }),
  );

  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill('browser_guide');
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await page.goto('/settings/plugins');
  await page.getByRole('button', { name: /QQ接入/ }).click();

  const sheet = page.getByRole('dialog', { name: 'QQ接入' });
  const link = sheet.getByRole('link', { name: managerUrl });
  const role = sheet.getByRole('button', { name: /测试陪伴角色/ });
  const secret = sheet.getByLabel('AppSecret', { exact: true });
  const connect = sheet.getByRole('button', { name: '连接QQ并生成绑定码' });
  await expect(link).toBeInViewport();
  await expect(secret).toHaveAttribute('type', 'password');
  for (const field of [role, secret]) {
    expect(
      await field.evaluate((node, url) => {
        const anchor = node.closest('[role=dialog]')?.querySelector(`a[href="${url}"]`);
        return (
          !!anchor &&
          Boolean(anchor.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)
        );
      }, managerUrl),
    ).toBe(true);
  }
  await expect(sheet.getByRole('region', { name: 'QQ绑定引导' })).toContainText('扫码聊天');
  await expect(connect).toBeDisabled();
  await sheet.getByRole('button', { name: '复制网址' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(managerUrl);

  const popupPromise = page.waitForEvent('popup');
  await link.click();
  const popup = await popupPromise;
  await expect(popup).toHaveURL(managerUrl);
  expect(await popup.evaluate(() => window.opener)).toBeNull();
  await popup.close();
  await expect(sheet).toBeVisible();
  expect(connected).toBe(false);

  await role.click();
  await sheet.getByLabel('AppID', { exact: true }).fill('1234500000');
  await expect(connect).toBeDisabled();
  await secret.fill(testSecret);
  await connect.click();
  await expect(sheet.getByLabel('QQ绑定命令')).toHaveValue('绑定 001122AABB');
  expect(connected).toBe(true);
  await expect(secret).toHaveCount(0);
  await expect(link).toBeVisible();
  if (!qq) throw new Error('本地夹具缺少待确认状态');
  qq = { ...(qq as ChannelState), status: 'active', boundAt: '2026-12-17T09:00:00.000Z' };
  await expect(sheet.getByText('已绑定', { exact: true })).toBeVisible();
  await expect(sheet.getByLabel('QQ绑定命令')).toHaveCount(0);
  await expect(sheet.getByRole('region', { name: 'QQ绑定引导' })).toHaveCount(0);
  await expect(sheet.getByRole('button', { name: /保存出口角色/ })).toBeDisabled();
  await page.reload();
  await page.getByRole('button', { name: /QQ接入/ }).click();
  await expect(sheet.getByText('已绑定', { exact: true })).toBeVisible();
  await expect(secret).toHaveCount(0);
});
