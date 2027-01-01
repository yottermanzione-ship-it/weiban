import { test, expect } from '@playwright/test';

const path =
  '/test/browser-fixtures/role-pages.html?route=/characters/0199f0a0-0000-7000-8000-000000009011/voice';
const customPath =
  '/test/browser-fixtures/role-pages.html?route=/characters/0199f0a0-0000-7000-8000-000000009011/voice/custom';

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
  test('专属与自定义两项、子页授权保存、合成试听、选用与删除 ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 740 });
    await page.goto(path + (width === 320 ? '&scheme=dark&scale=1.35' : ''));
    await expect(page.locator('.voice-list .voice-name')).toHaveText(['专属音色']);
    await expect(page.getByRole('link', { name: /自定义音色/ })).toBeVisible();
    await expect(page.locator('.voice-options')).not.toContainText(
      /默认音色|千问|MIMO|legacy|克隆/i,
    );
    await expect(page.locator('.voice-choose')).toHaveAttribute('aria-pressed', 'true');

    await page.getByRole('link', { name: /自定义音色/ }).click();
    const panel = page.locator('.private-voice');
    const input = panel.locator('input[type=file]');
    await input.setInputFiles(wav(3000));
    await expect(panel).toContainText('原录音试听 · 3.0 秒');
    await expect(panel.getByRole('button', { name: '保存音色' })).toBeDisabled();
    await panel.getByRole('button', { name: '取消', exact: true }).click();
    await expect(panel.locator('audio')).toHaveCount(0);

    await input.setInputFiles(wav(20000));
    await expect(panel).toContainText('原录音试听 · 20.0 秒');
    await expect(panel.getByLabel('试听原录音')).toHaveAttribute('src', /^blob:/);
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
    await panel.getByRole('button', { name: '保存音色', exact: true }).click();
    await panel.getByRole('button', { name: '试听合成', exact: true }).click();
    await expect(panel.getByLabel('试听合成效果')).toHaveAttribute('src', /^blob:/);
    await expect(panel).not.toContainText('当前已选用');

    await panel.getByRole('button', { name: '选用音色', exact: true }).click();
    await expect(panel.getByLabel('已选择')).toBeVisible();

    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(page.locator('.voice-choose')).toHaveAttribute('aria-pressed', 'false');
    await page.locator('.voice-choose').click();
    await expect(page.locator('.voice-choose')).toHaveAttribute('aria-pressed', 'true');

    await page.getByRole('link', { name: /自定义音色/ }).click();
    await panel.getByRole('button', { name: '选用音色', exact: true }).click();
    await panel.getByRole('button', { name: '删除', exact: true }).click();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(panel.getByLabel('已选择')).toBeVisible();
    await panel.getByRole('button', { name: '删除', exact: true }).click();
    await page.getByRole('button', { name: '删除音色', exact: true }).click();
    await expect(panel.getByRole('button', { name: '选择录音', exact: true })).toBeVisible();
    expect(await getActions()).toEqual(['POST', 'POST', 'DELETE']);
    await input.setInputFiles(wav(5000));
    await expect(panel).toContainText('原录音试听 · 5.0 秒');
  });
}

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

test('无服务时不提供上传和合成，模型固定 MIMO 无切换入口', async ({ page }) => {
  await page.goto(customPath + '&voice=unavailable');
  await expect(page.locator('.private-voice')).toContainText('自定义音色合成服务暂不可用');
  await expect(page.getByRole('button', { name: '保存音色' })).toHaveCount(0);
  await page.goto(customPath + '&voice=choose_model&preSaved=1');
  await expect(page.getByRole('link', { name: '语音消息模型' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '试听合成', exact: true })).toBeVisible();
});

// 走产品路由：旧选中已绑定对端项仍显示选中专属；切换至无专属角色立即停播并灰显专属音色。
test('旧选中配对项仍显示选中专属，切角色停播且无专属角色点按提示两行', async ({ page }) => {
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
  await page.goto(path + '&selectedVoice=pair');
  await expect(page.locator('.voice-list .voice-name')).toHaveText(['专属音色']);
  await expect(page.locator('.voice-options')).not.toContainText(/legacy|克隆|clone|千问|MIMO/i);
  await expect(page.locator('.voice-options .tag')).toHaveCount(0);
  await expect(page.locator('.voice-choose')).toHaveAttribute('aria-pressed', 'true');

  await page.getByRole('button', { name: '试听专属音色' }).click();
  await expect(page.getByLabel('停止试听')).toBeVisible();

  const role = (suffix: string, view = 'voice') =>
    page.evaluate(
      ([n, v]) => {
        if (!('showRole' in window) || typeof window.showRole !== 'function')
          throw new Error('角色切换入口未就绪');
        window.showRole('0199f0a0-0000-7000-8000-0000000090' + n, v);
      },
      [suffix, view],
    );
  await role('12');
  await expect(page.locator('.voice-choose')).toHaveAttribute('data-unavailable', 'true');
  await expect(page.locator('.voice-choose')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.voice-options')).not.toContainText('通用清音');
  await expect(page.locator('body')).toHaveAttribute('data-paused', '1');
  await page.locator('.voice-choose').click();
  await expect(page.locator('.toast .toast-line')).toHaveText([
    '该角色暂无专属音色。',
    '可以尝试自定义音色。',
  ]);

  await role('11');
  await expect(page.locator('.voice-choose')).toHaveAttribute('aria-pressed', 'true');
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

test('切换角色立即停止私人原录音与合成请求，原角色迟到的错误不弹给下一位', async ({ page }) => {
  await page.addInitScript(() => {
    const pause = HTMLMediaElement.prototype.pause;
    HTMLMediaElement.prototype.pause = function () {
      if (this.getAttribute('aria-label') === '试听原录音')
        document.body.dataset.personalStopped = 'yes';
      pause.call(this);
    };
  });
  await page.goto(customPath + '&slowWrite=1');
  await page.locator('.private-voice input[type=file]').setInputFiles(wav(3500));
  await expect(page.getByLabel('试听原录音')).toBeVisible();
  await page.evaluate(() => {
    delete document.body.dataset.personalStopped;
    if ('showRole' in window && typeof window.showRole === 'function')
      window.showRole('0199f0a0-0000-7000-8000-000000009012', 'voice/custom');
  });
  await expect(page.locator('body')).toHaveAttribute('data-personal-stopped', 'yes');
  await expect(page.getByLabel('试听原录音')).toHaveCount(0);

  // 合成试听进行中切换角色：迟到响应不会污染新角色
  await page.goto(customPath + '&preSaved=1&slowPreview=1&previewFail=1');
  await page.getByRole('button', { name: '试听合成', exact: true }).click();
  await page.waitForFunction(() => 'finishPreview' in window);
  await page.evaluate(() => {
    if ('showRole' in window && typeof window.showRole === 'function')
      window.showRole('0199f0a0-0000-7000-8000-000000009012', 'voice/custom');
  });
  await expect(page.getByRole('button', { name: '选择录音', exact: true })).toBeVisible();
  await page.evaluate(async () => {
    if ('finishPreview' in window && typeof window.finishPreview === 'function')
      window.finishPreview();
    await new Promise<void>((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok())));
  });
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByLabel('试听合成效果')).toHaveCount(0);

  // 选用音色迟到失败时已切角色，不向新角色弹错误提示
  await page.goto(customPath + '&preSaved=1&slowWrite=1');
  await page.getByRole('button', { name: '选用音色', exact: true }).click();
  await page.waitForFunction(() => 'finishRoleSave' in window);
  await page.evaluate(() => {
    if ('showRole' in window && typeof window.showRole === 'function')
      window.showRole('0199f0a0-0000-7000-8000-000000009012', 'voice');
  });
  await expect(page.locator('.voice-choose')).toHaveAttribute('data-unavailable', 'true');
  await page.evaluate(async () => {
    if ('finishRoleSave' in window && typeof window.finishRoleSave === 'function')
      window.finishRoleSave();
    await new Promise<void>((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok())));
  });
  await expect(page.getByText('原角色已被移除')).toHaveCount(0);
});

test('一级页 focus 后好友 404 停播并提示重试；切换账号撤销合成 blob 并丢弃挂起响应', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      value() {
        return Promise.resolve();
      },
    });
    const pause = HTMLMediaElement.prototype.pause;
    HTMLMediaElement.prototype.pause = function () {
      document.body.dataset.audioPaused = '1';
      pause.call(this);
    };
  });

  // 一级页播放专属音色期间 focus 收到好友 404：立即停播、隐藏旧列表并提示重试
  await page.goto(path);
  await page.getByRole('button', { name: '试听专属音色', exact: true }).click();
  await expect(page.getByLabel('停止试听')).toBeVisible();
  await page.evaluate(() => {
    delete document.body.dataset.audioPaused;
    (
      window as unknown as { setFriendMissing(id: string, missing: boolean): void }
    ).setFriendMissing('0199f0a0-0000-7000-8000-000000009011', true);
    window.dispatchEvent(new Event('focus'));
  });
  await expect(page.locator('.empty[role=alert]')).toContainText('好友不存在');
  await expect(page.locator('.voice-list')).toHaveCount(0);
  await expect(page.locator('body')).toHaveAttribute('data-audio-paused', '1');

  // 切换账号：撤销已生成的合成 blob，并丢弃挂起的旧合成响应
  await page.goto(customPath + '&preSaved=1');
  const panel = page.locator('.private-voice');
  await panel.getByRole('button', { name: '试听合成', exact: true }).click();
  const synthAudio = panel.getByLabel('试听合成效果');
  await expect(synthAudio).toHaveAttribute('src', /^blob:/);
  const oldBlob = (await synthAudio.getAttribute('src'))!;
  expect(
    await page.evaluate(async (u) => {
      try {
        return (await fetch(u)).ok;
      } catch {
        return false;
      }
    }, oldBlob),
  ).toBe(true);

  await page.evaluate(() => {
    (window as unknown as { setSlowPreview(v: boolean): void }).setSlowPreview(true);
  });
  await panel.getByRole('button', { name: '重新合成', exact: true }).click();
  await page.waitForFunction(() => 'finishPreview' in window);

  await page.evaluate(() => {
    (window as unknown as { switchAccount(id: string): void }).switchAccount(
      '0199f0a0-0000-7000-8000-000000009002',
    );
  });
  await expect(panel.getByRole('button', { name: '选择录音', exact: true })).toBeVisible();
  await expect(panel.locator('audio')).toHaveCount(0);
  expect(
    await page.evaluate(async (u) => {
      try {
        return (await fetch(u)).ok;
      } catch {
        return false;
      }
    }, oldBlob),
  ).toBe(false);

  await page.evaluate(async () => {
    if ('finishPreview' in window && typeof window.finishPreview === 'function')
      window.finishPreview();
    await new Promise<void>((ok) => setTimeout(ok, 200));
  });
  await expect(panel.locator('audio')).toHaveCount(0);
  await expect(panel.getByRole('alert')).toHaveCount(0);
});
