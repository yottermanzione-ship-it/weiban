import { test, expect } from './fixtures.js';
import { loginUser } from './persona-ui.js';
import { ChannelEndpoints, ModelAccessEndpoints as M } from '@weiban/contracts';

const error = {
  status: 503,
  json: {
    error: { code: 'service_unavailable', message: '服务暂时不可用', requestId: 'offline-fixture' },
  },
};
test('读取错误不冒充没有模型或未绑定，原地重试会重新读取', async ({ page }) => {
  await loginUser(page);
  let failed = true;
  await page.route('**' + M.listModels.path + '**', (r) =>
    failed ? r.fulfill(error) : r.continue(),
  );
  for (const key of ['chat', 'voice_message']) {
    await page.goto('/models/scenario/' + key);
    await expect(page.getByRole('alert').first()).toBeVisible();
    await expect(page.getByText(/平台暂未提供|暂无可显示|暂未配置模型排名/)).toHaveCount(0);
  }
  await page.route('**' + ChannelEndpoints.list.path, (r) =>
    failed ? r.fulfill(error) : r.continue(),
  );
  await page.goto('/settings/plugins');
  await expect(page.getByText('暂时读不到绑定状态')).toBeVisible();
  await expect(page.getByText('未绑定')).toHaveCount(0);
  failed = false;
  await page.getByRole('button', { name: '重新加载' }).click();
  await expect(page.getByText('QQ接入', { exact: true })).toBeVisible();
  await expect(page.getByText('暂时读不到绑定状态')).toHaveCount(0);
});

for (const which of ['success', 'stale', 'mismatch', 'readbackFailure'] as const)
  test('核对交互与真实榜单的选择回执 ' + which, async ({ page }) => {
    await loginUser(page);
    const key = 'local/choice-under-test';
    let writes = 0;
    let readBack = false;
    await page.route('**' + M.listModels.path + '**', async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      json.items.unshift({
        ...json.items[0],
        modelKey: key,
        displayName: '合成测试项',
        vendorName: '本地',
        leaderboardRank: 1,
        available: true,
      });
      await route.fulfill({ response, json });
    });
    await page.route('**' + M.getScenarioConfig.path, async (route) => {
      const req = route.request();
      if (req.method() === 'PATCH') {
        writes++;
        expect(req.postDataJSON().selections.chat.modelKey).toBe(key);
        if (which === 'stale')
          return route.fulfill({
            status: 422,
            json: {
              error: {
                code: 'model_unavailable',
                message: '该模型已下架',
                requestId: 'retired-fixture',
              },
            },
          });
      } else if (writes && which === 'readbackFailure') return route.fulfill(error);
      const response = await page.request.get('http://127.0.0.1:5173' + M.getScenarioConfig.path, {
        headers: { authorization: req.headers().authorization! },
      });
      expect(response.ok()).toBe(true);
      const json = await response.json(),
        row = json.scenarios.find((x: { scenario: string }) => x.scenario === 'chat');
      if (writes && which !== 'mismatch') row.selection = { ...row.selection, modelKey: key };
      await route.fulfill({ json });
      if (writes && req.method() === 'GET') readBack = true;
    });
    await page.goto('/models/scenario/chat');
    await page.getByRole('tab', { name: '热门榜' }).click();
    const item = page.locator('.rank-row').filter({ hasText: '合成测试项' });
    await item.click();
    if (which === 'stale') {
      await expect(item).toBeDisabled();
      await expect(item.getByRole('alert')).toContainText('不可用');
    } else if (which === 'mismatch') {
      await expect(page.getByRole('alert')).toContainText('不一致');
      await expect(item).toHaveAttribute('aria-pressed', 'false');
    } else {
      await expect(item).toHaveAttribute('aria-pressed', 'true');
      if (which === 'readbackFailure')
        await expect(page.getByRole('alert')).toContainText('暂时无法刷新配置');
      await item.click();
    }
    if (which === 'mismatch' || which === 'success') await expect.poll(() => readBack).toBe(true);
    expect(writes).toBe(1);
    await expect(page.locator('.toast')).toHaveCount(0);
    await expect(page.getByText(/下次起使用新的模型/)).toHaveCount(0);
    await page.unrouteAll({ behavior: 'wait' });
  });
