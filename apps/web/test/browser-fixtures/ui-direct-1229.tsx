/**
 * 合成数据浏览器夹具（仅本地回归测试与截图取证，不连接数据库或线上服务）。
 * 按生产 main.tsx 的完整 CSS 层叠与真实 MiSans 字体加载真实业务页面组件。
 */
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useParams, useNavigate } from 'react-router-dom';
import {
  BillingEndpoints,
  CompanionEndpoints,
  VoiceEndpoints,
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
import { VoicePickerPage } from '../../src/features/voices.js';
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
let voice: PersonalVoice | null = null;
let chosenVoice: string | null = null;
let voiceState = params.get('voice') ?? 'ready';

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

const syncState = LocalSyncState.parse({
  ...freshSyncState(),
  initialized: true,
  lastSeq: 10,
  contacts,
  conversations: [groupConversation],
  messages: groupMessages,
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
    if (endpoint === VoiceEndpoints.personalVoice) return { state: voiceState, sample: voice };
    if (endpoint === VoiceEndpoints.listVoices)
      return {
        items: [
          {
            name: '清禾',
            enabled: true,
            tags: [],
            voiceId: '0199f0a0-0000-7000-8000-000000005505',
            sampleUrl: null,
          },
        ],
      };
    if (endpoint === VoiceEndpoints.uploadPersonalVoice) {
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
      if (voice?.voiceId === chosenVoice) chosenVoice = null;
      voice = null;
      return null;
    }
    if (
      endpoint === CompanionEndpoints.getForCharacter ||
      endpoint === CompanionEndpoints.updateForCharacter
    ) {
      if (options.body?.voiceId !== undefined) chosenVoice = options.body.voiceId as string | null;
      return { voiceId: chosenVoice };
    }
    if (endpoint === SyncEndpoints.bootstrap) {
      return {
        currentUpdateSeq: 10,
        contacts,
        conversations: [groupConversation],
        messages: groupMessages,
      };
    }
    if (endpoint === SyncEndpoints.updates) {
      return { updates: [], currentUpdateSeq: 10, hasMore: false };
    }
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
    if (endpoint === ChatEndpoints.sendMessage) {
      return {
        message: {
          messageId: crypto.randomUUID(),
          conversationId: CONV_GROUP,
          seq: 5,
          senderParticipantId: PART_ME,
          senderKind: 'user',
          content: options.body?.content ?? { type: 'text', text: '' },
          quote: null,
          status: 'normal',
          scope: 'normal',
          clientMsgId: null,
          createdAt: NOW,
          recalledAt: null,
        },
      };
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
  const { characterId } = useParams();
  return (
    <main data-testid="character-profile-stub">
      <h1>角色资料：{namesById[characterId ?? ''] ?? characterId}</h1>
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
              <Route path="/sticker-store" element={<StickerStorePage />} />
              <Route path="/chat/:conversationId" element={<ConversationPage />} />
              <Route path="/chat/:conversationId/group" element={<GroupSettingsPage />} />
              <Route path="/characters/:characterId" element={<CharacterStub />} />
              <Route path="/characters/:characterId/voice" element={<VoicePickerPage />} />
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
            </Routes>
          </div>
        </CallProvider>
      </ChatProvider>
    </AuthProvider>
  </MemoryRouter>,
);
