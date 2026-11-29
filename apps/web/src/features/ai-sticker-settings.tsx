import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { CompanionEndpoints, type AiStickerFrequency, type UserUpdate } from '@weiban/contracts';
import { api } from '../data/client.js';
import { useUpdates } from '../data/updates.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { ChoiceSheet, MenuGroup, MenuRow, NavBar, SwitchRow } from './shell-kit.js';

export const aiStickerSettingsPath = '/settings/ai-stickers';

const frequencyOptions = [
  { value: 'low', label: '少发' },
  { value: 'normal', label: '适中' },
  { value: 'high', label: '多发' },
] as const;
const conversationOptions = [
  { value: 'follow', label: '跟随全局设置' },
  { value: 'off', label: '不发' },
  ...frequencyOptions,
] as const;

type StickerSettings = {
  aiStickersEnabled?: boolean;
  aiStickerFrequency?: AiStickerFrequency | null;
};

function useStickerSave(settings: StickerSettings | undefined, refresh: () => void) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<{
    before: StickerSettings | undefined;
    settings: StickerSettings;
  }>();
  async function save(write: () => Promise<StickerSettings>) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      setSaved({ before: settings, settings: await write() });
      refresh();
    } catch (e) {
      setError(`保存失败。${friendlyError(e)}`);
    } finally {
      setPending(false);
    }
  }
  return {
    current: saved && saved.before === settings ? saved.settings : settings,
    pending,
    error,
    save,
  };
}

export function AiStickerSettingsPage() {
  const remote = useRemote(CompanionEndpoints.getDefaults, { networkOnly: true });
  const [picking, setPicking] = useState(false);
  const { current, pending, error, save } = useStickerSave(remote.data, remote.refresh);
  const enabled = current?.aiStickersEnabled !== false;
  const frequency =
    frequencyOptions.find((option) => option.value === current?.aiStickerFrequency) ??
    frequencyOptions[0];

  return (
    <main>
      <NavBar title="角色表情包" fallback="/settings" />
      {remote.loading && !current && (
        <p className="empty" role="status">
          正在读取表情包设置…
        </p>
      )}
      {current && (
        <MenuGroup>
          <SwitchRow
            label="允许角色发表情包"
            subtitle="适用于所有私聊和群聊。你仍可以自己发表情包。"
            checked={enabled}
            disabled={pending}
            onChange={(aiStickersEnabled) =>
              void save(() =>
                api.call(CompanionEndpoints.updateDefaults, {
                  body: { aiStickersEnabled },
                  networkOnly: true,
                }),
              )
            }
          />
          <MenuRow
            label="默认发送频率"
            subtitle="你可以在聊天信息里单独设置。"
            value={frequency.label}
            disabled={pending || !enabled}
            onClick={() => setPicking(true)}
          />
        </MenuGroup>
      )}
      {remote.error && (
        <div className="notice-bar" role="alert">
          <p>{remote.error}</p>
          <button className="text-button" type="button" onClick={remote.refresh}>
            重试读取设置
          </button>
        </div>
      )}
      {error && (
        <p className="notice-bar" role="alert">
          {error}
        </p>
      )}
      {picking && current && enabled && (
        <ChoiceSheet
          title="默认发送频率"
          value={frequency.value}
          options={[...frequencyOptions]}
          onChange={(aiStickerFrequency) =>
            void save(() =>
              api.call(CompanionEndpoints.updateDefaults, {
                body: { aiStickerFrequency },
                networkOnly: true,
              }),
            )
          }
          onClose={() => setPicking(false)}
        />
      )}
    </main>
  );
}

const preferenceNotices: Record<AiStickerFrequency | 'follow', string> = {
  off: '这段聊天里角色以后不发表情包',
  low: '这段聊天里角色以后少发表情包',
  normal: '这段聊天里角色发表情包的频率设为适中',
  high: '这段聊天里角色以后会多发表情包',
  follow: '这段聊天的角色表情包频率跟随全局设置',
};

export function StickerPreferenceNotice({
  conversationId,
  settingsPath,
}: {
  conversationId: string;
  settingsPath: string;
}) {
  const latestSequence = useRef(0);
  const timeout = useRef(0);
  const [message, setMessage] = useState('');
  useEffect(() => () => window.clearTimeout(timeout.current), []);
  useUpdates(({ type, data, updateSeq, occurredAt }) => {
    if (
      type !== 'settings.updated' ||
      updateSeq === undefined ||
      updateSeq <= latestSequence.current ||
      !occurredAt ||
      document.hidden
    )
      return;
    const change = (data as Extract<UserUpdate, { type: 'settings.updated' }>['data'] | undefined)
      ?.stickerPreferenceChange;
    const age = Date.now() - Date.parse(occurredAt);
    if (change?.conversationId !== conversationId || !Number.isFinite(age) || age > 30_000) return;
    latestSequence.current = updateSeq;
    setMessage(preferenceNotices[change.frequency ?? 'follow']);
    window.clearTimeout(timeout.current);
    timeout.current = window.setTimeout(() => setMessage(''), 6_000);
  });
  if (!message) return null;
  return (
    <p className="notice-bar" role="status">
      <span>已记住：{message}</span>
      <Link to={settingsPath}>去修改 ›</Link>
    </p>
  );
}

export function ConversationStickerFrequency({
  settings,
  onSave,
  refresh,
}: {
  settings: StickerSettings;
  onSave(frequency: AiStickerFrequency | null): Promise<StickerSettings>;
  refresh(): void;
}) {
  const [picking, setPicking] = useState(false);
  const { current, pending, error, save } = useStickerSave(settings, refresh);
  const frequency = current?.aiStickerFrequency ?? 'follow';
  const label = conversationOptions.find((option) => option.value === frequency)?.label;
  const enabled = current?.aiStickersEnabled !== false;

  return (
    <>
      {enabled ? (
        <MenuRow
          label="角色表情包频率"
          value={label}
          disabled={pending}
          onClick={() => setPicking(true)}
        />
      ) : (
        <MenuRow
          label="角色表情包频率"
          value="全局已关闭"
          subtitle="前往表情包设置"
          to={aiStickerSettingsPath}
        />
      )}
      {error && (
        <p className="notice-bar" role="alert">
          {error}
        </p>
      )}
      {picking && enabled && (
        <ChoiceSheet
          title="仅对当前聊天生效"
          value={frequency}
          options={[...conversationOptions]}
          onChange={(value) => void save(() => onSave(value === 'follow' ? null : value))}
          onClose={() => setPicking(false)}
        />
      )}
    </>
  );
}
