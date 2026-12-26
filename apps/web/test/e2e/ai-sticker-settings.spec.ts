import { expect, test } from './fixtures.js';

test('角色表情包从设置进入，保存失败时保留原值，保存成功后刷新仍生效', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill('browser_avatar');
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  await page
    .getByRole('navigation', { name: '主导航' })
    .getByRole('link', { name: '我', exact: true })
    .click();
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.getByRole('link', { name: '聊天设置', exact: true }).click();
  await expect(page.getByRole('switch', { name: '显示消息已读状态' })).toBeVisible();
  await page.getByRole('link', { name: '聊天背景', exact: true }).click();
  await page
    .getByRole('link', { name: /测试陪伴角色/ })
    .first()
    .click();
  await expect(page.getByRole('heading', { name: '聊天背景' })).toBeVisible();
  await page.getByRole('button', { name: '返回', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择聊天' })).toBeVisible();
  await page.getByRole('button', { name: '返回', exact: true }).click();
  await page.getByRole('link', { name: '角色表情包', exact: true }).click();

  const allowed = page.getByRole('switch', { name: '允许角色发表情包' });
  const frequency = page.getByRole('button', { name: /默认发送频率/ });
  await expect(allowed).toBeChecked();
  await expect(frequency).toContainText('少发');
  await testInfo.attach('角色表情包设置', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  });
  const endpoint = '**/me/companion-defaults';
  await page.route(endpoint, (route) =>
    route.request().method() === 'PATCH' ? route.fulfill({ status: 503 }) : route.continue(),
  );
  await allowed.click();
  await expect(page.getByRole('alert')).toContainText('保存失败');
  await expect(allowed).toBeChecked();
  await page.unroute(endpoint);

  await allowed.click();
  await expect(allowed).not.toBeChecked();
  await expect(frequency).toBeDisabled();
  await page.reload();
  await expect(allowed).toBeVisible();
  await expect(allowed).not.toBeChecked();
  await expect(frequency).toBeDisabled();
  await allowed.click();
  await expect(allowed).toBeChecked();
  await frequency.click();
  await page
    .getByRole('dialog', { name: '默认发送频率' })
    .getByRole('radio', { name: '多发' })
    .click();
  await expect(frequency).toContainText('多发');
  await page.reload();
  await expect(frequency).toContainText('多发');

  await frequency.click();
  await page.getByRole('radio', { name: '少发' }).click();
  await expect(frequency).toContainText('少发');

  await page.goto('/chat');
  await page.getByRole('link', { name: /测试陪伴角色/ }).click();
  await page.getByRole('link', { name: '聊天信息', exact: true }).click();
  const chatFrequency = page.getByRole('button', { name: /角色表情包频率/ });
  await expect(chatFrequency).toContainText('跟随全局设置');
  await chatFrequency.click();
  await page.getByRole('radio', { name: '不发' }).click();
  await expect(chatFrequency).toContainText('不发');
  await page.reload();
  await expect(chatFrequency).toContainText('不发');
  await chatFrequency.click();
  await page.getByRole('radio', { name: '跟随全局设置' }).click();
  await expect(chatFrequency).toContainText('跟随全局设置');
});
