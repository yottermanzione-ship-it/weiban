import { test, expect } from '@playwright/test';
const path =
  '/test/browser-fixtures/role-pages.html?route=/characters/0199f0a0-0000-7000-8000-000000009011/voice';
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
    await panel.getByText('使用这段录音').click();
    await expect(panel.getByLabel('已选择')).toBeVisible();
    await page.getByText('千问 / 林溪').click();
    await expect(panel.getByLabel('已选择')).toHaveCount(0);
    await panel.getByText('使用这段录音').click();
    await panel.getByText('删除', { exact: true }).click();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(panel.getByLabel('已选择')).toBeVisible();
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

// 走产品路由，不在夹具里另画按钮。先播放再换角色，旧音色与播放不能留在第二个角色上。
test('声音按角色切换，不显示迁移标签，不让上一位的试听继续播放', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      value() {
        return Promise.resolve();
      },
    });
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', {
      value() {
        document.body.dataset.paused = '1';
      },
    });
  });
  await page.goto(path);
  await expect(page.locator('.voice-list .voice-name')).toHaveText([
    '默认音色',
    '千问 / 林溪',
    'MIMO / 林溪',
  ]);
  await expect(page.locator('.voice-options')).not.toContainText(/legacy|克隆|clone/i);
  await expect(page.locator('.voice-options .tag')).toHaveCount(0);
  await page.getByText('MIMO / 林溪', { exact: true }).click();
  await expect(page.locator('.voice-choose[aria-pressed=true]')).toContainText('MIMO / 林溪');
  await page.getByRole('button', { name: '试听 千问 / 林溪' }).click();
  await expect(page.getByLabel('停止试听')).toBeVisible();
  const role = (suffix: string) =>
    page.evaluate((n) => {
      if (!('showRole' in window) || typeof window.showRole !== 'function')
        throw new Error('角色切换入口未就绪');
      window.showRole('0199f0a0-0000-7000-8000-0000000090' + n, 'voice');
    }, suffix);
  await role('12');
  await expect(page.locator('.voice-list .voice-name')).toHaveText(['默认音色', '千问 / 阿满']);
  await expect(page.locator('body')).toHaveAttribute('data-paused', '1');
  await expect(page.locator('button.voice-row')).toHaveAttribute('aria-pressed', 'true');
  await role('11');
  await expect(page.locator('.voice-choose[aria-pressed=true]')).toContainText('MIMO / 林溪');
});
for (const width of [320, 390])
  test('动态原日期、重试、展开和删除确认 ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 790 });
    await page.goto(
      '/test/browser-fixtures/role-pages.html?offline=1' +
        (width === 320 ? '&scheme=dark&scale=1.35' : ''),
    );
    const main = page.locator('.character-activity');
    await expect(main.getByRole('alert')).toContainText('作品与公开活动加载失败');
    await main.getByRole('button', { name: '重试' }).click();
    await expect(main.locator('.timeline-highlights article time')).toHaveText([
      '2026.12.28',
      '2026.12.24',
      '2026.12.20',
    ]);
    await expect(main.locator('.timeline-daily-note')).toContainText('角色生态尚未开启');
    await expect(main.locator('.timeline-daily-note')).not.toContainText('作品');
    await main.getByRole('button', { name: /查看全部/ }).click();
    await expect(main.locator('.timeline-highlights article')).toHaveCount(4);
    await main.locator('.timeline-highlights').getByText('收起', { exact: true }).click();
    await expect(main.getByText('删除并忘记')).toHaveCount(0);
    await main.getByRole('button', { name: '展开', exact: true }).first().click();
    await main.getByRole('button', { name: '收起', exact: true }).first().click();
    await expect(main.locator('.activity-day li')).toHaveCount(3);
    const more = main.getByRole('button', { name: '更多操作' });
    await more.click();
    await page.getByText('删除并忘记', { exact: true }).click();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(main.locator('.activity-day li')).toHaveCount(3);
    await more.click();
    await page.getByText('删除并忘记', { exact: true }).click();
    await page.getByRole('button', { name: '删除并忘记', exact: true }).click();
    await expect(main.locator('.activity-day li')).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await main.locator('.timeline-highlights article').first().getByText('问问 TA').click();
    await expect(page.getByText(/想听你聊聊这次作品/)).toBeVisible();
  });
test('切换角色立即停止私人试听，原角色迟到的错误不弹给下一位', async ({ page }) => {
  await page.addInitScript(() => {
    const pause = HTMLMediaElement.prototype.pause;
    HTMLMediaElement.prototype.pause = function () {
      if (this.getAttribute('aria-label') === '试听本机录音')
        document.body.dataset.personalStopped = 'yes';
      pause.call(this);
    };
  });
  await page.goto(path + '&slowWrite=1');
  await page.locator('.private-voice input[type=file]').setInputFiles(wav(3500));
  await expect(page.getByLabel('试听本机录音')).toBeVisible();
  await page.getByText('千问 / 林溪').click();
  await page.waitForFunction(() => 'finishRoleSave' in window);
  await page.evaluate(() => {
    delete document.body.dataset.personalStopped;
    if ('showRole' in window && typeof window.showRole === 'function')
      window.showRole('0199f0a0-0000-7000-8000-000000009012', 'voice');
  });
  await expect(page.getByText('千问 / 阿满')).toBeVisible();
  await expect(page.locator('body')).toHaveAttribute('data-personal-stopped', 'yes');
  await page.evaluate(async () => {
    if ('finishRoleSave' in window && typeof window.finishRoleSave === 'function')
      window.finishRoleSave();
    await new Promise<void>((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok())));
  });
  await expect(page.getByText('原角色已被移除')).toHaveCount(0);
  await expect(page.getByText('保存音色')).toHaveCount(0);
  await expect(page.locator('.voice-list button.voice-row')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});
