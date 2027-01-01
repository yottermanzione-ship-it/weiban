import { ChangePasswordRow } from './phone-password.js';
import { PhoneSettingsRow } from './phone-auth.js';
import { AliasRow } from './profile-edit.js';
import { HistoryRecoveryRow } from './history-recovery.js';
import { MicrophoneSettingsRow } from './microphone-settings.js';
import {
  directPhotosEnabled,
  hasNativePhotoSupport,
  setDirectPhotos,
} from '../data/weibo-delivery.js';
/*
 * 设置子页（docs/refactor/06-old-ui-spec.md 4.10）：账号与安全、隐私、通用、主动消息与免打扰。
 * 字体大小、深色模式保存在本机。账号权限仍由各功能自己的设置页管理。
 */
import { useEffect, useState } from 'react';
import { IdentityEndpoints, MemorySharingEndpoints } from '@weiban/contracts';
import { api } from '../data/client.js';
import { describeDevice, devicePlatformLabel } from '../data/device-info.js';
import { useRemote, friendlyError } from '../data/use-remote.js';
import {
  fontScales,
  getFontScale,
  getScheme,
  setFontScale,
  setScheme,
  type Scheme,
} from '../data/display-prefs.js';
import { OldIcon } from './old-icons.js';
import {
  ComingSoonRow,
  GroupHeader,
  MenuGroup,
  MenuRow,
  NavBar,
  Sheet,
  SwitchRow,
} from './shell-kit.js';
import { ChoiceSheet } from './settings.js';
import { AlertDialog, showToast } from './toast.js';
import { TimeField } from './wheel-picker.js';

// ---------- 账号与安全 ----------

export function AccountSecurityPage() {
  const sessions = useRemote(IdentityEndpoints.listSessions);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [revoking, setRevoking] = useState<string | null>(null);

  async function revokeSession(sessionId: string) {
    setPending(true);
    setError('');
    try {
      await api.call(IdentityEndpoints.revokeSession, { params: { sessionId } });
      sessions.refresh();
      showToast('该设备已下线', 2000, 'success');
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <main>
      <NavBar title="账号与安全" fallback="/settings" />
      <MenuGroup>
        <AliasRow />
        <PhoneSettingsRow />
      </MenuGroup>
      <MenuGroup>
        <ChangePasswordRow />
      </MenuGroup>
      <GroupHeader>登录设备</GroupHeader>
      {sessions.loading && !sessions.data && (
        <p className="empty" role="status">
          正在读取登录设备…
        </p>
      )}
      <MenuGroup className="signed-in-devices">
        {sessions.data?.items.map((s) => (
          <MenuRow
            key={s.sessionId}
            label={s.current ? describeDevice().name : s.device.name}
            subtitle={`${devicePlatformLabel(s.current ? describeDevice().platform : s.device.platform)}${!s.current && !s.device.installationId && s.device.name === '网页版' ? '（未识别设备）' : ''} · 最近活跃 ${new Date(s.lastActiveAt).toLocaleDateString('zh-CN')}`}
            value={s.current ? '本设备' : undefined}
            chevron={false}
            right={
              !s.current ? (
                <button
                  type="button"
                  className="inline-danger"
                  disabled={pending}
                  onClick={(event) => {
                    event.stopPropagation();
                    setRevoking(s.sessionId);
                  }}
                >
                  下线
                </button>
              ) : undefined
            }
          />
        ))}
      </MenuGroup>
      {sessions.error && (
        <p role="alert" className="notice-bar">
          {sessions.error}{' '}
          <button className="text-button" type="button" onClick={sessions.refresh}>
            重试
          </button>
        </p>
      )}
      {error && (
        <p role="alert" className="notice-bar">
          {error}
        </p>
      )}
      <MenuGroup>
        <MenuRow to="/settings/delete-account" label="注销账号" danger />
      </MenuGroup>
      {revoking && (
        <AlertDialog
          title="让这台设备下线？"
          message="这台设备会退出登录，需要重新登录才能使用。"
          confirmLabel="下线"
          onCancel={() => setRevoking(null)}
          onConfirm={() => {
            const id = revoking;
            setRevoking(null);
            void revokeSession(id);
          }}
        />
      )}
    </main>
  );
}

// ---------- 隐私 ----------

const sharingNames = {
  friends: '可以聊起你（默认）',
  basic: '只聊最基础的信息',
  off: '什么都不共享',
} as const;

const sharingHints = {
  friends: '互相认识的好友会聊到你的事',
  basic: '只共享称呼、生日这类信息',
  off: '谁都不会从别的角色那里听说你',
} as const;

export function PrivacySettingsPage() {
  const [modelInfo, setModelInfo] = useState(false);
  const [direct, setDirect] = useState(() => directPhotosEnabled(api.ownerKey()));
  const remote = useRemote(IdentityEndpoints.getNotificationSettings);
  const sharing = useRemote(MemorySharingEndpoints.get);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function toggle(key: 'allowCharacterGroupInvites', value: boolean) {
    setPending(true);
    setError('');
    try {
      await api.call(IdentityEndpoints.updateNotificationSettings, {
        body: { [key]: value },
      });
      remote.refresh();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setPending(false);
    }
  }
  function setLevel(level: 'off' | 'basic' | 'friends') {
    setPending(true);
    setError('');
    void api
      .call(MemorySharingEndpoints.update, { body: { level } })
      .then(() => sharing.refresh())
      .catch((err) => setError(friendlyError(err)))
      .finally(() => setPending(false));
  }

  return (
    <main>
      <NavBar title="隐私" fallback="/settings" />
      <MenuGroup>
        <MenuRow label="聊天数据与模型" onClick={() => setModelInfo(true)} />
        <MicrophoneSettingsRow />
        {hasNativePhotoSupport() && (
          <SwitchRow
            label="直接加载微博大图"
            checked={direct}
            subtitle="点开大图时尝试直连新浪图床，图床可见你的 IP 地址，流量可能增加。列表缩略图和直连失败时仍由微伴提供。"
            onChange={(value) => {
              if (setDirectPhotos(api.ownerKey(), value)) setDirect(value);
              else showToast('未能保存到本机，请重试');
            }}
          />
        )}
        <MenuRow to="/services/period/settings" label="经期日记相关" />
      </MenuGroup>
      <MenuGroup>
        {['朋友权限', '黑名单', '不让TA看我的朋友圈', '不看TA的朋友圈'].map((label) => (
          <MenuRow key={label} label={label} onClick={() => showToast('暂未开放', 2000, 'info')} />
        ))}
      </MenuGroup>
      <MenuGroup>
        <SwitchRow
          label="允许角色拉我进群"
          checked={remote.data?.allowCharacterGroupInvites ?? true}
          disabled={pending || !remote.data}
          onChange={(value) => void toggle('allowCharacterGroupInvites', value)}
        />
      </MenuGroup>
      <GroupHeader>角色之间共享我的信息</GroupHeader>
      <MenuGroup>
        {(['friends', 'basic', 'off'] as const).map((level) => (
          <MenuRow
            key={level}
            label={sharingNames[level]}
            subtitle={sharingHints[level]}
            chevron={false}
            disabled={pending || !sharing.data}
            right={
              sharing.data?.level === level ? (
                <OldIcon name="wechat/check" size={22} className="ink-brand" />
              ) : undefined
            }
            onClick={() => setLevel(level)}
          />
        ))}
      </MenuGroup>
      {modelInfo && (
        <Sheet title="聊天数据与模型" onClose={() => setModelInfo(false)}>
          <div className="selection-help model-data">
            <p>
              使用外部模型时，无论免费或付费，微伴都会将回复所需的文字、图片和相关对话发送给模型服务商。
            </p>
          </div>
        </Sheet>
      )}
      {(error || remote.error || sharing.error) && (
        <p role="alert" className="notice-bar">
          {error || remote.error || sharing.error}
          {(remote.error || sharing.error) && (
            <button
              className="text-button"
              onClick={() => {
                remote.refresh();
                sharing.refresh();
              }}
            >
              重试
            </button>
          )}
        </p>
      )}
    </main>
  );
}

// ---------- 通用 ----------

const schemeNames: Record<Scheme, string> = {
  system: '跟随系统',
  light: '浅色模式',
  dark: '深色模式',
};

export function GeneralSettingsPage() {
  const [scheme, setSchemeState] = useState(getScheme);
  const [font, setFont] = useState(getFontScale);
  const [choice, setChoice] = useState<'scheme' | 'font' | null>(null);
  return (
    <main>
      <NavBar title="通用" fallback="/settings" />
      <MenuGroup>
        <HistoryRecoveryRow />
      </MenuGroup>
      <MenuGroup>
        <MenuRow label="深色模式" value={schemeNames[scheme]} onClick={() => setChoice('scheme')} />
        <MenuRow
          label="字体大小"
          value={fontScales.find((f) => f.value === font)?.label}
          onClick={() => setChoice('font')}
        />
      </MenuGroup>
      <p className="hint page-note">深色模式和字体大小只对这台设备生效。</p>
      <MenuGroup>
        <ComingSoonRow id="teen" withIcon={false} />
        <ComingSoonRow id="care" withIcon={false} />
      </MenuGroup>
      {choice === 'scheme' && (
        <ChoiceSheet
          title="深色模式"
          value={scheme}
          options={(['system', 'light', 'dark'] as const).map((value) => ({
            value,
            label: schemeNames[value],
          }))}
          onPick={(value) => {
            setScheme(value);
            setSchemeState(value);
          }}
          onClose={() => setChoice(null)}
        />
      )}
      {choice === 'font' && (
        <ChoiceSheet
          title="字体大小"
          value={font}
          options={fontScales.map((f) => ({ value: f.value, label: f.label }))}
          onPick={(value) => {
            setFontScale(value);
            setFont(value);
          }}
          onClose={() => setChoice(null)}
        />
      )}
    </main>
  );
}

// ---------- 主动消息与免打扰 ----------

export function ProactiveSettingsPage() {
  const remote = useRemote(IdentityEndpoints.getNotificationSettings);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const data = remote.data;
  const [dnd, setDnd] = useState({ enabled: false, start: '00:00', end: '08:00' });
  useEffect(() => {
    if (data) setDnd(data.doNotDisturb);
  }, [data]);

  async function save(body: {
    proactiveMessagesEnabled?: boolean;
    proactiveCallsEnabled?: boolean;
    doNotDisturb?: { enabled: boolean; start: string; end: string };
  }) {
    setPending(true);
    setError('');
    try {
      await api.call(IdentityEndpoints.updateNotificationSettings, { body });
      remote.refresh();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <main>
      <NavBar title="主动消息与免打扰" fallback="/services" />
      {data && (
        <>
          <MenuGroup>
            <SwitchRow
              label="主动消息总开关"
              checked={data.proactiveMessagesEnabled}
              disabled={pending}
              onChange={(proactiveMessagesEnabled) => void save({ proactiveMessagesEnabled })}
            />
            <SwitchRow
              label="主动来电总开关"
              checked={data.proactiveCallsEnabled}
              disabled={pending}
              onChange={(proactiveCallsEnabled) => void save({ proactiveCallsEnabled })}
            />
          </MenuGroup>
          <GroupHeader>免打扰</GroupHeader>
          <MenuGroup>
            <SwitchRow
              label="免打扰时段"
              subtitle="暂停主动消息和来电，你发的消息仍会收到回复。"
              checked={dnd.enabled}
              disabled={pending}
              onChange={(enabled) => {
                const next = { ...dnd, enabled };
                setDnd(next);
                void save({ doNotDisturb: next });
              }}
            />
            {dnd.enabled && (
              <>
                {/* U2：原生时间框换成微信式时间滚轮，选完即保存 */}
                <div className="field-row">
                  <span>开始</span>
                  <TimeField
                    title="免打扰开始时间"
                    value={dnd.start}
                    disabled={pending}
                    onChange={(start) => {
                      const next = { ...dnd, start };
                      setDnd(next);
                      void save({ doNotDisturb: next });
                    }}
                  />
                </div>
                <div className="field-row">
                  <span>结束</span>
                  <TimeField
                    title="免打扰结束时间"
                    value={dnd.end}
                    disabled={pending}
                    onChange={(end) => {
                      const next = { ...dnd, end };
                      setDnd(next);
                      void save({ doNotDisturb: next });
                    }}
                  />
                </div>
              </>
            )}
          </MenuGroup>
        </>
      )}
      {(remote.error || error) && (
        <p role="alert" className="notice-bar">
          {remote.error || error}
        </p>
      )}
    </main>
  );
}
