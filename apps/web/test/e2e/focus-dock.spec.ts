import { expect, test } from './fixtures.js';
import { FocusEndpoints } from '@weiban/contracts';
import { loginUser } from './persona-ui.js';

test('收起专注不顶下页面，可拖动，滚动时变淡，点击回到同一计时', async ({ page }) => {
  const session = {
    focusId: 'de401100-aa00-4001-b100-000000000010',
    characterId: 'abcd1000-aa00-4001-b100-000000000012',
    plannedMinutes: 25,
    note: null,
    startedAt: new Date().toISOString(),
    endsAt: new Date(Date.now() + 1500000).toISOString(),
    result: 'in_progress',
    endedAt: null,
  };
  let show = false;
  await page.route('**' + FocusEndpoints.getActive.path, (r) =>
    r.fulfill({ json: { session: show ? session : null } }),
  );
  await loginUser(page);
  await page.goto('/settings');
  const title = page.getByRole('heading', { name: '设置', exact: true }).first();
  await expect(title).toBeVisible();
  const before = await title.boundingBox();
  show = true;
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('weiban:update', {
        detail: { type: 'data.changed', data: { section: 'focus' } },
      }),
    ),
  );
  const link = page.getByRole('link', { name: /正在专注/ });
  await expect(link).toHaveText(/^\d+:\d\d$/);
  expect((await title.boundingBox())!.y).toBe(before!.y);
  const dock = page.locator('.activity-dock');
  // 启动层消失后再发送原生指针事件，否则拖动会落在启动画面上。
  await link.click({ trial: true });
  const b = (await link.boundingBox())!;
  await page.mouse.move(b.x + 25, b.y + 25);
  await page.mouse.down();
  await page.mouse.move(32, 300, { steps: 9 });
  await page.mouse.up();
  await expect(page).toHaveURL(/\/settings$/);
  expect((await link.boundingBox())!.x).toBeLessThan(25);
  await page.mouse.move(140, 448);
  await page.mouse.wheel(0, 270);
  const bounds = page.locator('.activity-bounds');
  await expect(bounds).toHaveAttribute('data-dim', 'true');
  await expect
    .poll(() => dock.evaluate((e) => Number(getComputedStyle(e).opacity)))
    .toBeLessThan(0.6);
  await expect(bounds).not.toHaveAttribute('data-dim', 'true');
  await expect(dock).toHaveCSS('opacity', '1');
  await link.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(async () => (await link.boundingBox())!.x).toBeGreaterThan(200);
  await link.click();
  await expect(page).toHaveURL(/\/play\/focus$/);
  await expect(link).toHaveCount(0);
});
