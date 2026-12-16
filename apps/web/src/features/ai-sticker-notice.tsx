import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { AiStickerFrequency, UserUpdate } from '@weiban/contracts';
import { useUpdates } from '../data/updates.js';

export const aiStickerSettingsPath = '/settings/ai-stickers';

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
