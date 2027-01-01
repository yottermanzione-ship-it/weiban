import { test, expect } from '@playwright/test';

const voicePath =
  '/test/browser-fixtures/ui-direct-1229.html?route=/characters/0199f0a0-0000-7000-8000-000000009011/voice';
const customPath =
  '/test/browser-fixtures/ui-direct-1229.html?route=/characters/0199f0a0-0000-7000-8000-000000009011/voice/custom';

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
  test(
    '一级两项、进入子页、原录音试听、授权保存、合成试听、选用、切回与删除 ' + width,
    async ({ page }) => {
      await page.setViewportSize({ width, height: 740 });
      await page.goto(voicePath + (width === 320 ? '&scheme=dark&scale=1.35' : ''));
      // 一级仅显示专属音色与自定义音色，无默认音色与厂商前缀
      await expect(page.locator('.voice-list')).toContainText('专属音色');
      await expect(page.locator('.voice-list')).toContainText('自定义音色');
      await expect(page.locator('.voice-options')).not.toContainText(/默认音色|千问|MIMO|清禾/);
      await expect(page.locator('.voice-choose')).toHaveAttribute('aria-pressed', 'true');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );

      // 点入自定义音色子页
      await page.getByRole('link', { name: /自定义音色/ }).click();
      await expect(page.getByRole('heading', { name: '自定义音色', exact: true })).toBeVisible();
      const panel = page.locator('.private-voice');
      const input = panel.locator('input[type=file]');

      // 选取、取消、重新选取并听原录音（仅本机 blob，未上传）
      await input.setInputFiles(wav(3000));
      await expect(panel).toContainText('原录音试听 · 3.0 秒');
      await expect(panel).toContainText('尚未上传');
      await expect(panel.getByLabel('试听原录音')).toHaveAttribute('src', /^blob:/);
      await expect(page.getByRole('button', { name: '保存音色' })).toBeDisabled();
      await panel.getByRole('button', { name: '取消', exact: true }).click();
      await expect(panel.locator('audio')).toHaveCount(0);

      await input.setInputFiles(wav(20000));
      await expect(panel).toContainText('原录音试听 · 20.0 秒');
      await expect(panel.getByLabel('试听原录音')).toHaveAttribute('src', /^blob:/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );

      const getPersonalCalls = () =>
        page.evaluate(() =>
          (window as unknown as { fixtureCalls: { path: string; method: string }[] }).fixtureCalls
            .filter((c) => c.path.includes('personal-voice') && c.method !== 'GET')
            .map((c) => `${c.method}:${c.path}`),
        );
      expect(await getPersonalCalls()).toEqual([]);

      // 勾选授权并保存
      await panel.getByRole('checkbox').check();
      await panel.getByRole('button', { name: '保存音色', exact: true }).click();
      await expect(panel).toContainText('已保存 20.0 秒');
      await expect(panel.getByLabel('试听原录音')).toHaveCount(0);

      // 调用新契约 previewPersonalVoice 试听合成效果，区分原录音且不改变选用状态
      await panel.getByRole('button', { name: '试听合成', exact: true }).click();
      const synthAudio = panel.getByLabel('试听合成效果');
      await expect(synthAudio).toHaveAttribute('src', /^blob:/);
      await expect(panel).toContainText('合成效果试听');
      await expect(panel).not.toContainText('当前已选用');
      await expect(panel.getByRole('button', { name: '选用音色', exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );

      // 显式选用自定义音色，返回一级后显示自定义已选中，可切回专属音色
      await panel.getByRole('button', { name: '选用音色', exact: true }).click();
      await expect(panel).toContainText('当前已选用');
      await expect(panel.getByLabel('已选择')).toBeVisible();
      await page.getByRole('button', { name: '返回', exact: true }).click();
      await expect(page.locator('.voice-choose')).toHaveAttribute('aria-pressed', 'false');
      await expect(
        page.getByRole('link', { name: /自定义音色/ }).getByLabel('已选择'),
      ).toBeVisible();
      await page.locator('.voice-choose').click();
      await expect(page.locator('.voice-choose')).toHaveAttribute('aria-pressed', 'true');

      // 重新进入子页选用并测试删除取消/确认
      await page.getByRole('link', { name: /自定义音色/ }).click();
      await panel.getByRole('button', { name: '选用音色', exact: true }).click();
      await expect(panel).toContainText('当前已选用');
      await panel.getByRole('button', { name: '删除', exact: true }).click();
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await expect(panel).toContainText('当前已选用');
      await panel.getByRole('button', { name: '删除', exact: true }).click();
      await page.getByRole('button', { name: '删除音色', exact: true }).click();
      await expect(panel.getByRole('button', { name: '选择录音', exact: true })).toBeVisible();
      expect(await getPersonalCalls()).toEqual([
        'POST:/api/v1/characters/:characterId/personal-voice',
        'POST:/api/v1/characters/:characterId/personal-voice/:voiceId/preview',
        'DELETE:/api/v1/characters/:characterId/personal-voice/:voiceId',
      ]);
      await page.getByRole('button', { name: '返回', exact: true }).click();
      await expect(page.locator('.voice-choose')).toHaveAttribute('aria-pressed', 'true');
    },
  );
}

test('无专属音色时专属灰显，点按给出两行短提示，不将通用音色当作专属', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(voicePath + '&dedicated=0&scheme=dark&scale=1.35');
  const dedicatedBtn = page.locator('.voice-choose');
  await expect(dedicatedBtn).toHaveAttribute('data-unavailable', 'true');
  await expect(page.locator('.voice-row.is-unavailable')).toHaveCount(1);
  await expect(dedicatedBtn).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.voice-options')).not.toContainText('清禾');
  await dedicatedBtn.click();
  const toast = page.locator('.toast');
  await expect(toast).toBeVisible();
  await expect(toast.locator('.toast-line')).toHaveText([
    '该角色暂无专属音色。',
    '可以尝试自定义音色。',
  ]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('录音过短、过长、静音和损坏都不上传，可恢复', async ({ page }) => {
  await page.goto(customPath);
  const input = page.locator('.private-voice input[type=file]');
  for (const f of [
    wav(2100),
    wav(22000),
    wav(5000, true),
    { name: 'bad.wav', mimeType: 'audio/wav', buffer: Buffer.from('not-audio') },
  ]) {
    await input.setInputFiles(f);
    await expect(page.locator('.private-voice [role=alert]')).toBeVisible();
    await expect(page.getByRole('button', { name: '保存音色' })).toHaveCount(0);
  }
  await input.setInputFiles(wav(3500));
  await expect(page.getByRole('button', { name: '保存音色' })).toBeDisabled();
});

test('无合成服务时保留清晰说明并禁止上传合成，模型固定 MIMO 无需切换', async ({ page }) => {
  await page.goto(customPath + '&voice=unavailable');
  const panel = page.locator('.private-voice');
  await expect(panel).toContainText('自定义音色合成服务暂不可用');
  await expect(panel.getByRole('button', { name: '选择原录音' })).toBeVisible();
  await expect(panel.getByRole('button', { name: '保存音色' })).toHaveCount(0);
  await panel.locator('input[type=file]').setInputFiles(wav(4000));
  await expect(panel.getByLabel('试听原录音')).toHaveAttribute('src', /^blob:/);
  await expect(panel.getByRole('checkbox')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '保存音色' })).toHaveCount(0);

  // 已保存录音但服务临时不可用时：提示清晰，不可合成或新选用，仍允许删除
  await page.goto(customPath + '&voice=unavailable&preSaved=1');
  await expect(panel).toContainText('自定义音色合成服务暂不可用');
  await expect(panel.getByRole('button', { name: '试听合成' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '选用音色' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '删除', exact: true })).toBeVisible();

  // 模型固定 MIMO：即便后端返回旧 choose_model 也不再引导切换语音消息模型
  await page.goto(customPath + '&voice=choose_model&preSaved=1');
  await expect(page.getByRole('link', { name: /语音消息模型/ })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '试听合成', exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '选用音色', exact: true })).toBeVisible();
});

test('合成试听失败可重试且不冒充原声，进行中可取消并丢弃迟到回包', async ({ page }) => {
  await page.goto(customPath + '&preSaved=1&previewFail=1');
  const panel = page.locator('.private-voice');
  await panel.getByRole('button', { name: '试听合成', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('合成试听暂不可用');
  await expect(panel.getByLabel('试听合成效果')).toHaveCount(0);
  await panel.getByRole('button', { name: '试听合成', exact: true }).click();
  await expect(panel.getByLabel('试听合成效果')).toHaveAttribute('src', /^blob:/);

  // 进行中取消：迟到响应不会再渲染合成音频
  await page.goto(customPath + '&preSaved=1&slowPreview=1');
  await panel.getByRole('button', { name: '试听合成', exact: true }).click();
  await expect(panel).toContainText('正在合成固定短句');
  await page.waitForFunction(() => 'finishPreview' in window);
  await panel.getByRole('button', { name: '取消', exact: true }).click();
  await expect(panel).not.toContainText('正在合成固定短句');
  await page.evaluate(async () => {
    if ('finishPreview' in window && typeof window.finishPreview === 'function')
      window.finishPreview();
    await new Promise<void>((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok())));
  });
  await expect(panel.getByLabel('试听合成效果')).toHaveCount(0);
});
