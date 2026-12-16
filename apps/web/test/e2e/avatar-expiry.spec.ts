import { expect, test } from './fixtures.js';
import { loginUser } from './persona-ui.js';

const asset = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWM4tu0RAASkAl9jRgdcAAAAAElFTkSuQmCC',
  'base64',
);

test.use({ serviceWorkers: 'block' });

test('角色资料的旧签名直接换新，被拒的有效期内签名只请求一次', async ({ page }) => {
  await loginUser(page, 'browser_avatar');
  await page.goto('/contacts');
  await page.getByRole('link', { name: /测试陪伴角色/ }).click();
  await expect(page.locator('.route-content .profile-page .profile-head h2')).toContainText(
    '测试陪伴角色',
  );
  const profilePage = page.url();
  const id = new URL(profilePage).pathname.split('/').at(-1)!;
  const profilePath = '**/api/v1/characters/' + id;
  const mediaId = '20000000-0000-4000-8000-000000000084';
  const mediaPath = '/api/v1/media/' + mediaId;
  const content = new URL(mediaPath + '/content', page.url()).href;
  let hint = '';
  let renewal = 'renewed';
  let signed = 0;
  const requested: string[] = [];
  await page.route(profilePath, async (route) => {
    const url = hint;
    const response = await route.fetch();
    const profile = await response.json();
    profile.avatar.image = { mediaId, url };
    await route.fulfill({ response, json: profile });
  });
  await page.route('**' + mediaPath, (route) => {
    signed++;
    const deadline = Date.now() + 300_000;
    return route.fulfill({
      json: {
        mediaId,
        purpose: 'character_avatar',
        mimeType: 'image/png',
        sizeBytes: asset.length,
        width: 1,
        height: 1,
        createdAt: '2026-10-05T12:00:00.000Z',
        url: content + '?token=' + renewal + '#expires=' + deadline,
        urlExpiresAt: new Date(deadline).toISOString(),
      },
    });
  });
  await page.route('**' + mediaPath + '/content?*', (route) => {
    const token = new URL(route.request().url()).searchParams.get('token')!;
    requested.push(token);
    return ['valid', 'renewed'].includes(token)
      ? route.fulfill({ contentType: 'image/png', body: asset })
      : route.fulfill({ status: 403, body: '' });
  });
  const avatar = page.getByRole('img', { name: '测试陪伴角色头像', exact: true }).locator('img');
  for (const scenario of ['valid', 'expired', 'legacy', 'revoked', 'rejected-twice'] as const) {
    await test.step(scenario, async () => {
      // 先卸载上轮应用。头像已显示时，资料 GET 仍可能在途，晚写盘会把下轮的过期签名
      // 换回上一轮的有效值。用同源空文档准备缓存，随后在原地址真正重载应用。
      await page.route(
        profilePage,
        (route) => route.fulfill({ contentType: 'text/html', body: '<main></main>' }),
        { times: 1 },
      );
      await page.goto(profilePage);
      const deadline = Date.now() + (scenario === 'expired' ? -60_000 : 250_000);
      hint = content + '?token=' + scenario + (scenario === 'legacy' ? '' : '#expires=' + deadline);
      renewal = scenario === 'rejected-twice' ? 'unusable-renewal' : 'renewed';
      await page.evaluate(
        async ({ id, mediaId, hint }) => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const open = indexedDB.open('weiban-app', 1);
            open.onsuccess = () => resolve(open.result);
            open.onerror = () => reject(open.error);
          });
          try {
            await new Promise<void>((resolve, reject) => {
              const tx = db.transaction('records', 'readwrite');
              tx.oncomplete = () => resolve();
              tx.onabort = () => reject(tx.error);
              const records = tx.objectStore('records');
              const session = records.get('session');
              session.onsuccess = () => {
                const key = session.result.user.userId + ':GET:/api/v1/characters/' + id;
                const read = records.get(key);
                read.onsuccess = () => {
                  const profile = read.result;
                  if (!profile?.avatar) {
                    tx.abort();
                    return;
                  }
                  profile.avatar.image = { mediaId, url: hint };
                  records.put(profile, key);
                };
              };
            });
          } finally {
            db.close();
          }
        },
        { id, mediaId, hint },
      );
      signed = 0;
      requested.length = 0;
      await page.reload();
      if (scenario === 'rejected-twice') {
        await expect.poll(() => requested).toEqual(['rejected-twice', 'unusable-renewal']);
        await expect(avatar).toHaveCount(0);
        expect(signed).toBe(1);
        return;
      }
      await expect(avatar).toHaveJSProperty('naturalWidth', 1);
      await expect(avatar).toHaveAttribute('src', /^blob:/);
      expect(signed).toBe(scenario === 'valid' ? 0 : 1);
      expect(requested).toEqual(
        scenario === 'valid'
          ? ['valid']
          : scenario === 'revoked'
            ? ['revoked', 'renewed']
            : ['renewed'],
      );
    });
  }
  // 最后一轮图片失败可能早于资料回源完成。等路由处理结束，避免关闭上下文时中断 route.fetch。
  await page.unrouteAll({ behavior: 'wait' });
});

test('宠物列表换掉旧链接，同一张图只下载一次，真正缺失的图片保留占位', async ({ page }) => {
  await loginUser(page, 'browser_avatar');
  const base = new URL(page.url()).origin;
  const art = '20000000-0000-4000-8000-000000000085';
  const missing = '20000000-0000-4000-8000-000000000086';
  const stamp = Date.now() + 240000;
  const url = (id: string, token: string) =>
    base + '/api/v1/media/' + id + '/content?token=' + token;
  const rows = ['测试小猫', '测试小狗', '缺图宠物'].map((name, index) => {
    const id = index === 2 ? missing : art;
    return {
      petId: '10000000-0000-4000-8000-00000000000' + (index + 1),
      characterId: art,
      speciesId: art,
      appearanceId: art,
      name,
      stage: 'baby',
      adoptedOn: '2026-10-05',
      daysAdopted: 1,
      intimacy: 0,
      todayCountedInteractions: 0,
      allowMomentsShare: true,
      status: 'active',
      sentAwayAt: null,
      image: {
        mediaId: id,
        url: url(id, index === 2 ? 'missing' : 'old') + (index === 2 ? '#expires=' + stamp : ''),
      },
    };
  });
  let metadata = 0;
  const transfers: string[] = [];
  await page.route('**/api/v1/pets', (route) => route.fulfill({ json: { items: rows } }));
  await page.route('**/api/v1/media/' + art, (route) => {
    metadata++;
    return route.fulfill({
      json: {
        mediaId: art,
        purpose: 'pet_art',
        mimeType: 'image/png',
        sizeBytes: asset.length,
        width: 1,
        height: 1,
        createdAt: '2026-10-05T12:00:00.000Z',
        urlExpiresAt: new Date(Date.now() + 300000).toISOString(),
        url: url(art, 'ok'),
      },
    });
  });
  await page.route('**/api/v1/media/*/content?*', (route) => {
    const token = new URL(route.request().url()).searchParams.get('token')!;
    transfers.push(token);
    return token === 'ok'
      ? route.fulfill({ contentType: 'image/png', body: asset })
      : route.fulfill({ status: 404, body: '' });
  });
  await page.goto('/services/pets');
  for (const name of ['测试小猫', '测试小狗'])
    await expect(page.getByRole('img', { name, exact: true })).toHaveJSProperty('naturalWidth', 1);
  await expect(
    page.locator('.pet-image-fallback').getByText('缺图宠物', { exact: true }),
  ).toBeVisible();
  expect(metadata).toBe(1);
  expect(transfers.sort()).toEqual(['missing', 'ok']);
});

test('广场作者的旧头像链接由另一账号续签，私有原图仍不可读取', async ({ page, request }) => {
  const login = await request.post('/api/v1/auth/login', {
    data: {
      username: 'browser_other',
      password: 'correct horse battery',
      device: { platform: 'web', name: '头像回归', appVersion: '0.1.0', timeZone: 'Asia/Shanghai' },
      kind: 'app',
    },
  });
  await expect(login).toBeOK();
  const headers = { Authorization: `Bearer ${(await login.json()).session.token}` };
  const upload = await request.post('/api/v1/media?purpose=user_avatar', {
    headers,
    multipart: { file: { name: 'avatar.png', mimeType: 'image/png', buffer: asset } },
  });
  expect(upload.status()).toBe(201);
  const privateId = (await upload.json()).mediaId;
  const saved = await request.put('/api/v1/plaza/me/profile', {
    headers,
    data: { nickname: '旧头像作者', avatarMediaId: privateId },
  });
  await expect(saved).toBeOK();
  const { authorId, avatarMediaId } = await saved.json();
  expect(avatarMediaId).not.toBe(privateId);

  await loginUser(page, 'browser_avatar');
  const mediaPath = `/api/v1/media/${avatarMediaId}`;
  let signed = 0;
  let viewerAuthorization: string | undefined;
  let expiredDownloaded = false;
  let downloads = 0;
  await page.route(`**/api/v1/plaza/authors/${authorId}`, async (route) => {
    const response = await route.fetch();
    const author = await response.json();
    const url = new URL(new URL(author.avatarUrl).pathname, 'http://103.231.58.124');
    url.searchParams.set('token', 'stale-grant');
    url.hash = `expires=${Date.now() + 240_000}`;
    await route.fulfill({ response, json: { ...author, avatarUrl: url.href } });
  });
  await page.route(`**${mediaPath}`, (route) => {
    signed++;
    viewerAuthorization = route.request().headers().authorization;
    return route.continue();
  });
  await page.route(`**${mediaPath}/content?*`, (route) => {
    if (new URL(route.request().url()).searchParams.get('token') === 'stale-grant') {
      expiredDownloaded = true;
      return route.abort();
    }
    downloads++;
    return route.continue();
  });

  await page.goto(`/plaza/authors/${authorId}`);
  await expect(
    page.getByRole('img', { name: '旧头像作者头像', exact: true }).locator('img'),
  ).toHaveJSProperty('naturalWidth', 1);
  expect(signed).toBe(1);
  expect(downloads).toBe(1);
  expect(expiredDownloaded).toBe(false);
  expect(viewerAuthorization).toBeTruthy();
  expect(viewerAuthorization).not.toBe(headers.Authorization);
  const privateMetadata = await request.get(`/api/v1/media/${privateId}`, {
    headers: { Authorization: viewerAuthorization! },
  });
  expect(privateMetadata.status()).toBe(404);
});
