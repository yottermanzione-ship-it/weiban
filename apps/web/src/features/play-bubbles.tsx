import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { FocusEndpoints, type Message } from '@weiban/contracts';
import { useChat } from '../app/chat.js';
import { useCharacterNames } from '../data/character-names.js';
import { useRemote } from '../data/use-remote.js';
import { useUpdates } from '../data/updates.js';
import { EnvelopeSimple, Timer } from './old-icons.js';

function dateText(value: string) {
  return new Date(value.length === 10 ? `${value}T00:00:00` : value).toLocaleDateString('zh-CN', {
    month: 'long',
    day: 'numeric',
  });
}

function remainingText(ms: number) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/** 私聊里的每日一问卡片（C 4.2 QuestionAnswerCard），点击回到历史里这一题。 */
export function DailyQuestionBubble({
  content,
}: {
  content: Extract<Message['content'], { type: 'daily_question' }>;
}) {
  return (
    <Link
      className="action-card play-chat-card"
      to={`/play/daily/history?answer=${content.answerId}`}
    >
      <small className="hint">每日一问 · {dateText(content.date)}</small>
      <strong>{content.question}</strong>
      <p>{content.answer}</p>
    </Link>
  );
}

/** 私聊里的信件卡片（C 4.2 LetterCard）。 */
export function LetterBubble({
  content,
  characterId,
}: {
  content: Extract<Message['content'], { type: 'letter' }>;
  characterId: string;
}) {
  const { state } = useChat();
  const names = useCharacterNames([characterId]);
  const name =
    state.contacts.find((c) => c.characterId === characterId)?.remark || names[characterId] || 'TA';
  return (
    <Link className="action-card play-chat-card" to={`/play/letters/${content.letterId}`}>
      <span className="role-row">
        <EnvelopeSimple size={24} aria-hidden="true" />
        <strong>
          {content.direction === 'to_character'
            ? `你给 ${name} 寄了一封信`
            : `${name} 给你寄来了一封信`}
        </strong>
      </span>
      <small className="hint clamp-2">{content.body}</small>
    </Link>
  );
}

export function useActiveFocus() {
  const focus = useRemote(FocusEndpoints.getActive, { networkOnly: true });
  useUpdates((update) => {
    if (
      update.type === 'data.changed' &&
      (update.data as { section?: string } | undefined)?.section === 'focus'
    )
      focus.refresh();
  });
  return {
    session: focus.data?.session ?? null,
    refresh: focus.refresh,
    loading: focus.loading,
    error: focus.error,
  };
}

/** 收起后顶部的 FocusCapsule（专注页以外显示）。 */
export function FocusCapsule() {
  const location = useLocation();
  const { session } = useActiveFocus();
  const running = !!session && session.result === 'in_progress';
  const now = useNow(running);
  if (!running || location.pathname.startsWith('/play/focus')) return null;
  const left = new Date(session.endsAt).getTime() - now;
  if (left <= 0) return null;
  return (
    <Link to="/play/focus" className="play-capsule" aria-label="正在专注">
      <Timer size={16} aria-hidden="true" /> 专注中 {remainingText(left)}
    </Link>
  );
}
