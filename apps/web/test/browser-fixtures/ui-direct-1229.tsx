/**
 * 合成数据浏览器夹具（仅本地回归测试与截图取证，不连接数据库或线上服务）。
 * 按生产 main.tsx 的完整 CSS 层叠与真实 MiSans 字体加载真实业务页面组件。
 */
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useParams, useNavigate } from 'react-router-dom';
import {
  BillingEndpoints,
  CompanionEndpoints,
  GrowthEndpoints,
  GrowthCardEndpoints,
  TimelineEndpoints,
  CharacterHighlightEndpoints,
  EcologyEndpoints,
  MemoryEndpoints,
  MemoryTierEndpoints,
  MomentsEndpoints,
  type MemoryEntry,
  type MomentsPost,
  VoiceEndpoints,
  MediaEndpoints,
  type PersonalVoice,
  CharacterEndpoints,
  ChatEndpoints,
  ContactsEndpoints,
  GroupCompanionEndpoints,
  IdentityEndpoints,
  MembershipEndpoints,
  ModelAccessEndpoints,
  NewFriendsEndpoints,
  PetEndpoints,
  PlazaEndpoints,
  PlazaOfficialEndpoints,
  RoleRequestEndpoints,
  StickerEndpoints,
  SyncEndpoints,
  type Conversation,
  type Message,
  type NewFriendItem,
  type PetDetail,
} from '@weiban/contracts';
import { ApiFailure, freshSyncState, LocalSyncState } from '@weiban/client-core';
import '../../../../docs/design/tokens.css';
import '../../src/app/tokens.css';
import '../../src/app/styles.css';
import '../../src/app/media-call.css';
import '../../src/app/l6.css';
import '../../src/app/l6b.css';
import '../../src/app/plaza.css';
import '../../src/app/play.css';
import '../../src/app/shell.css';
import '../../src/app/old-ui.css';
import '../../src/app/chat-old.css';
import '../../src/app/pages-old.css';
import '../../src/app/ecology.css';
import '../../src/app/common-fixes.css';
import '../../src/app/edit-pages.css';
import '../../src/app/ui-components.css';
import '../../src/app/persona-card.css';
import '../../src/app/selection-pages.css';
import '../../src/app/reading.css';
import '../../src/app/companions.css';
import '../../src/app/collections.css';
import '../../src/app/reading-flows.css';
import '../../src/app/creator.css';
import '../../src/app/action-footer.css';
import { AuthProvider } from '../../src/app/auth.js';
import { ChatProvider } from '../../src/app/chat.js';
import { api, localStore } from '../../src/data/client.js';
import { FamiliarityLine } from '../../src/features/growth.js';
import { NavBar } from '../../src/features/shell-kit.js';
import { ChatSettingsPage } from '../../src/features/chat-settings.js';
import { MemoriesPage } from '../../src/features/memories.js';
import { FamiliarityOverviewPage, CardAlbumPage } from '../../src/features/cards.js';
import { TimelinePage } from '../../src/features/timeline.js';
import { MomentsFeedPage } from '../../src/features/moments.js';
import { EcologyPage } from '../../src/features/ecology.js';
import { VoicePickerPage } from '../../src/features/voices.js';
import { CustomVoicePage } from '../../src/features/personal-voice.js';
import { RolePlazaHubPage } from '../../src/features/role-plaza.js';
import { StickerStorePage } from '../../src/features/sticker-store.js';
import { ConversationPage } from '../../src/features/chat.js';
import { CallProvider } from '../../src/features/call.js';
import { GroupSettingsPage } from '../../src/features/groups.js';
import { WalletPage } from '../../src/features/wallet.js';
import { MePage, ServicesPage } from '../../src/features/me.js';
import { NewFriendsPage } from '../../src/features/new-friends.js';
import { AdoptPage, PetsPage } from '../../src/features/pets.js';
import { ToastHost, SnackbarHost } from '../../src/features/toast.js';

const params = new URLSearchParams(location.search);
const route = params.get('route') ?? '/plaza';
const scheme = params.get('scheme');
if (scheme === 'dark' || scheme === 'light') {
  document.documentElement.dataset.scheme = scheme;
}
const fontScale = params.get('scale');
if (fontScale) {
  document.documentElement.style.setProperty('--wb-font-scale', fontScale);
}
localStorage.setItem('weiban:pet-guide-seen', '1');
localStorage.setItem('weiban:permissions-onboarded', '1');

const USER_ID = '0199f0a0-0000-7000-8000-000000009001';
const CONV_GROUP = '0199f0a0-0000-7000-8000-000000009100';
const CHAR_1 = '0199f0a0-0000-7000-8000-000000009011';
const CHAR_2 = '0199f0a0-0000-7000-8000-000000009012';
const CHAR_3 = '0199f0a0-0000-7000-8000-000000009013';
const CHAR_4 = '0199f0a0-0000-7000-8000-000000009014';
const CHAR_FORMER = '0199f0a0-0000-7000-8000-000000009015';
const PART_ME = '0199f0a0-0000-7000-8000-000000009200';
const PART_1 = '0199f0a0-0000-7000-8000-000000009201';
const PART_2 = '0199f0a0-0000-7000-8000-000000009202';
const PART_FORMER = '0199f0a0-0000-7000-8000-000000009205';

const NOW = '2026-12-29T12:00:00.000Z';
const OLD = '2026-12-20T12:00:00.000Z';

const namesById: Record<string, string> = {
  [CHAR_1]: '阿满',
  [CHAR_2]: '林溪',
  [CHAR_3]: '周屿',
  [CHAR_4]: '苏晴',
  [CHAR_FORMER]: '旧友',
};

const groupLocked = params.get('locked') === '1';
const failRemoveNewFriend = params.get('failRemove') === '1';
const balancePoints = Number(params.get('balance') ?? '1234.56');
let selfChatEnabled = params.get('selfChat') === '1';
const DEDICATED_VOICE_ID = '0199f0a0-0000-7000-8000-000000005505';
const DEDICATED_PAIR_ID = '0199f0a0-0000-7000-8000-000000005506';
const SAVED_PERSONAL_ID = '0199f0a0-0000-7000-8000-000000005001';
let voice: PersonalVoice | null =
  params.get('preSaved') === '1'
    ? {
        voiceId: SAVED_PERSONAL_ID,
        durationMs: 4200,
        sizeBytes: 25200,
        createdAt: OLD,
      }
    : null;
let chosenVoice: string | null =
  params.get('selected') === 'pair'
    ? DEDICATED_PAIR_ID
    : params.get('selected') === 'personal' && voice
      ? voice.voiceId
      : null;
let voiceState = params.get('voice') ?? 'ready';
const hasDedicated = params.get('dedicated') !== '0';
let failPreview = params.get('previewFail') === '1';
let slowPreview = params.get('slowPreview') === '1';
let previewNotFound = false;
let previewBadWav = false;
let friendMissing = false;
let personalReadMode = 'ok';
let nextWriteFailure = 0;
function rejectVoiceWrite() {
  const status = nextWriteFailure;
  nextWriteFailure = 0;
  if (status === 409) throw new ApiFailure('conflict', '好友状态有变化，请重新打开', 409);
  if (status === 503) throw new ApiFailure('service_unavailable', '暂时不可用', 503);
}
Object.assign(window, {
  voiceFixture: {
    setReadMode(mode: string) {
      personalReadMode = mode;
    },
    failWrite(status: number) {
      nextWriteFailure = status;
    },
    setFriendMissing(value: boolean) {
      friendMissing = value;
    },
    setVoiceState(value: string) {
      voiceState = value;
    },
    setSample(next: PersonalVoice | null) {
      voice = next;
      if (!next || chosenVoice !== next.voiceId) chosenVoice = null;
    },
    setPreviewMode(mode: 'ok' | 'fail' | 'slow' | 'not_found' | 'bad_wav') {
      failPreview = mode === 'fail';
      slowPreview = mode === 'slow';
      previewNotFound = mode === 'not_found';
      previewBadWav = mode === 'bad_wav';
    },
  },
});
function makePreviewWavBase64() {
  const rate = 8000;
  const length = rate / 5;
  const buffer = new ArrayBuffer(44 + length * 2);
  const view = new DataView(buffer);
  const writeTag = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i));
  };
  writeTag(0, 'RIFF');
  view.setUint32(4, 36 + length * 2, true);
  writeTag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeTag(36, 'data');
  view.setUint32(40, length * 2, true);
  for (let i = 0; i < length; i++) {
    view.setInt16(44 + i * 2, Math.round(Math.sin((i * 2 * Math.PI * 520) / rate) * 3000), true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}
const PREVIEW_WAV_BASE64 = makePreviewWavBase64();

const recordedCalls: Array<{ path: string; method?: string; params?: unknown; body?: unknown }> =
  [];
Object.assign(window, { fixtureCalls: recordedCalls });

// ---------- 合成聊天同步态 ----------
const groupConversation: Conversation = {
  conversationId: CONV_GROUP,
  type: 'group',
  title: '周末小分队',
  participants: [
    { participantId: PART_ME, kind: 'user', refId: USER_ID, joinedAt: OLD },
    { participantId: PART_1, kind: 'character', refId: CHAR_1, joinedAt: OLD },
    { participantId: PART_2, kind: 'character', refId: CHAR_2, joinedAt: OLD },
  ],
  contentScope: 'normal',
  lastSeq: 4,
  lastMessage: {
    messageId: '0199f0a0-0000-7000-8000-000000009304',
    seq: 4,
    senderParticipantId: PART_1,
    text: '今晚谁带点心？',
    createdAt: NOW,
  },
  state: {
    pinned: false,
    muted: false,
    hidden: false,
    clearedThroughSeq: 0,
    readSeq: 4,
    markedUnread: false,
    backgroundMediaId: null,
  },
  unreadCount: 0,
  peerReadSeq: null,
  createdAt: OLD,
  updatedAt: NOW,
  group: {
    createdByCharacterId: null,
    titleCustomized: true,
    avatarMediaId: null,
    memberLimit: 6,
    formerParticipants: [
      { participantId: PART_FORMER, kind: 'character', refId: CHAR_FORMER, joinedAt: OLD },
    ],
  },
};

const groupMessages: Message[] = [
  {
    messageId: '0199f0a0-0000-7000-8000-000000009301',
    conversationId: CONV_GROUP,
    seq: 1,
    senderParticipantId: PART_FORMER,
    senderKind: 'character',
    content: { type: 'text', text: '我先退出群啦，大家玩得开心' },
    quote: null,
    status: 'normal',
    scope: 'normal',
    clientMsgId: null,
    createdAt: '2026-12-29T10:00:00.000Z',
    recalledAt: null,
  },
  {
    messageId: '0199f0a0-0000-7000-8000-000000009302',
    conversationId: CONV_GROUP,
    seq: 2,
    senderParticipantId: PART_2,
    senderKind: 'character',
    content: { type: 'text', text: '我已经在路上了' },
    quote: null,
    status: 'normal',
    scope: 'normal',
    clientMsgId: null,
    createdAt: '2026-12-29T11:30:00.000Z',
    recalledAt: null,
  },
  {
    messageId: '0199f0a0-0000-7000-8000-000000009303',
    conversationId: CONV_GROUP,
    seq: 3,
    senderParticipantId: PART_ME,
    senderKind: 'user',
    content: { type: 'text', text: '好呀，一会儿见' },
    quote: null,
    status: 'normal',
    scope: 'normal',
    clientMsgId: null,
    createdAt: '2026-12-29T11:45:00.000Z',
    recalledAt: null,
  },
  {
    messageId: '0199f0a0-0000-7000-8000-000000009304',
    conversationId: CONV_GROUP,
    seq: 4,
    senderParticipantId: PART_1,
    senderKind: 'character',
    content: { type: 'text', text: '今晚谁带点心？' },
    quote: null,
    status: 'normal',
    scope: 'normal',
    clientMsgId: null,
    createdAt: NOW,
    recalledAt: null,
  },
];

const contacts = [CHAR_1, CHAR_2, CHAR_3, CHAR_4].map((characterId, index) => ({
  characterId,
  conversationId: `0199f0a0-0000-7000-8000-00000000911${index + 1}`,
  status: 'active' as const,
  remark: namesById[characterId]!,
  customAvatarMediaId: null,
  addressAs: null,
  knownSince: '2026-12-20',
  addedAt: OLD,
}));

const directId = contacts[1]!.conversationId;
const roleId = contacts[1]!.characterId;
const directMessages: Message[] = [
  '第一场雪的时候，我想吃一碗热汤面',
  '好。要放煎蛋的那种，我记下了。',
  '你看，窗外下雪啦',
  '（放下手里的书）小满，那碗热汤面还算数吧？',
].map((text, i) => ({
  ...groupMessages[i]!,
  messageId: '0199f0a0-0000-7000-8000-00000000760' + i,
  conversationId: directId,
  senderKind: i % 2 ? 'character' : 'user',
  senderParticipantId: i % 2 ? PART_2 : PART_ME,
  content: { type: 'text', text },
  quote:
    i === 3
      ? {
          messageId: '0199f0a0-0000-7000-8000-000000007600',
          seq: 1,
          preview: '第一场雪的时候，我想吃一碗热汤面',
        }
      : null,
  createdAt: i < 2 ? OLD : NOW,
}));
const food = '0199f0a0-0000-7000-8000-000000003331';
const showFood = params.get('food') === '1';
if (showFood) {
  const photo: Message = {
    ...directMessages[3]!,
    messageId: '0199f0a0-0000-7000-8000-000000007606',
    seq: 6,
    quote: null,
    content: { type: 'image', mediaId: food, width: 960, height: 537 },
  };
  directMessages.push(
    {
      ...photo,
      seq: 5,
      messageId: '0199f0a0-0000-7000-8000-000000007605',
      content: { type: 'text', text: '要不再来一盘刚出锅的水饺？' },
    },
    photo,
  );
}
const dm: Conversation = {
  ...groupConversation,
  conversationId: directId,
  lastSeq: directMessages.length,
  type: 'direct',
  title: null,
  group: null,
  participants: groupConversation.participants.filter((x) => x.participantId !== PART_1),
  peerReadSeq: 3,
  lastMessage: {
    messageId: directMessages[3]!.messageId,
    seq: 4,
    senderParticipantId: PART_2,
    text: '小满，那碗热汤面还算数吧？',
    createdAt: NOW,
  },
};
const conversationList = [groupConversation, dm];
const allMessages = [...groupMessages, ...directMessages];
const syncState = LocalSyncState.parse({
  ...freshSyncState(),
  initialized: true,
  lastUpdateSeq: 10,
  contacts,
  conversations: conversationList,
  messages: allMessages,
});

// 静默本地合成夹具的 WS 连接，避免打向默认 3000 端口。
class QuietWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 3;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  constructor() {
    super();
  }
  send() {}
  close() {}
}
Object.assign(window, { WebSocket: QuietWebSocket });

// ---------- 合成「新的朋友」数据 ----------
let newFriends: NewFriendItem[] = [
  {
    itemId: '0199f0a0-0000-7000-8000-000000009401',
    kind: 'contact_request',
    characterId: CHAR_1,
    recommenderCharacterId: null,
    messageId: null,
    status: 'added',
    createdAt: new Date(Date.now() - 3600_000).toISOString(),
  },
  {
    itemId: '0199f0a0-0000-7000-8000-000000009402',
    kind: 'card_recommendation',
    characterId: CHAR_4,
    recommenderCharacterId: CHAR_2,
    messageId: '0199f0a0-0000-7000-8000-000000009399',
    status: 'can_add',
    createdAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  },
  {
    itemId: '0199f0a0-0000-7000-8000-000000009403',
    kind: 'contact_request',
    characterId: CHAR_3,
    recommenderCharacterId: null,
    messageId: null,
    status: 'added',
    createdAt: new Date(Date.now() - 10 * 86400_000).toISOString(),
  },
];

// ---------- 合成宠物数据（满 3 只在养） ----------
const SPECIES_ID = '0199f0a0-0000-7000-8000-000000009500';
const APP_CAT = '0199f0a0-0000-7000-8000-000000009501';
const APP_DOG = '0199f0a0-0000-7000-8000-000000009502';
const APP_RABBIT = '0199f0a0-0000-7000-8000-000000009503';
const PET_IMG_CAT = {
  mediaId: '5e7a0000-0000-4000-8000-000000000112',
  url: '/assets/old-ui/brand/icon.png',
};
const PET_IMG_DOG = {
  mediaId: '5e7a0000-0000-4000-8000-000000000212',
  url: '/assets/old-ui/brand/icon.png',
};
const PET_IMG_RABBIT = {
  mediaId: '5e7a0000-0000-4000-8000-000000000312',
  url: '/assets/old-ui/brand/icon.png',
};

let pets: PetDetail[] = [
  {
    petId: '0199f0a0-0000-7000-8000-000000009601',
    characterId: CHAR_1,
    speciesId: SPECIES_ID,
    appearanceId: APP_CAT,
    name: '团子',
    stage: 'junior',
    adoptedOn: '2026-11-20',
    daysAdopted: 39,
    intimacy: 28,
    todayCountedInteractions: 2,
    allowMomentsShare: true,
    status: 'active',
    sentAwayAt: null,
    image: PET_IMG_CAT,
    timeline: [{ kind: 'adopted', at: OLD, detail: { name: '团子', characterName: '阿满' } }],
  },
  {
    petId: '0199f0a0-0000-7000-8000-000000009602',
    characterId: CHAR_2,
    speciesId: SPECIES_ID,
    appearanceId: APP_DOG,
    name: '年糕',
    stage: 'adult',
    adoptedOn: '2026-09-01',
    daysAdopted: 120,
    intimacy: 86,
    todayCountedInteractions: 0,
    allowMomentsShare: true,
    status: 'active',
    sentAwayAt: null,
    image: PET_IMG_DOG,
    timeline: [{ kind: 'adopted', at: OLD, detail: { name: '年糕', characterName: '林溪' } }],
  },
  {
    petId: '0199f0a0-0000-7000-8000-000000009603',
    characterId: CHAR_3,
    speciesId: SPECIES_ID,
    appearanceId: APP_RABBIT,
    name: '布丁',
    stage: 'baby',
    adoptedOn: '2026-12-22',
    daysAdopted: 8,
    intimacy: 9,
    todayCountedInteractions: 1,
    allowMomentsShare: false,
    status: 'active',
    sentAwayAt: null,
    image: PET_IMG_RABBIT,
    timeline: [{ kind: 'adopted', at: OLD, detail: { name: '布丁', characterName: '周屿' } }],
  },
];

// ---------- Mock Session & LocalStore ----------
const session = {
  user: {
    userId: USER_ID,
    username: 'demo_user',
    role: 'user' as const,
    profileCompleted: true,
    createdAt: OLD,
  },
  session: {
    sessionId: '0199f0a0-0000-7000-8000-000000009999',
    token: 't'.repeat(48),
    kind: 'app' as const,
    expiresAt: '2030-01-01T00:00:00.000Z',
  },
};

Object.assign(localStore, {
  get: async (key: string) => {
    if (key.startsWith('sync-state:')) return syncState;
    return null;
  },
  set: async () => {},
  clear: async () => {},
  savedOutbox: async () => [],
  saveChatState: async () => true,
  ensureWritable: async () => true,
});

const display = {
  supportColors: [] as string[],
  avatarText: null as string | null,
  avatarPattern: 'star' as const,
  themeColor: null as string | null,
};

let prefs = {
  splitBubbles: true,
  personaFit: 3,
  actionNarration: false,
  dailyLife: true,
  proactiveMessages: true,
  scenarioMode: 'auto',
  memoryMode: 'model_window',
  aiStickerFrequency: 'medium',
  updatedAt: NOW,
  instantReply: false,
};
let ecology = {
  enabled: true,
  eligible: true,
  runnable: true,
  introSeen: true,
  pausedReason: null,
  activityLevel: 'medium',
  levels: [
    { level: 'medium', label: '适中', minPerDay: 2, maxPerDay: 4, pointsPerCharacterPerDay: null },
  ],
  characters: contacts.map((c) => ({ characterId: c.characterId, enabled: true })),
  actions: [
    {
      key: 'private_moments',
      enabled: true,
      available: true,
      label: '私人朋友圈',
      group: 'moments',
    },
    { key: 'message', enabled: true, available: true, label: '主动消息', group: 'chat' },
  ],
};
const affection = {
  characterId: roleId,
  level: 3,
  totalPoints: 647,
  pointsInLevel: 247,
  pointsToNextLevel: 253,
  stageName: '亲密好友',
  capReason: null,
  progressRules: {
    thresholds: [0, 100, 400, 900, 1650, 2800],
    messagePoints: 4,
    dailyCap: 180,
    minChars: 2,
    intervalSeconds: 3,
  },
};
let memories: MemoryEntry[] = [
  '用户喜欢在下雪那天吃热汤面，要加一个煎蛋。',
  '用户说过“咖啡留给早上，晚上只喝热牛奶”。',
  '和用户约好，第一场雪拍给彼此看。',
].map((content, i) => ({
  memoryId: crypto.randomUUID(),
  characterId: roleId,
  content,
  category: i === 2 ? 'commitment' : 'preference',
  createdBy: 'extracted',
  importance: 3,
  status: 'current',
  scope: 'normal',
  visibility: 'only_this_character',
  sharingClass: 'never',
  dueAt: null,
  knownBy: [roleId],
  sourceMessageIds: [],
  origin: 'private_chat',
  createdAt: OLD,
  updatedAt: NOW,
}));
const actor = { kind: 'character' as const, refId: roleId };
const self = { kind: 'user' as const, refId: USER_ID };
const posts: MomentsPost[] = [
  {
    postId: crypto.randomUUID(),
    author: actor,
    text: '以前写到“我们”两个字，总要犹豫一下。现在可以大大方方地写了。我们。♡',
    likes: [],
    images: [],
    comments: [],
    likedByMe: false,
    visibility: null,
    link: null,
    onlyForYou: true,
    sourceKind: null,
    createdAt: NOW,
  },
  {
    postId: crypto.randomUUID(),
    author: self,
    text: '今年的第一场雪，比我想象中来得早一点。',
    likes: [actor],
    images: [],
    comments: [
      {
        author: actor,
        text: '那碗面得加个煎蛋，我还记得。',
        commentId: crypto.randomUUID(),
        createdAt: NOW,
        replyTo: null,
        replyToCommentId: null,
        mentionsUser: false,
      },
    ],
    likedByMe: false,
    visibility: { kind: 'all_characters', characterIds: [] },
    link: null,
    sourceKind: null,
    createdAt: NOW,
  },
];
const notices = [
  ['event', 'upcoming', '2027-01-02', '电影《雨中的信》将举办线上创作分享会。'],
  ['new_work', 'past', '2026-12-25', '短片《穿过冬日的风》正式上线。'],
  ['event', 'past', '2026-12-20', '冬日创作谈公开直播。'],
  ['award', 'past', '2026-12-16', '《栀子》获得青年单元短片奖。'],
].map(([kind, phase, startDate, content], i) => ({
  kind,
  phase,
  startDate,
  content,
  endDate: null,
  updateId: '0199f0a0-0000-7000-8000-00000000870' + i,
  sourceUrl: 'https://events.example.org/synthetic/' + i,
}));
// 仅用合成数据演示同一场活动发布、改期和撤回时，重新读取如何改变用户看到的内容。
function newsAt(stage: string | null) {
  if (stage === 'withdrawn') return notices.slice(1);
  if (stage === 'moved')
    return notices.map((item, i) =>
      i
        ? item
        : {
            ...item,
            updateId: '0199f0a0-0000-7000-8000-000000008709',
            startDate: '2027-01-09',
            content: '电影《雨中的信》线上分享会改到一月九日。',
          },
    );
  return notices;
}
let news = newsAt(params.get('demoUpdate'));
if (window.parent !== window)
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.data?.type !== 'demo-public-update') return;
    const stage = event.data?.stage;
    if (!['scheduled', 'moved', 'withdrawn'].includes(stage)) return;
    news = newsAt(stage);
    window.dispatchEvent(new Event('focus'));
  });
Object.assign(api, {
  restore: async () => session,
  session: () => session,
  ownerKey: () => `${USER_ID}:fixture`,
  owns: () => true,
  cached: async () => undefined,
  peek: () => undefined,
  call: async (
    endpoint: { path: string; method?: string },
    options: {
      params?: Record<string, string>;
      body?: Record<string, unknown>;
      query?: unknown;
      file?: Blob;
    } = {},
  ) => {
    recordedCalls.push({
      path: endpoint.path,
      method: endpoint.method,
      params: options.params,
      body: options.body,
    });
    if (endpoint === EcologyEndpoints.get) return ecology;
    if (endpoint === EcologyEndpoints.setCharacter) {
      ecology.characters = ecology.characters.map((row) =>
        row.characterId === options.params?.characterId
          ? { ...row, enabled: !!options.body?.enabled }
          : row,
      );
      return ecology;
    }
    if (endpoint === EcologyEndpoints.update) {
      const act = (options.body?.actions as typeof ecology.actions | undefined)?.[0];
      if (act)
        ecology.actions = ecology.actions.map((row) =>
          row.key === act.key ? { ...row, enabled: act.enabled } : row,
        );
      else ecology = { ...ecology, ...options.body };
      return ecology;
    }
    if (endpoint === TimelineEndpoints.listTimeline)
      return {
        items: news.map((n) => ({
          entryId: n.updateId,
          source: 'public_update',
          occurredAt: n.startDate + 'T00:00:00Z',
          summary: n.content,
          withCharacterIds: [],
          ref: null,
        })),
        nextCursor: null,
      };
    if (endpoint === CharacterHighlightEndpoints.list)
      return { asOfDate: '2026-12-30', items: news };
    if (endpoint === GrowthEndpoints.getDaysKnown)
      return { knownSince: '2026-12-02', daysKnown: 29, isRomantic: false, anniversaries: [] };
    if (endpoint === GrowthEndpoints.getFamiliarity) return affection;
    if (endpoint === GrowthCardEndpoints.listFamiliarity) return { items: [affection] };
    if (endpoint === GrowthCardEndpoints.getAlbum)
      return {
        characterId: roleId,
        locked: [],
        obtained: [
          '用户送来了一张雪落在窗边的照片。',
          '和用户约好，第一场雪要吃热汤面。',
          '用户终于等到了这一年的初雪。',
        ].map((line, i) => ({
          characterId: roleId,
          cardId: '0199f0a0-0000-7000-8000-00000000860' + i,
          serialNo: i + 1,
          kind: 'moment',
          title: ['冬天的第一张照片', '我们说好了', '初雪来了'][i],
          line,
          obtainedOn: ['2026-12-02', '2026-12-20', '2026-12-29'][i],
          face: { url: null },
          sourceMessageIds: [],
        })),
      };
    if (endpoint === MemoryTierEndpoints.status)
      return {
        basis: 'member',
        limits: {
          libraryLimit: null,
          residentLimit: 20,
          retrieveLimit: 8,
          summaryDays: null,
          recallDays: null,
        },
        libraryCount: memories.length,
      };
    if (endpoint === MemoryEndpoints.list) return { items: memories, nextCursor: null };
    if (endpoint === MemoryEndpoints.remove) {
      memories = memories.filter((m) => m.memoryId !== options.params?.memoryId);
      return null;
    }
    if (endpoint === MemoryEndpoints.update || endpoint === MemoryEndpoints.create) {
      const m = memories.find((v) => v.memoryId === options.params?.memoryId);
      const item = {
        ...m,
        characterId: roleId,
        createdAt: NOW,
        status: 'current',
        ...options.body,
        memoryId: m?.memoryId ?? crypto.randomUUID(),
        createdBy: 'user_manual',
      } as MemoryEntry;
      memories = [item, ...memories.filter((v) => v.memoryId !== item.memoryId)];
      return item;
    }
    if (endpoint === MomentsEndpoints.listFeed) return { items: posts, nextCursor: null };
    if (endpoint === MomentsEndpoints.getBadge) return { newPosts: 0, newComments: 0 };
    if (
      [
        MomentsEndpoints.getPost,
        MomentsEndpoints.like,
        MomentsEndpoints.unlike,
        MomentsEndpoints.comment,
      ].some((e) => e === endpoint)
    ) {
      const i = posts.findIndex((p) => p.postId === options.params?.postId);
      const v = posts[i];
      if (!v) return null;
      const liked = endpoint === MomentsEndpoints.like;
      if (liked || endpoint === MomentsEndpoints.unlike)
        posts[i] = {
          ...v,
          likedByMe: liked,
          likes: [...v.likes.filter((a) => a.kind !== 'user'), ...(liked ? [self] : [])],
        };
      if (endpoint === MomentsEndpoints.comment)
        posts[i] = {
          ...v,
          comments: [
            ...v.comments,
            {
              commentId: crypto.randomUUID(),
              author: self,
              createdAt: NOW,
              replyTo: null,
              replyToCommentId: null,
              mentionsUser: false,
              text: String(options.body?.text),
            },
          ],
        };
      return posts[i];
    }
    if (endpoint === ModelAccessEndpoints.getCharacterScenarios) return { scenarios: [] };
    if (endpoint === MediaEndpoints.getMedia && options.params?.mediaId === food) {
      const url =
        (window as unknown as { demoPhoto?: string }).demoPhoto ??
        new URL('../../../server/assets/public-moments/dumplings.webp', import.meta.url).href;
      return {
        mediaId: food,
        url,
        thumbnailUrl: url,
        purpose: 'card_template',
        width: 960,
        height: 537,
        mimeType: 'image/webp',
        urlExpiresAt: new Date(Date.now() + 300000).toISOString(),
      };
    }
    if (endpoint === GrowthEndpoints.restartChat || endpoint === ChatEndpoints.clearHistory) {
      return endpoint === ChatEndpoints.clearHistory ? { clearedThroughSeq: dm.lastSeq } : null;
    }
    if (endpoint === VoiceEndpoints.personalVoice) {
      if (personalReadMode === 'wait')
        await new Promise<void>((resolve) => Object.assign(window, { finishRead: resolve }));
      if (personalReadMode === 'gone') throw new ApiFailure('not_found', '好友不存在', 404);
      if (friendMissing) throw new ApiFailure('not_found', '好友不存在', 404);
      return { state: voiceState, sample: voice };
    }
    if (endpoint === VoiceEndpoints.characterVoices) {
      if (friendMissing) throw new ApiFailure('not_found', '好友不存在', 404);
      return hasDedicated
        ? {
            dedicatedVoiceId: DEDICATED_VOICE_ID,
            items: [
              {
                name: '千问 / 阿满',
                enabled: true,
                tags: [],
                voiceId: DEDICATED_VOICE_ID,
                sampleMediaId: 'preview-1',
                sampleUrl:
                  'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=',
              },
              {
                name: 'MIMO / 阿满',
                enabled: true,
                tags: [],
                voiceId: DEDICATED_PAIR_ID,
                sampleMediaId: 'preview-2',
                sampleUrl: null,
              },
            ],
          }
        : {
            dedicatedVoiceId: null,
            items: [
              {
                name: '清禾',
                enabled: true,
                tags: [],
                voiceId: DEDICATED_VOICE_ID,
                sampleMediaId: null,
                sampleUrl: null,
              },
            ],
          };
    }
    if (endpoint === VoiceEndpoints.listVoices)
      return {
        items: [
          {
            name: '清禾',
            enabled: true,
            tags: [],
            voiceId: DEDICATED_VOICE_ID,
            sampleMediaId: null,
            sampleUrl: null,
          },
        ],
      };
    if (endpoint === VoiceEndpoints.previewPersonalVoice) {
      if (friendMissing) throw new ApiFailure('not_found', '好友不存在', 404);
      if (previewNotFound) throw new ApiFailure('not_found', '录音不存在或已删除', 404);
      if (!voice || voice.voiceId !== options.params?.voiceId || voiceState === 'unavailable')
        throw new ApiFailure('service_unavailable', '合成试听服务暂不可用', 503);
      if (slowPreview) {
        await new Promise<void>((resolve) => Object.assign(window, { finishPreview: resolve }));
        if (previewNotFound) throw new ApiFailure('not_found', '录音不存在或已删除', 404);
      }
      if (failPreview) {
        failPreview = false;
        throw new ApiFailure('service_unavailable', '合成试听暂不可用，请稍后重试', 503);
      }
      if (previewBadWav) {
        return { audioBase64: btoa('not-a-valid-wav-payload') };
      }
      return { audioBase64: PREVIEW_WAV_BASE64 };
    }
    if (endpoint === VoiceEndpoints.uploadPersonalVoice) {
      rejectVoiceWrite();
      if (
        voice ||
        !options.file ||
        options.file.type !== 'audio/wav' ||
        (options.query as { authorization?: string })?.authorization !== 'adult_consent_v1'
      )
        throw Error('invalid voice upload');
      const ms = Math.round((options.file.size - 44) / 48);
      voice = {
        durationMs: ms,
        voiceId: '0199f0a0-0000-7000-8000-000000005001',
        createdAt: OLD,
        sizeBytes: Math.round(ms * 6),
      };
      return voice;
    }
    if (endpoint === VoiceEndpoints.deletePersonalVoice) {
      rejectVoiceWrite();
      if (voice?.voiceId === chosenVoice) chosenVoice = null;
      voice = null;
      return null;
    }
    if (
      endpoint === CompanionEndpoints.getForCharacter ||
      endpoint === CompanionEndpoints.updateForCharacter
    ) {
      if (friendMissing) throw new ApiFailure('not_found', '好友不存在', 404);
      if (options.body?.voiceId !== undefined) chosenVoice = options.body.voiceId as string | null;
      if (options.body) prefs = { ...prefs, ...options.body };
      return { ...prefs, voiceId: chosenVoice };
    }
    if (endpoint === SyncEndpoints.getState) return { latestUpdateSeq: 10 };
    if (endpoint === SyncEndpoints.getUpdates)
      return { items: [], latestUpdateSeq: 10, hasMore: false };
    if (endpoint === IdentityEndpoints.getProfile) {
      return {
        userId: USER_ID,
        nickname: '小满',
        avatarMediaId: null,
        avatarUrl: null,
        nudgeSuffix: '的肩膀',
        timeZone: 'Asia/Shanghai',
      };
    }
    if (endpoint === IdentityEndpoints.getAlias) {
      return { username: 'weiban_demo', canChangeAt: null };
    }
    if (endpoint === MembershipEndpoints.get) {
      return { tier: groupLocked ? 'free' : 'pro_plus', expiresAt: null };
    }
    if (endpoint === BillingEndpoints.getWallet) {
      return {
        balancePoints,
        availablePoints: balancePoints,
        heldPoints: balancePoints > 100 ? 12.5 : 0,
        bonusPoints: balancePoints > 0 ? 50.25 : 0,
        hasRecharged: true,
        lowBalanceThresholdPoints: 20,
      };
    }
    if (endpoint === BillingEndpoints.getUsageSummary) {
      return { totalPoints: 18.75, totalMicros: 187500, rows: [] };
    }
    if (endpoint === ModelAccessEndpoints.getModelStatus) {
      return { available: true, reason: null };
    }
    if (endpoint === ModelAccessEndpoints.getScenarioConfig) {
      return {
        needsSetup: false,
        scenarios: [{ scenario: 'chat', selection: { modelKey: 'test/chat', available: true } }],
      };
    }
    if (endpoint === ModelAccessEndpoints.listModels) {
      return { items: [{ modelKey: 'test/chat', displayName: '默认对话模型', available: true }] };
    }
    if (endpoint === CharacterEndpoints.getProfile) {
      const id = options.params?.characterId ?? CHAR_1;
      return {
        characterId: id,
        name: namesById[id] ?? '角色',
        avatar: { image: null, display },
      };
    }
    if (endpoint === ContactsEndpoints.list) {
      return { items: contacts };
    }
    if (endpoint === ChatEndpoints.listMessages) return { items: [], hasMore: false };
    if (endpoint === ChatEndpoints.sendMessage || endpoint === ChatEndpoints.sendBatch) {
      const id = options.params?.conversationId ?? CONV_GROUP;
      const messages = Array.isArray(options.body?.items) ? options.body.items : [options.body];
      const items = messages.map((body) => {
        const msg = {
          messageId: crypto.randomUUID(),
          conversationId: id,
          seq: allMessages.filter((m) => m.conversationId === id).length + 1,
          senderParticipantId: PART_ME,
          senderKind: 'user' as const,
          content: body?.content ?? { type: 'text', text: '' },
          quote: null,
          status: 'normal' as const,
          scope: 'normal' as const,
          clientMsgId: body?.clientMsgId ?? null,
          createdAt: new Date().toISOString(),
          recalledAt: null,
        };
        allMessages.push(msg);
        return { clientMsgId: msg.clientMsgId, message: msg };
      });
      return endpoint === ChatEndpoints.sendBatch ? { items } : items[0];
    }
    if (endpoint === ChatEndpoints.markRead) return {};
    if (endpoint === GroupCompanionEndpoints.getSettings) {
      return {
        conversationId: CONV_GROUP,
        instantReply: false,
        selfChatEnabled,
        scenarioMode: 'daily',
        scenarioPresetId: null,
        aiStickerFrequency: 'low',
      };
    }
    if (endpoint === GroupCompanionEndpoints.updateSettings) {
      if (typeof options.body?.selfChatEnabled === 'boolean') {
        selfChatEnabled = options.body.selfChatEnabled;
      }
      return {
        conversationId: CONV_GROUP,
        instantReply: false,
        selfChatEnabled,
        scenarioMode: 'daily',
        scenarioPresetId: null,
        aiStickerFrequency: 'low',
      };
    }
    if (endpoint === GroupCompanionEndpoints.listModes) {
      return { items: [{ modeId: 'daily', name: '日常聊天', available: true }] };
    }
    if (endpoint === NewFriendsEndpoints.list) {
      return { items: newFriends, unseenCount: 0 };
    }
    if (endpoint === NewFriendsEndpoints.markSeen) return {};
    if (endpoint === NewFriendsEndpoints.remove) {
      if (failRemoveNewFriend) {
        throw new ApiFailure('server_error', '暂时无法删除', 503);
      }
      const itemId = options.params?.itemId;
      newFriends = newFriends.filter((item) => item.itemId !== itemId);
      return {};
    }
    if (endpoint === RoleRequestEndpoints.listMine) {
      return { items: [], nextCursor: null, unseenCount: 0 };
    }
    if (endpoint === PetEndpoints.listPets) {
      return { items: pets };
    }
    if (endpoint === PetEndpoints.listSpecies) {
      return {
        items: [
          {
            speciesId: SPECIES_ID,
            name: '小猫',
            intro: '粘人的小家伙',
            presetNames: ['麻薯', '小橘'],
            listed: true,
            appearances: [
              {
                appearanceId: APP_CAT,
                name: '三花猫',
                listed: true,
                images: { baby: PET_IMG_CAT, junior: PET_IMG_CAT, adult: PET_IMG_CAT },
              },
            ],
          },
        ],
      };
    }
    if (endpoint === PetEndpoints.sendAway) {
      const petId = options.params?.petId;
      pets = pets.map((pet) =>
        pet.petId === petId
          ? {
              ...pet,
              status: 'sent_away',
              sentAwayAt: NOW,
              timeline: [
                ...pet.timeline,
                { kind: 'sent_away', at: NOW, detail: { name: pet.name } },
              ],
            }
          : pet,
      );
      return pets.find((p) => p.petId === petId)!;
    }
    if (endpoint === PlazaOfficialEndpoints.list) {
      return {
        items: Array.from({ length: 6 }, (_, i) => ({
          character: {
            characterId: `0199f0a0-0000-7000-8000-00000000970${i + 1}`,
            kind: 'preset',
            name: ['江叙', '沈青禾', '顾知远', '林知夏', '陈砚舟', '陆星眠'][i]!,
            avatar: { image: null, display },
            tagline: '温和安静的陪伴角色，随时回应你的日常分享',
            tags: [],
            categoryId: null,
            basis: 'original',
            added: i === 0,
          },
          likeCount: 12 + i,
          commentCount: 3,
          likedByMe: false,
        })),
        nextCursor: null,
      };
    }
    if (endpoint === PlazaEndpoints.listWorks) {
      return {
        items: Array.from({ length: 6 }, (_, i) => ({
          workId: `work-${i + 1}`,
          kind: 'custom_character',
          name: [
            '纸飞机的故事',
            '深夜电台主播',
            '海边书店老板',
            '雨天咖啡师',
            '星海观察员',
            '旧城画师',
          ][i]!,
          tagline: '来自用户分享的原创设定',
          basis: 'original',
          basedOnPresetId: null,
          basedOnPresetName: null,
          avatarUrl: null,
          author: { authorId: 'author-1', nickname: '作者小禾', avatarUrl: null, deleted: false },
          likeCount: 8,
          adoptCount: 128 - i * 10,
          commentCount: 0,
          adoptedByMe: false,
          likedByMe: false,
          currentVersion: 1,
          publishedAt: OLD,
        })),
        nextCursor: null,
      };
    }
    if (endpoint === PlazaEndpoints.getBadge) {
      return { myWorksUnseen: 0, reportResultsUnseen: 0 };
    }
    if (endpoint === StickerEndpoints.listPacks) {
      return { items: [] };
    }
    if (endpoint === StickerEndpoints.listMine) {
      return { items: [] };
    }
    return {};
  },
});

function VoiceModelStub() {
  const nav = useNavigate();
  return (
    <button
      className="voice-row"
      onClick={() => {
        voiceState = 'ready';
        nav(-1);
      }}
    >
      选择 MiMo 音色复刻
    </button>
  );
}
function CharacterStub() {
  const { characterId = roleId } = useParams();
  const nav = useNavigate();
  return (
    <main className="voice-options" data-testid="character-profile-stub">
      <NavBar title={namesById[characterId] ?? '角色资料'} onBack={() => nav(-1)} />
      <FamiliarityLine characterId={characterId} />
      {characterId === roleId && (
        <>
          <button
            className="voice-row"
            onClick={() => nav('/characters/' + characterId + '/memories')}
          >
            我们的记忆
          </button>
          <button
            className="voice-row"
            onClick={() => nav('/characters/' + characterId + '/cards?view=moments')}
          >
            我们的瞬间
          </button>
          <button
            className="voice-row"
            onClick={() => nav('/characters/' + characterId + '/voice')}
          >
            TA 的声音
          </button>
          <button
            className="voice-row"
            onClick={() => nav('/characters/' + characterId + '/timeline')}
          >
            作品与公开活动
          </button>
        </>
      )}
      <button className="voice-row" onClick={() => nav(-1)}>
        返回上一步
      </button>
    </main>
  );
}
function OutsidePreview() {
  const nav = useNavigate();
  return (
    <main className="voice-options">
      <NavBar title="本地体验" onBack={() => nav(-1)} />
      <p className="hint">这里只开放了本轮改动，其他页面可在微伴中查看。</p>
      <button className="voice-row" onClick={() => nav(-1)}>
        返回上一步
      </button>
      <button className="voice-row" onClick={() => nav(route, { replace: true })}>
        回到本项开头
      </button>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <MemoryRouter initialEntries={[route]}>
    <AuthProvider>
      <ToastHost />
      <SnackbarHost />
      <ChatProvider>
        <CallProvider>
          <div className="app-shell">
            <Routes>
              <Route path="/plaza" element={<RolePlazaHubPage />} />
              <Route path="/characters/:characterId/timeline" element={<TimelinePage />} />
              <Route path="/characters/:characterId/memories" element={<MemoriesPage />} />
              <Route path="/characters/:characterId/cards" element={<CardAlbumPage />} />
              <Route path="/services/ecology" element={<EcologyPage />} />
              <Route path="/moments" element={<MomentsFeedPage />} />
              <Route path="/services/familiarity" element={<FamiliarityOverviewPage />} />
              <Route path="/chat/:conversationId/settings" element={<ChatSettingsPage />} />
              <Route path="/sticker-store" element={<StickerStorePage />} />
              <Route path="/chat/:conversationId" element={<ConversationPage />} />
              <Route path="/chat/:conversationId/group" element={<GroupSettingsPage />} />
              <Route path="/characters/:characterId" element={<CharacterStub />} />
              <Route path="/characters/:characterId/voice" element={<VoicePickerPage />} />
              <Route path="/characters/:characterId/voice/custom" element={<CustomVoicePage />} />
              <Route
                path="/characters/:characterId/model/voice_message"
                element={<VoiceModelStub />}
              />
              <Route path="/wallet" element={<WalletPage />} />
              <Route path="/me" element={<MePage />} />
              <Route path="/services" element={<ServicesPage />} />
              <Route path="/contacts/new-friends" element={<NewFriendsPage />} />
              <Route path="/services/pets" element={<PetsPage />} />
              <Route path="/pets/adopt" element={<AdoptPage />} />
              <Route path="*" element={<OutsidePreview />} />
            </Routes>
          </div>
        </CallProvider>
      </ChatProvider>
    </AuthProvider>
  </MemoryRouter>,
);
