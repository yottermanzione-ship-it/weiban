import { AuthResponse } from '@weiban/contracts';
import { api, localStore } from '../data/client.js';
import type {
  AndroidBrandKey,
  NotificationGuideStep,
} from '../features/android-notification-guide.js';

export interface NativeNotificationDiagnostics {
  brandKey: AndroidBrandKey;
  brandLabel: string;
  model: string;
  sdkInt: number;
  notificationsPermitted: boolean;
  channelBlocked: boolean;
  channelSoundEnabled: boolean;
  channelLockscreenHidden: boolean;
  batteryOptimizationIgnored: boolean | null;
  guide: NotificationGuideStep[];
}

type NativeNoticeRequestType =
  | 'enable'
  | 'resume'
  | 'status'
  | 'disable'
  | 'check'
  | 'settings'
  | 'settings-channel'
  | 'settings-battery'
  | 'settings-autostart'
  | 'diagnostics'
  | 'test-local';

type NativeReply = {
  id: string;
  ok: boolean;
  enabled: boolean;
  reason?: string;
  route?: string;
  scheduledSeconds?: number;
  diagnostics?: NativeNotificationDiagnostics;
};

declare global {
  interface Window {
    weibanNotifications?: {
      postMessage(message: string): void;
      onmessage: ((event: { data: string }) => void) | null;
    };
  }
}
type NativeBridge = NonNullable<Window['weibanNotifications']>;
const channels = new WeakMap<NativeBridge, Map<string, (reply?: NativeReply) => void>>();
function pendingReplies(bridge: NativeBridge) {
  let pending = channels.get(bridge);
  if (!pending) {
    pending = new Map();
    channels.set(bridge, pending);
    const receiver = pending;
    bridge.onmessage = (event) => {
      try {
        const reply = JSON.parse(event.data) as Partial<NativeReply>;
        if (
          typeof reply.id === 'string' &&
          typeof reply.ok === 'boolean' &&
          typeof reply.enabled === 'boolean'
        )
          receiver.get(reply.id)?.(reply as NativeReply);
      } catch {
        /* Ignore unrelated/malformed native replies. */
      }
    };
  }
  return pending;
}
export async function nativeNoticeRequest(
  type: NativeNoticeRequestType,
  owner?: { userId: string; sessionId: string },
  auth?: AuthResponse,
  extra?: Record<string, unknown>,
): Promise<NativeReply> {
  const bridge = window.weibanNotifications;
  if (!bridge)
    throw new Error('请先覆盖安装新版微伴安卓应用，再开启系统通知；仅更新网页无法补齐此功能');
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const pending = pendingReplies(bridge);
    const finish = (reply?: NativeReply) => {
      window.clearTimeout(timer);
      pending.delete(id);
      if (!reply?.ok)
        reject(
          new Error(
            reply?.reason === 'permission'
              ? '系统通知尚未允许，请点“系统通知设置”开启后再试'
              : reply?.reason === 'unsupported'
                ? '当前安装的微伴安卓包暂不支持此项，请更新安装包后再试'
                : '通知暂未开启，请检查网络后重试',
          ),
        );
      else resolve(reply);
    };
    const timer = window.setTimeout(() => finish(), 45000);
    pending.set(id, finish);
    try {
      bridge.postMessage(
        JSON.stringify({
          id,
          type,
          ...(owner ? { owner: `${owner.userId}:${owner.sessionId}` } : {}),
          ...(auth ? { auth } : {}),
          ...(extra ?? {}),
        }),
      );
    } catch {
      finish();
    }
  });
}
export async function nativeNotificationStatus(): Promise<boolean> {
  const parsed = AuthResponse.safeParse(await localStore.get('session'));
  if (!parsed.success || !window.weibanNotifications) return false;
  const auth = parsed.data;
  return (
    await nativeNoticeRequest('status', {
      userId: auth.user.userId,
      sessionId: auth.session.sessionId,
    })
  ).enabled;
}
export async function fetchNativeNotificationDiagnostics(): Promise<NativeNotificationDiagnostics | null> {
  if (!window.weibanNotifications) return null;
  try {
    const reply = await nativeNoticeRequest('diagnostics');
    return reply.diagnostics ?? null;
  } catch {
    return null;
  }
}
export async function openNativeNotificationSettings(
  target: 'app' | 'channel' | 'battery' | 'autostart' = 'app',
): Promise<void> {
  const map: Record<typeof target, NativeNoticeRequestType> = {
    app: 'settings',
    channel: 'settings-channel',
    battery: 'settings-battery',
    autostart: 'settings-autostart',
  };
  try {
    await nativeNoticeRequest(map[target]);
  } catch (error) {
    if (target !== 'app') {
      await nativeNoticeRequest('settings');
      return;
    }
    throw error;
  }
}
export async function sendNativeLocalTestNotification(
  options: { delaySeconds?: number; sound?: boolean } = {},
): Promise<number> {
  const delaySeconds = Math.max(0, Math.min(15, Math.round(options.delaySeconds ?? 0)));
  const reply = await nativeNoticeRequest('test-local', undefined, undefined, {
    delaySeconds,
    sound: options.sound ?? true,
  });
  return reply.scheduledSeconds ?? delaySeconds;
}
export async function activateNativeNotifications(
  auth: AuthResponse,
  resume: boolean,
): Promise<void> {
  const owner = { userId: auth.user.userId, sessionId: auth.session.sessionId };
  if (!api.owns(owner)) return;
  const reply = await nativeNoticeRequest(resume ? 'resume' : 'enable', owner, auth);
  if (!api.owns(owner)) {
    await nativeNoticeRequest('disable', owner);
    return;
  }
  await localStore.setOwned(owner, 'push-owner', { ...owner, enabled: reply.enabled });
  if (
    reply.route &&
    /^\/(?:chat|wallet|models|services|moments|play\/letters|imports|support\/tickets|calls|role-requests)(?:\/[a-zA-Z0-9/-]+)?$/.test(
      reply.route,
    )
  )
    window.location.assign(reply.route);
}
