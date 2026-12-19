import { expect, test, type Page } from './fixtures.js';
import { AuthResponse } from '@weiban/contracts';
import { readFile, writeFile } from 'node:fs/promises';
async function login(page: Page, name = 'browser_user') {
  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill(name);
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  await expect(
    page
      .getByRole('navigation', { name: '主导航' })
      .or(page.getByRole('heading', { name: 'TA 该怎么称呼你？' })),
  ).toBeVisible();
}

test('真实API：登录、资料、积分提醒、主题、刷新与退出清本地数据', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await login(page);
  await expect(page.getByRole('heading', { name: 'TA 该怎么称呼你？' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: '主导航' })).toHaveCount(0);
  await page.getByLabel('昵称', { exact: true }).fill('浏览器用户');
  await page.getByRole('button', { name: '下一步', exact: true }).click();
  await expect(page.getByText('先加一个你喜欢的 TA 吧')).toBeVisible();
  await page.getByRole('button', { name: /测试陪伴角色/ }).click();
  await expect(page).toHaveURL(/\/chat\//);
  await page.goto('/');
  await expect(page).toHaveURL(/\/chat$/);
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await page.goto('/me');
  await page.getByRole('link', { name: '我', exact: true }).click();
  await page.goto('/wallet');
  await expect(page.locator('.wallet-number')).toHaveText('5,000');
  await page.screenshot({ path: 'apps/web/test-results/wallet.png', fullPage: true });
  // The current wallet uses points; the user-editable reminder lives under Usage.
  await page.goto('/usage');
  await page.getByRole('button', { name: /^积分提醒线/ }).click();
  await page
    .getByRole('dialog', { name: '积分提醒线', exact: true })
    .getByRole('textbox')
    .fill('500.0001');
  await expect
    .poll(() => page.evaluate(() => window.history.state?.usr?.wbLayers?.length ?? 0))
    .toBe(1);
  const updated = page.waitForResponse(
    (r) => r.url().endsWith('/billing/wallet/settings') && r.request().method() === 'PATCH',
  );
  await page
    .getByRole('dialog', { name: '积分提醒线', exact: true })
    .getByRole('button', { name: '完成', exact: true })
    .click();
  const wallet = await (await updated).json();
  expect(wallet.lowBalanceThresholdPoints).toBe(500.0001);
  expect(wallet.lowBalanceThresholdMicros).toBe(5_000_001);
  await expect(page.getByRole('dialog', { name: '积分提醒线', exact: true })).toBeHidden();
  // 保存响应先于浮层卸载及异步 history.go(-1)；等浮层历史退完再发起整页导航，
  // 否则测试自己的 goto 会和返回争抢，偶发 ERR_ABORTED。这里同时验证没有遗留空历史层。
  await expect
    .poll(() => page.evaluate(() => window.history.state?.usr?.wbLayers?.length ?? 0))
    .toBe(0);
  await page.goto('/settings/general');
  await page.getByRole('button', { name: /^深色模式/ }).click();
  await page.getByRole('radio', { name: '深色模式', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'dark');
  await expect(page.getByRole('heading', { name: '通用', exact: true })).toBeVisible();
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await page
    .getByRole('dialog', { name: '退出登录？', exact: true })
    .getByRole('button', { name: '退出登录', exact: true })
    .click();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  const keys = await page.evaluate(
    () =>
      new Promise<IDBValidKey[]>((resolve, reject) => {
        const r = indexedDB.open('weiban-app', 1);
        r.onsuccess = () => {
          const q = r.result.transaction('records').objectStore('records').getAllKeys();
          q.onsuccess = () => resolve(q.result);
          q.onerror = () => reject(new Error('idb'));
        };
      }),
  );
  expect(keys).toEqual([]);
  expect(errors).toEqual([]);
});
test('断网与账号切换：本机资料可读，旧账号余额不会进入新账号', async ({ page, context }) => {
  await login(page);
  await page.goto('/wallet');
  await expect(page.locator('.wallet-number')).toHaveText('5,000');
  // 离线刷新以应用资源已完成安装为前提；资料接口先返回不代表离线缓存已就绪。
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('.wallet-number')).toHaveText('5,000');
  await expect(page.getByText('网络暂不可用，正在显示本机保存的内容')).toBeVisible();
  await context.setOffline(false);
  await page.goto('/settings');
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await page
    .getByRole('dialog', { name: '退出登录？', exact: true })
    .getByRole('button', { name: '退出登录', exact: true })
    .click();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  await login(page, 'browser_other');
  await page.goto('/wallet');
  await expect(page.locator('.wallet-number')).toHaveText('100');
});

test('实际头像裁剪、multipart上传和私有凭证展示', async ({ page }) => {
  await login(page);
  await page.goto('/profile');
  await page.getByRole('button', { name: /^头像 / }).click();
  await page.getByLabel('头像', { exact: true }).setInputFiles({
    name: 'avatar.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGqoAAAAASUVORK5CYII=',
      'base64',
    ),
  });
  await expect(page.getByRole('button', { name: '完成' })).toBeVisible();
  await page.waitForFunction(() => {
    const c = document.querySelector('canvas');
    return c?.getContext('2d')?.getImageData(250, 250, 1, 1).data[3] === 255;
  });
  await page.getByRole('button', { name: '完成' }).click();
  await expect(page.getByRole('status')).toContainText('头像已保存');
  const avatar = page.getByRole('img', { name: '我的头像' });
  await expect(avatar).toBeVisible();
  await expect(avatar.locator('img')).toHaveJSProperty('naturalWidth', 512);
});
test('服务器失效会话后刷新，不能重新恢复旧令牌或显示资料', async ({ page }) => {
  await login(page);
  const auth = AuthResponse.parse(
    await page.evaluate(
      () =>
        new Promise<unknown>((resolve) => {
          const open = indexedDB.open('weiban-app', 1);
          open.onsuccess = () => {
            const value = open.result.transaction('records').objectStore('records').get('session');
            value.onsuccess = () => resolve(value.result);
          };
        }),
    ),
  );
  const response = await page.request.post('/api/v1/auth/logout', {
    headers: { Authorization: `Bearer ${auth.session.token}` },
  });
  expect(response.status()).toBe(204);
  await page.reload();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: '主导航' })).toHaveCount(0);
});

for (const method of ['reload', 'button', 'legacy', 'same-build'] as const) {
  const sameBuild = method === 'same-build';
  const manualButton = method === 'button' || sameBuild;
  const trigger = {
    reload: '明确刷新',
    button: '用户更新按钮',
    legacy: '旧客户端更新请求',
    'same-build': '主动检查发现同构建号新版',
  }[method];
  test(`真实Service Worker升级不打断使用，${trigger}后接续新版且保持登录`, async ({
    page,
    context,
  }, testInfo) => {
    // 保留真实聊天连接：更新必须能关闭旧连接，并在失败时恢复。
    await page.addInitScript(() => {
      const events: string[] = [];
      Object.assign(window, { weibanSwEvents: events });
      for (const name of ['weiban:before-update', 'weiban:update-failed'])
        window.addEventListener(name, () =>
          events.push(`${name}:${Math.round(performance.now())}`),
        );
      navigator.serviceWorker.addEventListener('controllerchange', () =>
        events.push('controllerchange'),
      );
    });
    await login(page, 'browser_guide');
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await page.reload();
    // 受控只说明上一版 SW 已接手，不代表这次重载已完成首屏。旧客户端直接发消息时，
    // 仍在启动的页面会用字体、图标和接口请求重新唤醒旧 SW，打断接管。
    await page.waitForFunction(
      () =>
        navigator.serviceWorker.controller?.state === 'activated' &&
        performance.getEntriesByName('weiban:boot-ready').length > 0,
    );
    await expect(page.locator('#boot-splash')).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
    const historyMessage = page
      .getByRole('list', { name: '会话列表' })
      .getByText('浏览器历史消息 0', { exact: true });
    await expect(historyMessage).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => true));
    if (manualButton) {
      await page.goto('/settings');
      const update = page.getByRole('button', { name: '版本更新', exact: true });
      await update.click();
      await expect(page.getByText('当前网页已是最新版本', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '更新网页', exact: true })).toHaveCount(0);
      await page.getByRole('dialog').getByRole('button', { name: '知道了' }).click();
      await context.setOffline(true);
      await update.click();
      await expect(page.getByText('检查更新失败，请联网后重试', { exact: true })).toBeVisible();
      await context.setOffline(false);
      await page.getByRole('button', { name: '重新检查', exact: true }).click();
      await expect(page.getByText('当前网页已是最新版本', { exact: true })).toBeVisible();
      await page.getByRole('dialog').getByRole('button', { name: '知道了' }).click();
    }
    const file = new URL('../../dist/sw.js', import.meta.url);
    const original = await readFile(file, 'utf8');
    const htmlFile = new URL('../../dist/index.html', import.meta.url);
    const originalHtml = await readFile(htmlFile, 'utf8');
    const registrationState = () =>
      page.evaluate(async () => {
        const registration = await navigator.serviceWorker.ready;
        return {
          installing: registration.installing?.state ?? null,
          waiting: registration.waiting?.state ?? null,
        };
      });
    const updateMenu = page.getByRole('button', { name: '版本更新', exact: true });
    const updateDialog = page.getByRole('dialog', { name: '版本更新', exact: true });
    const build = sameBuild ? await (await page.request.get('/build-info.json')).json() : null;
    try {
      if (sameBuild) {
        expect(await registrationState()).toEqual({ installing: null, waiting: null });
        // 浏览器能下载脚本，但脚本无法求值。build-info 仍正常且构建号不变。
        await writeFile(file, original + '\nconst = ;\n');
        await updateMenu.click();
        await expect(updateDialog.getByText('检查网页更新失败，请联网后重试')).toBeVisible();
        await expect(updateDialog.getByText('当前网页已是最新版本')).toHaveCount(0);
        await expect(updateDialog.getByRole('button', { name: '更新网页' })).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath('same-build-error.png') });
      }
      // 从当前页面的 controller 询问版本；不要在等待中的 worker 内执行调试代码。
      // 那既不能证明它已接管页面，也可能改变浏览器的 worker 生命周期。
      await writeFile(
        htmlFile,
        originalHtml.replace(
          '</head>',
          '<meta name="weiban-upgrade-fixture" content="next-html"></head>',
        ),
      );
      const updated = original.replace(
        /"revision":"[^"]+","url":"index.html"/,
        '"revision":"next-html-fixture","url":"index.html"',
      );
      expect(updated).not.toBe(original);
      await writeFile(
        file,
        updated +
          `\nself.addEventListener('message', (event) => {
          if (event.data?.type === 'WEIBAN_TEST_VERSION')
            event.ports[0]?.postMessage('browser-upgrade-fixture');
        });\n`,
      );
      if (sameBuild) {
        const published = await page.request.get('/sw.js?same-build=published');
        expect(published.ok()).toBe(true);
        expect(await published.text()).toContain('next-html-fixture');
        expect(await (await page.request.get('/build-info.json')).json()).toEqual(build);
        expect(await registrationState()).toEqual({ installing: null, waiting: null });
        await updateDialog.getByRole('button', { name: '重新检查', exact: true }).click();
        await expect(updateDialog.getByText('网页新版已准备好')).toBeVisible();
      } else {
        await page.evaluate(async () => {
          await (await navigator.serviceWorker.ready).update();
        });
      }
      await expect
        .poll(() => page.evaluate(async () => (await navigator.serviceWorker.ready).waiting?.state))
        .toBe('installed');
      await expect(page.getByText('新版本已准备好')).toHaveCount(0);
      if (manualButton) {
        if (sameBuild) {
          await page.screenshot({ path: testInfo.outputPath('same-build-ready.png') });
          // 取消确认，再关闭结果。当前页面、控制器和本机保存流程都不受影响。
          await updateDialog.getByRole('button', { name: '更新网页', exact: true }).click();
          await updateDialog.getByRole('button', { name: '取消', exact: true }).click();
          await updateDialog.getByRole('button', { name: '知道了', exact: true }).click();
          await expect(page).toHaveURL(/\/settings$/);
          await expect(page.locator('meta[name="weiban-upgrade-fixture"]')).toHaveCount(0);
          expect(await registrationState()).toEqual({ installing: null, waiting: 'installed' });
          expect(
            await page.evaluate(
              () => (window as Window & { weibanSwEvents?: string[] }).weibanSwEvents,
            ),
          ).toEqual([]);
        }
        const saved = await page.evaluateHandle(() => {
          let release!: () => void;
          const pending = new Promise<void>((resolve) => {
            release = resolve;
          });
          window.addEventListener(
            'weiban:before-update',
            (event) => (event as CustomEvent).detail.waitUntil(pending),
            { once: true },
          );
          return release;
        });
        await updateMenu.click();
        await expect(updateDialog.getByText('网页新版已准备好')).toBeVisible();
        await updateDialog.getByRole('button', { name: '更新网页', exact: true }).click();
        await updateDialog.getByRole('button', { name: '立即更新', exact: true }).click();
        await page.waitForFunction(() => {
          const events = (window as unknown as { weibanSwEvents: string[] }).weibanSwEvents;
          return events.some((event) => event.startsWith('weiban:before-update'));
        });
        expect(
          await page.evaluate(async () => (await navigator.serviceWorker.ready).waiting?.state),
        ).toBe('installed');
        if (sameBuild)
          await page.screenshot({ path: testInfo.outputPath('same-build-saving.png') });
        await saved.evaluate((resolve) => resolve());
      } else if (method === 'legacy') {
        // 已安装旧网页只发消息，未等待真正激活后重新加载。新版SW补做仅该页面的导航。
        await page.evaluate(async () => {
          const worker = (await navigator.serviceWorker.ready).waiting;
          if (worker?.state !== 'installed') throw new Error('待更新的 SW 没有完成安装');
          worker.postMessage({ type: 'SKIP_WAITING' });
        });
      } else await page.reload();
      await expect
        .poll(
          () =>
            page
              .evaluate(async () =>
                JSON.stringify({
                  waiting: Boolean((await navigator.serviceWorker.ready).waiting),
                  visibility: document.visibilityState,
                  navigation: (
                    performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming
                  ).type,
                  events: (window as unknown as { weibanSwEvents: string[] }).weibanSwEvents,
                }),
              )
              .catch((error: unknown) => {
                // Accept only the expected execution-context replacement during the automatic reload.
                if (
                  error instanceof Error &&
                  error.message.includes('Execution context was destroyed')
                )
                  return 'reloading';
                throw error;
              }),
          { timeout: 15_000 },
        )
        .toContain('"waiting":false');
      // waiting 清空后，自动重载仍可能尚未结束。每次都向当前页面的 controller 询问，
      // 只允许重载销毁执行上下文时重新读取；其他错误及错误版本仍必须失败。
      await expect
        .poll(
          () =>
            page
              .evaluate(
                () =>
                  new Promise<unknown>((resolve) => {
                    const channel = new MessageChannel();
                    const finish = (value: unknown) => {
                      window.clearTimeout(timer);
                      channel.port1.close();
                      resolve(value);
                    };
                    const timer = window.setTimeout(() => finish(null), 2000);
                    channel.port1.onmessage = (event) => finish(event.data);
                    const controller = navigator.serviceWorker.controller;
                    if (controller?.state !== 'activated') return finish(null);
                    controller.postMessage({ type: 'WEIBAN_TEST_VERSION' }, [channel.port2]);
                  }),
              )
              .catch((error: unknown) => {
                if (
                  error instanceof Error &&
                  error.message.includes('Execution context was destroyed')
                )
                  return 'reloading';
                throw error;
              }),
          { timeout: 15_000 },
        )
        .toBe('browser-upgrade-fixture');
      if (manualButton) {
        await expect(page.getByText('已更新到刚才检查到的版本', { exact: true })).toBeVisible();
        if (sameBuild) {
          await expect(page.locator('#boot-splash')).toHaveCount(0);
          await page.screenshot({ path: testInfo.outputPath('same-build-updated.png') });
        }
        await page.getByRole('dialog').getByRole('button', { name: '知道了' }).click();
        await page.goto('/chat');
      }
      await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
      await expect(page.locator('meta[name="weiban-upgrade-fixture"]')).toHaveAttribute(
        'content',
        'next-html',
      );
      await expect(historyMessage).toBeVisible();
    } finally {
      await writeFile(file, original);
      await writeFile(htmlFile, originalHtml);
    }
  });
}
