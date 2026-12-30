import { SupportRow } from './support.js';
import { WebUpdatePanel } from './web-update-panel.js';
import { HistoryRecoveryRow } from './history-recovery.js';
import { aiStickerSettingsPath } from './ai-sticker-settings.js';
/** 设置首页保留入口。通知绑定当前设备，聊天偏好按本机保存。 */
import { useEffect, useRef, useState } from 'react';
import { IdentityEndpoints } from '@weiban/contracts';
import { ApiFailure } from '@weiban/client-core';
import { HomeScreenGuide } from './home-screen-guide.js';
import { useAuth } from '../app/auth.js';
import { api } from '../data/client.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import {
  getCharacterStatusVisible,
  setCharacterStatusVisible,
  getReadReceiptVisible,
  setReadReceiptVisible,
} from '../data/display-prefs.js';
import { enableWebPush, disableWebPush, webPushEnabled } from '../notifications/client.js';
import {
  fetchNativeNotificationDiagnostics,
  openNativeNotificationSettings,
  sendNativeLocalTestNotification,
  type NativeNotificationDiagnostics,
} from '../notifications/native.js';
import {
  ANDROID_BRAND_GUIDES,
  findAndroidBrandGuide,
  type AndroidBrandKey,
} from './android-notification-guide.js';
import { isAndroidShell } from '../data/shell-files.js';
import { OldIcon } from './old-icons.js';
import {
  getMessageSoundEnabled,
  getNoticeSound,
  noticeSounds,
  previewNoticeSound,
  setMessageSoundEnabled,
  setNoticeSound,
} from './message-sound.js';
import {
  CheckSlot,
  ChoiceSheet as SharedChoiceSheet,
  GroupHeader,
  MenuGroup,
  MenuRow,
  NavBar,
  SwitchRow,
} from './shell-kit.js';
import { useAnnouncementUnread } from './release.js';
import { AlertDialog, Dialog, showToast } from './toast.js';
import { SubPageLayer } from './edit-page.js';

const sounds = noticeSounds;

/** 设置里的单选：公共 Choice Sheet（shell-kit，26 号 §2）。 */
export function ChoiceSheet<T extends string | number>({
  title,
  value,
  options,
  onPick,
  onClose,
}: {
  title: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onPick(value: T): void;
  onClose(): void;
}) {
  return (
    <SharedChoiceSheet
      title={title}
      value={value}
      options={options}
      onChange={onPick}
      onClose={onClose}
    />
  );
}

/**
 * 提示音（U2，sheet-audit 第 13 项）：整页二级页面。每行「名称 …… 试听 ✓」：试听按钮和对号各占固定一列，
 * 所有行上下对齐；试听按钮和整行选择是两个并列按钮（不再按钮套按钮）。点一行即试听并选中，「完成」才保存。
 */
function SoundPage({
  value,
  onSave,
  onClose,
}: {
  value: string;
  onSave(value: string): void;
  onClose(): void;
}) {
  const [draft, setDraft] = useState(value);
  const preview = (sound: string) =>
    void previewNoticeSound(sound).catch(() => showToast('当前浏览器无法试听'));
  return (
    <SubPageLayer
      title="提示音"
      canSave={draft !== value}
      onCancel={onClose}
      onSave={() => {
        onSave(draft);
        onClose();
      }}
    >
      <div className="sound-list" role="radiogroup" aria-label="提示音">
        {sounds.map((s) => (
          <div key={s.value} className="sound-row">
            <button
              type="button"
              role="radio"
              aria-checked={draft === s.value}
              className="pick-row sound-pick"
              onClick={() => {
                setDraft(s.value);
                preview(s.value);
              }}
            >
              <span>{s.label}</span>
              <span className="sound-play-slot" aria-hidden />
              <CheckSlot checked={draft === s.value} size={22} />
            </button>
            <button
              type="button"
              className="sound-play"
              aria-label={`试听${s.label}`}
              onClick={() => preview(s.value)}
            >
              <OldIcon name="wechat/voice" size={20} />
            </button>
          </div>
        ))}
      </div>
    </SubPageLayer>
  );
}

function useDevicePush() {
  const [enabled, setEnabled] = useState<boolean | null>();
  const [attempt, setAttempt] = useState(0);
  const version = useRef(0);
  useEffect(() => {
    let active = true;
    const refresh = () => {
      const request = ++version.current;
      void webPushEnabled()
        .then((value) => {
          if (active && request === version.current) setEnabled(value);
        })
        .catch(() => {
          if (active && request === version.current) setEnabled(null);
        });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, [attempt]);
  function setCurrent(value: boolean) {
    version.current++;
    setEnabled(value);
  }
  function retry() {
    setEnabled(undefined);
    setAttempt((value) => value + 1);
  }
  return [enabled, setCurrent, retry] as const;
}

export function SettingsPage() {
  const auth = useAuth();
  const announcements = useAnnouncementUnread();
  const [enabled] = useDevicePush();
  const [logout, setLogout] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  async function confirmLogout() {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await auth.logout();
      setLogout(false);
    } catch (e) {
      setLogout(false);
      showToast(friendlyError(e), 3000, 'error');
    } finally {
      setLoggingOut(false);
    }
  }
  return (
    <main>
      <NavBar title="设置" fallback="/me" />
      <MenuGroup>
        <MenuRow to="/settings/security" label="账号与安全" />
      </MenuGroup>
      <MenuGroup>
        <MenuRow
          to="/settings/notifications"
          label="新消息通知"
          value={enabled == null ? undefined : enabled ? '已开启' : '未开启'}
        />
        <MenuRow to="/settings/privacy" label="隐私" />
        <MenuRow to="/settings/general" label="通用" />
      </MenuGroup>
      <MenuGroup>
        <MenuRow to="/settings/chat" label="聊天设置" />
        <MenuRow to="/models" label="模型配置" />
        <MenuRow to="/settings/plugins" label="插件" />
      </MenuGroup>
      <MenuGroup>
        <MenuRow to="/help/guide" label="新手引导" />
        <SupportRow />
        <MenuRow to="/settings/about" label="关于微伴" dot={announcements > 0} />
      </MenuGroup>
      <HomeScreenGuide manual />
      <WebUpdatePanel />
      <MenuGroup>
        <MenuRow
          label="退出登录"
          danger
          center
          chevron={false}
          disabled={loggingOut}
          onClick={() => setLogout(true)}
        />
      </MenuGroup>
      {logout && (
        <AlertDialog
          title="退出登录？"
          message="退出后不会删除任何数据，下次登录仍可使用。"
          confirmLabel="退出登录"
          pending={loggingOut}
          onCancel={() => {
            if (!loggingOut) setLogout(false);
          }}
          onConfirm={() => void confirmLogout()}
        />
      )}
    </main>
  );
}

function channelStatusText(diagnostics: NativeNotificationDiagnostics | null): string {
  if (!diagnostics) return '去检查';
  if (diagnostics.channelBlocked) return '已关闭';
  if (diagnostics.channelLockscreenHidden) return '锁屏已隐藏';
  if (!diagnostics.channelSoundEnabled) return '已静音';
  return '正常';
}

function batteryStatusText(diagnostics: NativeNotificationDiagnostics | null): string {
  if (!diagnostics || diagnostics.batteryOptimizationIgnored === null) return '去设置';
  return diagnostics.batteryOptimizationIgnored ? '已放行' : '受省电限制';
}

function AndroidNotificationGuideSection({
  soundEnabled,
  onProblem,
}: {
  soundEnabled: boolean;
  onProblem(message: string): void;
}) {
  const [diagnostics, setDiagnostics] = useState<NativeNotificationDiagnostics | null>(null);
  const [selectedBrand, setSelectedBrand] = useState<AndroidBrandKey>('generic');
  const userPickedBrand = useRef(false);
  const [testing, setTesting] = useState(false);
  const [testNotice, setTestNotice] = useState<string | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const refresh = () => {
      void fetchNativeNotificationDiagnostics().then((data) => {
        if (!mounted.current || !data) return;
        setDiagnostics(data);
        if (!userPickedBrand.current) setSelectedBrand(data.brandKey);
      });
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      mounted.current = false;
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  async function openSettings(target: 'app' | 'channel' | 'battery' | 'autostart') {
    try {
      await openNativeNotificationSettings(target);
    } catch (e) {
      onProblem(friendlyError(e));
    }
  }

  async function triggerLocalTest(delaySeconds: number) {
    if (testing) return;
    setTesting(true);
    setTestNotice(null);
    try {
      const actualDelay = await sendNativeLocalTestNotification({
        delaySeconds,
        sound: soundEnabled,
      });
      if (!mounted.current) return;
      setTestNotice(
        actualDelay > 0
          ? `已预约 ${actualDelay} 秒后发送本机模拟通知，请现在按电源键锁屏观察提示音与锁屏显示。`
          : '已发送本机模拟通知，请查看状态栏横幅、提示音与下拉通知栏。',
      );
      void fetchNativeNotificationDiagnostics().then((data) => {
        if (mounted.current && data) setDiagnostics(data);
      });
    } catch (e) {
      if (!mounted.current) return;
      const message = friendlyError(e);
      setTestNotice(message);
      onProblem(message);
    } finally {
      if (mounted.current) setTesting(false);
    }
  }

  const activeGuide = findAndroidBrandGuide(selectedBrand);
  const activeSteps =
    diagnostics && diagnostics.brandKey === selectedBrand && diagnostics.guide.length >= 4
      ? diagnostics.guide
      : activeGuide.items;
  const deviceSummary = diagnostics
    ? `${diagnostics.brandLabel}${diagnostics.model ? ` · ${diagnostics.model}` : ''}`
    : '按机型排查';

  return (
    <>
      <GroupHeader right={deviceSummary}>锁屏提醒与后台权限</GroupHeader>
      <MenuGroup>
        <MenuRow
          label="系统通知设置"
          subtitle="检查应用总通知开关与锁屏权限"
          value={
            diagnostics == null
              ? '去检查'
              : diagnostics.notificationsPermitted
                ? '已允许'
                : '未开启'
          }
          onClick={() => void openSettings('app')}
        />
        <MenuRow
          label="消息渠道（声音与锁屏）"
          subtitle="确认「新消息通知」开启响铃、横幅与锁屏显示"
          value={channelStatusText(diagnostics)}
          onClick={() => void openSettings('channel')}
        />
        <MenuRow
          label="省电限制"
          subtitle="将微伴设为无限制，避免锁屏后延迟收不到"
          value={batteryStatusText(diagnostics)}
          onClick={() => void openSettings('battery')}
        />
        <MenuRow
          label="自启动与后台运行"
          subtitle="不同机型入口不同，未直达时请按下方步骤操作"
          value="去设置"
          onClick={() => void openSettings('autostart')}
        />
      </MenuGroup>

      <GroupHeader>本机测试通知</GroupHeader>
      <MenuGroup>
        <div className="android-notice-box">
          <p className="hint">
            仅在本机发送模拟提醒，不连服务器推送，用于核实提示音、横幅与锁屏显示。
          </p>
          <div className="android-notice-actions">
            <button
              type="button"
              className="android-notice-btn"
              disabled={testing}
              onClick={() => void triggerLocalTest(0)}
            >
              立即发送测试通知
            </button>
            <button
              type="button"
              className="android-notice-btn primary"
              disabled={testing}
              onClick={() => void triggerLocalTest(5)}
            >
              5 秒后锁屏测试
            </button>
          </div>
          {testNotice && (
            <p className="android-notice-status" role="status">
              {testNotice}
            </p>
          )}
          <p className="hint android-notice-footnote">
            本机测试只验证本机弹通知与锁屏显示；息屏久置或划掉后台后的真实消息提醒，还需按下方开启自启动与关闭省电限制。
          </p>
        </div>
      </MenuGroup>

      <GroupHeader right={activeGuide.label}>按机型设置引导</GroupHeader>
      <MenuGroup>
        <div className="android-notice-box">
          <div className="android-brand-tabs" role="group" aria-label="选择手机品牌">
            {ANDROID_BRAND_GUIDES.map((brand) => (
              <button
                key={brand.key}
                type="button"
                className={`android-brand-pill ${selectedBrand === brand.key ? 'active' : ''}`}
                aria-pressed={selectedBrand === brand.key}
                onClick={() => {
                  userPickedBrand.current = true;
                  setSelectedBrand(brand.key);
                }}
              >
                {brand.shortLabel}
              </button>
            ))}
          </div>
          <ol className="android-guide-list">
            {activeSteps.map((step) => (
              <li key={step.key} className="android-guide-item">
                <strong>{step.title}</strong>
                <span>{step.steps}</span>
              </li>
            ))}
          </ol>
        </div>
      </MenuGroup>
    </>
  );
}

export function NotificationSettingsPage() {
  const notification = useRemote(IdentityEndpoints.getNotificationSettings);
  const [push, setPush, retryPush] = useDevicePush();
  const [pushProblem, setPushProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [sound, setSound] = useState(getNoticeSound);
  const [messageSound, setMessageSound] = useState(getMessageSoundEnabled);
  const [pickSound, setPickSound] = useState(false);
  async function togglePush(enable: boolean) {
    setPending(true);
    setPushProblem(null);
    try {
      if (enable) await enableWebPush();
      else await disableWebPush();
      setPush(enable);
      showToast(enable ? '已开启此设备通知' : '已关闭此设备通知', 2000, 'success');
    } catch (e) {
      setPushProblem(
        e instanceof ApiFailure ? e.message : e instanceof Error ? e.message : '通知设置暂未完成',
      );
    } finally {
      setPending(false);
    }
  }
  async function updateNotification(body: {
    pushShowContent?: boolean;
    pushSoundEnabled?: boolean;
  }) {
    setPending(true);
    try {
      await api.call(IdentityEndpoints.updateNotificationSettings, { body });
      notification.refresh();
    } catch (e) {
      showToast(friendlyError(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <main>
      <NavBar title="新消息通知" fallback="/settings" />
      <MenuGroup>
        {push == null ? (
          <MenuRow
            label="新消息通知"
            value={push === null ? '读取失败，重试' : '读取中…'}
            chevron={false}
            disabled={push === undefined}
            onClick={retryPush}
          />
        ) : (
          <SwitchRow
            label="新消息通知"
            subtitle="仅此设备"
            checked={push}
            disabled={pending}
            onChange={(value) => void togglePush(value)}
          />
        )}
        {notification.error && !notification.data && (
          <div className="menu-row two-line" role="alert">
            <span className="menu-text">
              <span>通知设置读取失败</span>
              <small className="menu-sub">{notification.error}</small>
            </span>
            <button
              type="button"
              className="text-button text-action"
              disabled={notification.loading}
              onClick={() => notification.refresh()}
            >
              {notification.loading ? '正在重试…' : '重试'}
            </button>
          </div>
        )}
        {notification.data && (
          <SwitchRow
            label="通知显示消息内容"
            checked={notification.data.pushShowContent}
            disabled={pending}
            onChange={(pushShowContent) => void updateNotification({ pushShowContent })}
          />
        )}
        {notification.data && (
          <SwitchRow
            label="通知声音"
            checked={notification.data.pushSoundEnabled}
            disabled={pending}
            onChange={(pushSoundEnabled) => void updateNotification({ pushSoundEnabled })}
          />
        )}
        <SwitchRow
          label="聊天收发提示音"
          checked={messageSound}
          onChange={(value) => {
            setMessageSoundEnabled(value);
            setMessageSound(value);
          }}
        />
        {messageSound && (
          <MenuRow
            label="提示音"
            value={sounds.find((s) => s.value === sound)?.label}
            onClick={() => setPickSound(true)}
          />
        )}
      </MenuGroup>
      {isAndroidShell() && (
        <AndroidNotificationGuideSection
          soundEnabled={notification.data?.pushSoundEnabled ?? true}
          onProblem={setPushProblem}
        />
      )}
      {pushProblem && (
        <Dialog
          title="通知设置未完成"
          actions={[{ label: '知道了', tone: 'primary', onClick: () => setPushProblem(null) }]}
        >
          <p className="hint">{pushProblem}</p>
        </Dialog>
      )}
      {pickSound && (
        <SoundPage
          value={sound}
          onSave={(value) => {
            setNoticeSound(value as typeof sound);
            setSound(value as typeof sound);
          }}
          onClose={() => setPickSound(false)}
        />
      )}
    </main>
  );
}

export function ChatPreferencesPage() {
  const [statusVisible, setStatusVisible] = useState(getCharacterStatusVisible);
  const [readVisible, setReadVisible] = useState(getReadReceiptVisible);
  return (
    <main>
      <NavBar title="聊天设置" fallback="/settings" />
      <MenuGroup>
        <MenuRow to="/settings/backgrounds" label="聊天背景" />
        <HistoryRecoveryRow />
      </MenuGroup>
      <MenuGroup>
        <MenuRow to={aiStickerSettingsPath} label="角色表情包" />
        <SwitchRow
          label="角色状态表情"
          checked={statusVisible}
          onChange={(visible) => {
            setCharacterStatusVisible(visible);
            setStatusVisible(visible);
          }}
        />
        <SwitchRow
          label="显示消息已读状态"
          checked={readVisible}
          onChange={(visible) => {
            setReadReceiptVisible(visible);
            setReadVisible(visible);
          }}
        />
      </MenuGroup>
    </main>
  );
}
