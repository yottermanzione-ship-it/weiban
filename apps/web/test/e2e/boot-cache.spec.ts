import { expect, test, type Page } from '@playwright/test';
import { AuthResponse, ClientSyncState, emptyClientSyncState } from '@weiban/contracts';

declare global {
  interface Window {
    bootCacheBatches?: () => number[];
  }
}

test.use({ serviceWorkers: 'block' });

async function openCachedChat(page: Page) {
  const at = '2026-10-18T12:00:00Z';
  const auth = AuthResponse.parse({
    user: {
      userId: crypto.randomUUID(),
      username: 'boot_fixture',
      role: 'user',
      profileCompleted: true,
      createdAt: at,
    },
    session: {
      sessionId: crypto.randomUUID(),
      token: 'fixture'.padEnd(48, 'x'),
      kind: 'app',
      expiresAt: '2030-01-01T00:00:00Z',
    },
  });
  const contacts = Array.from({ length: 200 }, (_, i) => ({
    characterId: crypto.randomUUID(),
    conversationId: crypto.randomUUID(),
    status: 'active',
    remark: `启动夹具${i}`,
    customAvatarMediaId: null,
    addressAs: null,
    knownSince: '2026-10-18',
    addedAt: at,
  }));
  const state = ClientSyncState.parse({
    ...emptyClientSyncState(),
    initialized: true,
    contacts,
    conversations: contacts.slice(0, 20).map(({ characterId, conversationId }) => ({
      conversationId,
      type: 'direct',
      title: null,
      contentScope: 'normal',
      participants: [
        { participantId: crypto.randomUUID(), kind: 'character', refId: characterId, joinedAt: at },
        { participantId: crypto.randomUUID(), kind: 'user', refId: auth.user.userId, joinedAt: at },
      ],
      lastSeq: 0,
      lastMessage: null,
      unreadCount: 0,
      peerReadSeq: null,
      createdAt: at,
      updatedAt: at,
      state: {
        pinned: false,
        muted: false,
        hidden: false,
        clearedThroughSeq: 0,
        readSeq: 0,
        markedUnread: false,
      },
    })),
  });
  // 浏览器独立上下文里的合成账号和缓存。只让身份检查和游标查询成功，网络不能提前填好预热键。
  await page.route('**/boot-cache-fixture', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<main></main>' }),
  );
  await page.routeWebSocket('**/*', () => {});
  await page.goto('/boot-cache-fixture');
  await page.evaluate<void, { auth: unknown; state: unknown; stateKey: string }>(
    async ({ auth, state, stateKey }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('weiban-app', 1);
        open.onupgradeneeded = () => {
          for (const name of ['records', 'outbox', 'sync']) open.result.createObjectStore(name);
        };
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('records', 'readwrite');
        const records = tx.objectStore('records');
        records.put(auth, 'session');
        records.put(state, stateKey);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      db.close();
    },
    { auth, state, stateKey: `sync-state:${auth.user.userId}:${auth.session.sessionId}` },
  );
  // 页面仍有会话恢复等正常单项读取，只核对批量读取的事务及其中不同的键数。
  await page.addInitScript((user) => {
    const fetchAsset = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (!url.pathname.startsWith('/api/')) return fetchAsset(input, init);
      if (url.pathname === '/api/v1/me') return Response.json(user);
      if (url.pathname === '/api/v1/sync/state') return Response.json({ latestUpdateSeq: 0 });
      return Response.json({ error: { code: 'not_found', message: 'fixture' } }, { status: 404 });
    };
    const batches = new Map<IDBTransaction, Set<string>>();
    const read = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) {
      const tx = this.transaction;
      if (
        tx.db.name === 'weiban-app' &&
        tx.mode === 'readonly' &&
        typeof key === 'string' &&
        key.includes(':GET:')
      ) {
        const keys = batches.get(tx) ?? new Set<string>();
        keys.add(key);
        batches.set(tx, keys);
      }
      return read.call(this, key);
    };
    Object.assign(window, {
      bootCacheBatches: () => [...batches.values()].map((keys) => keys.size).filter((n) => n > 1),
    });
  }, auth.user);
  await page.goto('/chat');
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await page.waitForFunction(() => performance.getEntriesByName('weiban:boot-ready').length > 0);
}

test('已登录首页用两次只读事务预热 9 条常用缓存和 220 条角色缓存', async ({ page }) => {
  await openCachedChat(page);
  expect(await page.evaluate(() => window.bootCacheBatches?.())).toEqual([9, 220]);
});

test('换版丢失通讯录分块时保留底栏和会话，只有主动刷新才重新加载', async ({ page }) => {
  await openCachedChat(page);
  const start = await page.evaluate(() => performance.timeOrigin);
  const nav = page.getByRole('navigation', { name: '主导航' });
  const contacts = nav.locator('a[href="/contacts"]');
  const retry = page.getByRole('button', { name: '重新加载', exact: true });
  await page.route(/\/assets\/contacts-[^/]+\.js$/, (route) => route.fulfill({ status: 404 }), {
    times: 1,
  });
  await contacts.click();
  await expect(retry).toBeVisible();
  await expect(nav).toBeVisible();
  await page.getByRole('link', { name: '返回会话列表', exact: true }).click();
  await expect(page.locator('.chat-list-page')).toBeVisible();
  await contacts.click();
  await expect(retry).toBeVisible();
  await nav.locator('a[href="/chat"]').click();
  await expect(page.locator('.chat-list-page')).toBeVisible();
  await expect(retry).toHaveCount(0);
  await contacts.click();
  await expect(retry).toBeVisible();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(start);
  await retry.click();
  await expect(page.locator('.contacts-page')).toBeVisible({ timeout: 12_000 });
  expect(await page.evaluate(() => performance.timeOrigin)).not.toBe(start);
  await expect(nav).toBeVisible();
});
