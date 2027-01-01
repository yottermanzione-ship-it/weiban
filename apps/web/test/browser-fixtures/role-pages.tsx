/** 仅测试入口。两个虚构好友、动态和录音状态只存在当前页面。 */
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import {
  CharacterEndpoints,
  CharacterHighlightEndpoints,
  ContactsEndpoints,
  TimelineEndpoints,
  CompanionEndpoints,
  EcologyEndpoints,
  IdentityEndpoints,
  SyncEndpoints,
  VoiceEndpoints,
  type PersonalVoice,
} from '@weiban/contracts';
import { ApiFailure, LocalSyncState, freshSyncState } from '@weiban/client-core';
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
import { TimelinePage } from '../../src/features/timeline.js';
import { VoicePickerPage } from '../../src/features/voices.js';
import { CustomVoicePage } from '../../src/features/personal-voice.js';
import { SnackbarHost, ToastHost, showToast } from '../../src/features/toast.js';
import { NavBar } from '../../src/features/shell-kit.js';
const params = new URLSearchParams(location.search);
const route = params.get('route') ?? '/characters/0199f0a0-0000-7000-8000-000000009011/timeline';
const scheme = params.get('scheme');
if (scheme === 'dark' || scheme === 'light') {
  document.documentElement.dataset.scheme = scheme;
}
const fontScale = params.get('scale');
if (fontScale) {
  document.documentElement.style.setProperty('--wb-font-scale', fontScale);
}

const USER_ID = '0199f0a0-0000-7000-8000-000000009001';
let activeUserId = USER_ID;
const missingFriends = new Set<string>();
let forceSlowPreview = params.get('slowPreview') === '1';

const CHAR_1 = '0199f0a0-0000-7000-8000-000000009011';
const CHAR_2 = '0199f0a0-0000-7000-8000-000000009012';
const OLD = '2026-12-20T12:00:00.000Z';
const namesById: Record<string, string> = { [CHAR_1]: '林溪', [CHAR_2]: '阿满' };
const contacts = [CHAR_1, CHAR_2].map((characterId, index) => ({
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
  lastUpdateSeq: 10,
  contacts,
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
const recordedCalls: unknown[] = [];
Object.assign(window, { fixtureCalls: recordedCalls });
const samples = new Map<string, PersonalVoice>();
const selected = new Map<string, string | null>();
if (params.get('selectedVoice') === 'pair') {
  selected.set(CHAR_1, CHAR_1 + '-1');
}
const voiceState = params.get('voice') ?? 'ready';
if (params.get('preSaved') === '1') {
  samples.set(CHAR_1, {
    voiceId: CHAR_1 + '-personal',
    durationMs: 4200,
    sizeBytes: 25200,
    createdAt: OLD,
  });
}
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
const news = [
  ['new_work', '2026-12-28', '电影《南下的风》正式上映。'],
  ['event', '2026-12-24', '在广州参加新片映后交流会。'],
  ['award', '2026-12-20', '凭借电影《雨天邮局》获最佳女主角奖。'],
  ['event', '2026-12-15', '和剧组一起参加电影节闭幕式。'],
].map(([kind, startDate, content], i) => ({
  kind,
  startDate,
  content,
  phase: 'past',
  endDate: null,
  updateId: 'news-' + i,
  sourceUrl: 'https://example.org/public/' + i,
}));
const episodes = [
  [
    'shared_episode',
    '2026-12-28T03:03:00Z',
    '和你说好，等下一场雪落下来，就一起去吃巷口那家热汤面。',
  ],
  [
    'public_update',
    '2026-12-28T00:00:00Z',
    '收工路上，路过一家还亮着灯的小花店。门口的水桶里插着一大把洋桔梗。突然想起拍第一部电影的时候，每次夜戏结束走回住处，也会经过一家小花店。那时候觉得自己离想要的生活还很远，今天却有点想念那条路了。',
  ],
  ['daily_event', '2026-12-27T04:02:00Z', '午休时翻了几页剧本，阳光刚好落在窗边。'],
].map(([source, occurredAt, summary], index) => ({
  source,
  occurredAt,
  summary,
  entryId: 'item-' + index,
  withCharacterIds: [],
  ref: null,
}));
const removed = new Set<string>();
const demo = (window as Window & { demoSounds?: string[] }).demoSounds;
let fail = params.get('offline') === '1';
Object.assign(api, {
  restore: async () => session,
  session: () => session,
  ownerKey: () => `${activeUserId}:fixture`,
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
    const id = options.params?.characterId ?? CHAR_1;
    const role = namesById[id] ?? '未命名';
    const voice = samples.get(id);
    if (endpoint === IdentityEndpoints.me) return session.user;
    if (endpoint === EcologyEndpoints.get)
      return { eligible: true, enabled: false, characters: [] };
    if (endpoint === CharacterEndpoints.getProfile)
      return {
        characterId: id,
        name: role,
        avatar: {
          image: null,
          display: {
            avatarText: null,
            avatarPattern: 'flower',
            themeColor: null,
            supportColors: [],
          },
        },
      };
    if (endpoint === ContactsEndpoints.list) return { items: contacts };
    if (endpoint === TimelineEndpoints.listTimeline)
      return { items: episodes.filter((v) => !removed.has(v.entryId)), nextCursor: null };
    if (endpoint === TimelineEndpoints.removeEpisode) {
      removed.add(options.params!.episodeId!);
      return null;
    }
    if (endpoint === CharacterHighlightEndpoints.list) {
      if (fail) {
        fail = false;
        throw new ApiFailure('network_error', '请稍后重试', 0);
      }
      return { asOfDate: '2026-12-30', items: id === CHAR_1 ? news : [] };
    }
    if (endpoint === VoiceEndpoints.personalVoice) {
      if (missingFriends.has(id)) throw new ApiFailure('not_found', '好友不存在', 404);
      return { state: voiceState, sample: activeUserId === USER_ID ? (voice ?? null) : null };
    }
    if (endpoint === VoiceEndpoints.characterVoices) {
      if (missingFriends.has(id)) throw new ApiFailure('not_found', '好友不存在', 404);
      if (id === CHAR_2 || params.get('dedicated') === '0') {
        return {
          dedicatedVoiceId: null,
          items: [
            {
              voiceId: id + '-generic',
              name: '通用清音',
              tags: [],
              enabled: true,
              sampleMediaId: 'preview-generic',
              sampleUrl:
                demo?.[0] ??
                'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=',
            },
          ],
        };
      }
      const models = ['千问', 'MIMO'];
      return {
        dedicatedVoiceId: id + '-0',
        items: models.map((label, i) => ({
          voiceId: id + '-' + i,
          name: label + ' / ' + role,
          tags: ['legacy', 'clone'],
          enabled: true,
          sampleMediaId: 'preview-' + i,
          sampleUrl:
            demo?.[i] ??
            'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=',
        })),
      };
    }
    if (endpoint === VoiceEndpoints.previewPersonalVoice) {
      if (missingFriends.has(id)) throw new ApiFailure('not_found', '好友不存在', 404);
      if (!voice || voice.voiceId !== options.params?.voiceId || voiceState === 'unavailable')
        throw new ApiFailure('service_unavailable', '合成试听暂不可用', 503);
      if (forceSlowPreview) {
        await new Promise<void>((resolve) => Object.assign(window, { finishPreview: resolve }));
      }
      if (params.get('previewFail') === '1')
        throw new ApiFailure('service_unavailable', '合成试听暂不可用，请稍后重试', 503);
      return { audioBase64: PREVIEW_WAV_BASE64 };
    }
    if (endpoint === VoiceEndpoints.uploadPersonalVoice) {
      if (
        voice ||
        !options.file ||
        options.file.type !== 'audio/wav' ||
        (options.query as { authorization?: string })?.authorization !== 'adult_consent_v1'
      )
        throw Error('invalid voice upload');
      const ms = Math.round((options.file.size - 44) / 48);
      const created = {
        durationMs: ms,
        voiceId: id + '-personal',
        createdAt: OLD,
        sizeBytes: Math.round(ms * 6),
      };
      samples.set(id, created);
      return created;
    }
    if (endpoint === VoiceEndpoints.deletePersonalVoice) {
      if (voice?.voiceId === selected.get(id)) selected.delete(id);
      samples.delete(id);
      return null;
    }
    if (
      endpoint === CompanionEndpoints.getForCharacter ||
      endpoint === CompanionEndpoints.updateForCharacter
    ) {
      if (missingFriends.has(id)) throw new ApiFailure('not_found', '好友不存在', 404);
      if (options.body?.voiceId !== undefined) {
        if (params.get('slowWrite') === '1' && id === CHAR_1) {
          await new Promise<void>((resolve) => Object.assign(window, { finishRoleSave: resolve }));
          throw new ApiFailure('bad_request', '原角色已被移除', 400);
        }
        selected.set(id, options.body.voiceId as string | null);
      }
      return { voiceId: selected.get(id) ?? null };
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
    return {};
  },
});
function ReturnPage() {
  const location = useLocation();
  const draft = (location.state as { prefill?: string } | null)?.prefill;
  return (
    <main>
      <NavBar title={draft ? '聊天草稿' : '本地体验'} fallback={route} />
      <p className="panel">{draft ?? '预览只包含动态和声音两页。'}</p>
      <p className="hint">仅在此页面展示，不会发送。</p>
    </main>
  );
}
function PreviewRoutes() {
  const nav = useNavigate();
  const [, setAccountRev] = useState(0);
  Object.assign(window, {
    showRole: (id: string, page: string) => nav('/characters/' + id + '/' + page),
    showDemoNote: () => showToast('示例链接，未访问外部网站'),
    setFriendMissing: (id: string, missing: boolean) => {
      if (missing) missingFriends.add(id);
      else missingFriends.delete(id);
    },
    setSlowPreview: (slow: boolean) => {
      forceSlowPreview = slow;
    },
    switchAccount: (nextUserId: string) => {
      activeUserId = nextUserId;
      window.dispatchEvent(new CustomEvent('weiban:unauthenticated', { detail: nextUserId }));
      setAccountRev((n) => n + 1);
    },
  });
  return (
    <Routes>
      <Route path="/characters/:characterId/voice" element={<VoicePickerPage />} />
      <Route path="/characters/:characterId/voice/custom" element={<CustomVoicePage />} />
      <Route path="/characters/:characterId/timeline" element={<TimelinePage />} />
      <Route path="*" element={<ReturnPage />} />
    </Routes>
  );
}
createRoot(document.getElementById('root')!).render(
  <MemoryRouter initialEntries={[route]}>
    <AuthProvider>
      <ToastHost />
      <SnackbarHost />
      <ChatProvider>
        <div className="app-shell">
          <PreviewRoutes />
        </div>
      </ChatProvider>
    </AuthProvider>
  </MemoryRouter>,
);
