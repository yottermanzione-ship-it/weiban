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

async function blobReadable(page: import('@playwright/test').Page, url: string) {
  return page.evaluate(async (target) => {
    try {
      const response = await fetch(target);
      return response.ok;
    } catch {
      return false;
    }
  }, url);
}

type VoiceProbe = {
  voiceFixture: {
    setReadMode(value: string): void;
    failWrite(status: number): void;
    setPreviewMode(value: string): void;
  };
  finishRead(): void;
  finishPreview(): void;
  fixtureCalls: Array<{ path: string; method: string }>;
};

test('只有个人接口先返回好友失效，重试时旧专属音色不能提前恢复', async ({ page }) => {
  await page.goto(voicePath);
  const play = page.getByRole('button', { name: '试听专属音色' });
  await expect(play).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as VoiceProbe).voiceFixture.setReadMode('gone');
    window.dispatchEvent(new Event('focus'));
  });
  await expect(page.getByRole('alert')).toContainText('好友不存在');
  await page.evaluate(() => (window as unknown as VoiceProbe).voiceFixture.setReadMode('wait'));
  await page.getByRole('button', { name: '重试' }).click();
  await page.waitForFunction(() => 'finishRead' in window);
  await expect(page.locator('.voice-list')).toHaveCount(0);
  await expect(play).toHaveCount(0);
  await page.evaluate(() => (window as unknown as VoiceProbe).finishRead());
  await expect(play).toBeVisible();
});

test('合成中途成功刷新，之后合成 404 必须等最新状态才可操作', async ({ page }) => {
  await page.goto(customPath + '&preSaved=1&slowPreview=1');
  await page.getByRole('button', { name: '试听合成' }).click();
  await page.waitForFunction(() => 'finishPreview' in window);
  await page.evaluate(async () => {
    window.dispatchEvent(new Event('focus'));
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  await page.evaluate(() => {
    const w = window as unknown as VoiceProbe;
    w.voiceFixture.setPreviewMode('not_found');
    w.voiceFixture.setReadMode('wait');
    w.finishPreview();
  });
  await page.waitForFunction(() => 'finishRead' in window);
  await expect(page.locator('.private-voice')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '选用音色' })).toHaveCount(0);
  await page.evaluate(() => (window as unknown as VoiceProbe).finishRead());
  await expect(page.getByRole('alert')).toContainText('录音不存在或已删除');
});

test('保存冲突清除原授权，保存和删除出现短暂异常时播放器仍可用', async ({ page }) => {
  await page.goto(customPath);
  const panel = page.locator('.private-voice');
  await panel.locator('input[type=file]').setInputFiles(wav(4000));
  await panel.getByRole('checkbox').check();
  const save = panel.getByRole('button', { name: '保存音色', exact: true });
  const original = panel.getByLabel('试听原录音');
  const first = await original.getAttribute('src');
  await page.evaluate(() => (window as unknown as VoiceProbe).voiceFixture.failWrite(503));
  await save.click();
  await expect(panel.getByRole('alert')).toContainText('暂时不可用');
  await expect(original).toHaveAttribute('src', first!);
  await original.evaluate(async (node: HTMLAudioElement) => {
    node.muted = true;
    await node.play();
    node.pause();
  });
  await page.evaluate(() => (window as unknown as VoiceProbe).voiceFixture.failWrite(409));
  await save.click();
  await expect(panel.getByRole('alert')).toContainText('好友状态有变化');
  await expect(panel.getByRole('checkbox')).toHaveCount(0);
  await expect(save).toHaveCount(0);
  expect(await blobReadable(page, first!)).toBe(false);
  await page.goto(customPath + '&preSaved=1');
  await panel.getByRole('button', { name: '试听合成' }).click();
  const synth = panel.getByLabel('试听合成效果');
  await expect(synth).toHaveAttribute('src', /^blob:/);
  const second = await synth.getAttribute('src');
  await page.evaluate(() => (window as unknown as VoiceProbe).voiceFixture.failWrite(503));
  await panel.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('button', { name: '删除音色', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('暂时不可用');
  await expect(synth).toHaveAttribute('src', second!);
  await synth.evaluate(async (node: HTMLAudioElement) => {
    node.muted = true;
    await node.play();
    node.pause();
  });
});

test('focus 后好友 404 立即撤销合成音频与 blob、丢弃挂起旧响应并提示重试', async ({ page }) => {
  await page.goto(customPath + '&preSaved=1');
  const panel = page.locator('.private-voice');
  await panel.getByRole('button', { name: '试听合成', exact: true }).click();
  const synthAudio = panel.getByLabel('试听合成效果');
  await expect(synthAudio).toHaveAttribute('src', /^blob:/);
  const firstBlob = (await synthAudio.getAttribute('src'))!;
  expect(await blobReadable(page, firstBlob)).toBe(true);

  // 挂起一次新的重新合成请求，随后 focus 触发好友 404
  await page.evaluate(() => {
    (
      window as unknown as {
        voiceFixture: {
          setPreviewMode(mode: string): void;
          setFriendMissing(value: boolean): void;
        };
      }
    ).voiceFixture.setPreviewMode('slow');
  });
  await panel.getByRole('button', { name: '重新合成', exact: true }).click();
  await expect(panel).toContainText('正在合成固定短句');
  await page.waitForFunction(() => 'finishPreview' in window);

  await page.evaluate(() => {
    (
      window as unknown as {
        voiceFixture: { setFriendMissing(value: boolean): void };
      }
    ).voiceFixture.setFriendMissing(true);
    window.dispatchEvent(new Event('focus'));
  });

  await expect(page.locator('.empty[role=alert]')).toContainText('好友不存在');
  await expect(page.getByRole('button', { name: '重试', exact: true })).toBeVisible();
  await expect(page.locator('.private-voice')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重新合成' })).toHaveCount(0);
  await expect(page.locator('audio')).toHaveCount(0);
  expect(await blobReadable(page, firstBlob)).toBe(false);

  // 放行挂起旧响应：不能重新挂载或播放音频
  await page.evaluate(async () => {
    if ('finishPreview' in window && typeof window.finishPreview === 'function')
      window.finishPreview();
    await new Promise<void>((ok) => setTimeout(ok, 250));
  });
  await expect(page.locator('audio')).toHaveCount(0);
  await expect(page.locator('.empty[role=alert]')).toContainText('好友不存在');

  // 恢复好友后点击重试能回到最新可用态
  await page.evaluate(() => {
    const fixture = (
      window as unknown as {
        voiceFixture: {
          setFriendMissing(value: boolean): void;
          setPreviewMode(mode: string): void;
        };
      }
    ).voiceFixture;
    fixture.setFriendMissing(false);
    fixture.setPreviewMode('ok');
  });
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(panel.getByRole('button', { name: '试听合成', exact: true })).toBeVisible();
  await expect(panel.locator('audio')).toHaveCount(0);
});

test('focus 后好友 404 同步清除本地原录音、撤销原声 blob、清空授权并关闭删除确认框', async ({
  page,
}) => {
  await page.goto(customPath);
  const panel = page.locator('.private-voice');
  await panel.locator('input[type=file]').setInputFiles(wav(4000));
  const origAudio = panel.getByLabel('试听原录音');
  await expect(origAudio).toHaveAttribute('src', /^blob:/);
  const origBlob = (await origAudio.getAttribute('src'))!;
  expect(await blobReadable(page, origBlob)).toBe(true);
  await panel.getByRole('checkbox').check();
  await expect(panel.getByRole('button', { name: '保存音色', exact: true })).toBeEnabled();

  await page.evaluate(() => {
    (
      window as unknown as { voiceFixture: { setFriendMissing(value: boolean): void } }
    ).voiceFixture.setFriendMissing(true);
    window.dispatchEvent(new Event('focus'));
  });
  await expect(page.locator('.empty[role=alert]')).toContainText('好友不存在');
  await expect(page.locator('audio')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存音色' })).toHaveCount(0);
  expect(await blobReadable(page, origBlob)).toBe(false);

  // 恢复后原录音草稿和授权勾选不复活
  await page.evaluate(() => {
    (
      window as unknown as { voiceFixture: { setFriendMissing(value: boolean): void } }
    ).voiceFixture.setFriendMissing(false);
  });
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(panel.getByRole('button', { name: '选择录音', exact: true })).toBeVisible();
  await expect(panel.locator('audio')).toHaveCount(0);
  await expect(panel.getByRole('checkbox')).toHaveCount(0);

  // 删除确认框打开期间 focus 遇 404 立即关闭确认框
  await page.goto(customPath + '&preSaved=1');
  await panel.getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '删除自定义音色？' })).toBeVisible();
  await page.evaluate(() => {
    (
      window as unknown as { voiceFixture: { setFriendMissing(value: boolean): void } }
    ).voiceFixture.setFriendMissing(true);
    window.dispatchEvent(new Event('focus'));
  });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.empty[role=alert]')).toContainText('好友不存在');
});

test('重新合成 404 撤销旧音频并主动重读状态；同编号 unavailable 与换录音立即撤销旧 blob', async ({
  page,
}) => {
  // 1. 重新合成 404（录音不存在或已删除）：撤销旧 blob 并主动刷新为空态
  await page.goto(customPath + '&preSaved=1');
  const panel = page.locator('.private-voice');
  await panel.getByRole('button', { name: '试听合成', exact: true }).click();
  const synthAudio = panel.getByLabel('试听合成效果');
  await expect(synthAudio).toHaveAttribute('src', /^blob:/);
  const blobA = (await synthAudio.getAttribute('src'))!;
  expect(await blobReadable(page, blobA)).toBe(true);

  const beforeGets = await page.evaluate(
    () =>
      (
        window as unknown as { fixtureCalls: { path: string; method: string }[] }
      ).fixtureCalls.filter((c) => c.method === 'GET' && c.path.includes('personal-voice')).length,
  );
  await page.evaluate(() => {
    const fixture = (
      window as unknown as {
        voiceFixture: {
          setPreviewMode(mode: string): void;
          setSample(next: unknown): void;
        };
      }
    ).voiceFixture;
    fixture.setPreviewMode('not_found');
    fixture.setSample(null);
  });
  await panel.getByRole('button', { name: '重新合成', exact: true }).click();
  await expect(panel.getByRole('button', { name: '选择录音', exact: true })).toBeVisible();
  await expect(panel.getByRole('alert')).toContainText('录音不存在或已删除');
  await expect(panel.locator('audio')).toHaveCount(0);
  expect(await blobReadable(page, blobA)).toBe(false);
  const afterGets = await page.evaluate(
    () =>
      (
        window as unknown as { fixtureCalls: { path: string; method: string }[] }
      ).fixtureCalls.filter((c) => c.method === 'GET' && c.path.includes('personal-voice')).length,
  );
  expect(afterGets).toBeGreaterThan(beforeGets);

  // 2. 同编号状态切为 unavailable：立即停播、撤销 blob 并隐藏合成与选用
  await page.goto(customPath + '&preSaved=1');
  await panel.getByRole('button', { name: '试听合成', exact: true }).click();
  await expect(synthAudio).toHaveAttribute('src', /^blob:/);
  const blobB = (await synthAudio.getAttribute('src'))!;
  expect(await blobReadable(page, blobB)).toBe(true);

  await page.evaluate(() => {
    (
      window as unknown as { voiceFixture: { setVoiceState(v: string): void } }
    ).voiceFixture.setVoiceState('unavailable');
    window.dispatchEvent(new Event('focus'));
  });
  await expect(panel).toContainText('自定义音色合成服务暂不可用');
  await expect(panel.locator('audio')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '重新合成' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '选用音色' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '删除', exact: true })).toBeVisible();
  expect(await blobReadable(page, blobB)).toBe(false);

  // 3. 换录音（新 voiceId）：立即撤销旧合成 blob 并更新为新录音时长
  await page.goto(customPath + '&preSaved=1');
  await panel.getByRole('button', { name: '试听合成', exact: true }).click();
  await expect(synthAudio).toHaveAttribute('src', /^blob:/);
  const blobC = (await synthAudio.getAttribute('src'))!;
  expect(await blobReadable(page, blobC)).toBe(true);

  await page.evaluate(() => {
    (
      window as unknown as { voiceFixture: { setSample(next: unknown): void } }
    ).voiceFixture.setSample({
      voiceId: '0199f0a0-0000-7000-8000-000000005002',
      durationMs: 6000,
      sizeBytes: 36000,
      createdAt: '2026-12-20T12:00:00.000Z',
    });
    window.dispatchEvent(new Event('focus'));
  });
  await expect(panel).toContainText('已保存 6.0 秒');
  await expect(panel.locator('audio')).toHaveCount(0);
  expect(await blobReadable(page, blobC)).toBe(false);
});

test('自动播放被拦时提示点播放而非误报合成失败，音频解码异常提示重新合成并可恢复', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const originalPlay = HTMLMediaElement.prototype.play;
    let blockNext = true;
    HTMLMediaElement.prototype.play = function () {
      if (blockNext && this.getAttribute('aria-label') === '试听合成效果') {
        blockNext = false;
        return Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError'));
      }
      return originalPlay.call(this);
    };
  });
  await page.goto(customPath + '&preSaved=1');
  const panel = page.locator('.private-voice');
  await panel.getByRole('button', { name: '试听合成', exact: true }).click();
  const synthAudio = panel.getByLabel('试听合成效果');
  await expect(synthAudio).toHaveAttribute('src', /^blob:/);
  await expect(panel.getByRole('status')).toContainText('合成已完成，请点播放试听');
  await expect(panel.getByRole('alert')).toHaveCount(0);

  // 手动播放后清除自动播放提示
  await synthAudio.evaluate(async (node: HTMLAudioElement) => {
    node.muted = true;
    await node.play();
    node.pause();
    node.muted = false;
  });
  await expect(panel.getByRole('status')).toHaveCount(0);

  // 注入合法 Base64 包裹的无效 WAV：给出解码失败提示并允许重新合成恢复
  await page.evaluate(() => {
    (
      window as unknown as { voiceFixture: { setPreviewMode(mode: string): void } }
    ).voiceFixture.setPreviewMode('bad_wav');
  });
  await panel.getByRole('button', { name: '重新合成', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('音频无法播放，请重新合成试听');

  await page.evaluate(() => {
    (
      window as unknown as { voiceFixture: { setPreviewMode(mode: string): void } }
    ).voiceFixture.setPreviewMode('ok');
  });
  await panel.getByRole('button', { name: '重新合成', exact: true }).click();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await expect(synthAudio).toHaveAttribute('src', /^blob:/);
});
