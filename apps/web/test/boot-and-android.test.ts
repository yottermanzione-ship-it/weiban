import { afterEach, expect, it, vi } from 'vitest';
import { downloadAndroidUpdate } from '../src/data/android-update.js';
import { ICONS, preloadForBoot, preloadIcons } from '../src/app/preload.js';

vi.mock('../src/data/runtime-logs.js', () => ({ runtimeLogs: {} }));
const mock = vi.hoisted(() => ({
  owner: 'public',
  call: vi.fn(),
}));
vi.mock('../src/data/client.js', () => ({
  api: { ownerKey: () => mock.owner, call: mock.call, owns: () => false },
  localStore: {},
}));
afterEach(() => {
  vi.unstubAllGlobals();
  mock.owner = 'public';
});

it('未登录不预拉图标或接口，完成登录后 41 个图标只预热一次', async () => {
  const loaded: string[] = [];
  vi.stubGlobal(
    'Image',
    class {
      src = '';
      async decode() {
        loaded.push(this.src);
      }
    },
  );
  const onProgress = vi.fn();
  await preloadForBoot({ owner: null, chatReady: Promise.resolve(null), onProgress });
  await preloadIcons();
  expect(loaded).toEqual([]);
  expect(mock.call).not.toHaveBeenCalled();
  expect(onProgress).toHaveBeenLastCalledWith(1);
  mock.owner = 'user:session';
  await Promise.all([preloadIcons(), preloadIcons()]);
  expect(ICONS).toHaveLength(41);
  expect(loaded).toHaveLength(41);
  expect(new Set(loaded).size).toBe(41);
});

it('安卓更新进度显示百分比，未知大小兼容旧壳，下载到 100% 后仍等系统安装确认', async () => {
  const progress = vi.fn();
  const previous = vi.fn();
  const bridge = { onmessage: previous, postMessage: vi.fn() };
  const update = { versionCode: 200, url: 'fixture', browserUrl: 'fixture' };
  const result = downloadAndroidUpdate(bridge, update, progress);
  const { id } = JSON.parse(bridge.postMessage.mock.calls[0]![0] as string) as { id: string };
  const reply = (status: string, percent?: number, replyId = id) =>
    bridge.onmessage({ data: JSON.stringify({ id: replyId, status, progress: percent }) });
  reply('downloading', 75, 'other');
  expect(previous).toHaveBeenCalledOnce();
  expect(progress).not.toHaveBeenCalled();
  reply('downloading');
  expect(progress).toHaveBeenLastCalledWith('正在下载并验证安卓安装包…', null);
  reply('downloading', 32);
  expect(progress).toHaveBeenLastCalledWith(expect.stringContaining('32%'), 32);
  reply('downloading', 100);
  expect(progress).toHaveBeenLastCalledWith(expect.stringContaining('100%'), 100);
  expect(bridge.onmessage).not.toBe(previous);
  reply('installer_opened');
  await expect(result).resolves.toBeUndefined();
  expect(bridge.onmessage).toBe(previous);
});
