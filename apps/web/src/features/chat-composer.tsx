import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type RefObject,
  type SetStateAction,
} from 'react';
import { Link } from 'react-router-dom';
import type { Message, Participant, UserSendableContent } from '@weiban/contracts';
import { runtimeLogs } from '../data/runtime-logs.js';
import { friendlyError } from '../data/use-remote.js';
import { getChatDraft, setChatDraft } from './chat-drafts.js';
import { CharacterAvatar } from './character-avatar.js';
import { editEmoji, useEmojiCursor } from './emoji-edit.js';
import { isImeEnter } from './ime.js';
import { HoldToTalk, StickerPanel, type RecordResult } from './media.js';
import { checkMicrophone, microphoneProblem, type MicrophoneProblem } from './microphone.js';
import { OldIcon } from './old-icons.js';
import { MenuGroup, MenuRow, Sheet } from './shell-kit.js';
import { Dialog, showToast } from './toast.js';

export interface ChatComposerHandle {
  setText(value: string): void;
  focus(): void;
  insertMention(participant: Participant): void;
  setQuote(messageId: string | null): void;
}

export interface ChatComposerProps {
  composerRef: RefObject<ChatComposerHandle | null>;
  conversationId: string;
  ownerKey: string;
  group: boolean;
  groupLocked: boolean;
  freeOnly?: boolean;
  freeBlocked?: boolean;
  freeBlockMessage?: string;
  retryModel?: () => void;
  freeSettingsPath?: string;
  selecting: boolean;
  privateMode: boolean;
  prefill?: string;
  panel: 'none' | 'sticker' | 'plus';
  setPanel: Dispatch<SetStateAction<'none' | 'sticker' | 'plus'>>;
  members: Participant[];
  messages: Message[];
  myNickname?: string | null;
  resolveSenderName(message: Message): string;
  displayName(characterId: string): string;
  formatContent(message: Message): string;
  onEdit(): void;
  onSend(text: string, quoteMessageId?: string, mentions?: string[]): Promise<void>;
  onSendSticker(sticker: Omit<Extract<UserSendableContent, { type: 'sticker' }>, 'type'>): void;
  onSendVoice(result: RecordResult): void;
  onModelGateBlock(): boolean;
  onError(message: string): void;
  onUserType(): void;
}

/**
 * 独立聊天输入组件（W-P1-9 + W-P1-7）：
 * 1. 把打字态 text / quoteId / mentions / 语音录制与主列表隔离，击键不再触发 ConversationView 与 VirtualList 重渲染；
 * 2. 按 ownerKey + conversationId 持久化草稿（text + quoteId），并严格保留 Q-044 textRevision / quoteRevision 防覆盖保护。
 */
export const ChatComposer = memo(function ChatComposer({
  composerRef,
  conversationId,
  ownerKey,
  group,
  groupLocked,
  freeOnly = false,
  freeBlocked = false,
  freeBlockMessage,
  retryModel,
  freeSettingsPath = '/models',
  selecting,
  privateMode,
  prefill,
  panel,
  setPanel,
  members,
  messages,
  myNickname,
  resolveSenderName,
  displayName,
  formatContent,
  onEdit,
  onSend,
  onSendSticker,
  onSendVoice,
  onModelGateBlock,
  onError,
  onUserType,
}: ChatComposerProps) {
  const initialDraft = useRef(getChatDraft(ownerKey, conversationId));
  const [text, setTextState] = useState(() => prefill ?? initialDraft.current?.text ?? '');
  const textRef = useRef(text);
  const textRevision = useRef(0);
  const [quoteId, setQuoteIdState] = useState<string | null>(
    () => initialDraft.current?.quoteId ?? null,
  );
  const quoteIdRef = useRef(quoteId);
  const quoteRevision = useRef(0);
  const [mentions, setMentions] = useState<Array<{ participantId: string; name: string }>>([]);
  const [picking, setPicking] = useState(false);
  const [sending, setSending] = useState(false);
  const [mode, setMode] = useState<'text' | 'voice'>('text');
  const [micProblem, setMicProblem] = useState<MicrophoneProblem | null>(null);
  const [micPending, setMicPending] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const placeEmojiCursor = useEmojiCursor(input, text);

  const persistDraft = useCallback(
    (nextText: string, nextQuoteId: string | null) => {
      setChatDraft(ownerKey, conversationId, { text: nextText, quoteId: nextQuoteId });
    },
    [ownerKey, conversationId],
  );

  const editText = useCallback(
    (value: SetStateAction<string>) => {
      const nextValue = typeof value === 'function' ? value(textRef.current) : value;
      if (nextValue !== textRef.current) onEdit();
      textRevision.current++;
      textRef.current = nextValue;
      setTextState(nextValue);
      persistDraft(nextValue, quoteIdRef.current);
    },
    [onEdit, persistDraft],
  );

  const editQuote = useCallback(
    (value: string | null) => {
      quoteRevision.current++;
      quoteIdRef.current = value;
      setQuoteIdState(value);
      persistDraft(textRef.current, value);
    },
    [persistDraft],
  );

  const insertMention = useCallback(
    (participant: Participant) => {
      if (!group || groupLocked || selecting) return;
      if (
        participant.kind !== 'character' ||
        !members.some((member) => member.participantId === participant.participantId)
      )
        return;
      const name = displayName(participant.refId);
      editText((value) => `${value.endsWith('@') ? value.slice(0, -1) : value}@${name} `);
      setMentions((list) =>
        list.some((m) => m.participantId === participant.participantId)
          ? list
          : [...list, { participantId: participant.participantId, name }],
      );
      setPicking(false);
      setMode('text');
      if (input.current) input.current.focus();
      else window.requestAnimationFrame(() => input.current?.focus());
    },
    [displayName, editText, group, groupLocked, members, selecting],
  );

  useImperativeHandle(
    composerRef,
    () => ({
      setText(value: string) {
        editText(value);
        input.current?.focus();
      },
      focus() {
        input.current?.focus();
      },
      insertMention,
      setQuote: editQuote,
    }),
    [editText, editQuote, insertMention],
  );

  useEffect(() => {
    if (prefill) input.current?.focus();
  }, [prefill]);

  useEffect(() => {
    if (privateMode || freeOnly) setMode('text');
  }, [privateMode, freeOnly]);

  async function enterVoiceMode() {
    if (micPending) return;
    setMicPending(true);
    try {
      await checkMicrophone();
      setMicProblem(null);
      setMode('voice');
      setPanel('none');
    } catch (error) {
      runtimeLogs.captureMicrophone(error, 'capture');
      setMicProblem(microphoneProblem(error));
    } finally {
      setMicPending(false);
    }
  }

  const quote =
    messages.find((item) => item.messageId === quoteId && item.status === 'normal') ?? null;

  function changeEmoji(value?: string) {
    if (sending) return;
    const current = textRef.current;
    const edited = editEmoji(
      current,
      input.current?.selectionStart ?? current.length,
      input.current?.selectionEnd ?? current.length,
      value,
    );
    if (edited.value.length > 4000) {
      showToast('消息已达到字数上限');
      return;
    }
    placeEmojiCursor(edited);
    editText(edited.value);
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    const currentText = textRef.current;
    if (!currentText.trim() || sending) return;
    if (freeBlocked) return;
    if (groupLocked) {
      showToast('群聊是 PRO+ 会员权益，开通后才能发消息', 3000, 'info');
      return;
    }
    if (onModelGateBlock()) return;
    setSending(true);
    onError('');
    const submittedTextRevision = textRevision.current;
    const submittedQuoteRevision = quoteRevision.current;
    try {
      const mentioned = group
        ? mentions.filter((m) => currentText.includes(`@${m.name}`)).map((m) => m.participantId)
        : [];
      await onSend(currentText, quote?.messageId, mentioned);
      // 本机保存也可能较慢；只清掉本次提交的草稿，保留等待期间的新输入（含同文，Q-044）。
      let nextText = textRef.current;
      let nextQuote = quoteIdRef.current;
      if (textRevision.current === submittedTextRevision) {
        nextText = '';
        textRef.current = '';
        setTextState('');
        setMentions([]);
      }
      if (quoteRevision.current === submittedQuoteRevision) {
        nextQuote = null;
        quoteIdRef.current = null;
        setQuoteIdState(null);
      }
      persistDraft(nextText, nextQuote);
    } catch (e) {
      onError(friendlyError(e));
    } finally {
      setSending(false);
      // 发送后保持键盘不收起，可以连续打字（4.4.8）。
      input.current?.focus();
    }
  }

  return (
    <>
      {micProblem && (
        <Dialog
          title={micProblem.title}
          actions={[
            { label: '知道了', onClick: () => setMicProblem(null) },
            {
              label: '重新尝试',
              tone: 'primary',
              busy: micPending,
              onClick: () => void enterVoiceMode(),
            },
          ]}
        >
          <p className="hint">{micProblem.message}</p>
        </Dialog>
      )}
      {picking && (
        <Sheet
          title="选择提醒的人"
          onClose={() => setPicking(false)}
          closeLabel="取消"
          snaps={['half', 'full']}
        >
          <MenuGroup>
            {members.map((member) => (
              <MenuRow
                key={member.participantId}
                chevron={false}
                onClick={() => insertMention(member)}
                label={
                  <>
                    <CharacterAvatar id={member.refId} size={40} />
                    {displayName(member.refId)}
                  </>
                }
              />
            ))}
          </MenuGroup>
        </Sheet>
      )}
      {!selecting &&
        (retryModel ? (
          <div className="wx-input-bar wx-group-locked free-chat-blocked" role="status">
            <span>模型状态未确认</span>
            <button
              className="text-button"
              type="button"
              aria-label="重新核对模型"
              onClick={retryModel}
            >
              重试
            </button>
          </div>
        ) : freeBlocked && !privateMode ? (
          <div className="wx-input-bar wx-group-locked free-chat-blocked" role="status">
            <span>{freeBlockMessage}</span>
            <Link to={freeSettingsPath}>模型设置</Link>
          </div>
        ) : groupLocked ? (
          <div className="wx-input-bar wx-group-locked" role="status">
            <span>群聊是 PRO+ 会员权益，开通后可以在群里发消息；历史消息仍可查看。</span>
            <Link to="/membership">去开通 ›</Link>
          </div>
        ) : (
          <form className="wx-input-bar" onSubmit={(event) => void submit(event)}>
            <button
              type="button"
              className={privateMode ? 'wx-input-icon is-muted' : 'wx-input-icon'}
              hidden={freeOnly}
              aria-label={mode === 'text' ? '切换到按住说话' : '切换到键盘'}
              aria-disabled={privateMode || undefined}
              disabled={micPending || freeOnly}
              aria-busy={micPending}
              onClick={() => {
                if (privateMode) {
                  showToast('私密模式只支持文字和图片，暂时不能发语音', 3000, 'info');
                  return;
                }
                if (mode === 'text') void enterVoiceMode();
                else {
                  setMode('text');
                  setPanel('none');
                }
              }}
            >
              {mode === 'text' ? (
                <OldIcon name="color/chat_voice_mode" size={30} />
              ) : (
                <OldIcon name="wechat/keyboard" size={28} />
              )}
            </button>
            {freeBlocked ? (
              <span role="status" className="free-chat-private">
                {freeBlockMessage}
              </span>
            ) : mode === 'voice' && !freeOnly ? (
              <HoldToTalk
                onRecorded={onSendVoice}
                onError={(error) => setMicProblem(microphoneProblem(error))}
              />
            ) : (
              <textarea
                ref={input}
                className="wx-input"
                aria-label="消息"
                disabled={freeBlocked}
                rows={1}
                value={text}
                maxLength={4000}
                placeholder={group ? '输入消息，@成员' : '输入消息'}
                onFocus={() => setPanel('none')}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !isImeEnter(event)) {
                    event.preventDefault();
                    void submit();
                  }
                }}
                onChange={(event) => {
                  const value = event.target.value;
                  const prevLen = textRef.current.length;
                  editText(value);
                  onUserType();
                  if (group && value.endsWith('@') && value.length > prevLen) {
                    if (members.length === 1) insertMention(members[0]!);
                    else if (members.length > 1) setPicking(true);
                  }
                }}
                autoComplete="off"
              />
            )}
            <button
              type="button"
              className="wx-input-icon"
              hidden={freeOnly}
              disabled={freeOnly}
              aria-label={panel === 'sticker' ? '切换到键盘' : '表情'}
              aria-pressed={panel === 'sticker'}
              onClick={() => {
                if (panel === 'sticker') {
                  setPanel('none');
                  input.current?.focus();
                } else {
                  setMode('text');
                  setPanel('sticker');
                }
              }}
            >
              <OldIcon name={panel === 'sticker' ? 'wechat/keyboard' : 'wechat/smile'} size={28} />
            </button>
            {!freeBlocked && mode === 'text' && text.trim() ? (
              <button className="wx-send" type="submit" disabled={sending}>
                发送
              </button>
            ) : (
              <button
                type="button"
                className="wx-input-icon"
                aria-label={panel === 'plus' ? '切换到键盘' : '更多功能'}
                data-guide={!group ? 'chat-plus' : undefined}
                aria-pressed={panel === 'plus'}
                onClick={() => {
                  if (panel === 'plus') {
                    setPanel('none');
                    if (mode === 'text') input.current?.focus();
                  } else setPanel('plus');
                }}
              >
                <OldIcon
                  name={panel === 'plus' ? 'wechat/keyboard' : 'wechat/add_circle'}
                  size={28}
                />
              </button>
            )}
          </form>
        ))}
      {quote && !selecting && (
        <div className="wx-quote-bar">
          <span>
            <b>{quote.senderKind === 'user' ? (myNickname ?? '我') : resolveSenderName(quote)}</b>
            <span>
              {Array.from(formatContent(quote)).length > 30
                ? `${Array.from(formatContent(quote)).slice(0, 30).join('')}...`
                : formatContent(quote)}
            </span>
          </span>
          <button type="button" aria-label="取消引用" onClick={() => editQuote(null)}>
            <OldIcon name="wechat/close" size={18} />
          </button>
        </div>
      )}
      {!freeOnly && panel === 'sticker' && !selecting && !groupLocked && (
        <StickerPanel
          onEmoji={changeEmoji}
          onErase={() => changeEmoji()}
          onSend={() => void submit()}
          canSend={!sending && !!text.trim()}
          characterIds={members.map((member) => member.refId)}
          onPick={onSendSticker}
        />
      )}
    </>
  );
});
