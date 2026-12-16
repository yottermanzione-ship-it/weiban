import { afterEach, expect, it, vi } from 'vitest';
import { ApiClient, type LocalStore } from '@weiban/client-core';
import { NewFriendsEndpoints } from '@weiban/contracts';
import { announceUpdate } from '../src/data/updates.js';
import { preloadNewFriendsBadge, useNewFriendsDot } from '../src/features/tab-badges.js';

let api: ApiClient;
vi.mock('../src/data/client.js', () => ({
  get api() {
    return api;
  },
}));
vi.mock('react', () => ({
  useEffect: (run: () => void) => run(),
  useSyncExternalStore: (subscribe: (fn: () => void) => unknown, snapshot: () => unknown) => {
    subscribe(() => {});
    return snapshot();
  },
}));

afterEach(() => vi.unstubAllGlobals());

it('只预取一次就能离线首次读到新朋友列表，但离线旧列表不能刷新红点', async () => {
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal('navigator', { onLine: true });
  const records = new Map<string, unknown>();
  const store: LocalStore = {
    get: async (key) => records.get(key),
    set: async (key, value) => {
      records.set(key, structuredClone(value));
    },
    clear: async () => records.clear(),
  };
  const createdAt = '2026-12-16T12:00:00Z';
  const item = {
    itemId: crypto.randomUUID(),
    characterId: crypto.randomUUID(),
    kind: 'card_recommendation',
    recommenderCharacterId: crypto.randomUUID(),
    messageId: crypto.randomUUID(),
    status: 'can_add',
    createdAt,
  };
  const list = { items: [item], unseenCount: 1 };
  let available = true;
  let reads = 0;
  const fetcher: typeof fetch = async (input) => {
    if (String(input).includes('/role-requests'))
      return Response.json({ items: [], nextCursor: null, unseenCount: 0 });
    reads++;
    if (!available) throw new TypeError('offline');
    return Response.json(list);
  };
  api = new ApiClient(store, fetcher);
  await api.authenticate({
    user: {
      userId: crypto.randomUUID(),
      username: 'test_offline',
      role: 'user',
      profileCompleted: true,
      createdAt,
    },
    session: {
      sessionId: crypto.randomUUID(),
      kind: 'app',
      expiresAt: '2030-01-01T00:00:00Z',
      token: 'fixture'.padEnd(48, 'x'),
    },
  });
  const endpoint = NewFriendsEndpoints.list;
  expect(await api.cached(endpoint)).toBeUndefined();
  preloadNewFriendsBadge();
  preloadNewFriendsBadge();
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  await flush();
  expect(reads).toBe(1);
  available = false;
  // 空内存的新客户端只靠预取落盘的记录回退，不借用内存角标。
  const detail = new ApiClient(store, fetcher);
  await detail.restore();
  await expect(detail.call(endpoint)).resolves.toEqual(list);
  expect(reads).toBe(2);
  expect(useNewFriendsDot()).toBe(true);
  announceUpdate({ type: 'data.changed', updateSeq: 71, data: { section: 'new_friends' } });
  await flush();
  expect(reads).toBe(3);
  Object.assign(navigator, { onLine: false });
  expect(useNewFriendsDot()).toBe(false);
  available = true;
  list.unseenCount = 0;
  Object.assign(navigator, { onLine: true });
  window.dispatchEvent(new Event('online'));
  window.dispatchEvent(new Event('pageshow'));
  await flush();
  expect(reads).toBe(4);
  expect(useNewFriendsDot()).toBe(false);
  expect(await detail.cached(endpoint)).toEqual(list);
  await api.forget();
  expect(await api.cached(endpoint)).toBeUndefined();
});
