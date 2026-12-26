import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clearChatDraft,
  clearOwnerDrafts,
  draftPreviewText,
  getChatDraft,
  setChatDraft,
  subscribeChatDrafts,
} from '../src/features/chat-drafts.js';
import { clearListScroll, readListScroll, saveListScroll } from '../src/features/route-scroll.js';

const { localStoreGet, owns, forgetIf } = vi.hoisted(() => ({
  localStoreGet: vi.fn(),
  owns: vi.fn(() => true),
  forgetIf: vi.fn(async (_owner: unknown) => {
    window.dispatchEvent(new Event('weiban:unauthenticated'));
    return true;
  }),
}));

vi.mock('../src/data/client.js', () => ({
  localStore: { get: localStoreGet },
  api: { ownerKey: () => 'u1:s1', owns, forgetIf },
}));

vi.mock('../src/data/display-prefs.js', () => ({
  refreshThemeColor: vi.fn(),
}));

import { uploadMedia } from '../src/data/upload.js';

let store = new Map<string, string>();

beforeEach(() => {
  store = new Map();
  clearOwnerDrafts();
  clearListScroll();
  localStoreGet.mockReset();
  owns.mockClear();
  forgetIf.mockClear();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  });
});

afterEach(() => {
  clearOwnerDrafts();
  clearListScroll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('W-P1-7: 聊天草稿按 ownerKey + conversationId 持久化 text 与 quoteId 并严格隔离', () => {
  const notified = vi.fn();
  const unsub = subscribeChatDrafts(notified);
  try {
    setChatDraft('userA:sess1', 'conv-1', { text: '未发出的草稿', quoteId: 'msg-9' });
    expect(notified).toHaveBeenCalledTimes(1);
    expect(getChatDraft('userA:sess1', 'conv-1')).toEqual({
      text: '未发出的草稿',
      quoteId: 'msg-9',
    });
    expect(draftPreviewText(getChatDraft('userA:sess1', 'conv-1'))).toBe('未发出的草稿');

    // 不同会话 / 不同账号严格隔离
    expect(getChatDraft('userA:sess1', 'conv-2')).toBeNull();
    expect(getChatDraft('userB:sess2', 'conv-1')).toBeNull();

    // 验证写入了 sessionStorage（模拟刷新恢复）
    const persisted = store.get('weiban:chat-drafts:userA:sess1');
    expect(persisted).toBeTruthy();
    expect(JSON.parse(persisted!)).toEqual({
      'conv-1': { text: '未发出的草稿', quoteId: 'msg-9' },
    });

    // 清空草稿后从内存和 sessionStorage 同步移除
    clearChatDraft('userA:sess1', 'conv-1');
    expect(getChatDraft('userA:sess1', 'conv-1')).toBeNull();
    expect(store.get('weiban:chat-drafts:userA:sess1')).toBeUndefined();
  } finally {
    unsub();
  }
});

it('W-P1-7: 会话列表虚拟滚动位置按路由键保存与恢复', () => {
  saveListScroll('userA:sess1:/chat', 900);
  expect(readListScroll('userA:sess1:/chat')).toBe(900);
  expect(readListScroll('userB:sess2:/chat')).toBe(0);

  saveListScroll('userA:sess1:/chat', -20);
  expect(readListScroll('userA:sess1:/chat')).toBe(0);

  saveListScroll('userA:sess1:/chat', 420);
  clearListScroll('userA:sess1:/chat');
  expect(readListScroll('userA:sess1:/chat')).toBe(0);
});

it('W-P1-7: uploadMedia 遇到 401 时派发 weiban:unauthenticated，500 不派发', async () => {
  const validSession = {
    user: {
      userId: '11111111-1111-4111-8111-111111111111',
      username: 'upload_user',
      role: 'user',
      profileCompleted: true,
      createdAt: '2026-12-16T00:00:00Z',
    },
    session: {
      sessionId: '22222222-2222-4222-8222-222222222222',
      token: 'x'.repeat(40),
      kind: 'app',
      expiresAt: '2027-01-01T00:00:00Z',
    },
  };
  localStoreGet.mockResolvedValue(validSession);

  const win = new EventTarget();
  const unauthenticated = vi.fn();
  win.addEventListener('weiban:unauthenticated', unauthenticated);
  vi.stubGlobal('window', win);

  let nextStatus = 401;
  let nextEvent: 'load' | 'timeout' | 'error' = 'load';
  let nonJson = false;
  let calls = 0;
  class MockXHR {
    status = 0;
    responseText = '';
    timeout = 0;
    upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    onabort: (() => void) | null = null;
    open() {}
    setRequestHeader() {}
    abort() {}
    send() {
      calls++;
      this.status = nextStatus;
      this.responseText = nonJson
        ? '<html>fixture</html>'
        : JSON.stringify({
            error: {
              code: nextStatus === 401 ? 'unauthenticated' : 'internal_error',
              message: 'fail',
              requestId: 'fixture',
            },
          });
      queueMicrotask(() => this[`on${nextEvent}`]?.());
    }
  }
  vi.stubGlobal('XMLHttpRequest', MockXHR);

  await expect(
    uploadMedia('chat_image', new Blob(['img'], { type: 'image/png' })),
  ).rejects.toMatchObject({ code: 'unauthenticated', status: 401 });
  expect(unauthenticated).toHaveBeenCalledTimes(1);
  expect(forgetIf).toHaveBeenCalledWith({
    userId: validSession.user.userId,
    sessionId: validSession.session.sessionId,
  });

  nextStatus = 500;
  await expect(
    uploadMedia('chat_image', new Blob(['img'], { type: 'image/png' })),
  ).rejects.toMatchObject({ code: 'internal_error', status: 500, outcomeUnknown: true });
  nextStatus = 401;
  nonJson = true;
  await expect(uploadMedia('chat_image', new Blob())).rejects.toMatchObject({
    code: 'invalid_response',
    status: 401,
  });
  expect(unauthenticated).toHaveBeenCalledTimes(1);

  nextEvent = 'timeout';
  await expect(uploadMedia('chat_image', new Blob())).rejects.toMatchObject({
    code: 'timeout',
    status: 0,
    outcomeUnknown: true,
  });
  nextEvent = 'error';
  vi.stubGlobal('navigator', { onLine: true });
  await expect(uploadMedia('chat_image', new Blob())).rejects.toMatchObject({
    code: 'no_response',
    status: 0,
    outcomeUnknown: true,
  });
  const cancellation = new AbortController();
  cancellation.abort();
  await expect(
    uploadMedia('chat_image', new Blob(), { signal: cancellation.signal }),
  ).rejects.toMatchObject({ code: 'request_cancelled', outcomeUnknown: false });
  expect(calls).toBe(5);
});

it('boot-splash: 进度条宽度与百分比文字逐帧严格同步，且保留 MIN_MS=1300 不提前消失', async () => {
  vi.useFakeTimers();
  let now = 400;
  vi.stubGlobal('performance', { now: () => now });

  const fill = {
    style: { width: '0%' },
    getBoundingClientRect: () => ({ width: 57 }), // 57 / 190 = 30%
  };
  const bar = { getBoundingClientRect: () => ({ width: 190 }) };
  const text = { textContent: '' };
  const classes = new Set<string>();
  let removed = false;
  const rootEl = {
    classList: {
      add: (c: string) => classes.add(c),
      has: (c: string) => classes.has(c),
    },
    querySelector: (selector: string) => {
      if (selector === '.boot-bar-fill') return fill;
      if (selector === '.boot-bar') return bar;
      if (selector === '.boot-bar-text') return text;
      return null;
    },
    removeAttribute: vi.fn(),
    setAttribute: vi.fn(),
    inert: false,
    remove: () => {
      removed = true;
    },
  };

  let nextFrame: ((t: number) => void) | null = null;
  vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => {
    nextFrame = cb;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    nextFrame = null;
  });
  vi.stubGlobal('window', {
    setTimeout,
    clearTimeout,
    matchMedia: () => ({ matches: false }),
  });
  vi.stubGlobal('document', {
    getElementById: (id: string) => (id === 'boot-splash' ? rootEl : null),
    documentElement: { removeAttribute: vi.fn() },
    body: { removeAttribute: vi.fn() },
  });

  const splash = await import('../src/app/boot-splash.js');
  splash.takeOverSplash();
  expect(fill.style.width).toBe('30.0%');
  expect(text.textContent).toBe('30%');

  splash.finishBoot(false);
  // 刚调用 finishBoot 时文字与进度条同步动画，绝不出现「30% 进度条 + 100% 文字」脱节
  expect(fill.style.width).toBe('30.0%');
  expect(text.textContent).toBe('30%');

  // 推进半程动画：宽度与文字保持同步一致
  now = 510;
  const frame = nextFrame as ((t: number) => void) | null;
  frame?.(now);
  const widthNum = Math.round(Number.parseFloat(fill.style.width));
  const textNum = Number.parseInt(text.textContent, 10);
  expect(widthNum).toBe(textNum);
  expect(widthNum).toBeGreaterThan(30);
  expect(widthNum).toBeLessThan(100);

  // 未满 MIN_MS=1300（当前 400 + 800 = 1200ms）时绝不淡出移除
  await vi.advanceTimersByTimeAsync(800);
  expect(classes.has('boot-out')).toBe(false);
  expect(removed).toBe(false);

  // 满 MIN_MS=1300 后补满 100% 并淡出移除
  await vi.advanceTimersByTimeAsync(200);
  expect(fill.style.width).toBe('100.0%');
  expect(text.textContent).toBe('100%');
  expect(classes.has('boot-out')).toBe(true);
  await vi.advanceTimersByTimeAsync(360);
  expect(removed).toBe(true);
});
