import { PlazaEndpoints } from '@weiban/contracts';
import { test, expect, type Page } from './fixtures.js';
import { loginUser, editText } from './persona-ui.js';

function deferredSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function openPublish(page: Page, name: string) {
  await loginUser(page, 'browser_avatar');
  await page.goto('/characters/custom/new');
  await editText(page, '名字', name);
  const description =
    '这是一位虚构的成年店主，喜欢下雨天，喜欢在店里读书写字。和朋友说话时会认真倾听，从来不会强加自己的想法。';
  await editText(page, '人设描述', description);
  const created = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === '/api/v1/characters/custom' && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '创建角色', exact: true }).click();
  const { characterId } = await (await created).json();
  await page.goto('/plaza/publish?characterId=' + characterId);
  return { characterId, description };
}

test('发布页上传只保存角色头像，换图重新确认版权，取消保留原图和文案', async ({ page }) => {
  test.setTimeout(90000);
  const { characterId, description } = await openPublish(page, '小小书屋');
  const intro = page.getByPlaceholder('用一句话介绍 TA');
  await intro.fill('雨天和你读书');
  const note = page.getByPlaceholder('写给想要添加 TA 的人');
  await note.fill('合成测试的发布说明');
  const next = page.getByRole('button', { name: '下一步' });
  await expect(next).toBeEnabled();
  const rights = page.getByRole('checkbox', { name: '我有权使用这张图片' });
  const choose = page.getByRole('button', { name: /^(上传|更换)头像$/ });
  let previous = '';
  async function pickImage(color: string) {
    await choose.click();
    await expect(next).toBeDisabled();
    const [picker] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('menuitem', { name: '从相册选择' }).click(),
    ]);
    const png = await page.evaluate((c) => {
      const el = document.createElement('canvas');
      const ctx = el.getContext('2d')!;
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 300, 150);
      return el.toDataURL().split(',')[1]!;
    }, color);
    await picker.setFiles({
      name: 'test.png',
      mimeType: 'image/png',
      buffer: Buffer.from(png, 'base64'),
    });
    await page.waitForFunction(
      () =>
        document.querySelector('canvas')?.getContext('2d')?.getImageData(256, 256, 1, 1).data[3] ===
        255,
    );
  }
  for (const color of ['#339999', '#8855cc']) {
    await pickImage(color);
    const patch = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === '/api/v1/characters/custom/' + characterId &&
        r.request().method() === 'PATCH',
    );
    await page.getByRole('button', { name: '完成', exact: true }).click();
    const saved = await patch;
    expect(saved.status()).toBe(200);
    const role = await saved.json();
    expect(role.description).toBe(description);
    const mediaId = role.avatar.image.mediaId;
    expect(mediaId).toBeTruthy();
    expect(mediaId).not.toBe(previous);
    previous = mediaId;
    expect(saved.request().postDataJSON()).toEqual({ avatarMediaId: mediaId });
    await expect(page.getByRole('img', { name: '角色头像' })).toHaveJSProperty('naturalWidth', 512);
    await expect(intro).toHaveValue('雨天和你读书');
    await expect(note).toHaveValue('合成测试的发布说明');
    await expect(rights).not.toBeChecked();
    await expect(next).toBeDisabled();
    await rights.check();
    await expect(next).toBeEnabled();
  }
  await choose.click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(rights).toBeChecked();
  await expect(next).toBeEnabled();
  // 相册取消可能返回空文件、发出 cancel，或根本没有回调。
  for (const action of ['empty', 'cancel', 'silent']) {
    await choose.click();
    const [picker] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('menuitem', { name: action === 'cancel' ? '拍照' : '从相册选择' }).click(),
    ]);
    if (action === 'empty') await picker.setFiles([]);
    else if (action === 'cancel') await picker.element().dispatchEvent('cancel');
    else await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(choose).toBeEnabled();
    await expect(next).toBeEnabled();
    await expect(intro).toHaveValue('雨天和你读书');
    await expect(note).toHaveValue('合成测试的发布说明');
    await expect(rights).toBeChecked();
  }
  await rights.uncheck();
  await page.getByRole('switch', { name: /使用这张头像/ }).click();
  await expect(rights).toHaveCount(0);
  await expect(next).toBeEnabled();
  await page.reload();
  await expect(page.getByRole('img', { name: '角色头像' })).toHaveJSProperty('naturalWidth', 512);
  await expect(rights).not.toBeChecked();

  // 本地真实上传和保存后，模拟发布检查，防止调用生成服务或真的发布。
  const draftId = '00000000-0000-4000-8000-000000000111';
  const authorId = '00000000-0000-4000-8000-000000000222';
  await page.route('**' + PlazaEndpoints.getMyProfile.path, (route) =>
    route.fulfill({
      json: {
        authorId,
        nickname: '测试作者',
        avatarUrl: null,
        avatarMediaId: null,
        bannedUntil: null,
      },
    }),
  );
  let snapshotId = authorId;
  await page.route('**' + PlazaEndpoints.createPublishDraft.path, (route) =>
    route.fulfill({
      json: {
        draftId,
        workId: null,
        spans: [],
        childFeaturesDetected: false,
        needsAuthorProfile: false,
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        snapshot: {
          kind: 'custom_character',
          name: '小小书屋',
          description,
          speechStyle: '',
          catchphrases: [],
          exampleDialogue: '',
          tags: [],
          birthday: null,
          voiceName: null,
          avatarMediaId: snapshotId,
          classification: {
            basis: 'original',
            realPersonKind: null,
            ageSetting: 'adult',
            childAppearance: false,
            childFeaturesDetected: false,
            everPrivatePerson: false,
          },
        },
      },
    }),
  );
  const approvals: boolean[] = [];
  await page.route(
    '**' + PlazaEndpoints.confirmPublish.path.replace(':draftId', draftId),
    (route) => {
      approvals.push(route.request().postDataJSON().avatarRightsConfirmed);
      return route.fulfill({ status: 409, json: { code: 'conflict', message: '仅检查请求' } });
    },
  );
  await intro.fill('雨天和你读书');
  await rights.check();
  await next.click();
  await expect(page.getByText('头像已变更，请重新确认后再继续')).toBeVisible();
  await expect(rights).not.toBeChecked();
  expect(approvals).toEqual([]);
  snapshotId = previous;
  await rights.check();
  await next.click();
  const final = page.getByRole('button', { name: '发布', exact: true });
  await expect(page.getByRole('img', { name: '将公开的角色头像' })).toBeVisible();
  await final.click();
  await expect.poll(() => approvals).toEqual([true]);
  await page.reload();
  await intro.fill('雨天和你读书');
  await page.getByRole('switch', { name: /使用这张头像/ }).click();
  await next.click();
  await expect(page.getByText('默认头像', { exact: true })).toBeVisible();
  await final.click();
  await expect.poll(() => approvals).toEqual([true, false]);

  // 旧作品慢响应只补没填的字段，不覆盖新内容及用户手动关闭的开关。
  const waitForInput = deferredSignal();
  await page.route('**' + PlazaEndpoints.listMyWorks.path, async (route) => {
    await waitForInput.promise;
    await route.fulfill({
      json: {
        items: [
          {
            workId: draftId,
            sourceCharacterId: characterId,
            kind: 'custom_character',
            status: 'listed',
            name: '小小书屋',
            basis: 'original',
            basedOnPresetId: null,
            basedOnPresetName: null,
            tagline: '旧介绍',
            avatarUrl: null,
            author: { authorId, nickname: '作者', avatarUrl: null, deleted: false },
            likeCount: 0,
            adoptCount: 0,
            commentCount: 0,
            adoptedByMe: false,
            likedByMe: false,
            currentVersion: 1,
            publishedAt: new Date().toISOString(),
            settings: {
              tagline: '旧介绍',
              publishNote: '旧说明',
              allowRemix: true,
              commentsOpen: false,
            },
            snapshot: {
              kind: 'custom_character',
              name: '小小书屋',
              description,
              speechStyle: '',
              catchphrases: [],
              exampleDialogue: '',
              tags: [],
              birthday: null,
              voiceName: null,
              avatarMediaId: previous,
              classification: {
                basis: 'original',
                realPersonKind: null,
                ageSetting: 'adult',
                childAppearance: false,
                childFeaturesDetected: false,
                everPrivatePerson: false,
              },
            },
            versions: [],
            remixOf: null,
            isMine: true,
          },
        ],
      },
    });
  });
  await page.reload();
  await intro.fill('新介绍');
  await note.fill('新说明');
  const remix = page.getByRole('switch', { name: '允许改编后再发布' });
  await remix.uncheck();
  waitForInput.resolve();
  await expect(page.getByRole('heading', { name: '发布新版本' })).toBeVisible();
  await expect(intro).toHaveValue('新介绍');
  await expect(note).toHaveValue('新说明');
  await expect(remix).not.toBeChecked();
  await expect(page.getByRole('switch', { name: '开放评论' })).not.toBeChecked();

  const uploaded = deferredSignal();
  const release = deferredSignal();
  await page.route('**/api/v1/media?purpose=custom_character_avatar', async (route) => {
    const response = await route.fetch();
    uploaded.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  const writes: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PATCH' && req.url().includes('/characters/custom/'))
      writes.push(req.url());
  });
  await pickImage('#774455');
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await uploaded.promise;
  await page.evaluate(() => {
    history.pushState({ idx: 1, key: 'leave', usr: null }, '', '/support');
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  });
  await expect(page.getByRole('heading', { name: '帮助与反馈' })).toBeVisible();
  const delivered = page.waitForResponse((r) =>
    r.url().includes('/api/v1/media?purpose=custom_character_avatar'),
  );
  release.resolve();
  await (await delivered).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  expect(writes).toEqual([]);
});

test('发布页等头像预览绘制后才能保存，等待时可取消且不会误传空白图片', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.35'));
  await openPublish(page, '林间书屋');
  const intro = page.getByPlaceholder('用一句话介绍 TA');
  await intro.fill('午后的书屋');
  const choose = page.getByRole('button', { name: '上传头像', exact: true });
  await expect(choose).toBeEnabled();
  await page.evaluate(() => {
    // 暂存裁剪图片的加载事件，模拟解码较慢的手机。其它图片照常加载。
    const read = FileReader.prototype.readAsArrayBuffer;
    FileReader.prototype.readAsArrayBuffer = function (blob) {
      if (blob.size !== 12) return read.call(this, blob);
      FileReader.prototype.readAsArrayBuffer = read;
      window.addEventListener('allowRead', () => read.call(this, blob), { once: true });
    };
    const NativeImage = window.Image;
    window.Image = class extends NativeImage {
      override set src(value: string) {
        if (value.startsWith('blob:') && document.querySelector('.avatar-crop')) {
          window.addEventListener(
            'delayedCrop',
            () => {
              super.src = value;
            },
            { once: true },
          );
          return;
        }
        super.src = value;
      }
      override get src() {
        return super.src;
      }
    };
  });
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#118866';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL().split(',')[1]!;
  });
  let uploads = 0;
  await page.route('**/api/v1/media?purpose=custom_character_avatar', (route) => {
    uploads++;
    return route.abort();
  });
  const launch = async (delayHeader = false) => {
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    await choose.click();
    const [picker] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('menuitem', { name: '从相册选择' }).click(),
    ]);
    await picker.setFiles({
      name: 'slow.png',
      mimeType: 'image/png',
      buffer: Buffer.from(png, 'base64'),
    });
    if (delayHeader) {
      const hint = page.getByText('正在读取图片…', { exact: true });
      await expect(hint).toHaveCSS('position', 'fixed');
      await expect(hint).toBeInViewport();
      await page.evaluate(() => document.fonts.ready);
      const lines = await hint.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getClientRects().length;
      });
      expect(lines).toBe(1);
      expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(height);
      await page.evaluate(() => window.dispatchEvent(new Event('allowRead')));
    }
    await expect(page.getByLabel('头像裁剪预览')).toBeVisible();
  };
  const done = page.getByRole('button', { name: '完成', exact: true });
  const cancel = page.getByRole('button', { name: '取消', exact: true });
  await launch(true);
  await expect(done).toBeDisabled();
  await expect(cancel).toBeEnabled();
  for (const scheme of ['light', 'dark']) {
    await page.evaluate((value) => {
      document.documentElement.dataset.scheme = value;
    }, scheme);
    await expect(done).toHaveCSS('background-color', 'rgba(255, 255, 255, 0.16)');
    await expect(done).toHaveCSS('color', 'rgba(255, 255, 255, 0.7)');
  }
  await cancel.click();
  await expect(choose).toBeEnabled();
  await launch();
  await expect(done).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event('delayedCrop')));
  await expect(done).toBeEnabled();
  const pixel = await page
    .locator('canvas.avatar-crop')
    .evaluate((el: HTMLCanvasElement) =>
      Array.from(el.getContext('2d')!.getImageData(256, 256, 1, 1).data),
    );
  expect(pixel).toEqual([17, 136, 102, 255]);
  await cancel.click();
  await expect(intro).toHaveValue('午后的书屋');
  await expect(page.getByRole('button', { name: '下一步' })).toBeEnabled();
  expect(uploads).toBe(0);
});
