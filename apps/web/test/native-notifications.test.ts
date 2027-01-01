import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../src/data/client.js', () => ({
  api: { owns: vi.fn(() => true) },
  localStore: { get: vi.fn(), setOwned: vi.fn() },
}));
import {
  fetchNativeNotificationDiagnostics,
  nativeNoticeRequest,
  openNativeNotificationSettings,
  sendNativeLocalTestNotification,
} from '../src/notifications/native.js';
import {
  ANDROID_BRAND_GUIDES,
  findAndroidBrandGuide,
} from '../src/features/android-notification-guide.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function bridge() {
  const native = {
    postMessage: vi.fn(),
    onmessage: null as ((event: { data: string }) => void) | null,
  };
  vi.stubGlobal('window', { weibanNotifications: native, setTimeout, clearTimeout });
  return native;
}
it('routes concurrent out-of-order replies by request ID and ignores malformed replies', async () => {
  const native = bridge();
  const first = nativeNoticeRequest('status');
  const second = nativeNoticeRequest('check');
  const ids = native.postMessage.mock.calls.map(
    ([body]) => (JSON.parse(body as string) as { id: string }).id,
  );
  native.onmessage?.({ data: 'null' });
  native.onmessage?.({ data: JSON.stringify({ id: ids[1], ok: true, enabled: false }) });
  native.onmessage?.({ data: JSON.stringify({ id: ids[0], ok: true, enabled: true }) });
  expect((await first).enabled).toBe(true);
  expect((await second).enabled).toBe(false);
});
it('permission denial and old native packages never report notification enabled', async () => {
  const native = bridge();
  const work = nativeNoticeRequest('enable');
  const id = (JSON.parse(native.postMessage.mock.calls[0]![0] as string) as { id: string }).id;
  native.onmessage?.({
    data: JSON.stringify({ id, ok: false, enabled: false, reason: 'permission' }),
  });
  await expect(work).rejects.toThrow('系统通知尚未允许');
  vi.stubGlobal('window', {});
  await expect(nativeNoticeRequest('enable')).rejects.toThrow('覆盖安装');
});
it('fetches diagnostics, falls back to app settings on older shell packages, and schedules local test notifications', async () => {
  const native = bridge();
  const diagWork = fetchNativeNotificationDiagnostics();
  const diagReq = JSON.parse(native.postMessage.mock.calls[0]![0] as string) as {
    id: string;
    type: string;
  };
  expect(diagReq.type).toBe('diagnostics');
  native.onmessage?.({
    data: JSON.stringify({
      id: diagReq.id,
      ok: true,
      enabled: true,
      diagnostics: {
        brandKey: 'vivo',
        brandLabel: 'vivo / iQOO（OriginOS / FuntouchOS）',
        model: 'V2203A',
        sdkInt: 32,
        notificationsPermitted: true,
        channelBlocked: false,
        channelSoundEnabled: true,
        channelLockscreenHidden: false,
        batteryOptimizationIgnored: false,
        guide: findAndroidBrandGuide('vivo').items,
      },
    }),
  });
  const diag = await diagWork;
  expect(diag?.brandKey).toBe('vivo');
  expect(diag?.batteryOptimizationIgnored).toBe(false);

  const openWork = openNativeNotificationSettings('autostart');
  const firstOpen = JSON.parse(native.postMessage.mock.calls[1]![0] as string) as {
    id: string;
    type: string;
  };
  expect(firstOpen.type).toBe('settings-autostart');
  native.onmessage?.({
    data: JSON.stringify({
      id: firstOpen.id,
      ok: false,
      enabled: false,
      reason: 'unsupported',
    }),
  });
  await vi.waitFor(() => expect(native.postMessage).toHaveBeenCalledTimes(3));
  const fallbackOpen = JSON.parse(native.postMessage.mock.calls[2]![0] as string) as {
    id: string;
    type: string;
  };
  expect(fallbackOpen.type).toBe('settings');
  native.onmessage?.({
    data: JSON.stringify({ id: fallbackOpen.id, ok: true, enabled: false }),
  });
  await expect(openWork).resolves.toBeUndefined();

  const testWork = sendNativeLocalTestNotification({ delaySeconds: 5, sound: true });
  const testReq = JSON.parse(native.postMessage.mock.calls[3]![0] as string) as {
    id: string;
    type: string;
    delaySeconds: number;
    sound: boolean;
  };
  expect(testReq.type).toBe('test-local');
  expect(testReq.delaySeconds).toBe(5);
  expect(testReq.sound).toBe(true);
  native.onmessage?.({
    data: JSON.stringify({ id: testReq.id, ok: true, enabled: true, scheduledSeconds: 5 }),
  });
  await expect(testWork).resolves.toBe(5);
});
it('provides complete 4-item guidance for every Android brand preset', () => {
  expect(ANDROID_BRAND_GUIDES.length).toBeGreaterThanOrEqual(8);
  for (const guide of ANDROID_BRAND_GUIDES) {
    expect(guide.items.map((item) => item.key)).toEqual([
      'autostart',
      'battery',
      'sound',
      'lockscreen',
    ]);
    for (const item of guide.items) {
      expect(item.steps.trim().length).toBeGreaterThan(10);
    }
  }
  expect(findAndroidBrandGuide('xiaomi').key).toBe('xiaomi');
  expect(findAndroidBrandGuide('unknown').key).toBe('generic');
});
