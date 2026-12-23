import { test, expect, type Page } from './fixtures.js';
import { IdentityEndpoints } from '@weiban/contracts';
import { randomUUID } from 'node:crypto';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
async function login(page: Page, username: string) {
  await page.goto('/');
  await button(page, '登录').click();
  await page.getByLabel('账号', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await button(page, '同意并登录').click();
}
test('修改地区：非省会、区县和海外城市正确入库，返回无空步', async ({ page }) => {
  await login(page, 'browser_layout');
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PATCH' && r.url().endsWith(IdentityEndpoints.updateProfile.path))
      writes.push(r.postDataJSON().city);
  });
  await page.goto('/profile');
  const open = async (group: string) => {
    await page.locator('a[href="/profile/region"]').click();
    await expect(page.getByText('定位到的位置')).toHaveCount(0);
    await page.getByRole('link', { name: group, exact: true }).click();
  };
  const finish = async (value: string) => {
    await expect(page).toHaveURL(/\/profile$/);
    await expect(page.locator('a[href="/profile/region"]')).toContainText(value);
    expect(writes.at(-1)).toBe(value);
  };
  await open('中国大陆');
  await button(page, '广东省').click();
  await page.getByRole('radio', { name: '佛山市', exact: true }).click();
  await finish('佛山市');
  await open('中国大陆');
  await button(page, '广东省').click();
  await button(page, '佛山市的区县').click();
  await page.getByRole('radio', { name: '顺德区', exact: true }).click();
  await finish('佛山市 顺德区');
  await open('亚洲');
  await button(page, '马来西亚').click();
  const layer = page.getByRole('dialog', { name: '马来西亚', exact: true });
  await layer.getByRole('searchbox').fill('Johor Bahru');
  await layer.getByRole('radio', { name: /^新山/ }).first().click();
  await finish('马来西亚 新山');
  await page.reload();
  await expect(page.locator('a[href="/profile/region"]')).toContainText('马来西亚 新山');
  expect(writes).toEqual(['佛山市', '佛山市 顺德区', '马来西亚 新山']);
});
test('首次填写地区，选区和返回均不提前写入', async ({ page, request }) => {
  const username = 'reg_' + randomUUID().replaceAll('-', '').slice(0, 12);
  const res = await request.post('http://127.0.0.1:3000/api/v1/auth/register', {
    data: {
      username,
      password: 'correct horse battery',
      device: {
        platform: 'web',
        name: '地区选择测试',
        appVersion: '7.6',
        timeZone: 'Asia/Shanghai',
      },
    },
  });
  expect(res.ok()).toBeTruthy();
  await page.setViewportSize({ width: 320, height: 700 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.35'));
  await login(page, username);
  const heading = page.getByRole('heading', { name: 'TA 该怎么称呼你？' });
  await expect(heading).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  expect(await heading.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const arrow = page.getByRole('button', { name: '返回登录' }).locator('.back-arrow');
  expect((await arrow.boundingBox())!.x).toBe(16);
  await page.getByLabel('昵称', { exact: true }).fill('星星');
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith(IdentityEndpoints.updateProfile.path) && r.method() === 'PATCH')
      writes.push(r.postDataJSON().city);
  });
  await page.getByRole('button', { name: /^地区/ }).click();
  await button(page, '亚洲').click();
  await button(page, '新加坡').click();
  const layer = page.getByRole('dialog', { name: '新加坡', exact: true });
  await layer.getByRole('searchbox').fill('Tampines');
  await layer.getByRole('radio', { name: /淡滨尼/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByLabel('昵称', { exact: true })).toHaveValue('星星');
  await expect(page.getByText('新加坡 淡滨尼')).toBeVisible();
  expect(writes).toEqual([]);
  await button(page, '下一步').click();
  await expect.poll(() => writes).toEqual(['新加坡 淡滨尼']);
});

test('长通讯录将实际显示名与字母索引对上，刘、沈、唐、王分别能跳到', async ({ page }) => {
  const replacements: Record<string, string> = { A: '刘老根', B: '沈晓', C: '唐宁', D: '王小青' };
  await page.route(/\/api\/v1\/characters\/[a-f0-9-]{36}$/, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const json = await response.json();
    const name = replacements[json.name?.charAt(0)];
    if (name && json.name.includes('布局测试')) json.name = name;
    return route.fulfill({ response, json });
  });
  await login(page, 'browser_layout');
  await page
    .getByRole('navigation', { name: '主导航' })
    .getByRole('link', { name: '通讯录', exact: true })
    .click();
  await expect(page.locator('#letter-Z a')).toHaveCount(16, { timeout: 15000 });
  for (const [initial, name] of [
    ['S', '沈晓'],
    ['L', '刘老根'],
    ['W', '王小青'],
    ['T', '唐宁'],
  ] as const) {
    const section = page.locator('#letter-' + initial);
    await expect(
      section.locator('.contact-name').filter({ hasText: new RegExp('^' + name + '$') }),
    ).toBeVisible();
    await page
      .getByRole('navigation', { name: '字母索引' })
      .getByRole('button', { name: initial, exact: true })
      .click();
    await expect(
      section.locator('.contact-name').filter({ hasText: new RegExp('^' + name + '$') }),
    ).toBeInViewport();
    await expect
      .poll(() =>
        section.evaluate((el) =>
          Math.abs(
            el.getBoundingClientRect().top -
              (document.querySelector('.contacts-page .nav-bar')?.getBoundingClientRect().bottom ??
                0),
          ),
        ),
      )
      .toBeLessThan(5);
  }
});
