import { expect, test, type Page } from './fixtures.js';
import { HealthEndpoints as E } from '@weiban/contracts';
import { loginUser } from './persona-ui.js';

const path = '/services/period/day/';
const toggle = (page: Page) => page.getByRole('checkbox', { name: '这天在经期中' });
const chip = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const write = '**' + E.writeDay.path;
const settled = async (page: Page) => {
  await expect(page.getByText('保存中…', { exact: true })).toHaveCount(0);
};
test('开关立刻提交，收起中间一天保留前后备注，重启应用仍然一致', async ({ page }) => {
  await loginUser(page, 'browser_other');
  const days = ['2025-07-04', '2025-07-05', '2025-07-06'];
  for (const date of days) {
    await page.goto(path + date);
    await expect(chip(page, '保存')).toHaveCount(0);
    await toggle(page).check();
    await chip(page, '少').click();
    await chip(page, '轻').click();
    await page.getByRole('textbox', { name: '备注' }).fill('日记' + date);
    await settled(page);
  }
  await page.goto(path + days[1]);
  await expect(toggle(page)).toBeChecked();
  await toggle(page).uncheck();
  await settled(page);
  await page.reload();
  await expect(toggle(page)).toBeVisible();
  await expect(toggle(page)).not.toBeChecked();
  for (const date of [days[0], days[2]]) {
    await page.goto(path + date);
    await expect(toggle(page)).toBeChecked();
    await expect(chip(page, '少')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('textbox', { name: '备注' })).toHaveValue('日记' + date);
  }
});
test('快速开关串行处理旧回执，返回前会等最后一条备注保存', async ({ page }) => {
  await loginUser(page);
  const date = '2025-08-14';
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  let active = 0,
    peak = 0;
  const order: boolean[] = [];
  await page.route(write, async (route) => {
    active++;
    peak = Math.max(peak, active);
    const r = await route.fetch();
    order.push(!!route.request().postDataJSON().log);
    if (order.length === 1) await gate;
    active--;
    await route.fulfill({ response: r });
  });
  await page.goto(path + date);
  try {
    await toggle(page).check();
    await expect.poll(() => order.length).toBe(1);
    await toggle(page).uncheck();
    await expect(toggle(page)).not.toBeChecked();
  } finally {
    release();
  }
  await expect.poll(() => order).toEqual([true, false]);
  await settled(page);
  expect(peak).toBe(1);
  await toggle(page).check();
  await page.getByRole('textbox', { name: '备注' }).fill('最后一次输入');
  await chip(page, '返回').click();
  await expect(page).toHaveURL(/period\?month=2025-08/);
  await page.goto(path + date);
  await expect(page.getByRole('textbox', { name: '备注' })).toHaveValue('最后一次输入');
});
test('失败不冒充已保存，回执丢失只查记录，切换日期互不覆盖', async ({ page }) => {
  await loginUser(page);
  let calls = 0;
  await page.route(write, async (route) => {
    calls++;
    if (calls === 1) return route.abort();
    if (calls === 2) {
      await route.fetch();
      return route.abort();
    }
    return route.continue();
  });
  await page.goto(path + '2024-10-01');
  await toggle(page).check();
  await expect(page.getByRole('alert')).toContainText('没有保存成功');
  await chip(page, '重试').click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await settled(page);
  expect(calls).toBe(2);
  await page.reload();
  await expect(toggle(page)).toBeChecked();
  await page.goto(path + '2024-10-02');
  await expect(toggle(page)).toBeVisible();
  await expect(toggle(page)).not.toBeChecked();
  expect(calls).toBe(2);
});

test('写请求已成功但响应和回查都断网时，重新联网先读最终状态', async ({ page }) => {
  await loginUser(page);
  let writes = 0,
    lost = false;
  await page.route('**' + E.readDay.path, (r) => (lost ? r.abort() : r.continue()));
  await page.route(write, async (route) => {
    writes++;
    if (writes === 1) {
      await route.fetch();
      lost = true;
      return route.abort();
    }
    return route.continue();
  });
  await page.goto(path + '2024-09-26');
  await toggle(page).check();
  await expect(page.getByRole('alert')).toHaveText('暂时无法确认是否保存。');
  await toggle(page).uncheck();
  lost = false;
  await chip(page, '重新核对').click();
  await expect(chip(page, '改用我的修改')).toBeVisible();
  await chip(page, '改用我的修改').click();
  await settled(page);
  await expect.poll(() => writes).toBe(2);
  await page.reload();
  await expect(toggle(page)).toBeVisible();
  await expect(toggle(page)).not.toBeChecked();
});
