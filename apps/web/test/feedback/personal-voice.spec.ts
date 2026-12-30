import { test, expect } from '@playwright/test';
const path =
  '/test/browser-fixtures/ui-direct-1229.html?route=/characters/0199f0a0-0000-7000-8000-000000009011/voice';
function wav(ms: number, silent = false) {
  const n = ms * 32;
  const data = Buffer.alloc(44 + n);
  data.write('RIFF');
  data.writeUInt32LE(36 + n, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(16000, 24);
  data.writeUInt32LE(32000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(n, 40);
  if (!silent)
    for (let i = 0; i < n; i += 2) data.writeInt16LE(Math.round(2000 * Math.sin(i * 0.03)), 44 + i);
  return { name: '私有样本.wav', mimeType: 'audio/wav', buffer: data };
}
for (const width of [320, 390]) {
  test('选取、取消、试听、授权上传、选用、删除与换音色 ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 740 });
    await page.goto(path + (width === 320 ? '&scheme=dark&scale=1.35' : ''));
    const panel = page.locator('.private-voice');
    const input = panel.locator('input[type=file]');
    await input.setInputFiles(wav(3000));
    await expect(panel).toContainText('3.0 秒，尚未上传');
    await expect(page.getByText('保存音色')).toBeDisabled();
    await panel.getByText('取消').click();
    await expect(panel.locator('audio')).toHaveCount(0);
    await input.setInputFiles(wav(20000));
    await expect(panel).toContainText('20.0 秒，尚未上传');
    await expect(panel.locator('audio')).toHaveAttribute('src', /^blob:/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    const getActions = () =>
      page.evaluate(() =>
        (window as unknown as { fixtureCalls: { path: string; method: string }[] }).fixtureCalls
          .filter((c) => c.path.includes('personal-voice') && c.method !== 'GET')
          .map((c) => c.method),
      );
    expect(await getActions()).toEqual([]);
    await panel.getByRole('checkbox').check();
    await page.getByText('保存音色').click();
    await panel.getByText('选用专属音色').click();
    await expect(panel.getByText('已选用')).toBeVisible();
    await page.getByText('清禾').click();
    await expect(panel.getByText('已选用')).toHaveCount(0);
    await panel.getByText('选用专属音色').click();
    await panel.getByText('删除', { exact: true }).click();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(panel.getByText('已选用')).toBeVisible();
    await panel.getByText('删除', { exact: true }).click();
    await page.getByRole('button', { name: '删除音色', exact: true }).click();
    await expect(panel.getByText('选择录音')).toBeVisible();
    await expect(page.locator('button.voice-row')).toHaveAttribute('aria-pressed', 'true');
    expect(await getActions()).toEqual(['POST', 'DELETE']);
    await input.setInputFiles(wav(5000));
    await expect(panel).toContainText('5.0 秒，尚未上传');
  });
}
test('录音过短、过长、静音和损坏都不上传，可恢复', async ({ page }) => {
  await page.goto(path);
  const input = page.locator('.private-voice input[type=file]');
  for (const f of [
    wav(2100),
    wav(22000),
    wav(5000, true),
    { name: 'bad.wav', mimeType: 'audio/wav', buffer: Buffer.from('not-audio') },
  ]) {
    await input.setInputFiles(f);
    await expect(page.locator('.private-voice [role=alert]')).toBeVisible();
    await expect(page.getByText('保存音色')).toHaveCount(0);
  }
  await input.setInputFiles(wav(3500));
  await expect(page.getByText('保存音色')).toBeDisabled();
});
test('模型不可用时不生成上传入口，不匹配时能前往语音模型选择', async ({ page }) => {
  await page.goto(path + '&voice=unavailable');
  await expect(page.locator('.private-voice')).toContainText('暂不可用');
  await expect(page.getByText('选择录音')).toHaveCount(0);
  await page.goto(path + '&voice=choose_model');
  await expect(page.getByRole('link', { name: '语音消息模型' })).toHaveAttribute(
    'href',
    /voice_message$/,
  );
});
