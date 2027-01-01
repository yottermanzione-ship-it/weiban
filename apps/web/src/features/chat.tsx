import { ChatHeading } from './chat-heading.js';
import { ChatComposer, type ChatComposerHandle } from './chat-composer.js';
/*
 * 私聊 / 群聊页（docs/refactor/06-old-ui-spec.md 4.4）：返回键 + 未读药丸、一句一个气泡（每条带头像和尖角）、
 * 时间条（间隔 > 5 分钟）、气泡长按深色菜单、输入栏（语音 / 输入框 / 表情 / ＋ 或发送）、按住说话、
 * 「+」面板 4×2 翻页、表情面板、多选工具栏。聊天里不出现积分数（6.1）。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
} from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { DailyQuestionBubble, LetterBubble } from './play-bubbles.js';
import {
  ChatActionEndpoints,
  ChatEndpoints,
  FAMILIARITY_STAGE_NAMES,
  Id,
  IdentityEndpoints,
  MembershipEndpoints,
  CharacterEndpoints,
  ModelAccessEndpoints,
  MediaExtraEndpoints,
  LibraryEndpoints,
  MEDIA_LIMITS,
  SHARE_IMAGE_MAX_ITEMS,
  type Conversation,
  type UserSendableContent,
  type Message,
  type Participant,
} from '@weiban/contracts';
import { useChat } from '../app/chat.js';
import { api } from '../data/client.js';
import { installedAndroidBuild } from '../data/android-update.js';
import { useRemote, friendlyError } from '../data/use-remote.js';
import { useCharacterProfile } from '../data/character-profile.js';
import { useUpdates } from '../data/updates.js';
import { useReplyDelivery, ReplyDeliveryNotice } from './reply-delivery.js';
import { StickerPreferenceNotice } from './ai-sticker-notice.js';
import { useCharacterNames } from '../data/character-names.js';
import { VirtualList } from './virtual-list.js';
import { HistoryLoadRow, useHistoryPager } from './chat-history.js';
import { HomeScreenGuide } from './home-screen-guide.js';
import { CharacterAvatar } from './character-avatar.js';
import { UserAvatar } from './user-avatar.js';
import { useMediaUrl } from './avatar-cache.js';
import { WhileAwayCard, useWhileAway } from './while-away.js';
import { AnnualLetterChatBanner } from './annual-letter.js';
import {
  CallRecordBubble,
  ImageBubble,
  ImageViewer,
  LinkCardBubble,
  Linkified,
  LocalImageBubble,
  StickerBubble,
  VoiceBubble,
  addFavorite,
  addToStickers,
  canAddToStickers,
  callRecordText,
  saveImage,
  useTranscriptUnavailableNotice,
  voicePlayer,
  type RecordResult,
} from './media.js';
import { PRIVATE_MODE_CALL_HINT, useCall, useCallEntry } from './call.js';
import { copyText } from './copy-text.js';
import { showToast } from './toast.js';
import { prepareImage, uploadMedia } from '../data/upload.js';
import { ApiFailure } from '@weiban/client-core';
import { SHARE_REJECT_TEXT, openShare } from './share-entry.js';
import { ScenarioSheet, presetNames, useCurrentPreset } from './scenario.js';
import { ChatAvatarLink, SelfNudgeAvatar } from './chat-avatar-link.js';
import { ForwardPicker, ForwardedRecordBubble } from './chat-forward.js';
import { OldIcon } from './old-icons.js';
import { petWithPath } from './miniapps.js';
import { getReadReceiptVisible } from '../data/display-prefs.js';
import { useFreeChat, freeChatLabel } from './free-chat.js';
import { useModelSetupGate } from './model-setup-gate.js';
import { useAutoGuide } from './onboarding-auto.js';
import { REPLY_UNAVAILABLE_TEXT } from './model-unavailable.js';
import {
  ActionSheet,
  BackArrow,
  CheckCircle,
  showComingSoon,
  useLongPress,
  useMenuScrim,
} from './shell-kit.js';

function BubblePress({
  children,
  onPress,
}: {
  children: ReactNode;
  onPress(target: Element, x: number): void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const handlers = useLongPress(({ x }) => {
    if (element.current) onPress(element.current, x);
  });
  return (
    <div ref={element} className="wx-msg-bubble" {...handlers}>
      {children}
    </div>
  );
}
import { dividerTime, needsDivider } from './time-format.js';
interface Upload {
  localId: string;
  kind: 'image' | 'voice';
  freeChatOnly: boolean;
  owner: string;
  blob: Blob;
  url?: string;
  width: number | null;
  height: number | null;
  durationMs?: number;
  progress: number;
  failed: boolean;
}
export function CharacterName({ id, fallback }: { id: string; fallback?: string | null }) {
  const profile = useCharacterProfile(id);
  return (
    <>
      {fallback ||
        profile.data?.name ||
        (profile.loading
          ? '正在读取角色…'
          : profile.errorCode === 'not_found'
            ? '角色已删除或不可见'
            : '角色资料暂不可用')}
    </>
  );
}
/** 群里的角色成员（不含已退出的）。 */
export function groupMembers(conversation: Conversation): Participant[] {
  return conversation.participants.filter((item) => item.kind === 'character');
}
export function Name({ conversation }: { conversation: Conversation }) {
  const { state } = useChat();
  const members = groupMembers(conversation);
  const names = useCharacterNames(
    conversation.type === 'group' && !conversation.title ? members.map((m) => m.refId) : [],
  );
  const role = members[0];
  if (conversation.title)
    return (
      <>
        {conversation.title}
        {conversation.type === 'group' ? `（${members.length + 1}）` : ''}
      </>
    );
  if (conversation.type === 'group')
    return (
      <>
        {members
          .map(
            (m) =>
              state.contacts.find((c) => c.characterId === m.refId)?.remark ||
              names[m.refId] ||
              '角色',
          )
          .join('、')}
        （{members.length + 1}）
      </>
    );
  return role ? (
    <CharacterName
      id={role.refId}
      fallback={state.contacts.find((item) => item.characterId === role.refId)?.remark}
    />
  ) : (
    <>会话</>
  );
}

function systemText(code: string, params: Record<string, string | number | boolean>): string {
  const p = (key: string) => String(params[key] ?? '');
  switch (code) {
    case 'focus_started':
      return `开始和 ${p('characterName') || 'TA'} 专注 ${p('minutes')} 分钟`;
    case 'letter_sent':
      return `已给 ${p('characterName') || 'TA'} 寄出一封信`;
    case 'wishlist_item_completed':
      return `完成了心愿「${p('title')}」${params.cardIssued ? ' · 已获得瞬间卡' : ''}`;
    case 'contact_accepted':
      return '已通过好友申请，现在可以开始聊天了';
    case 'scenario_mode_changed':
      if (params.reason === 'adult_mode_unavailable') return '私密预设已不可用，已回到日常聊天';
      if (params.reason === 'scenario_mode_unavailable')
        return '原情景预设已不可用，已回到日常聊天';
      return `已切换到 ${p('modeName') || presetNames[p('mode')] || '日常聊天'}`;
    case 'scenario_mode_unavailable':
      return '私密模型暂时不可用，请手动切换到其他模式';
    case 'scenario_mode_switched':
      if (params.reason === 'member_not_eligible') return '有新成员加入，群聊已回到日常聊天';
      return `已切换到 ${presetNames[p('mode')] ?? '日常聊天'}`;
    case 'group_created':
      return `你邀请 ${p('names')} 加入了群聊`;
    case 'group_invited_by_character':
      return `${p('name')} 邀请你和 ${p('names')} 加入了群聊`;
    case 'member_joined':
      return params.byName
        ? `${p('byName')} 邀请 ${p('names')} 加入了群聊`
        : `你邀请 ${p('names')} 加入了群聊`;
    case 'member_removed':
      return `你将 ${p('name')} 移出了群聊`;
    case 'member_left':
      return `${p('name')} 退出了群聊`;
    case 'group_renamed':
      if (params.reset) return params.byName ? `${p('byName')} 恢复了默认群名` : '你恢复了默认群名';
      return params.byName
        ? `${p('byName')} 修改群名为「${p('title')}」`
        : `你修改群名为「${p('title')}」`;
    case 'group_dissolved':
      return '群聊已解散';
    case 'card_obtained': {
      const serial = `No.${p('serialNo').padStart(3, '0')}`;
      switch (params.kind) {
        case 'anniversary':
          return `今天是你们认识的第 ${p('daysKnown')} 天 · 获得纪念卡 ${serial} ›`;
        case 'familiarity':
          return `获得好感度卡 ${serial} ›`;
        case 'holiday':
          return `${p('holidayName')}快乐 · 获得节日卡 ${serial} ›`;
        default:
          return `获得瞬间卡 ${serial}「${p('title')}」 ›`;
      }
    }
    case 'familiarity_level_up':
      // 3.25：六阶段说法（粉丝 → … → 伴侣），不再显示 L 几
      return `你和 ${p('characterName')} 的好感度升到了「${p('levelName') || FAMILIARITY_STAGE_NAMES[Number(params.level) - 1] || ''}」`;
    case 'pet_adopted':
      return `你和 ${p('characterName')} 一起领养了 ${p('petName')}`;
    case 'pet_renamed':
      return `${p('from')} 改名为 ${p('to')}`;
    default:
      return '会话提示';
  }
}
export function content(message: Message): string {
  if (message.status === 'recalled') return '这条消息已撤回';
  switch (message.content?.type) {
    case 'text':
      return message.content.text;
    case 'nudge':
      return '拍了拍';
    case 'system':
      return systemText(message.content.code, message.content.params);
    case 'contact_card':
      return `[名片] ${message.content.name}`;
    case 'action_card':
      return message.content.text;
    case 'image':
      return '[图片]';
    case 'voice':
      return `[语音] ${Math.max(1, Math.round(message.content.durationMs / 1000))}″`;
    case 'sticker':
      return '[表情]';
    case 'link':
      return `[链接] ${message.content.title}`;
    case 'call_record':
      return `[语音通话] ${callRecordText(message.content)}`;
    case 'letter':
      return '[信件]';
    case 'daily_question':
      return `[每日一问] ${message.content.question}`;
    case 'forwarded_record':
      return `[聊天记录] ${message.content.title}`;
    default:
      return '当前版本不支持此消息';
  }
}

/** 名片消息（C 4.2，旧版「白卡气泡」4.4.5）：点开是资料页，添加时带推荐人。 */
function ContactCardBubble({
  content: card,
}: {
  content: Extract<Message['content'], { type: 'contact_card' }>;
}) {
  return (
    <Link
      className="wx-card"
      to={`/characters/${card.characterId}?ref=${card.recommenderCharacterId}`}
    >
      <span className="wx-card-person">
        <CharacterAvatar id={card.characterId} size={40} />
        <strong>{card.name}</strong>
      </span>
      <small className="wx-card-source">个人名片</small>
    </Link>
  );
}

/** 宠物邀请打开原来的宠物页，其他卡片按 ADR-0026 记录一次选择。 */
function ActionCardBubble({
  message,
  onChosen,
}: {
  message: Message;
  onChosen(message: Message): void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const navigateTo = useNavigate();
  if (message.content?.type !== 'action_card') return null;
  if (message.content.cardKind === 'pet_visit') {
    const { ref, text } = message.content;
    if (ref?.kind !== 'pet' || !Id.safeParse(ref.id).success) {
      return (
        <div className="wx-card action-card">
          <p className="wx-card-text">{text}</p>
        </div>
      );
    }
    return (
      <Link className="wx-card action-card pet-visit-card" to={`/pets/${ref.id}`}>
        <p className="wx-card-text">{text}</p>
        <span className="wx-card-source pet-visit-footer">
          <OldIcon name="drawn/paw" size={17} />
          宠物
          <span className="pet-visit-open">去看看</span>
          <OldIcon name="wechat/chevron_right" size={14} />
        </span>
      </Link>
    );
  }
  const chosen = message.actionChoice?.actionId;
  return (
    <div className="wx-card action-card">
      <p className="wx-card-text">{message.content.text}</p>
      {chosen && message.content.cardKind === 'wishlist_proposal' ? (
        <div className="wx-wish-result" role="status">
          {chosen === 'add' ? '已加入' : '未加入'}
        </div>
      ) : (
        <div className="wx-card-actions">
          {message.content.actions.map((action) => (
            <button
              key={action.actionId}
              type="button"
              className={action.style === 'primary' ? 'primary' : ''}
              disabled={pending || !!chosen}
              aria-pressed={chosen === action.actionId}
              onClick={() => {
                setPending(true);
                setError('');
                void api
                  .call(ChatActionEndpoints.chooseMessageAction, {
                    params: {
                      conversationId: message.conversationId,
                      messageId: message.messageId,
                    },
                    body: { actionId: action.actionId },
                  })
                  .then((chosen) => {
                    onChosen(chosen);
                    // 角色提议一起领养（T-082）：「去看看」进入领养流程，角色已预选。
                    if (
                      message.content?.type === 'action_card' &&
                      message.content.cardKind === 'pet_proposal' &&
                      action.actionId === 'go'
                    )
                      navigateTo(`/pets/adopt?characterId=${message.content.ref?.id ?? ''}`);
                  })
                  .catch((e) => setError(friendlyError(e)))
                  .finally(() => setPending(false));
              }}
            >
              {chosen === action.actionId ? `已选择：${action.label}` : action.label}
            </button>
          ))}
        </div>
      )}
      {error && <small role="alert">{error}</small>}
    </div>
  );
}

export function ConversationPage({
  permissionPromptActive = false,
}: {
  permissionPromptActive?: boolean;
}) {
  const { conversationId = '' } = useParams();
  const chat = useChat();
  const { focus } = chat;
  const conversation = chat.state.conversations.find(
    (item) => item.conversationId === conversationId,
  );
  useEffect(() => {
    focus(conversationId);
    return () => focus(null);
  }, [conversationId, focus]);
  // 手动「不显示该聊天」只是从列表隐藏，照常能打开；群解散时服务器发 conversation.removed，本地会话直接消失。
  if (!conversation)
    return (
      <main className="wx-chat">
        <header className="wx-chat-head">
          <Link className="wx-back" to="/chat" aria-label="返回微伴">
            <BackArrow />
          </Link>
          <ChatHeading name="聊天" active={false} group={false} typing={false} />
          <span />
        </header>
        {!chat.online && (
          <p className="offline" role="status">
            网络暂不可用，正在显示本机保存的内容
          </p>
        )}
        <p role="status" className="empty">
          {!chat.state.initialized ? '正在打开聊天…' : '会话不存在、已解散或已被删除'}
        </p>
      </main>
    );
  return (
    <ConversationView
      key={conversationId}
      conversation={conversation}
      permissionPromptActive={permissionPromptActive}
    />
  );
}

type Row =
  | { kind: 'older'; key: string }
  | { kind: 'message'; key: string; message: Message; divider: string | null }
  | { kind: 'pending'; key: string; index: number }
  | { kind: 'upload'; key: string; upload: Upload };

interface BubbleMenuItem {
  label: string;
  icon: string;
  onClick(): void;
}

/**
 * 气泡长按菜单（规格 3.8）：浅色块，每行 3 格；
 * 默认在气泡上方 6，空间不够时在下方 4；三角跟着手指横向位置。
 */
function BubbleMenu({
  anchor,
  x,
  items,
  onClose,
}: {
  anchor: DOMRect;
  x: number;
  items: BubbleMenuItem[];
  onClose(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number; arrow: number; below: boolean }>({
    left: -9999,
    top: -9999,
    arrow: 0,
    below: false,
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const center = Math.max(anchor.left, Math.min(anchor.right, x));
    const left = Math.max(8, Math.min(center - w / 2, window.innerWidth - w - 8));
    const aboveTop = anchor.top - h - 6 - 7;
    const below = aboveTop < 64;
    const top = below
      ? Math.max(64, Math.min(anchor.bottom + 4 + 7, window.innerHeight - h - 8))
      : aboveTop;
    setPlace({ left, top, arrow: Math.max(12, Math.min(w - 12, center - left)), below });
  }, [anchor, x]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const rows: BubbleMenuItem[][] = [];
  for (let i = 0; i < items.length; i += 3) rows.push(items.slice(i, i + 3));
  const scrim = useMenuScrim(onClose);
  return (
    <div className="pop-scrim" {...scrim}>
      <div
        ref={ref}
        className={`bubble-menu ${place.below ? 'below' : ''}`}
        role="menu"
        style={{ left: place.left, top: place.top }}
        onClick={(event) => event.stopPropagation()}
      >
        {rows.map((row, index) => (
          <div className="bubble-menu-row" key={index}>
            {row.map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                onClick={() => {
                  onClose();
                  item.onClick();
                }}
              >
                {item.icon === 'smile-plus' ? (
                  <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden>
                    <circle
                      cx="10"
                      cy="10"
                      r="7"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.7"
                    />
                    <circle cx="7.5" cy="8.5" r=".9" />
                    <circle cx="12.5" cy="8.5" r=".9" />
                    <path
                      d="M7 12q3 3 6 0M19 15v7m-3.5-3.5h7"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      strokeLinecap="round"
                    />
                  </svg>
                ) : (
                  <OldIcon name={item.icon} size={22} />
                )}
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        ))}
        <i className="bubble-menu-arrow" style={{ left: place.arrow }} aria-hidden />
      </div>
    </div>
  );
}

/** 返回键 + 其他会话未读药丸（规格 3.2）。 */
function BackWithUnread({ excludeId }: { excludeId: string }) {
  const { state } = useChat();
  const navigate = useNavigate();
  const unread = state.conversations
    .filter((c) => c.conversationId !== excludeId && !c.state.muted && !c.state.hidden)
    .reduce((total, c) => total + c.unreadCount, 0);
  return (
    <button
      type="button"
      className="wx-back"
      aria-label={unread ? `返回微伴，${unread} 条未读` : '返回微伴'}
      onClick={() => {
        const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
        if (idx > 0) navigate(-1);
        else navigate('/chat', { replace: true });
      }}
    >
      <BackArrow />
      {unread > 0 && <span className="wx-back-pill">{unread > 99 ? '99+' : unread}</span>}
    </button>
  );
}

function ConversationView({
  conversation,
  permissionPromptActive,
}: {
  conversation: Conversation;
  permissionPromptActive: boolean;
}) {
  const chat = useChat();
  const id = conversation.conversationId;
  const group = conversation.type === 'group';
  const userProfile = useRemote(IdentityEndpoints.getProfile);
  // 3.41：当前会话自己的聊天背景（media.purpose = chat_background）；没设置就不发请求。
  const backgroundUrl = useMediaUrl(conversation.state.backgroundMediaId);
  // F1-3：设置里可关掉「已读 / 已送达」（本机偏好；设置页是另一路由，回来时重新挂载即生效）。
  const [readReceipt] = useState(getReadReceiptVisible);
  const members = useMemo(() => groupMembers(conversation), [conversation]);
  const role = members[0];
  const activeRole =
    !group &&
    role &&
    chat.state.contacts.some(
      (contact) => contact.characterId === role.refId && contact.status === 'active',
    )
      ? role
      : undefined;
  const everyone = useMemo(
    () => [...conversation.participants, ...(conversation.group?.formerParticipants ?? [])],
    [conversation.participants, conversation.group?.formerParticipants],
  );
  const me = conversation.participants.find((p) => p.kind === 'user');
  const memberIds = useMemo(
    () => (group ? everyone.filter((p) => p.kind === 'character').map((p) => p.refId) : []),
    [group, everyone],
  );
  const memberNames = useCharacterNames(memberIds);
  const roleProfile = useRemote(
    CharacterEndpoints.getProfile,
    { params: { characterId: role?.refId ?? '' } },
    !!role,
  );
  const displayName = useCallback(
    (characterId: string) =>
      chat.state.contacts.find((c) => c.characterId === characterId)?.remark ||
      memberNames[characterId] ||
      (characterId === role?.refId ? roleProfile.data?.name : null) ||
      '角色',
    [chat.state.contacts, memberNames, role?.refId, roleProfile.data?.name],
  );
  const status = useRemote(ModelAccessEndpoints.getModelStatus, {
    query: { characterId: group ? undefined : role?.refId },
    networkOnly: true,
  });
  const free = useFreeChat(role?.refId, !group && !!role?.refId);
  const freeOnly = free.data?.selected === true;
  const choiceError = !group && !!role?.refId && !free.data && !!free.error;
  const choicePending = !group && !!role?.refId && !free.data && free.loading;
  // 普通模型可按角色单独指定。只在当前角色也未配置时显示全局选择引导。
  const modelGate = useModelSetupGate(
    () => status.refresh(),
    group ||
      (!freeOnly && !choiceError && !choicePending && status.data?.reason === 'not_configured'),
  );
  // 单个角色可能独立选了免费模型。查询完成前不显示普通模型的配置或余额提示。
  const showModelNotices = !freeOnly && !choicePending && !choiceError;
  // 10-25（会员 v6）：群聊只对 PRO+ 开放。免费用户可以打开旧群、看历史消息，但不能在群里发新消息；
  // 服务端在发送入口按同一条规则返回 403 membership_required，这里只提前引导，不作为唯一防线。
  const membership = useRemote(MembershipEndpoints.get);
  const groupLocked = group && membership.data?.tier === 'free';
  // 11-03：第一次进入私聊页时自动弹「情景预设」引导（一生一次，规则见 guide-triggers.ts）。
  useAutoGuide('scenario', !group);
  const location = useLocation();
  const prefill = (location.state as { prefill?: string } | null)?.prefill;
  const ownerKey = api.ownerKey();
  const composerRef = useRef<ChatComposerHandle | null>(null);
  const chatHeaderRef = useRef<HTMLElement>(null);
  const [overrides, setOverrides] = useState<Record<string, Message>>({});
  const whileAway = useWhileAway(id, group ? undefined : role?.refId);
  const [awayOpen, setAwayOpen] = useState<boolean | null>(null);
  const cardOpen = awayOpen ?? whileAway.autoOpen;
  const { markShown } = whileAway;
  useEffect(() => {
    if (whileAway.data && cardOpen) markShown();
  }, [whileAway.data, cardOpen, markShown]);
  useUpdates((update) => {
    if (update.type !== 'message.updated') return;
    const message = (update.data as { message?: Message } | undefined)?.message;
    if (message?.conversationId === id)
      setOverrides((o) => ({ ...o, [message.messageId]: message }));
  });
  const [error, setError] = useState('');
  const [atBottom, setAtBottom] = useState(true);
  /** U5「↓ N 条新消息 / 回到最新」：离底部超过一屏半、回底 nonce、上翻那一刻的最后序号。 */
  const [farFromBottom, setFarFromBottom] = useState(false);
  const [jumpNonce, setJumpNonce] = useState(0);
  const [unreadFrom, setUnreadFrom] = useState<number | null>(null);
  const seenRows = useRef<Set<string> | null>(null);
  const freshRows = useRef(new Map<string, number>());
  const [visible, setVisible] = useState(document.visibilityState === 'visible');
  const callEntry = useCallEntry(group ? undefined : role?.refId);
  const { start: startCall } = useCall();
  const [panel, setPanel] = useState<'none' | 'sticker' | 'plus'>('none');
  const [uploads, setUploads] = useState<Upload[]>([]);
  const uploadUrlsRef = useRef(new Set<string>());
  const uploading = useRef(new Set<string>());
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    const urls = uploadUrlsRef.current;
    return () => {
      mountedRef.current = false;
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);
  const [viewer, setViewer] = useState<number | null>(null);
  const [textShown, setTextShown] = useState<Record<string, boolean>>({});
  const albumInput = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const [selecting, setSelecting] = useState(false);
  const activeMemberIds = useMemo(
    () => new Set(members.map((member) => member.participantId)),
    [members],
  );
  const canMention = useCallback(
    (participant: Participant | undefined): participant is Participant =>
      Boolean(
        group &&
        !groupLocked &&
        !selecting &&
        participant &&
        participant.kind === 'character' &&
        participant.participantId !== me?.participantId &&
        activeMemberIds.has(participant.participantId),
      ),
    [group, groupLocked, selecting, me?.participantId, activeMemberIds],
  );
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [forwarding, setForwarding] = useState(false);
  const [params, setParams] = useSearchParams();
  const targetSeq = Number(params.get('seq')) || 0;
  const [scrollTarget, setScrollTarget] = useState<{ key: string; nonce: number } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const [presetOpen, setPresetOpen] = useState(false);
  const [plusPage, setPlusPage] = useState(0);
  const [avatarMenu, setAvatarMenu] = useState<Participant | null>(null);
  const [menu, setMenu] = useState<{
    message: Message;
    anchor: DOMRect;
    x: number;
  } | null>(null);
  const roleId = role?.refId;
  const presetTarget = useMemo(
    () =>
      group
        ? ({ kind: 'group', conversationId: id } as const)
        : roleId
          ? ({ kind: 'character', characterId: roleId } as const)
          : null,
    [group, id, roleId],
  );
  const preset = useCurrentPreset(presetTarget);
  // 3.28（H2）：私密模式只开放文字和图片——不能语音通话、不能按住说话（语音输入）。
  const privateMode = !group && preset.mode === 'adult';
  const freeBlocked = freeOnly && (group || privateMode || free.data?.state !== 'ready');
  // 单角色的免费选择可独立于全局付费模型。未就绪的免费消息必须停留在原通道。
  const blockSend = () => {
    if (choiceError || choicePending) {
      if (choiceError) free.refresh();
      showToast(choiceError ? '正在重新核对模型' : '正在核对模型');
      return true;
    }
    return freeOnly ? freeBlocked : modelGate.block();
  };
  const platformPrivate = useRemote(
    ModelAccessEndpoints.privateModel,
    { networkOnly: true },
    privateMode,
  );
  useEffect(() => () => voicePlayer.stop(), []);
  const messages = useMemo(
    () =>
      chat.state.messages
        .filter((item) => item.conversationId === id)
        .map((item) => overrides[item.messageId] ?? item)
        .sort((a, b) => a.seq - b.seq),
    [chat.state.messages, id, overrides],
  );
  const pending = useMemo(
    () => chat.state.outbox.filter((item) => item.conversationId === id),
    [chat.state.outbox, id],
  );
  const [visibleReplyKeys, setVisibleReplyKeys] = useState<string[]>([]);
  const visibleSet = new Set(visibleReplyKeys);
  const delivery = useReplyDelivery(
    id,
    conversation.type === 'direct' && conversation.contentScope === 'normal' && !privateMode
      ? messages
          .filter(
            (m) =>
              visibleSet.has(m.messageId) &&
              m.senderKind === 'user' &&
              m.scope === 'normal' &&
              m.status === 'normal',
          )
          .map((m) => m.messageId)
      : [],
  );
  const images = useMemo(
    () => messages.filter((m) => m.status === 'normal' && m.content?.type === 'image'),
    [messages],
  );
  const next = useCallback(
    (messageId: string) => {
      const index = messages.findIndex((m) => m.messageId === messageId);
      return index >= 0 ? messages[index + 1] : undefined;
    },
    [messages],
  );
  const myVoiceIds = useMemo(
    () =>
      new Set(
        chat.state.messages
          .filter((m) => m.conversationId === id && m.senderKind === 'user')
          .flatMap((m) => (m.content?.type === 'voice' ? [m.content.mediaId] : [])),
      ),
    [chat.state.messages, id],
  );
  useTranscriptUnavailableNotice(myVoiceIds);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const { older: loadOlder } = chat;
  // 点击读取更早记录；阅读位置仍由列表锚点保持，不额外弹成功提示。
  const history = useHistoryPager(async () => {
    const oldest = messagesRef.current[0]?.seq;
    return oldest === undefined ? false : chat.older(id, oldest);
  });
  // 搜索结果 / 收藏定位（search.md 第 4 节）：向前补读直到目标消息出现，停在距顶部 1/3 处并闪一下。
  useEffect(() => {
    if (!targetSeq) return;
    let active = true;
    const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
    void (async () => {
      for (let attempt = 0; attempt < 60 && active; attempt++) {
        const list = messagesRef.current;
        const hit = list.find((m) => m.seq === targetSeq);
        if (hit) {
          setScrollTarget({ key: hit.messageId, nonce: Date.now() });
          setFlash(hit.messageId);
          window.setTimeout(() => setFlash(null), 1200);
          break;
        }
        const oldest = list[0]?.seq;
        if (oldest === undefined || oldest <= targetSeq) {
          if (attempt > 10) {
            showToast('这条消息已删除');
            break;
          }
          await wait(300);
          continue;
        }
        try {
          const more = await loadOlder(id, oldest);
          await wait(60);
          if (!more && !messagesRef.current.some((m) => m.seq === targetSeq)) {
            showToast('这条消息已删除');
            break;
          }
        } catch {
          await wait(500);
        }
      }
      if (active)
        setParams(
          (current) => {
            const next = new URLSearchParams(current);
            next.delete('seq');
            return next;
          },
          { replace: true },
        );
    })();
    return () => {
      active = false;
    };
  }, [targetSeq, id, loadOlder, setParams]);
  function patchUpload(localId: string, changes: Partial<Upload>) {
    setUploads((list) => list.map((u) => (u.localId === localId ? { ...u, ...changes } : u)));
  }
  function dropUpload(upload: Upload) {
    if (upload.url) {
      URL.revokeObjectURL(upload.url);
      uploadUrlsRef.current.delete(upload.url);
    }
    setUploads((list) => list.filter((u) => u.localId !== upload.localId));
  }
  // 重发与多选可能跨过设置更新。只按选择文件时的通道发送，不能悄悄改走其他模型。
  function uploadAllowed(upload: Upload) {
    if (!mountedRef.current || upload.owner !== api.ownerKey() || upload.owner !== ownerKey)
      return false;
    if (upload.freeChatOnly !== freeOnly) {
      showToast('聊天模型已切换，请切回原模型后重发');
      return false;
    }
    if (upload.kind === 'voice' && (privateMode || freeOnly)) {
      showToast('当前模式不支持语音消息');
      return false;
    }
    if (freeBlocked || groupLocked) {
      showToast('当前聊天暂时无法发送，请恢复后重发');
      return false;
    }
    return !blockSend();
  }
  const canUpload = useRef(uploadAllowed);
  useLayoutEffect(() => {
    canUpload.current = uploadAllowed;
  });
  async function runUpload(upload: Upload) {
    if (uploading.current.has(upload.localId)) return;
    uploading.current.add(upload.localId);
    const retain = () => {
      if (mountedRef.current) patchUpload(upload.localId, { failed: true });
    };
    // 失败图片可能已放了很久。重发时不复用之前请求的状态，查询失败也不放行。
    async function retryReady() {
      const current = await api
        .call(ModelAccessEndpoints.getFreeChat, {
          query: { characterId: roleId },
          networkOnly: true,
          signal: new AbortController().signal,
        })
        .catch(() => null);
      if (!mountedRef.current || api.ownerKey() !== upload.owner) return false;
      if (current?.selected && current.characterId === roleId && current.state === 'ready')
        return true;
      free.refresh();
      showToast('暂时无法用 V1 Free 发送，请稍后重发');
      return false;
    }
    try {
      if (!canUpload.current(upload)) return retain();
      patchUpload(upload.localId, { failed: false, progress: 0 });
      const checkRetry = upload.failed && upload.freeChatOnly;
      if (checkRetry && (!(await retryReady()) || !canUpload.current(upload))) return retain();
      const media = await uploadMedia(
        upload.kind === 'image' ? 'chat_image' : 'chat_voice',
        upload.blob,
        {
          durationMs: upload.durationMs,
          onProgress: (progress) => patchUpload(upload.localId, { progress }),
        },
      );
      if (!canUpload.current(upload)) return retain();
      if (checkRetry && (!(await retryReady()) || !canUpload.current(upload))) return retain();
      const body: UserSendableContent =
        upload.kind === 'image'
          ? {
              type: 'image',
              mediaId: media.mediaId,
              width: media.width ?? upload.width,
              height: media.height ?? upload.height,
            }
          : {
              type: 'voice',
              mediaId: media.mediaId,
              durationMs: Math.round(upload.durationMs ?? 1000),
              transcript: null,
            };
      await chat.sendContent(id, body, upload.freeChatOnly);
      dropUpload(upload);
    } catch (e) {
      if (
        e instanceof ApiFailure &&
        e.status >= 400 &&
        e.status < 500 &&
        ![401, 408, 429].includes(e.status)
      ) {
        showToast(friendlyError(e));
        dropUpload(upload);
      } else retain();
    } finally {
      uploading.current.delete(upload.localId);
    }
  }
  async function pickImages(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []).slice(0, 9);
    event.target.value = '';
    setPanel('none');
    if (blockSend()) return;
    const prepared: Upload[] = [];
    for (const file of files) {
      try {
        const image = await prepareImage(file);
        if (!mountedRef.current) return;
        const url = URL.createObjectURL(image.blob);
        uploadUrlsRef.current.add(url);
        prepared.push({
          localId: crypto.randomUUID(),
          kind: 'image',
          freeChatOnly: freeOnly,
          owner: ownerKey,
          blob: image.blob,
          url,
          width: image.width,
          height: image.height,
          progress: 0,
          failed: false,
        });
      } catch (e) {
        if (mountedRef.current)
          showToast(e instanceof ApiFailure ? e.message : '无法读取这张照片，请从相册重新选择');
      }
    }
    if (!mountedRef.current) return;
    setUploads((list) => [...list, ...prepared]);
    for (const upload of prepared) {
      if (!mountedRef.current) return;
      await runUpload(upload);
    }
  }
  function sendVoice(result: RecordResult) {
    if (blockSend()) return;
    if (result.blob.size > MEDIA_LIMITS.voiceMaxBytes) {
      showToast('语音太长，无法发送');
      return;
    }
    const upload: Upload = {
      localId: crypto.randomUUID(),
      kind: 'voice',
      freeChatOnly: false,
      owner: ownerKey,
      blob: result.blob,
      width: null,
      height: null,
      durationMs: result.durationMs,
      progress: 0,
      failed: false,
    };
    setUploads((list) => [...list, upload]);
    void runUpload(upload);
  }
  const senderOf = useCallback(
    (message: Message) =>
      everyone.find((participant) => participant.participantId === message.senderParticipantId),
    [everyone],
  );
  const resolveSenderName = useCallback(
    (message: Message) => displayName(senderOf(message)?.refId ?? role?.refId ?? ''),
    [displayName, senderOf, role?.refId],
  );
  const quoteLine = useCallback(
    (message: Message) => {
      const original = messages.find((item) => item.messageId === message.quote?.messageId);
      const who = original
        ? original.senderKind === 'user'
          ? (userProfile.data?.nickname ?? '我')
          : displayName(senderOf(original)?.refId ?? role?.refId ?? '')
        : '引用消息';
      const quote = message.quote;
      if (!quote?.preview) return <span className="wx-quote-inline">原消息已不可见</span>;
      return (
        <button
          type="button"
          className="wx-quote-inline"
          aria-label={`定位引用消息，${who}：${quote.preview}`}
          onClick={(e) => {
            e.stopPropagation();
            setParams(
              (prev) => {
                const next = new URLSearchParams(prev);
                next.set('seq', String(quote.seq));
                return next;
              },
              { replace: true },
            );
          }}
        >
          {who}：{quote.preview}
        </button>
      );
    },
    [messages, userProfile.data?.nickname, displayName, senderOf, role?.refId, setParams],
  );
  const bubble = useCallback(
    (message: Message) => {
      const c = message.content;
      const mine = message.senderKind === 'user';
      const mentioned =
        group &&
        message.content?.type === 'text' &&
        !!me &&
        (message.content.mentions ?? []).includes(me.participantId);
      const textBubble = (children: ReactNode, extra = '') => (
        <div className={`wx-bubble ${mine ? 'mine' : ''} ${mentioned ? 'mention' : ''} ${extra}`}>
          {message.quote && quoteLine(message)}
          <span className="wx-bubble-text">{children}</span>
        </div>
      );
      if (message.status !== 'normal' || !c) return textBubble(content(message));
      switch (c.type) {
        case 'contact_card':
          return <ContactCardBubble content={c} />;
        case 'forwarded_record':
          return <ForwardedRecordBubble content={c} message={message} />;
        case 'letter':
          return (
            <div className="wx-card-wrap">
              <LetterBubble content={c} characterId={role?.refId ?? ''} />
            </div>
          );
        case 'daily_question':
          return (
            <div className="wx-card-wrap">
              <DailyQuestionBubble content={c} />
            </div>
          );
        case 'action_card':
          return (
            <ActionCardBubble
              message={message}
              onChosen={(chosen) => setOverrides((o) => ({ ...o, [chosen.messageId]: chosen }))}
            />
          );
        case 'image':
          return (
            <ImageBubble
              content={c}
              onOpen={() => setViewer(images.findIndex((m) => m.messageId === message.messageId))}
            />
          );
        case 'voice':
          return (
            <VoiceBubble message={message} next={next} showText={!!textShown[message.messageId]} />
          );
        case 'sticker':
          return <StickerBubble content={c} />;
        case 'link':
          return <LinkCardBubble content={c} />;
        case 'call_record':
          return (
            <CallRecordBubble
              content={c}
              mine={mine}
              name={role ? displayName(role.refId) : undefined}
              onRedial={
                !group && role && callEntry
                  ? () =>
                      privateMode
                        ? showToast(PRIVATE_MODE_CALL_HINT, 3000, 'info')
                        : startCall(role.refId)
                  : undefined
              }
            />
          );
        case 'text':
          return textBubble(<Linkified text={c.text} />);
        default:
          return textBubble(content(message));
      }
    },
    [
      group,
      me,
      quoteLine,
      role,
      images,
      next,
      textShown,
      displayName,
      callEntry,
      privateMode,
      startCall,
    ],
  );
  const lastVisibleSeq = messages.at(-1)?.seq ?? 0;
  const latestIsReply = messages.at(-1)?.senderKind === 'character';
  const refreshFreeChat = free.refresh;
  useEffect(() => {
    if (!freeOnly || !latestIsReply) return;
    const timer = window.setTimeout(refreshFreeChat, 600);
    return () => window.clearTimeout(timer);
  }, [lastVisibleSeq, freeOnly, latestIsReply, refreshFreeChat]);
  // 上翻停止跟随时记下最后一条的序号；之后别人发来的条数显示在右下角「↓ N 条新消息」上。
  if (atBottom && unreadFrom !== null) setUnreadFrom(null);
  else if (!atBottom && unreadFrom === null && lastVisibleSeq > 0) setUnreadFrom(lastVisibleSeq);
  const newBelow =
    unreadFrom === null
      ? 0
      : messages.filter(
          (m) => m.seq > unreadFrom && m.senderKind !== 'user' && m.status === 'normal',
        ).length;
  useEffect(() => {
    const update = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  const typingNames = Object.entries(chat.typing)
    .filter(([key, expiry]) => key.startsWith(`${id}:`) && expiry > Date.now())
    .map(([key]) => {
      const participant = everyone.find((p) => p.participantId === key.slice(id.length + 1));
      return participant ? displayName(participant.refId) : '';
    });
  useEffect(() => {
    if (!visible || !atBottom || lastVisibleSeq < 1 || conversation.state.readSeq >= lastVisibleSeq)
      return;
    void api
      .call(ChatEndpoints.markRead, {
        params: { conversationId: id },
        body: { readSeq: lastVisibleSeq },
      })
      .catch(() => {});
  }, [id, lastVisibleSeq, conversation.state.readSeq, visible, atBottom]);
  async function action(message: Message, operation: 'recall' | 'hide') {
    setError('');
    try {
      await api.call(
        operation === 'recall' ? ChatEndpoints.recallMessage : ChatEndpoints.hideMessage,
        { params: { conversationId: id, messageId: message.messageId } },
      );
    } catch (e) {
      setError(friendlyError(e));
    }
  }
  const selectable = (message: Message) =>
    message.status === 'normal' && message.senderKind !== 'system' && !!message.content;
  const chosen = messages.filter((m) => selected.has(m.messageId));
  const shareBlocked =
    chosen.length > SHARE_IMAGE_MAX_ITEMS
      ? `最多选择 ${SHARE_IMAGE_MAX_ITEMS} 条`
      : chosen.some((m) => m.scope === 'adult' || m.labels?.includes('health'))
        ? SHARE_REJECT_TEXT
        : '';
  function toggle(message: Message) {
    if (!selectable(message)) return;
    setSelected((set) => {
      const next = new Set(set);
      if (next.has(message.messageId)) next.delete(message.messageId);
      else next.add(message.messageId);
      return next;
    });
  }
  function startSelect(message: Message) {
    setSelecting(true);
    setSelected(new Set([message.messageId]));
    setPanel('none');
  }
  function endSelect() {
    setSelecting(false);
    setSelected(new Set());
  }
  async function favoriteChosen() {
    if (chosen.length === 0) return;
    const items = chosen.slice(0, SHARE_IMAGE_MAX_ITEMS);
    try {
      await api.call(LibraryEndpoints.addFavorites, {
        body: {
          items: items.map((m) => ({
            kind: 'message' as const,
            conversationId: id,
            messageId: m.messageId,
          })),
        },
      });
      showToast(items.length > 1 ? `已收藏 ${items.length} 条` : '已收藏', 2000, 'success');
      endSelect();
    } catch (e) {
      showToast(friendlyError(e));
    }
  }
  function copy(value: string) {
    void copyText(value);
  }
  /** 气泡长按菜单项目（4.4.7）。 */
  function menuItems(message: Message): BubbleMenuItem[] {
    const c = message.content;
    if (!c) return [];
    const mine = message.senderKind === 'user';
    const canRecall = mine && Date.now() - new Date(message.createdAt).getTime() < 120_000;
    const fav = { label: '收藏', icon: 'wechat/star', onClick: () => void addFavorite(message) };
    const multi = { label: '多选', icon: 'wechat/check', onClick: () => startSelect(message) };
    const quoteItem = {
      label: '引用',
      icon: 'wechat/reply',
      onClick: () => composerRef.current?.setQuote(message.messageId),
    };
    const del = {
      label: '删除',
      icon: 'wechat/delete',
      onClick: () => void action(message, 'hide'),
    };
    const forward = {
      label: '转发',
      icon: 'wechat/share',
      onClick: () => startSelect(message),
    };
    const shareSlot = canRecall
      ? { label: '撤回', icon: 'wechat/undo', onClick: () => void action(message, 'recall') }
      : forward;
    const stickerItem = {
      label: '表情',
      icon: 'smile-plus',
      onClick: () => void addToStickers(message),
    };
    switch (c.type) {
      case 'text':
        return [
          { label: '复制', icon: 'wechat/copy', onClick: () => copy(c.text) },
          shareSlot,
          fav,
          quoteItem,
          multi,
          del,
        ];
      case 'image':
        return [
          { label: '保存', icon: 'drawn/save', onClick: () => void saveImage(c.mediaId) },
          shareSlot,
          fav,
          canAddToStickers(message) ? stickerItem : quoteItem,
          multi,
          del,
        ];
      case 'voice':
        return [
          {
            label: textShown[message.messageId] ? '收起文字' : '转文字',
            icon: 'drawn/voice_to_text',
            onClick: () =>
              setTextShown((v) => ({ ...v, [message.messageId]: !v[message.messageId] })),
          },
          canRecall
            ? shareSlot
            : {
                label: '复制',
                icon: 'wechat/copy',
                onClick: () => {
                  if (c.transcript) copy(c.transcript);
                  else
                    void api
                      .call(MediaExtraEndpoints.getTranscript, { params: { mediaId: c.mediaId } })
                      .then((result) => {
                        if (result.status === 'ready' && result.text) copy(result.text);
                        else showToast('暂时没有可复制的语音文字');
                      })
                      .catch((e) => showToast(friendlyError(e)));
                },
              },
          fav,
          quoteItem,
          multi,
          del,
        ];
      case 'sticker':
        return [
          { label: '保存', icon: 'drawn/save', onClick: () => void saveImage(c.mediaId) },
          shareSlot,
          fav,
          ...(message.senderKind === 'character' && c.source === 'library'
            ? [quoteItem, { ...stickerItem, label: '收藏到表情' }]
            : [canAddToStickers(message) ? stickerItem : quoteItem]),
          multi,
          del,
        ];
      case 'link':
        return [
          { label: '复制', icon: 'wechat/link', onClick: () => copy(c.url) },
          shareSlot,
          fav,
          quoteItem,
          multi,
          del,
        ];
      default:
        return [
          { label: '复制', icon: 'wechat/copy', onClick: () => copy(content(message)) },
          shareSlot,
          fav,
          quoteItem,
          multi,
          del,
        ];
    }
  }

  function openMenu(message: Message, target: Element, x: number) {
    if (selecting || !selectable(message)) return;
    if (message.content?.type === 'action_card' || message.content?.type === 'call_record') return;
    const bubbleEl = target.closest('.wx-msg-bubble') ?? target;
    setMenu({ message, anchor: bubbleEl.getBoundingClientRect(), x });
  }

  const rows = useMemo<Row[]>(() => {
    const list: Row[] = [];
    // 顶部一直保留这一行：还有更早记录时是按钮，取到最早一条后改成「没有更多消息」。
    if (messages.length > 0) list.push({ kind: 'older', key: '__older__' });
    let previousAt: string | undefined;
    for (const message of messages) {
      const divider = needsDivider(previousAt, message.createdAt)
        ? dividerTime(message.createdAt)
        : null;
      previousAt = message.createdAt;
      list.push({ kind: 'message', key: message.messageId, message, divider });
    }
    pending.forEach((item, index) =>
      list.push({ kind: 'pending', key: `pending:${item.body.clientMsgId}`, index }),
    );
    for (const upload of uploads)
      list.push({ kind: 'upload', key: `upload:${upload.localId}`, upload });
    return list;
  }, [messages, pending, uploads]);
  /*
   * U5 气泡出现：只给「打开聊天之后才新来的」行加 120ms 淡入轻上移（.msg-in）。
   * 首屏已有的、往上加载的更早记录、滚动重新挂载的行都不动；
   * 自己发出的消息在 pending / 上传行出现时已经动过一次，换成正式消息（带 clientMsgId）时不再重复。
   */
  if (seenRows.current === null) {
    if (messages.length > 0) seenRows.current = new Set(rows.map((row) => row.key));
  } else {
    const seen = seenRows.current;
    let lastSeen = -1;
    rows.forEach((row, index) => {
      if (seen.has(row.key)) lastSeen = index;
    });
    const now = Date.now();
    rows.forEach((row, index) => {
      if (seen.has(row.key)) return;
      seen.add(row.key);
      if (index < lastSeen) return;
      if (row.kind === 'message' && row.message.clientMsgId && row.message.senderKind === 'user')
        return;
      freshRows.current.set(row.key, now);
    });
  }
  const isFresh = (key: string) => {
    const at = freshRows.current.get(key);
    if (at === undefined) return false;
    if (Date.now() - at < 600) return true;
    freshRows.current.delete(key);
    return false;
  };
  // 自己发了消息（文字 / 图片 / 语音 / 表情）而当时正停在上面：回到底部看自己发的。
  const outgoing = pending.length + uploads.length;
  const [lastOutgoing, setLastOutgoing] = useState(outgoing);
  if (outgoing !== lastOutgoing) {
    setLastOutgoing(outgoing);
    if (outgoing > lastOutgoing && !atBottom) setJumpNonce((n) => n + 1);
  }
  const lastMine = [...messages]
    .reverse()
    .find((m) => m.senderKind === 'user' && m.status === 'normal');
  // 3.27（H1）：拍一拍。双击对方头像（或长按菜单）拍 TA，双击自己的头像拍自己；服务器盖上被拍者的后缀。
  function nudge(target: Participant | undefined) {
    if (!target || freeOnly || choiceError || choicePending) return;
    void chat
      .sendContent(id, { type: 'nudge', targetParticipantId: target.participantId })
      .catch((e) => setError(friendlyError(e)));
  }
  const rowActionsRef = useRef({
    nudge,
    openMenu,
    runUpload,
    dropUpload,
    toggle,
    retryOutbox: (clientMsgId: string) =>
      void chat.retry(id, clientMsgId).catch((e) => setError(friendlyError(e))),
    retryDelivery: delivery.retry,
    loadOlder: history.loadMore,
  });
  rowActionsRef.current = {
    nudge,
    openMenu,
    runUpload,
    dropUpload,
    toggle,
    retryOutbox: (clientMsgId: string) =>
      void chat.retry(id, clientMsgId).catch((e) => setError(friendlyError(e))),
    retryDelivery: delivery.retry,
    loadOlder: history.loadMore,
  };

  const renderRow = useCallback(
    (row: Row) => {
      if (row.kind === 'older')
        return (
          <HistoryLoadRow state={history.state} onLoad={() => rowActionsRef.current.loadOlder()} />
        );
      if (row.kind === 'pending') {
        const item = pending[row.index];
        if (!item) return null;
        const c = item.body.content;
        if (c.type === 'nudge') {
          const target = conversation.participants.find(
            (p) => p.participantId === c.targetParticipantId,
          );
          return (
            <div className="wx-system">
              你拍了拍
              {target?.kind === 'character'
                ? displayName(target.refId)
                : `自己${userProfile.data?.nudgeSuffix ?? ''}`}
              {item.state === 'failed' && (
                <button
                  className="text-button"
                  onClick={() => rowActionsRef.current.retryOutbox(item.body.clientMsgId)}
                >
                  发送失败，重试
                </button>
              )}
            </div>
          );
        }
        return (
          <div className="wx-msg-row mine">
            <SelfNudgeAvatar onNudge={() => rowActionsRef.current.nudge(me)}>
              <UserAvatar profile={userProfile.data} size={40} radius={4} />
            </SelfNudgeAvatar>
            <div className="wx-msg-main">
              <div className="wx-msg-line">
                {item.state === 'failed' ? (
                  <button
                    type="button"
                    className="wx-send-failed"
                    aria-label="发送失败，点击重发"
                    onClick={() => rowActionsRef.current.retryOutbox(item.body.clientMsgId)}
                  >
                    !
                  </button>
                ) : item.state === 'pending' && item.failures > 0 ? (
                  <span className="wx-sending" role="status" aria-label="网络异常，等待重试" />
                ) : null}
                <div className="wx-msg-bubble">
                  {c.type === 'image' ? (
                    <ImageBubble content={c} />
                  ) : c.type === 'sticker' ? (
                    <StickerBubble content={c} />
                  ) : (
                    <div className="wx-bubble mine">
                      <span className="wx-bubble-text">
                        {c.type === 'text'
                          ? c.text
                          : c.type === 'voice'
                            ? `[语音] ${Math.max(1, Math.round(c.durationMs / 1000))}''`
                            : c.type === 'link'
                              ? c.title
                              : '拍了拍'}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      }
      if (row.kind === 'upload') {
        const upload = row.upload;
        return (
          <div className="wx-msg-row mine">
            <SelfNudgeAvatar onNudge={() => rowActionsRef.current.nudge(me)}>
              <UserAvatar profile={userProfile.data} size={40} radius={4} />
            </SelfNudgeAvatar>
            <div className="wx-msg-main">
              <div className="wx-msg-line">
                {upload.failed ? (
                  <UploadFailed
                    onRetry={() => void rowActionsRef.current.runUpload(upload)}
                    onDrop={() => rowActionsRef.current.dropUpload(upload)}
                  />
                ) : null}
                <div className="wx-msg-bubble">
                  {upload.kind === 'image' && upload.url ? (
                    <LocalImageBubble
                      url={upload.url}
                      width={upload.width}
                      height={upload.height}
                      progress={upload.progress}
                      failed={upload.failed}
                    />
                  ) : (
                    <div className="wx-bubble mine">
                      <span className="wx-bubble-text">
                        [语音] {Math.max(1, Math.round((upload.durationMs ?? 0) / 1000))}
                        &apos;&apos;
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      }
      const message = row.message;
      const divider = row.divider && <div className="wx-time">{row.divider}</div>;
      if (message.status === 'normal' && message.content?.type === 'nudge') {
        const targetId = message.content.targetParticipantId;
        const target = conversation.participants.find((p) => p.participantId === targetId);
        const sender = senderOf(message);
        const senderName = message.senderKind === 'user' ? '你' : displayName(sender?.refId ?? '');
        const targetName =
          target?.kind === 'user'
            ? message.senderKind === 'user'
              ? '自己'
              : '你'
            : target
              ? displayName(target.refId)
              : '对方';
        return (
          <>
            {divider}
            <div className="wx-system">
              {senderName}拍了拍{targetName}
              {message.content.suffix ?? ''}
            </div>
          </>
        );
      }
      const system = message.senderKind === 'system' || message.status === 'recalled';
      if (system) {
        const c = message.content;
        const characterId =
          c?.type === 'system' && c.code === 'card_obtained'
            ? String(c.params.characterId ?? role?.refId ?? '')
            : '';
        return (
          <>
            {divider}
            <div className="wx-system">
              {characterId && c?.type === 'system' ? (
                <Link
                  className="text-link"
                  to={`/characters/${characterId}/cards?card=${String(c.params.cardId ?? '')}`}
                >
                  {content(message)}
                </Link>
              ) : message.status === 'recalled' ? (
                message.senderKind === 'user' ? (
                  '你撤回了一条消息'
                ) : (
                  `${displayName(senderOf(message)?.refId ?? role?.refId ?? '')} 撤回了一条消息`
                )
              ) : (
                content(message)
              )}
            </div>
          </>
        );
      }
      const mine = message.senderKind === 'user';
      const sender = senderOf(message);
      const senderId = sender?.refId ?? role?.refId ?? '';
      const isSelected = selected.has(message.messageId);
      const issue =
        !selecting &&
        mine &&
        !privateMode &&
        message.scope === 'normal' &&
        message.status === 'normal'
          ? delivery.items?.get(message.messageId)
          : undefined;
      return (
        <>
          {divider}
          <div
            className={`wx-msg-row ${mine ? 'mine' : ''} ${selecting ? 'selecting' : ''}`}
            role={selecting ? 'checkbox' : undefined}
            aria-checked={selecting ? isSelected : undefined}
            aria-label={
              selecting
                ? `选择消息：${Array.from(content(message)).slice(0, 80).join('')}`
                : undefined
            }
            aria-disabled={selecting && !selectable(message) ? true : undefined}
            tabIndex={selecting && selectable(message) ? 0 : undefined}
            onKeyDown={(event) => {
              if (!selecting || event.target !== event.currentTarget) return;
              if (event.key !== ' ' && event.key !== 'Enter') return;
              event.preventDefault();
              rowActionsRef.current.toggle(message);
            }}
            onClickCapture={(event) => {
              if (!selecting) return;
              event.preventDefault();
              event.stopPropagation();
              rowActionsRef.current.toggle(message);
            }}
          >
            {selecting && (
              <span className="wx-select">
                <CheckCircle checked={isSelected} disabled={!selectable(message)} />
              </span>
            )}
            {mine ? (
              <SelfNudgeAvatar onNudge={() => rowActionsRef.current.nudge(me)}>
                <UserAvatar profile={userProfile.data} size={40} radius={4} />
              </SelfNudgeAvatar>
            ) : (
              <span className="wx-avatar-slot">
                <ChatAvatarLink
                  to={`/characters/${senderId}${group && conversation.title ? `?group=${encodeURIComponent(conversation.title)}` : ''}`}
                  ariaLabel={
                    canMention(sender)
                      ? `查看${displayName(senderId)}资料（双击拍一拍，长按 @TA）`
                      : `查看${displayName(senderId)}资料（双击拍一拍）`
                  }
                  onNudge={() => rowActionsRef.current.nudge(sender)}
                  onLongPress={
                    canMention(sender)
                      ? () => composerRef.current?.insertMention(sender)
                      : undefined
                  }
                  onMenu={sender ? () => setAvatarMenu(sender) : undefined}
                >
                  <CharacterAvatar id={senderId} size={40} radius={4} />
                </ChatAvatarLink>
                {!selecting && sender && (
                  <button
                    type="button"
                    className="wx-avatar-menu-trigger"
                    aria-haspopup="menu"
                    aria-label={`${displayName(senderId)}的头像菜单`}
                    onClick={() => setAvatarMenu(sender)}
                  >
                    更多操作
                  </button>
                )}
              </span>
            )}
            <div className="wx-msg-main">
              {group &&
                !mine &&
                (canMention(sender) ? (
                  <button
                    type="button"
                    className="wx-sender"
                    onClick={() => composerRef.current?.insertMention(sender)}
                  >
                    {displayName(senderId)}
                  </button>
                ) : (
                  <span className="wx-sender">{displayName(senderId)}</span>
                ))}
              <div className="wx-msg-line">
                <BubblePress
                  onPress={(target, x) => rowActionsRef.current.openMenu(message, target, x)}
                >
                  {bubble(message)}
                </BubblePress>
              </div>
              {message.quote && (message.content?.type ?? 'text') !== 'text' && (
                <div className="wx-quote">{quoteLine(message)}</div>
              )}
              {readReceipt && !group && mine && message.messageId === lastMine?.messageId && (
                <small className="wx-read">
                  {conversation.peerReadSeq !== null && conversation.peerReadSeq >= message.seq
                    ? '已读'
                    : '已送达'}
                </small>
              )}
              {issue && (
                <ReplyDeliveryNotice
                  issue={issue}
                  busy={delivery.busy === message.messageId}
                  onRetry={() => void rowActionsRef.current.retryDelivery(issue, setError)}
                />
              )}
            </div>
          </div>
        </>
      );
    },
    [
      history.state,
      pending,
      conversation.participants,
      conversation.title,
      conversation.peerReadSeq,
      displayName,
      canMention,
      userProfile.data,
      me,
      senderOf,
      role?.refId,
      selected,
      selecting,
      privateMode,
      delivery.items,
      delivery.busy,
      group,
      readReceipt,
      lastMine?.messageId,
      quoteLine,
      bubble,
    ],
  );

  const rowKey = useCallback((row: Row) => row.key, []);
  const isMessageRow = useCallback((row: Row) => row.kind === 'message', []);
  const rowClassName = useCallback(
    (row: Row) =>
      row.kind === 'message' && row.message.messageId === flash
        ? 'flash-row'
        : isFresh(row.key)
          ? 'msg-in'
          : undefined,
    [flash],
  );

  const typing = !group && typingNames.length > 0 && status.data?.available;
  const plusCells: PlusCell[] = group
    ? [
        { label: '照片', icon: 'wechat/album', onClick: () => albumInput.current?.click() },
        { label: '拍摄', icon: 'wechat/camera', onClick: () => cameraInput.current?.click() },
        { label: '语音通话', icon: 'wechat/voice_call', onClick: showComingSoon },
        { label: '位置', icon: 'wechat/location', onClick: showComingSoon },
        { label: '红包', icon: 'wechat/red_packet', onClick: showComingSoon },
        { label: '转账', icon: 'wechat/transfer', onClick: showComingSoon },
        { label: '名片', icon: 'wechat/person', onClick: () => showComingSoon() },
        { label: '收藏', icon: 'wechat/star', onClick: showComingSoon },
      ]
    : [
        { label: '相册', icon: 'wechat/album', onClick: () => albumInput.current?.click() },
        { label: '拍摄', icon: 'wechat/camera', onClick: () => cameraInput.current?.click() },
        ...(callEntry
          ? [
              {
                label: '语音通话',
                icon: 'wechat/voice_call',
                muted: privateMode,
                onClick: () => {
                  if (privateMode) showToast(PRIVATE_MODE_CALL_HINT, 3000, 'info');
                  else if (role) {
                    setPanel('none');
                    startCall(role.refId);
                  }
                },
              },
            ]
          : []),
        {
          label: '情景预设',
          guideId: 'scenario-entry',
          icon: 'drawn/scenario_sparkle',
          dot: !!preset.mode && preset.mode !== 'auto',
          onClick: () => setPresetOpen(true),
        },
        ...(role
          ? [
              {
                label: '写信',
                icon: 'drawn/letter',
                onClick: () => navigate(`/play/letters/new?characterId=${role.refId}`),
              },
            ]
          : []),
        ...(activeRole
          ? [
              {
                label: '宠物',
                icon: 'drawn/paw',
                onClick: () => navigate(petWithPath(activeRole.refId)),
              },
            ]
          : []),
        ...(role
          ? [
              {
                label: '陪我专注',
                icon: 'drawn/hourglass',
                onClick: () => navigate(`/play/focus?characterId=${role.refId}`),
              },
              {
                label: '心愿',
                icon: 'wechat/star',
                onClick: () => navigate(`/play/wishlists/${role.refId}`),
              },
              {
                label: '提醒',
                icon: 'wechat/bell',
                onClick: () => navigate(`/play/reminders/new?characterId=${role.refId}`),
              },
            ]
          : []),
        { label: '位置', icon: 'wechat/location', onClick: showComingSoon },
        { label: '红包', icon: 'wechat/red_packet', onClick: showComingSoon },
        { label: '转账', icon: 'wechat/transfer', onClick: showComingSoon },
        { label: '名片', icon: 'wechat/person', onClick: showComingSoon },
        { label: '音乐', icon: 'wechat/discover_listen', onClick: showComingSoon },
      ];

  // 打开表情/加号面板后列表变矮，走 jumpToBottom 保持 stick=true 贴底，不再调 setScrollTarget 滚到 1/3。
  useEffect(() => {
    if (panel === 'none') return;
    setJumpNonce((n) => n + 1);
  }, [panel]);

  type StickerPick = Omit<Extract<UserSendableContent, { type: 'sticker' }>, 'type'>;
  const composerActionsRef = useRef({
    edit: () => chat.edit(id),
    send: (value: string, quoteMessageId?: string, mentioned?: string[]) =>
      chat.send(id, value, quoteMessageId, mentioned, freeOnly),
    sendSticker: (sticker: StickerPick) =>
      void chat
        .sendContent(id, { type: 'sticker', ...sticker })
        .catch((e) => setError(friendlyError(e))),
    sendVoice,
    modelGateBlock: blockSend,
    userType: () => {
      if (cardOpen && whileAway.data) setAwayOpen(false);
    },
  });
  composerActionsRef.current = {
    edit: () => chat.edit(id),
    send: (value: string, quoteMessageId?: string, mentioned?: string[]) =>
      chat.send(id, value, quoteMessageId, mentioned, freeOnly),
    sendSticker: (sticker: StickerPick) =>
      void chat
        .sendContent(id, { type: 'sticker', ...sticker })
        .catch((e) => setError(friendlyError(e))),
    sendVoice,
    modelGateBlock: blockSend,
    userType: () => {
      if (cardOpen && whileAway.data) setAwayOpen(false);
    },
  };
  const onComposerEdit = useCallback(() => composerActionsRef.current.edit(), []);
  const onComposerSend = useCallback(
    (value: string, quoteMessageId?: string, mentioned?: string[]) =>
      composerActionsRef.current.send(value, quoteMessageId, mentioned),
    [],
  );
  const onComposerSendSticker = useCallback(
    (sticker: StickerPick) => composerActionsRef.current.sendSticker(sticker),
    [],
  );
  const onComposerSendVoice = useCallback(
    (result: RecordResult) => composerActionsRef.current.sendVoice(result),
    [],
  );
  const onComposerModelGateBlock = useCallback(
    () => composerActionsRef.current.modelGateBlock(),
    [],
  );
  const onComposerUserType = useCallback(() => composerActionsRef.current.userType(), []);

  return (
    <main className={`wx-chat ${panel !== 'none' ? 'with-panel' : ''}`}>
      <header className="wx-chat-head" ref={chatHeaderRef} tabIndex={-1}>
        {selecting ? (
          <button type="button" className="wx-head-text" onClick={endSelect}>
            取消
          </button>
        ) : (
          <BackWithUnread excludeId={id} />
        )}
        <ChatHeading
          name={selecting ? `已选择 ${chosen.length} 条` : <Name conversation={conversation} />}
          characterId={selecting ? undefined : role?.refId}
          mode={selecting ? undefined : preset.mode}
          modeLabel={selecting ? undefined : preset.presetName}
          active={!selecting && !!activeRole}
          group={group}
          typing={!selecting && !!typing}
        />
        {selecting ? (
          <span />
        ) : (
          <Link
            to={group ? `/chat/${id}/group` : `/chat/${id}/settings`}
            aria-label="聊天信息"
            className="nav-bar-icon wx-more"
          >
            <OldIcon name="wechat/more" size={24} />
          </Link>
        )}
      </header>
      <StickerPreferenceNotice
        conversationId={id}
        settingsPath={group ? `/chat/${id}/group` : `/chat/${id}/settings`}
      />
      <HomeScreenGuide
        fallbackFocus={chatHeaderRef}
        received={
          !permissionPromptActive &&
          messages.some(
            (message) =>
              message.senderKind === 'character' &&
              message.status === 'normal' &&
              message.content !== null,
          )
        }
      />
      {showModelNotices && modelGate.element}
      {showModelNotices && !modelGate.element && modelGate.needsSetup && (
        <p className="notice-bar">
          还没选文本聊天模型，选好后才能发消息
          <Link to="/models">去配置 ›</Link>
        </p>
      )}
      {!chat.online && (
        <p className="notice-bar offline" role="status">
          网络暂不可用，消息保存在本机，联网后继续发送
        </p>
      )}
      {!freeOnly &&
        privateMode &&
        platformPrivate.data &&
        !platformPrivate.data.model?.available && (
          <p className="notice-bar" role="status">
            私密模型暂时不可用，当前消息仍保留在私密范围。请在「+ › 情景预设」里手动切换到其他模式。
          </p>
        )}
      {showModelNotices && status.data && !status.data.available && !modelGate.needsSetup && (
        <p className="notice-bar">
          {status.data.reason === 'insufficient_balance'
            ? free.data?.state === 'ready'
              ? '积分已用完'
              : '积分已用完，角色暂时无法回复（充值后积分大于 0 即恢复）'
            : status.data.reason === 'not_configured'
              ? '还没给 TA 选可用的模型，角色暂时无法回复'
              : status.data.reason === 'model_removed'
                ? 'TA 用的模型已下架，换一个才能继续聊'
                : // 3.25：具体原因只给后台看，用户端统一中性文案
                  REPLY_UNAVAILABLE_TEXT}
          {free.data?.state === 'ready' && status.data.reason === 'insufficient_balance' && (
            <Link to={role?.refId ? `/characters/${role.refId}/model/chat` : '/models'}>
              V1 Free ›
            </Link>
          )}
          <Link to={status.data.reason === 'insufficient_balance' ? '/wallet/recharge' : '/models'}>
            {status.data.reason === 'insufficient_balance'
              ? '去充值 ›'
              : status.data.reason === 'not_configured'
                ? '去配置 ›'
                : '去看看 ›'}
          </Link>
        </p>
      )}
      {(error || chat.error) && (
        <p role="alert" className="notice-bar">
          {error || chat.error}
        </p>
      )}
      {whileAway.data && role && !group && (
        <WhileAwayCard
          data={whileAway.data}
          open={cardOpen}
          characterId={role.refId}
          onOpenChange={setAwayOpen}
          onAsk={(value) => {
            composerRef.current?.setText(value);
          }}
        />
      )}
      {role && !group && activeRole && <AnnualLetterChatBanner characterId={role.refId} />}
      <div className="wx-chat-body" onClick={() => panel !== 'none' && setPanel('none')}>
        {backgroundUrl && (
          <div className="wx-chat-bg" aria-hidden>
            <img src={backgroundUrl} alt="" />
          </div>
        )}
        <VirtualList
          items={rows}
          itemKey={rowKey}
          label="聊天消息"
          onVisibleKeys={
            conversation.type === 'direct' && !privateMode ? setVisibleReplyKeys : undefined
          }
          estimate={64}
          bottom
          onBottom={setAtBottom}
          onFar={setFarFromBottom}
          jumpToBottom={jumpNonce}
          anchorItem={isMessageRow}
          scrollTo={scrollTarget}
          rowClassName={rowClassName}
          render={renderRow}
        />
        {!atBottom && (newBelow > 0 || farFromBottom) && (
          <button
            type="button"
            className="wx-jump-latest"
            onClick={(event) => {
              event.stopPropagation();
              setJumpNonce((n) => n + 1);
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden>
              <path d="M8 3v9M4 8.5 8 12.5l4-4" />
            </svg>
            {newBelow > 0 ? `${newBelow > 99 ? '99+' : newBelow} 条新消息` : '回到最新'}
          </button>
        )}
      </div>
      {viewer !== null && (
        <ImageViewer
          images={images}
          index={viewer}
          onClose={() => setViewer(null)}
          onDelete={(m) => void action(m, 'hide')}
        />
      )}
      {selecting && (
        <div className="wx-select-bar">
          {shareBlocked && <small className="wx-select-hint">{shareBlocked}</small>}
          <button
            type="button"
            disabled={chosen.length === 0}
            onClick={() => {
              if (chosen.length > 50) {
                showToast('一次最多转发 50 条消息');
                return;
              }
              if (chosen.some((m) => m.content?.type === 'forwarded_record')) {
                showToast('聊天记录暂不支持再次转发，请选择原消息');
                return;
              }
              setForwarding(true);
            }}
          >
            <OldIcon name="wechat/share" size={24} />
            转发
          </button>
          <button
            type="button"
            disabled={chosen.length === 0}
            onClick={() => void favoriteChosen()}
          >
            <OldIcon name="wechat/star" size={24} />
            收藏
          </button>
          <button
            type="button"
            disabled={chosen.length === 0 || !!shareBlocked}
            onClick={() =>
              openShare(navigate, {
                kind: 'messages',
                conversationId: id,
                messageIds: chosen.map((m) => m.messageId),
              })
            }
          >
            <OldIcon name="wechat/share" size={24} />
            分享图
          </button>
          <button
            type="button"
            disabled={chosen.length === 0}
            onClick={() => {
              const list = chosen;
              endSelect();
              void Promise.all(list.map((m) => action(m, 'hide')));
            }}
          >
            <OldIcon name="wechat/delete" size={24} />
            删除
          </button>
        </div>
      )}
      <ChatComposer
        composerRef={composerRef}
        conversationId={id}
        ownerKey={ownerKey}
        group={group}
        freeOnly={freeOnly}
        freeBlocked={freeBlocked || choiceError}
        retryModel={choiceError ? free.refresh : undefined}
        freeBlockMessage={
          freeBlocked && free.data
            ? group
              ? '免费聊天不支持群聊'
              : privateMode
                ? '请切回普通聊天'
                : freeChatLabel(free.data)
            : undefined
        }
        freeSettingsPath={role?.refId ? `/characters/${role.refId}/model/chat` : '/models'}
        groupLocked={groupLocked}
        selecting={selecting}
        privateMode={privateMode}
        prefill={prefill}
        panel={panel}
        setPanel={setPanel}
        members={members}
        messages={messages}
        myNickname={userProfile.data?.nickname}
        resolveSenderName={resolveSenderName}
        displayName={displayName}
        formatContent={content}
        onEdit={onComposerEdit}
        onSend={onComposerSend}
        onSendSticker={onComposerSendSticker}
        onSendVoice={onComposerSendVoice}
        onModelGateBlock={onComposerModelGateBlock}
        onError={setError}
        onUserType={onComposerUserType}
      />
      {panel === 'plus' &&
        !selecting &&
        !groupLocked &&
        !choicePending &&
        !choiceError &&
        (!freeBlocked || privateMode) && (
          <>
            <PlusPanel
              page={freeOnly ? 0 : plusPage}
              onPage={setPlusPage}
              cells={
                freeOnly
                  ? plusCells.filter((c) =>
                      privateMode ? c.label === '情景预设' : ['拍摄', '相册'].includes(c.label),
                    )
                  : plusCells
              }
            />
            {(installedAndroidBuild()?.code ?? Infinity) < 128 && (
              <p className="hint">
                选完照片没有反应时，请到<Link to="/settings">设置</Link>
                里的「版本更新」下载安卓新版。
              </p>
            )}
          </>
        )}
      {avatarMenu && (
        <ActionSheet
          title={displayName(avatarMenu.refId)}
          onClose={() => setAvatarMenu(null)}
          items={[
            // 拍一拍也是一条群消息：免费用户在群里不能发，先不给入口。
            ...(groupLocked || freeOnly || choiceError || choicePending
              ? []
              : [{ label: '拍一拍', onClick: () => nudge(avatarMenu) }]),
            ...(canMention(avatarMenu)
              ? [
                  {
                    label: `@${displayName(avatarMenu.refId)}`,
                    onClick: () => composerRef.current?.insertMention(avatarMenu),
                  },
                ]
              : []),
            {
              label: '查看资料',
              onClick: () =>
                navigate(
                  `/characters/${avatarMenu.refId}${group && conversation.title ? `?group=${encodeURIComponent(conversation.title)}` : ''}`,
                ),
            },
          ]}
        />
      )}
      {menu && (
        <BubbleMenu
          anchor={menu.anchor}
          x={menu.x}
          items={menuItems(menu.message)}
          onClose={() => setMenu(null)}
        />
      )}
      {presetOpen && presetTarget && (
        <ScenarioSheet
          target={presetTarget}
          current={preset.mode}
          currentPresetId={preset.presetId}
          onClose={() => setPresetOpen(false)}
          onChanged={() => {
            preset.refresh();
            setPanel('none');
          }}
        />
      )}
      {forwarding && (
        <ForwardPicker
          messages={chosen}
          conversations={chat.state.conversations}
          contacts={chat.state.contacts}
          onClose={() => setForwarding(false)}
          onComplete={() => {
            setForwarding(false);
            endSelect();
            showToast('已转发', 2000, 'success');
          }}
          onSend={(body) =>
            api.call(ChatEndpoints.forwardMessages, { params: { conversationId: id }, body })
          }
        />
      )}
      <input
        ref={albumInput}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => void pickImages(e)}
      />
      <input
        ref={cameraInput}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        onChange={(e) => void pickImages(e)}
      />
    </main>
  );
}

function UploadFailed({ onRetry, onDrop }: { onRetry(): void; onDrop(): void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="wx-send-failed"
        aria-label="发送失败"
        onClick={() => setOpen(true)}
      >
        !
      </button>
      {/* U2：发送失败的消息——操作列表（重发 / 红字删除），微信同款 */}
      {open && (
        <ActionSheet
          title="这条消息没有发出去"
          onClose={() => setOpen(false)}
          items={[
            { label: '重发', onClick: onRetry },
            { label: '删除', danger: true, onClick: onDrop },
          ]}
        />
      )}
    </>
  );
}

interface PlusCell {
  label: string;
  guideId?: string;
  icon: string;
  dot?: boolean;
  /** 3.28（H2）：置灰（仍可点，点了说明原因）。 */
  muted?: boolean;
  onClick(): void;
}

/** 聊天「+」面板（4.4.10）：每页 4 列 × 2 行，白方块 58 圆角 14，多于 8 个左右翻页 + 圆点。 */
function PlusPanel({
  cells,
  page,
  onPage,
}: {
  cells: PlusCell[];
  page: number;
  onPage(page: number): void;
}) {
  const pages: PlusCell[][] = [];
  for (let i = 0; i < cells.length; i += 8) pages.push(cells.slice(i, i + 8));
  const scroller = useRef<HTMLDivElement>(null);
  return (
    <div className="wx-plus">
      <div
        ref={scroller}
        className="wx-plus-pages"
        onScroll={(event) => {
          const el = event.currentTarget;
          const next = Math.round(el.scrollLeft / Math.max(1, el.clientWidth));
          if (next !== page) onPage(next);
        }}
      >
        {pages.map((list, index) => (
          <div className="wx-plus-page" key={index}>
            {list.map(({ label, icon, dot, muted, onClick, guideId }) => (
              <button
                key={label}
                data-guide={guideId}
                type="button"
                className={muted ? 'wx-plus-cell is-muted' : 'wx-plus-cell'}
                aria-disabled={muted || undefined}
                onClick={onClick}
              >
                <span className="wx-plus-square">
                  <OldIcon name={icon} size={28} />
                  {dot && <span className="wx-plus-dot" aria-label="现在开着别的预设" />}
                </span>
                <small>{label}</small>
              </button>
            ))}
          </div>
        ))}
      </div>
      {pages.length > 1 && (
        <div className="wx-plus-dots">
          {pages.map((_, index) => (
            <button
              key={index}
              type="button"
              aria-label={`第 ${index + 1} 页`}
              aria-current={index === page}
              onClick={() =>
                scroller.current?.scrollTo({
                  left: index * scroller.current.clientWidth,
                  behavior: 'smooth',
                })
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}
