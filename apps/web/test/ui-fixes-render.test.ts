import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  BillingEndpoints,
  IdentityEndpoints,
  RoleRequestEndpoints,
  ScanPaymentEndpoints,
} from '@weiban/contracts';
import { freshSyncState, type LocalSyncState } from '@weiban/client-core';

const WEB_SRC = resolve(fileURLToPath(new URL('../src', import.meta.url)));

type RemoteStub = {
  data?: unknown;
  error: string;
  errorCode: string;
  loading: boolean;
  refresh: ReturnType<typeof vi.fn>;
};

const { remoteMap, authStub, chatStub, prefillStub } = vi.hoisted(() => ({
  remoteMap: new Map<unknown, RemoteStub>(),
  authStub: {
    session: {
      user: {
        userId: 'u-1',
        username: 'tester',
        role: 'user' as const,
        profileCompleted: false,
        createdAt: '2026-12-16T00:00:00Z',
      },
      session: {
        sessionId: 's-1',
        token: 't'.repeat(40),
        kind: 'app' as const,
        expiresAt: '2027-01-01T00:00:00Z',
      },
    },
    loading: false,
    onboarding: true,
    finishOnboarding: vi.fn(async () => true),
    accept: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    refreshUser: vi.fn(async () => {}),
  },
  chatStub: {
    state: null as unknown as LocalSyncState,
    online: true,
    error: '',
    errorFatal: false,
    dismissError: vi.fn(),
    typing: {},
    focus: vi.fn(),
    edit: vi.fn(),
    send: vi.fn(async () => {}),
    sendContent: vi.fn(async () => {}),
    retry: vi.fn(async () => {}),
    older: vi.fn(async () => false),
    clearHistory: vi.fn(async () => {}),
    synchronize: vi.fn(async () => {}),
    restoreHistory: vi.fn(async () => {}),
    assertOwner: vi.fn(),
  },
  prefillStub: {
    resolution: null as null | { prefill: { name: string; summary?: string } },
    loading: false,
    error: '',
  },
}));

vi.mock('../src/data/use-remote.js', () => ({
  useRemote: (endpoint: unknown) =>
    remoteMap.get(endpoint) ?? {
      data: undefined,
      error: '',
      errorCode: '',
      loading: false,
      refresh: vi.fn(),
    },
  friendlyError: (e: unknown) => (e instanceof Error ? e.message : '操作未完成，请稍后重试'),
}));

vi.mock('../src/app/auth.js', () => ({
  useAuth: () => authStub,
}));

vi.mock('../src/app/chat.js', () => ({
  useChat: () => chatStub,
  useCustomAvatar: () => undefined,
}));

vi.mock('../src/data/runtime-logs.js', () => ({
  runtimeLogs: {
    captureResourceFailure: vi.fn(),
    captureMicrophone: vi.fn(),
    connection: vi.fn(),
  },
}));

vi.mock('../src/data/client.js', () => ({
  api: {
    ownerKey: () => 'u-1:s-1',
    call: vi.fn(async () => ({})),
    owns: () => true,
    peek: () => undefined,
    cached: async () => undefined,
  },
  localStore: { get: async () => null },
}));

vi.mock('../src/features/site-search.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/features/site-search.js')>();
  return {
    ...actual,
    useCandidatePrefill: () => prefillStub,
  };
});

vi.mock('../src/features/release.js', () => ({
  useAnnouncementUnread: () => 0,
}));

vi.mock('../src/features/home-screen-guide.js', () => ({
  HomeScreenGuide: () => null,
}));

vi.mock('../src/features/web-update-panel.js', () => ({
  WebUpdatePanel: () => null,
}));

vi.mock('../src/features/history-recovery.js', () => ({
  HistoryRecoveryRow: () => null,
}));

vi.mock('../src/features/microphone-settings.js', () => ({
  MicrophoneSettingsRow: () => null,
}));

vi.mock('../src/features/support.js', () => ({
  SupportRow: () => null,
}));

vi.mock('../src/data/display-prefs.js', () => ({
  fontScales: [{ value: 1, label: '标准' }],
  getFontScale: () => 1,
  getScheme: () => 'light',
  getCharacterStatusVisible: () => true,
  setCharacterStatusVisible: vi.fn(),
  getReadReceiptVisible: () => true,
  setReadReceiptVisible: vi.fn(),
  setFontScale: vi.fn(),
  setScheme: vi.fn(),
}));

import { ProfilePage } from '../src/features/profile.js';
import { CharacterAvatar } from '../src/features/character-avatar.js';
import { matchesContactQuery } from '../src/features/contacts.js';
import { SelectField } from '../src/features/wheel-picker.js';
import { RoleRequestDetailPage, RoleRequestFormPage } from '../src/features/role-plaza.js';
import { formatScanCountdown } from '../src/features/scan-checkout.js';
import { RechargePage } from '../src/features/wallet.js';
import { NotificationSettingsPage, SettingsPage } from '../src/features/settings.js';
import { ConversationListPage } from '../src/features/conversation-list.js';
import { AchievementWatcher } from '../src/features/achievement-watcher.js';
import { clearOwnerDrafts, setChatDraft } from '../src/features/chat-drafts.js';
import { VirtualList } from '../src/features/virtual-list.js';
import { ChatComposer } from '../src/features/chat-composer.js';

beforeEach(() => {
  remoteMap.clear();
  clearOwnerDrafts();
  prefillStub.resolution = null;
  authStub.session.user.profileCompleted = false;
  chatStub.state = freshSyncState();
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setInterval, clearInterval }));
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 Chrome/126.0' });
});

afterEach(() => {
  clearOwnerDrafts();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('通讯录保留备注显示，同时能搜到本名、别名和大小写不同的关键词', () => {
  const fields = { remark: '小满同学', name: '微博昵称', aliases: ['原名', 'Mandy'] };
  for (const term of [' 小满 ', '微博', '原名', 'MANdy', '']) {
    expect(matchesContactQuery(term, fields)).toBe(true);
  }
  expect(matchesContactQuery('未命中', fields)).toBe(false);
  expect(matchesContactQuery('原名', { remark: '小满' })).toBe(false);
});

it('黄色头像保留深色文字，星形标记避开右上未读区', () => {
  const html = renderToStaticMarkup(
    createElement(CharacterAvatar, {
      id: 'role',
      size: 50,
      profile: {
        characterId: 'role',
        name: '晴',
        avatar: {
          image: null,
          display: {
            avatarText: null,
            avatarPattern: 'star',
            themeColor: null,
            supportColors: ['#FFFF00'],
          },
        },
      },
    }),
  );
  expect(html).toContain('#1F1A1D');
  expect(html).toContain('left:6px');
  expect(html).toContain('bottom:6px');
});

it('性别不填写也采用未填样式，选定性别后恢复普通文字', () => {
  const render = (value: string) =>
    renderToStaticMarkup(
      createElement(SelectField<string>, {
        value,
        emptyValue: 'unspecified',
        title: '性别',
        onChange: () => {},
        options: [
          { value: 'unspecified', label: '不填写' },
          { value: 'female', label: '女' },
        ],
      }),
    );
  expect(render('unspecified')).toContain('不填写');
  expect(render('unspecified')).toContain('picker-field empty');
  expect(render('female')).not.toContain('picker-field empty');
});

it('W-P0-1: 首次资料页冷缓存 GET /me/profile 失败时展示错误提示与「重新加载」重试按钮', () => {
  remoteMap.set(IdentityEndpoints.getProfile, {
    data: undefined,
    error: '服务器暂时不可用',
    errorCode: 'internal',
    loading: false,
    refresh: vi.fn(),
  });
  const html = renderToStaticMarkup(
    createElement(MemoryRouter, { initialEntries: ['/profile'] }, createElement(ProfilePage)),
  );
  expect(html).toContain('role="alert"');
  expect(html).toContain('服务器暂时不可用');
  expect(html).toContain('重新加载');
});

it('W-P0-3: 角色申请表单在 config 拉取失败时展示报错与重试按钮；详情页区分 not_found 与 500 错误', () => {
  remoteMap.set(RoleRequestEndpoints.getConfig, {
    data: undefined,
    error: '配置拉取失败',
    errorCode: 'internal',
    loading: false,
    refresh: vi.fn(),
  });
  const formHtml = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/role-requests/new'] },
      createElement(RoleRequestFormPage),
    ),
  );
  expect(formHtml).toContain('role="alert"');
  expect(formHtml).toContain('申请配置加载失败：配置拉取失败');
  expect(formHtml).toContain('重试');

  // 详情页：not_found -> 找不到这条申请
  remoteMap.set(RoleRequestEndpoints.get, {
    data: undefined,
    error: '不存在',
    errorCode: 'not_found',
    loading: false,
    refresh: vi.fn(),
  });
  const notFoundHtml = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/role-requests/req-404'] },
      createElement(
        Routes,
        null,
        createElement(Route, {
          path: '/role-requests/:requestId',
          element: createElement(RoleRequestDetailPage),
        }),
      ),
    ),
  );
  expect(notFoundHtml).toContain('找不到这条申请');
  expect(notFoundHtml).not.toContain('>重试<');

  // 详情页：500 / 网络错误 -> 加载失败 + 错误文案 + 重试按钮
  remoteMap.set(RoleRequestEndpoints.get, {
    data: undefined,
    error: '网络暂不可用，请稍后重试',
    errorCode: 'network_error',
    loading: false,
    refresh: vi.fn(),
  });
  const serverErrHtml = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/role-requests/req-500'] },
      createElement(
        Routes,
        null,
        createElement(Route, {
          path: '/role-requests/:requestId',
          element: createElement(RoleRequestDetailPage),
        }),
      ),
    ),
  );
  expect(serverErrHtml).toContain('role="alert"');
  expect(serverErrHtml).toContain('加载失败');
  expect(serverErrHtml).toContain('网络暂不可用，请稍后重试');
  expect(serverErrHtml).toContain('重试');
  expect(serverErrHtml).not.toContain('找不到这条申请');
});

it('W-P1-8: formatScanCountdown 精确格式化 mm:ss；RechargePage 在 scan 加载中禁用提交并展示 scan.error', () => {
  const base = Date.parse('2026-12-16T10:00:00Z');
  expect(formatScanCountdown('2026-12-16T10:09:05Z', base)).toEqual({
    remainingSec: 545,
    label: '09:05',
  });
  expect(formatScanCountdown('2026-12-16T09:59:00Z', base)).toEqual({
    remainingSec: 0,
    label: '00:00',
  });

  remoteMap.set(BillingEndpoints.getRechargeOptions, {
    data: {
      contactHint: '联系客服',
      tiers: [{ tierId: 't1', points: 1000, bonusPoints: 0, priceMicros: 10_000_000 }],
    },
    error: '',
    errorCode: '',
    loading: false,
    refresh: vi.fn(),
  });
  remoteMap.set(ScanPaymentEndpoints.options, {
    data: undefined,
    error: '',
    errorCode: '',
    loading: true,
    refresh: vi.fn(),
  });
  const loadingHtml = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/wallet/recharge'] },
      createElement(RechargePage),
    ),
  );
  expect(loadingHtml).toContain('正在确认支付方式…');
  expect(loadingHtml).not.toContain('联系管理员充值');

  remoteMap.set(ScanPaymentEndpoints.options, {
    data: undefined,
    error: '收款通道查询失败',
    errorCode: 'internal',
    loading: false,
    refresh: vi.fn(),
  });
  const errHtml = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/wallet/recharge'] },
      createElement(RechargePage),
    ),
  );
  expect(errHtml).toContain('role="alert"');
  expect(errHtml).toContain('收款通道查询失败');
  expect(errHtml).toContain('重试');
});

it('W-P1-7 & W-P1-9: 会话列表展示红色 [草稿] 前缀，VirtualList 在稳定 items/render 下正确渲染虚拟行', () => {
  chatStub.state = {
    ...freshSyncState(),
    initialized: true,
    conversations: [
      {
        conversationId: 'conv-draft',
        type: 'direct',
        title: null,
        contentScope: 'normal',
        participants: [
          {
            participantId: 'p-c',
            kind: 'character',
            refId: 'char-1',
            joinedAt: '2026-12-16T00:00:00Z',
          },
        ],
        lastSeq: 1,
        lastMessage: {
          messageId: 'm-1',
          seq: 1,
          senderParticipantId: 'p-c',
          text: '旧消息正文',
          createdAt: '2026-12-16T01:00:00Z',
        },
        unreadCount: 0,
        peerReadSeq: null,
        createdAt: '2026-12-16T00:00:00Z',
        updatedAt: '2026-12-16T01:00:00Z',
        state: {
          pinned: false,
          muted: false,
          hidden: false,
          clearedThroughSeq: 0,
          readSeq: 1,
          markedUnread: false,
        },
      },
    ],
  };
  setChatDraft('u-1:s-1', 'conv-draft', { text: '尚未发送的回复', quoteId: null });
  const listHtml = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/chat'] },
      createElement(AchievementWatcher, { children: createElement(ConversationListPage) }),
    ),
  );
  expect(listHtml).toContain('conv-draft-tag');
  expect(listHtml).toContain('[草稿]');
  expect(listHtml).toContain('尚未发送的回复');

  const renderSpy = vi.fn((item: { id: string }) => createElement('span', null, item.id));
  const items = [{ id: 'row-1' }, { id: 'row-2' }];
  const vlHtml = renderToStaticMarkup(
    createElement(VirtualList<{ id: string }>, {
      items,
      itemKey: (item) => item.id,
      label: '消息',
      render: renderSpy,
    }),
  );
  expect(vlHtml).toContain('row-1');
  expect(vlHtml).toContain('row-2');
  expect(renderSpy).toHaveBeenCalledTimes(2);
});

it('W-P1-10: 设置页可进入新消息通知，冷缓存 GET /me/notification-settings 失败时展示错误提示与重试按钮', () => {
  remoteMap.set(IdentityEndpoints.getNotificationSettings, {
    data: undefined,
    error: '通知接口 500 失败',
    errorCode: 'internal',
    loading: false,
    refresh: vi.fn(),
  });
  const menu = renderToStaticMarkup(
    createElement(MemoryRouter, { initialEntries: ['/settings'] }, createElement(SettingsPage)),
  );
  expect(menu).toContain('href="/settings/notifications"');
  expect(menu).toContain('新消息通知');
  const html = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/settings/notifications'] },
      createElement(NotificationSettingsPage),
    ),
  );
  expect(html).toContain('role="alert"');
  expect(html).toContain('通知设置读取失败');
  expect(html).toContain('通知接口 500 失败');
  expect(html).toContain('重试');
});

it('W-P1-7 & W-P1-9: ChatComposer 挂载自动恢复持久化草稿（含引用条），且 + 面板第 1 页前排包含语音通话与宠物', () => {
  setChatDraft('u-1:s-1', 'conv-restore', { text: '切走再回来保留的草稿', quoteId: 'm-quote' });
  const composerHtml = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/chat/conv-restore'] },
      createElement(ChatComposer, {
        composerRef: { current: null },
        conversationId: 'conv-restore',
        ownerKey: 'u-1:s-1',
        group: false,
        groupLocked: false,
        selecting: false,
        privateMode: false,
        panel: 'none',
        setPanel: vi.fn(),
        members: [],
        messages: [
          {
            messageId: 'm-quote',
            conversationId: 'conv-restore',
            seq: 1,
            senderKind: 'character',
            senderParticipantId: 'p-c',
            status: 'normal',
            scope: 'normal',
            createdAt: '2026-12-16T00:00:00Z',
            recalledAt: null,
            clientMsgId: null,
            quote: null,
            labels: [],
            actionChoice: null,
            content: { type: 'text', text: '被引用的原话' },
          },
        ],
        myNickname: '我',
        resolveSenderName: () => '林澈',
        displayName: () => '林澈',
        formatContent: (m) => (m.content?.type === 'text' ? m.content.text : ''),
        onEdit: vi.fn(),
        onSend: vi.fn(async () => {}),
        onSendSticker: vi.fn(),
        onSendVoice: vi.fn(),
        onModelGateBlock: () => false,
        onError: vi.fn(),
        onUserType: vi.fn(),
      }),
    ),
  );
  expect(composerHtml).toContain('切走再回来保留的草稿');
  expect(composerHtml).toContain('wx-quote-bar');
  expect(composerHtml).toContain('被引用的原话');
  expect(composerHtml).toContain('>发送<');

  // 校验私聊 + 面板排序：语音通话在第 1 页前排（第 3 格），宠物仍在第 1 页（前 8 格内）
  const chatSource = readFileSync(resolve(WEB_SRC, 'features/chat.tsx'), 'utf8');
  const directStart = chatSource.indexOf("label: '相册'");
  const directPlusSection = chatSource.slice(
    directStart,
    chatSource.indexOf("label: '位置'", directStart),
  );
  const labels = [...directPlusSection.matchAll(/label:\s*'([^']+)'/g)].map((m) => m[1]);
  const voiceIdx = labels.indexOf('语音通话');
  const petIdx = labels.indexOf('宠物');
  expect(voiceIdx).toBeGreaterThanOrEqual(0);
  expect(voiceIdx).toBeLessThan(4);
  expect(petIdx).toBeGreaterThanOrEqual(0);
  expect(petIdx).toBeLessThan(8);
  // 校验面板展开改用 setJumpNonce 而不是 setScrollTarget
  expect(chatSource).not.toContain('setScrollTarget({ key: lastRowKey');
});

it('W-P0-1 / W-P0-2 / W-P0-3 / W-P1-8: 关键交互防回退静态结构核验（覆写保护、SubPageLayer 报错、取消二次确认）', () => {
  const profileSrc = readFileSync(resolve(WEB_SRC, 'features/profile.tsx'), 'utf8');
  expect(profileSrc).toContain('initializedRef');
  expect(profileSrc).toContain("navigate('/discover?onboarding=1'");

  const contactsSrc = readFileSync(resolve(WEB_SRC, 'features/contacts.tsx'), 'utf8');
  const greetBlock = contactsSrc.slice(
    contactsSrc.indexOf("sheet === 'greet'"),
    contactsSrc.indexOf("sheet === 'avatar'"),
  );
  expect(greetBlock).toContain('role="alert"');
  expect(contactsSrc).toContain("sheet !== 'greet' && error");
  expect(contactsSrc).toContain("e.code === 'contact_limit_reached'");

  const scanSrc = readFileSync(resolve(WEB_SRC, 'features/scan-checkout.tsx'), 'utf8');
  expect(scanSrc).toContain('确认取消订单？');
  expect(scanSrc).toContain('如已付款请勿取消，可点查询到账');
  expect(scanSrc).toContain('visibilitychange');
  expect(scanSrc).toContain('复制金额');

  const rolePlazaSrc = readFileSync(resolve(WEB_SRC, 'features/role-plaza.tsx'), 'utf8');
  expect(rolePlazaSrc).toContain('补充资料（已预填）');
  expect(rolePlazaSrc).toContain('加载更多失败');
});
