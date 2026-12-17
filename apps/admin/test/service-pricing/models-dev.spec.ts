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
  const output = page.getByLabel('输出（元）', { exact: true });
  await output.fill('0');
  await original.fill('demo-4.1-Q8-PDZ');
  await expect(input).toHaveValue(/^3(?:\.0+)?$/);
  await expect(output).toHaveValue(/^0(?:\.0+)?$/);
  await expect(page.getByText(/models.dev 里没找到/)).toBeVisible();
  await expect(page.getByLabel('保存数据')).toBeEmpty();
  await page.screenshot({ path: info.outputPath('models-dev-edit-renamed.png'), fullPage: true });
});

test('改厂商只重查该行，手填零、原文件售价与缓存写入零保留', async ({ page }, info) => {
  await page.goto(`${url}?models-dev-import`);
  const file = {
    name: 'models-fixture.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        models: [
          {
            model: routeName,
            vendor: 'OpenAI',
            retail_prices_cny_per_mtok: { input: 32, output: 64 },
            supplier_lowest_prices_cny_per_mtok: { input: 16, output: 20 },
          },
          {
            model: 'unmatched',
            vendor: 'Other',
            retail_prices_cny_per_mtok: { input: 50, output: 0, cache: 0, cache_write: 0 },
          },
        ],
      }),
    ),
  };
  const upload = page.locator('input[type=file]');
  await upload.setInputFiles(file);
  const model = page.getByRole('row').filter({ has: page.locator(`input[value="${routeName}"]`) });
  const second = page.getByRole('row').filter({ has: page.locator('input[value="unmatched"]') });
  const prices = model.getByRole('spinbutton');
  const vendor = model.getByRole('textbox').nth(1);
  await expect(prices.nth(2)).toHaveValue('8.00');
  await expect(prices.nth(5)).toHaveValue('4.00');
  await expect(model).toContainText('5 分钟 16');
  await prices.nth(5).fill('0');
  await vendor.fill('Anthropic');
  await expect(prices.nth(2)).toHaveValue('3.20');
  await expect(prices.nth(5)).toHaveValue('0.00');
  await expect(model).toContainText('同输入价');
  await expect(model).toContainText('没找到，请手填');
  await expect(second.getByRole('spinbutton').nth(1)).toHaveValue('0.00');
  await expect(second.getByRole('spinbutton').nth(2)).toHaveValue('0.00');
  await expect(second).toContainText('5 分钟 0');
  await page.screenshot({
    path: info.outputPath('models-dev-import-vendor-changed.png'),
    fullPage: true,
  });

  await vendor.fill('OpenAI');
  await expect(model).toContainText('近似匹配 · openai');
  await expect(prices.nth(2)).toHaveValue('8.00');
  await expect(prices.nth(5)).toHaveValue('0.00');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await upload.setInputFiles(file);
  await expect(prices.nth(5)).toHaveValue('4.00');
});

test('已知来源冲突时不预填，未知中转仍可匹配', async ({ page }, info) => {
  await page.goto(`${url}?models-dev-import`);
  const models = [
    { model: 'openai/sample-4.1-P-D-Z:free', vendor: 'Anthropic' },
    { model: 'openai/gemini-demo-pdz', vendor: 'Relay' },
    { model: 'gemini-demo-PDZ', vendor: 'OpenAI' },
    { model: 'some-relay/sample-4.1-pdz', vendor: 'Some Relay' },
  ];
  await page.locator('input[type=file]').setInputFiles({
    name: 'source-conflicts.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        models: models.map((row) => ({
          ...row,
          retail_prices_cny_per_mtok: { input: 32, output: 0, cache_write: 0 },
        })),
      }),
    ),
  });
  for (const [i, { model }] of models.entries()) {
    const row = page.getByRole('row').filter({ has: page.locator(`input[value="${model}"]`) });
    await expect(row).toContainText(i < 3 ? '没找到，请手填' : '近似匹配 · openai');
    await expect(row.getByRole('spinbutton').nth(0)).toHaveValue('32.00');
    await expect(row.getByRole('spinbutton').nth(1)).toHaveValue('0.00');
    await expect(row.getByRole('spinbutton').nth(2)).toHaveValue(i < 3 ? '3.20' : '8.00');
    await expect(row).toContainText('5 分钟 0');
  }
  expect(
    await page.evaluate(() => (window as typeof window & { serviceSaved: unknown[] }).serviceSaved),
  ).toEqual([]);
  await page.screenshot({
    path: info.outputPath('models-dev-source-conflicts.png'),
    fullPage: true,
  });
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
