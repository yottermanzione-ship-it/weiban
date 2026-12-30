import { type Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

const mobile = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile';
const filename = 'weiban-3.0.0-129-abcdef123456.apk';
const appUrl = `https://app.weiban.online/download-assets/${filename}`;
const browserUrl = `https://dl.weiban.online/download-assets/${filename}`;

test.use({ serviceWorkers: 'block' });

async function settings(page: Page, webVersionCode?: number) {
  if (webVersionCode) {
    await page.route('**/build-info.json?*', (route) =>
      route.fulfill({ json: { version: '下一网页版本', versionCode: webVersionCode } }),
    );
  }
  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill('browser_avatar');
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await page.goto('/settings');
  await page.getByRole('button', { name: '版本更新', exact: true }).click();
}

function androidRelease(page: Page, latestVersionCode: number, downloads: string[] = []) {
  return page.route('**/api/v1/app/version-check?*', async (route) => {
    const url = new URL(route.request().url());
    downloads.push(url.searchParams.get('versionCode') ?? '');
    const installed = Number(url.searchParams.get('versionCode'));
    await route.fulfill({
      json: {
        platform: 'android',
        latestVersion: '3.0.0',
        latestVersionCode,
        downloadUrl: appUrl,
        minSupportedVersionCode: 127,
        updateAvailable: latestVersionCode > installed,
        updateRequired: false,
        forceUpdateMessage: null,
        latestNote: null,
      },
    });
  });
}

test.describe('安卓手机上的普通浏览器', () => {
  test.use({ userAgent: mobile });
  test('版本更新只提供网页更新', async ({ page }) => {
    const queries: string[] = [];
    await androidRelease(page, 129, queries);
    await settings(page, 999_999);
    const dialog = page.getByRole('dialog', { name: '版本更新', exact: true });
    await expect(dialog.getByRole('button', { name: '更新网页', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '下载安卓新版', exact: true })).toHaveCount(0);
    expect(queries).toEqual([]);
  });
});

test.describe('首次从现有微伴获取正式安装包', () => {
  test.use({ userAgent: `${mobile} WeibanShell/3.0.0` });
  test('旧包从设置直接打开独立下载地址', async ({ page }) => {
    const queries: string[] = [];
    await androidRelease(page, 129, queries);
    await page.route(browserUrl, (route) =>
      route.fulfill({
        contentType: 'application/vnd.android.package-archive',
        headers: { 'Content-Disposition': `attachment; filename="${filename}"` },
        body: 'synthetic package download fixture',
      }),
    );
    await settings(page);
    const dialog = page.getByRole('dialog', { name: '版本更新', exact: true });
    await expect(dialog.getByText('当前网页已是最新版本', { exact: true })).toBeVisible();
    await expect(dialog.getByText('将用手机浏览器直接下载安装包。')).toBeVisible();
    const file = page.waitForEvent('download');
    await dialog.getByRole('button', { name: '下载安卓新版', exact: true }).click();
    expect((await file).url()).toBe(browserUrl);
    expect(queries).toEqual(['127']);
  });

  test('网页 SW 检查失败时，旧包仍可从独立地址下载安装包', async ({ page }) => {
    await page.addInitScript(() => {
      // 模拟旧壳的 SW 更新请求异常。实际的 SW 安装和接管在 account.spec.ts 验证。
      const update = async () => {
        throw new TypeError('offline service worker script');
      };
      Object.defineProperty(navigator, 'serviceWorker', {
        value: {
          controller: { scriptURL: new URL('/sw.js', location.href).href },
          getRegistration: async () => Object.assign(new EventTarget(), { update }),
          register: async () => ({}),
          addEventListener() {},
          removeEventListener() {},
        },
      });
    });
    const queries: string[] = [];
    await androidRelease(page, 129, queries);
    await page.route(browserUrl, (route) =>
      route.fulfill({
        contentType: 'application/vnd.android.package-archive',
        headers: { 'Content-Disposition': `attachment; filename="${filename}"` },
        body: 'synthetic package download fixture',
      }),
    );
    await settings(page);
    const dialog = page.getByRole('dialog', { name: '版本更新', exact: true });
    await expect(dialog.getByText('检查网页更新失败，请联网后重试')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '重新检查', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '更新网页', exact: true })).toHaveCount(0);
    const file = page.waitForEvent('download');
    await dialog.getByRole('button', { name: '下载安卓新版', exact: true }).click();
    expect((await file).url()).toBe(browserUrl);
    expect(queries).toEqual(['127']);
  });
});

test.describe('支持应用内下载的微伴', () => {
  test.use({ userAgent: `${mobile} WeibanShell/3.0.0 WeibanBuild/128` });
  test('同一弹窗提供两种更新，安卓下载显示权限与进度，失败后可重试', async ({ page }) => {
    await page.addInitScript(() => {
      const bridge = {
        onmessage: null as ((event: { data: string }) => void) | null,
        postMessage(raw: string) {
          window.sessionStorage.setItem('test-native-update', raw);
        },
      };
      Object.assign(window, { weibanAppUpdate: bridge });
    });
    const queries: string[] = [];
    await androidRelease(page, 129, queries);
    await settings(page, 999_999);
    const dialog = page.getByRole('dialog', { name: '版本更新', exact: true });
    await expect(dialog.getByRole('button', { name: '更新网页', exact: true })).toBeVisible();
    const download = dialog.getByRole('button', { name: '下载安卓新版', exact: true });
    for (const action of [
      download,
      dialog.getByRole('button', { name: '更新网页', exact: true }),
    ]) {
      await expect(action.locator('span')).toHaveCSS('height', '28px');
      expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    const nativeStatus = (status: string, progress?: number) =>
      page.evaluate(
        ({ status, progress }) => {
          const input = JSON.parse(sessionStorage.getItem('test-native-update') ?? '{}') as {
            id: string;
          };
          window.weibanAppUpdate?.onmessage?.({
            data: JSON.stringify({ id: input.id, status, progress }),
          });
          return input;
        },
        { status, progress },
      );
    await download.click();
    const firstRequest = await nativeStatus('permission');
    await expect(dialog.getByText('请在系统设置允许微伴安装应用，然后返回微伴')).toBeVisible();
    await nativeStatus('permission_denied');
    await expect(dialog.getByText('系统尚未允许微伴安装应用，请重试并开启安装权限')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '更新网页', exact: true })).toBeVisible();
    await download.click();
    const retryRequest = await nativeStatus('downloading', 45);
    expect(retryRequest).toMatchObject({ url: appUrl, versionCode: 129 });
    expect(retryRequest.id).not.toBe(firstRequest.id);
    await expect(dialog.getByRole('progressbar', { name: '安卓安装包下载进度' })).toHaveAttribute(
      'value',
      '45',
    );
    await expect(dialog.getByRole('button', { name: '更新网页', exact: true })).toHaveCount(0);
    await nativeStatus('installer_opened');
    await expect(dialog.getByText('安卓安装包已下载，请在系统界面确认安装')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '更新网页', exact: true })).toBeVisible();
    expect(queries).toEqual(['128']);
  });
});
