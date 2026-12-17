import { expect, test } from '@playwright/test';

const url = '/test/browser-fixtures/service-model.html';
const routeName = 'openai/demo-4.1-P-D-Z:free';

test('编辑只展示 models.dev 建议，手动填入后保留中转路由名', async ({ page }, info) => {
  await page.goto(`${url}?models-dev-edit`);
  await expect(page.getByText('近似匹配，请核对', { exact: true })).toBeVisible();
  const input = page.getByLabel('输入（元）', { exact: true });
  await expect(input).toHaveValue(/^3(?:\.0+)?$/);
  const original = page
    .locator('input')
    .filter({ visible: true })
    .and(page.locator(`input[value="${routeName}"]`));
  await expect(original).toHaveValue(routeName);
  await page.getByRole('button', { name: '用这些数据填入' }).click();
  await expect(input).toHaveValue(/^7\.20*$/);
  await expect(original).toHaveValue(routeName);
  await expect(page.getByLabel('保存数据')).toBeEmpty();
  await page.screenshot({ path: info.outputPath('models-dev-edit.png'), fullPage: true });
});

test('批量导入标记近似匹配与未知规格，文件原价、型号留在预览', async ({ page }, info) => {
  await page.goto(`${url}?models-dev-import`);
  await page.locator('input[type=file]').setInputFiles({
    name: 'models-fixture.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        models: [routeName, 'demo-4.1-Q8-PDZ'].map((model) => ({
          model,
          vendor: 'OpenAI',
          retail_prices_cny_per_mtok: { input: 32, output: 64 },
        })),
      }),
    ),
  });
  const matched = page.getByRole('row').filter({ hasText: '近似匹配 · openai' });
  await expect(matched.locator(`input[value="${routeName}"]`)).toBeVisible();
  const prices = matched.getByRole('spinbutton');
  await expect(prices.nth(0)).toHaveValue(/^32(?:\.0+)?$/);
  await expect(prices.nth(1)).toHaveValue(/^64(?:\.0+)?$/);
  await expect(prices.nth(2)).toHaveValue(/^8(?:\.0+)?$/);
  await expect(
    page.getByRole('row').filter({ has: page.locator('input[value="demo-4.1-Q8-PDZ"]') }),
  ).toContainText('没找到，请手填');
  await page.screenshot({ path: info.outputPath('models-dev-import.png'), fullPage: true });
});
