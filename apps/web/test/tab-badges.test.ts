import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MomentsEndpoints, NewFriendsEndpoints, RoleRequestEndpoints } from '@weiban/contracts';
import { announceUpdate } from '../src/data/updates.js';
import * as hooks from '../src/features/tab-badges.js';

const fixture = vi.hoisted(() => ({
  owner: 'A',
  call: vi.fn(),
  cleanups: [] as Array<() => void>,
}));
vi.mock('../src/data/client.js', () => ({
  api: { ownerKey: () => fixture.owner, call: fixture.call },
}));
// 在真实 store 上模拟挂载和卸载，只替换 React 的订阅与 effect 调度。
vi.mock('react', () => ({
  useEffect: (run: () => void) => run(),
  useSyncExternalStore: (subscribe: (fn: () => void) => () => void, snapshot: () => unknown) => {
    fixture.cleanups.push(subscribe(() => {}));
    return snapshot();
  },
}));
const moment = MomentsEndpoints.getBadge;
const friends = NewFriendsEndpoints.list;
const requests = RoleRequestEndpoints.listMine;
const badge = (count: number) => ({
  unseenPostCount: 0,
  unseenInteractionCount: count,
  characterIds: [],
});
const counts = () =>
  [moment, friends, requests].map(
    (e) => fixture.call.mock.calls.filter(([endpoint]) => e === endpoint).length,
  );
const unmount = () => fixture.cleanups.splice(0).forEach((stop) => stop());
const testWindow = new EventTarget();
function tabs() {
  return [hooks.useMomentsBadge()?.unseenInteractionCount, hooks.useNewFriendsDot()];
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubGlobal('window', testWindow);
  fixture.owner = crypto.randomUUID();
  fixture.call
    .mockReset()
    .mockImplementation(async (endpoint) => (endpoint === moment ? badge(1) : { unseenCount: 0 }));
});
afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('预热与底栏共享在途请求，返回五次命中 30 秒缓存，过期重新请求', async () => {
  hooks.preloadNewFriendsBadge();
  for (let i = 0; i < 5; i++) {
    tabs();
    unmount();
  }
  expect(counts()).toEqual([1, 1, 1]);
  await Promise.resolve();
  await Promise.resolve();
  vi.setSystemTime(Date.now() + 29_999);
  for (let i = 0; i < 5; i++) {
    expect(tabs()).toEqual([1, false]);
    unmount();
  }
  expect(counts()).toEqual([1, 1, 1]);
  vi.setSystemTime(Date.now() + 1);
  tabs();
  expect(counts()).toEqual([2, 2, 2]);
});

it('更新、已读及两个通讯录红点来源独立生效，未挂载时也能失效', async () => {
  let friendCount = 1;
  let requestCount = 0;
  fixture.call.mockImplementation(async (endpoint) =>
    endpoint === moment
      ? badge(0)
      : { unseenCount: endpoint === friends ? friendCount : requestCount },
  );
  tabs();
  await Promise.resolve();
  await Promise.resolve();
  expect(tabs()).toEqual([0, true]);
  announceUpdate({ type: 'moments.badge_updated', data: { badge: badge(3) } });
  expect(tabs()).toEqual([3, true]);
  hooks.announceMomentsSeen(badge(0));
  hooks.announceNewFriendsSeen();
  expect(tabs()).toEqual([0, false]);
  requestCount = 1;
  announceUpdate({ type: 'data.changed', data: { section: 'role_requests' } });
  await Promise.resolve();
  await Promise.resolve();
  expect(tabs()).toEqual([0, true]);
  expect(counts()).toEqual([1, 1, 2]);
  announceUpdate({ type: 'data.changed', data: { section: 'new_friends' } });
  await Promise.resolve();
  await Promise.resolve();
  expect(tabs()).toEqual([0, true]);
  requestCount = 0;
  hooks.announceRoleRequestsSeen();
  await Promise.resolve();
  await Promise.resolve();
  expect(tabs()).toEqual([0, true]);
  expect(counts()).toEqual([1, 2, 3]);
  unmount();
  friendCount = 0;
  announceUpdate({ type: 'data.changed', data: { section: 'new_friends' } });
  expect(counts()).toEqual([1, 2, 3]);
  tabs();
  await Promise.resolve();
  await Promise.resolve();
  expect(tabs()).toEqual([0, false]);
  expect(counts()).toEqual([1, 3, 3]);
});

it('换登录会话后迟到的旧角标不显示，新推送不被在途旧响应覆盖', async () => {
  let resolvePrevious!: (data: unknown) => void;
  const pending = new Promise<unknown>((resolve) => {
    resolvePrevious = resolve;
  });
  fixture.call.mockImplementation(() => pending);
  tabs();
  announceUpdate({ type: 'moments.badge_updated', data: { badge: badge(7) } });
  expect(tabs()).toEqual([7, false]);
  unmount();
  fixture.owner = 'B';
  fixture.call.mockImplementation(async (endpoint) =>
    endpoint === moment ? badge(0) : { unseenCount: 0 },
  );
  expect(tabs()).toEqual([undefined, false]);
  await Promise.resolve();
  await Promise.resolve();
  resolvePrevious({ ...badge(10), unseenCount: 5 });
  await Promise.resolve();
  await Promise.resolve();
  expect(tabs()).toEqual([0, false]);
  expect(counts()).toEqual([2, 2, 2]);
});
