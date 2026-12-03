import { expect, test } from './fixtures.js';
import {
  ClientLogAdminEndpoints,
  IdentityAdminEndpoints,
  PlazaAdminEndpoints,
  PushAdminEndpoints,
  RoleRequestAdminEndpoints,
  SupportAdminEndpoints,
} from '@weiban/contracts';
import { setAdminVisibility } from './admin-visibility.js';

const ordinaryPaths = [
  RoleRequestAdminEndpoints.list.path,
  SupportAdminEndpoints.list.path,
  PlazaAdminEndpoints.pendingReportCount.path,
  IdentityAdminEndpoints.pendingDeletionCount.path,
  PushAdminEndpoints.listAdminAlerts.path,
  ClientLogAdminEndpoints.list.path,
];
function invalidateRepeatedly() {
  for (const name of [
    'alerts-changed',
    'role-requests-changed',
    'client-issues-changed',
    'alerts-changed',
  ])
    window.dispatchEvent(new Event('weiban-admin:' + name));
}

test('普通管理待办和版本信息在前台按期刷新；隐藏期间的通知及重叠请求合并', async ({ page }) => {
  test.setTimeout(60_000);
  const counts = new Map<string, number>();
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET') counts.set(path, (counts.get(path) ?? 0) + 1);
  });
  const expectReads = (ordinary: number, health: number) =>
    expect
      .poll(() => [...ordinaryPaths, '/health'].map((path) => counts.get(path) ?? 0))
      .toEqual([...ordinaryPaths.map(() => ordinary), health]);
  const lastSync = page.locator('.os-sidebar-status time');
  let syncedAt = 0;
  async function waitForCompletedRefresh() {
    // The sidebar timestamp advances after all six responses have been processed.
    // Counting requests or waiting for a previously idle page can finish before that.
    const readTimestamp = async () => Date.parse((await lastSync.getAttribute('datetime')) ?? '');
    await expect.poll(readTimestamp).toBeGreaterThan(syncedAt);
    syncedAt = await readTimestamp();
  }
  await page.addInitScript(setAdminVisibility, 'hidden');
  await page.clock.install();
  await page.goto('http://127.0.0.1:5174/scan-payments');
  await page.getByLabel('管理员账号').fill('browser_admin');
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('button', { name: '收款设置', exact: true })).toBeVisible();
  await page.clock.fastForward(6 * 60_000);
  await expectReads(0, 0);
  await page.route('**/health', (route) => route.fulfill({ json: { contractVersion: '99.1' } }), {
    times: 1,
  });
  await page.evaluate(setAdminVisibility, 'visible');
  await expectReads(1, 1);
  await expect(page.getByText(/服务器已是 99\.1/)).toBeVisible();
  await waitForCompletedRefresh();
  await page.evaluate(setAdminVisibility, 'hidden');
  await page.clock.fastForward(15_000);
  await page.evaluate(setAdminVisibility, 'visible');
  await page.waitForLoadState('networkidle');
  await expectReads(1, 1);
  await page.clock.fastForward(60_000);
  await expectReads(2, 1);
  await waitForCompletedRefresh();

  await page.evaluate(setAdminVisibility, 'hidden');
  await page.evaluate(invalidateRepeatedly);
  await page.clock.fastForward(5_000);
  await expectReads(2, 1);
  await page.evaluate(setAdminVisibility, 'visible');
  await expectReads(3, 1);
  await waitForCompletedRefresh();
  await page.evaluate(setAdminVisibility, 'hidden');
  await page.clock.fastForward(8 * 60 * 60_000);
  await expectReads(3, 1);
  await page.evaluate(setAdminVisibility, 'visible');
  await expectReads(4, 2);
  await expect(page.getByText(/服务器已是 99\.1/)).toHaveCount(0);
  await waitForCompletedRefresh();

  // An action during a slow read may change server data. Keep one trailing refresh.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    '**' + ClientLogAdminEndpoints.list.path + '?*',
    async (route) => {
      await gate;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await page.evaluate(invalidateRepeatedly);
    await expectReads(5, 2);
    await page.evaluate(invalidateRepeatedly);
    await page.evaluate(invalidateRepeatedly);
    await expectReads(5, 2);
  } finally {
    release();
  }
  await expectReads(6, 2);
  await page.waitForLoadState('networkidle');
  await expectReads(6, 2);
});
