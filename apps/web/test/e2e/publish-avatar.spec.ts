import { PlazaEndpoints } from '@weiban/contracts';
import { test, expect } from './fixtures.js';
import { loginUser, editText } from './persona-ui.js';

test('发布页上传只保存角色头像，换图重新确认版权，取消保留原图和文案', async ({ page }) => {
  test.setTimeout(90000);
  await loginUser(page, 'browser_avatar');
  await page.goto('/characters/custom/new');
  await editText(page, '名字', '小小书屋');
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
  const intro = page.getByPlaceholder('用一句话介绍 TA');
  await intro.fill('雨天和你读书');
  const note = page.getByPlaceholder('写给想要添加 TA 的人');
  await note.fill('合成测试的发布说明');
  const next = page.getByRole('button', { name: '下一步' });
  await expect(next).toBeEnabled();
  const rights = page.getByRole('checkbox', { name: '我有权使用这张图片' });
  const choose = page.getByRole('button', { name: /^(上传|更换)头像$/ });
  let previous = '';
  for (const color of ['#339999', '#8855cc']) {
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
});
