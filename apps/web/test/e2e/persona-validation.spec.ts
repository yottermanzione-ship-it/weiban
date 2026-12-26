import { test, expect } from './fixtures.js';
import { loginUser, editText } from './persona-ui.js';
import { UserCustomEndpoints, RoleRequestEndpoints } from '@weiban/contracts';
test('创建和试聊按表单顺序聚焦未完成的项，保留已填内容，未通过校验不发送请求', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await loginUser(page);
  let writes = 0;
  page.on('request', (r) => {
    if (
      r.method() === 'POST' &&
      [UserCustomEndpoints.create.path, UserCustomEndpoints.draftTrial.path].some((p) =>
        r.url().endsWith(p),
      )
    )
      writes++;
  });
  await page.goto('/characters/custom/new');
  const create = page.getByRole('button', { name: '创建角色', exact: true });
  await create.click();
  const name = page.getByRole('button', { name: /^名字/ }),
    detail = page.getByRole('button', { name: /^人设描述/ });
  await expect(name).toBeFocused();
  await expect(name).toBeInViewport();
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(name).toHaveAccessibleDescription('请填写名字');
  await expect(detail).toHaveAccessibleDescription(/50 字/);
  await editText(page, '名字', '林夕');
  await expect(name).not.toHaveAttribute('aria-invalid', 'true');
  await page.getByRole('button', { name: '试聊', exact: true }).click();
  await expect(detail).toBeFocused();
  await expect(detail).toBeInViewport();
  await editText(page, '人设描述', '晴天');
  await create.click();
  await expect(detail).toBeFocused();
  await expect(detail).toHaveAccessibleDescription(/还差 48 字/);
  await expect(name).toContainText('林夕');
  expect(writes).toBe(0);
  await editText(page, '人设描述', '喜欢散步，喜欢阅读。'.repeat(6));
  await expect(page.locator('.custom-character [aria-invalid=true]')).toHaveCount(0);
});
test('空白的制卡申请在名字处给出帮助，不建立申请或冻结积分', async ({ page }) => {
  await loginUser(page);
  let writes = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith(RoleRequestEndpoints.create.path)) writes++;
  });
  await page.goto('/role-requests/new');
  const form = page.locator('.role-request-form form');
  const field = form.locator('input[required]');
  await field.fill('   ');
  await form.locator('button.primary').last().click();
  await expect(field).toBeFocused();
  await expect(field).toHaveAccessibleDescription('请填写想要制作的角色名');
  await field.fill('清和');
  await expect(field).toHaveAttribute('aria-invalid', 'false');
  expect(writes).toBe(0);
});
