import { expect, test } from './fixtures.js';
import { loginUser } from './persona-ui.js';

const asset = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKMMAAAAASUVORK5CYII=',
  'base64',
);

test.use({ serviceWorkers: 'block' });

test('角色资料的旧签名直接换新，被拒的有效期内签名只请求一次', async ({ page }) => {
  await loginUser(page, 'browser_avatar');
  await page.goto('/contacts');
  await page.getByRole('link', { name: /测试陪伴角色/ }).click();
  const id = new URL(page.url()).pathname.split('/').at(-1)!;
  const profilePath = '**/api/v1/characters/' + id;
  const mediaId = '20000000-0000-4000-8000-000000000084';
  const mediaPath = '/api/v1/media/' + mediaId;
  const content = new URL(mediaPath + '/content', page.url()).href;
  let hint = '';
  let signed = 0;
  const requested: string[] = [];
  await page.route(profilePath, async (route) => {
    const response = await route.fetch();
    const profile = await response.json();
    profile.avatar.image = { mediaId, url: hint };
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
        url: content + '?token=renewed#expires=' + deadline,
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
  for (const scenario of ['valid', 'expired', 'legacy', 'revoked'] as const) {
    await test.step(scenario, async () => {
      const deadline = Date.now() + (scenario === 'expired' ? -60_000 : 250_000);
      hint = content + '?token=' + scenario + (scenario === 'legacy' ? '' : '#expires=' + deadline);
      // Keep the stale profile on disk across the next launch. Its media ID stays usable.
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
