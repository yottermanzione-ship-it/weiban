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
const testDocument = Object.assign(new EventTarget(), { visibilityState: 'visible' });
function tabs() {
  return [hooks.useMomentsBadge()?.unseenInteractionCount, hooks.useNewFriendsDot()];
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubGlobal('window', testWindow);
  vi.stubGlobal('document', testDocument);
  vi.stubGlobal('navigator', { onLine: true });
  testDocument.visibilityState = 'visible';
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
  fixture.call.mockResolvedValueOnce(badge(0));
  await hooks.markMomentsSeen('posts');
  await hooks.markNewFriendsSeen();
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

function delayedReceipt() {
  let release!: (value?: unknown) => void;
  const response = new Promise<unknown>((resolve) => {
    release = resolve;
  });
  fixture.call.mockReturnValueOnce(response);
  return release;
}
function push(updateSeq: number, count: number) {
  announceUpdate({ type: 'moments.badge_updated', updateSeq, data: { badge: badge(count) } });
}
async function settle() {
  await Promise.resolve();
  await Promise.resolve();
}

function recoverWhilePending() {
  testDocument.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  testDocument.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('pageshow'));
  window.dispatchEvent(new Event('online'));
}

function deferFirstGet() {
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => {
    fail = reject;
  });
  fixture.call.mockReturnValueOnce(pending);
  tabs();
  recoverWhilePending();
  expect(counts()).toEqual([1, 1, 1]);
  return async () => {
    fail(new Error('offline'));
    await settle();
    await settle();
  };
}

it('旧 GET 跨过整轮恢复才失败，仍只补读一次，无需第二轮联网事件', async () => {
  const fail = deferFirstGet();
  fixture.call.mockResolvedValueOnce(badge(7));
  await fail();
  expect(counts()).toEqual([2, 1, 1]);
  expect(tabs()).toEqual([7, false]);
});

it('恢复时旧 GET 最终成功就使用其结果，不再重复读取', async () => {
  const release = delayedReceipt();
  tabs();
  recoverWhilePending();
  release(badge(8));
  await settle();
  expect(tabs()).toEqual([8, false]);
  expect(counts()).toEqual([1, 1, 1]);
});

it('恢复补读再次失败不会自行发起第三次请求', async () => {
  const fail = deferFirstGet();
  fixture.call.mockRejectedValueOnce(new Error('still offline'));
  await fail();
  await settle();
  expect(counts()).toEqual([2, 1, 1]);
});

it('补读已发出时同批 pageshow 和 online 不再安排第三次请求，下一轮仍可恢复', async () => {
  const fail = deferFirstGet();
  let rejectRetry!: (error: Error) => void;
  fixture.call.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectRetry = reject;
      }),
  );
  await fail();
  expect(counts()).toEqual([2, 1, 1]);
  window.dispatchEvent(new Event('pageshow'));
  window.dispatchEvent(new Event('online'));
  rejectRetry(new Error('still offline'));
  await settle();
  expect(counts()).toEqual([2, 1, 1]);
  recoverWhilePending();
  await settle();
  expect(counts()).toEqual([3, 1, 1]);
  expect(tabs()).toEqual([1, false]);
});

it.each(['卸载', '离线', '隐藏', '换号', '新推送'] as const)(
  '跨恢复的 GET 迟到失败时已%s，不补读旧请求',
  async (mode) => {
    const fail = deferFirstGet();
    if (mode === '卸载') unmount();
    if (mode === '离线') Object.assign(navigator, { onLine: false });
    if (mode === '隐藏') testDocument.visibilityState = 'hidden';
    if (mode === '换号') fixture.owner = 'other';
    if (mode === '新推送') {
      push(72, 7);
      push(71, 0);
    }
    await fail();
    expect(counts()).toEqual([1, 1, 1]);
    if (mode === '新推送') expect(tabs()).toEqual([7, false]);
  },
);

it('仅失败或失效的挂载角标在恢复时重试，隐藏时不发请求，连续唤醒复用请求', async () => {
  fixture.call.mockRejectedValueOnce(new Error('offline'));
  tabs();
  await settle();
  expect(counts()).toEqual([1, 1, 1]);
  testDocument.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('online'));
  announceUpdate({ type: 'data.changed', updateSeq: 1, data: { section: 'new_friends' } });
  expect(counts()).toEqual([1, 1, 1]);
  fixture.call.mockResolvedValueOnce(badge(7)).mockResolvedValueOnce({ unseenCount: 1 });
  testDocument.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('pageshow'));
  window.dispatchEvent(new Event('online'));
  await settle();
  expect(tabs()).toEqual([7, true]);
  expect(counts()).toEqual([2, 2, 1]);
  unmount();
  vi.setSystemTime(Date.now() + 30_001);
  window.dispatchEvent(new Event('online'));
  expect(counts()).toEqual([2, 2, 1]);
  tabs();
  await settle();
  expect(counts()).toEqual([3, 3, 2]);
});

it('仅联网也能恢复新朋友和申请查询失败，保留成功的朋友圈角标', async () => {
  fixture.call
    .mockResolvedValueOnce(badge(3))
    .mockRejectedValueOnce(new Error('offline'))
    .mockRejectedValueOnce(new Error('offline'));
  tabs();
  await settle();
  fixture.call.mockResolvedValueOnce({ unseenCount: 1 }).mockResolvedValueOnce({ unseenCount: 2 });
  window.dispatchEvent(new Event('online'));
  await settle();
  expect(tabs()).toEqual([3, true]);
  expect(hooks.useRoleRequestBadge()).toBe(2);
  expect(counts()).toEqual([1, 2, 2]);
});

it('已读未返回时切页，71 清零、72 新增，迟到回执和重复补拉都不覆盖 72', async () => {
  tabs();
  await settle();
  unmount();
  const release = delayedReceipt();
  const seen = hooks.markMomentsSeen('posts');
  push(71, 0);
  push(72, 7);
  expect(tabs()).toEqual([7, false]);
  release(badge(0));
  await seen;
  expect(tabs()).toEqual([7, false]);
  push(71, 0);
  push(72, 0);
  expect(tabs()).toEqual([7, false]);
  expect(counts()).toEqual([1, 1, 1]);
  push(73, 0);
  expect(tabs()).toEqual([0, false]);
});

it('过期重挂只重读一次，未见过的更小序号和旧已读都不能覆盖重读', async () => {
  tabs();
  await settle();
  push(72, 7);
  const release = delayedReceipt();
  const seen = hooks.markMomentsSeen('interactions');
  unmount();
  vi.setSystemTime(Date.now() + 30_001);
  fixture.call.mockResolvedValueOnce(badge(8));
  tabs();
  tabs();
  await settle();
  push(71, 0);
  release(badge(0));
  await seen;
  expect(tabs()).toEqual([8, false]);
  expect(counts()).toEqual([2, 2, 2]);
});

it('同一会话多次已读按发起顺序，早于已读的 GET 不抢占已读', async () => {
  const get = delayedReceipt();
  tabs();
  const first = delayedReceipt();
  const a = hooks.markMomentsSeen('posts');
  const second = delayedReceipt();
  const b = hooks.markMomentsSeen('interactions');
  get(badge(8));
  await settle();
  second(badge(3));
  await b;
  first(badge(0));
  await a;
  expect(tabs()).toEqual([3, false]);
});

it('新朋友与制作申请各自去重，卸载期间收到新事件后忽略两份旧回执', async () => {
  tabs();
  await settle();
  const friend = delayedReceipt();
  const a = hooks.markNewFriendsSeen();
  const request = delayedReceipt();
  const b = hooks.markRoleRequestsSeen();
  unmount();
  const change = (section: string, updateSeq: number) =>
    announceUpdate({ type: 'data.changed', updateSeq, data: { section } });
  change('role_requests', 74);
  change('new_friends', 73);
  expect(counts()).toEqual([1, 1, 1]);
  fixture.call.mockResolvedValueOnce({ unseenCount: 1 }).mockResolvedValueOnce({ unseenCount: 2 });
  tabs();
  await settle();
  expect(hooks.useRoleRequestBadge()).toBe(2);
  friend();
  request();
  await Promise.all([a, b]);
  change('role_requests', 74);
  change('new_friends', 72);
  expect(counts()).toEqual([1, 2, 2]);
  await hooks.markRoleRequestsSeen();
  await settle();
  expect(hooks.useRoleRequestBadge()).toBe(0);
  expect(tabs()).toEqual([1, true]);
  await hooks.markNewFriendsSeen();
  expect(tabs()).toEqual([1, false]);
});

it('切换会话后可接收小序号，旧账号的三份已读回执均不能写入或重拉', async () => {
  tabs();
  await settle();
  push(100, 9);
  const m = delayedReceipt();
  const ma = hooks.markMomentsSeen('posts');
  const f = delayedReceipt();
  const fa = hooks.markNewFriendsSeen();
  const r = delayedReceipt();
  const ra = hooks.markRoleRequestsSeen();
  unmount();
  fixture.owner = 'new-session';
  push(1, 4);
  fixture.call.mockResolvedValueOnce({ unseenCount: 1 });
  tabs();
  await settle();
  m(badge(0));
  f();
  r();
  await Promise.all([ma, fa, ra]);
  expect(tabs()).toEqual([4, true]);
  expect(counts()).toEqual([1, 2, 2]);
});
