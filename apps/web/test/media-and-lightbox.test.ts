import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Message } from '@weiban/contracts';

const { apiCall, saveImageFileMock } = vi.hoisted(() => ({
  apiCall: vi.fn(),
  saveImageFileMock: vi.fn(),
}));

vi.mock('../src/data/client.js', () => ({
  api: {
    call: apiCall,
    ownerKey: () => 'user-1:session-1',
    peek: () => undefined,
    cached: async () => undefined,
  },
}));

vi.mock('../src/data/runtime-logs.js', () => ({
  runtimeLogs: { captureResourceFailure: vi.fn(), captureMicrophone: vi.fn() },
}));

vi.mock('../src/data/shell-files.js', () => ({
  saveImageFile: saveImageFileMock,
  isAndroidShell: () => false,
}));

vi.mock('../src/features/layer-history.js', () => ({
  useLayerHistory: () => {},
}));

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    createPortal: (node: unknown) => node,
  };
});

import {
  VoicePlayer,
  isIPhone,
  saveImage,
  isHoldToTalkCancelled,
  formatRecordElapsed,
  MediaImg,
} from '../src/features/media.js';
import { Lightbox, shouldTreatAsLightboxTap } from '../src/features/lightbox.js';

it('按住说话只在相对按下点上滑超过 72px 时取消，秒表按整秒显示', () => {
  for (const start of [230, 780]) {
    expect(isHoldToTalkCancelled(start, start + 80)).toBe(false);
    expect(isHoldToTalkCancelled(start, start - 72)).toBe(false);
    expect(isHoldToTalkCancelled(start, start - 73)).toBe(true);
  }
  expect([0, 998, 1000, 59_999, 60_000].map(formatRecordElapsed)).toEqual([
    '00:00',
    '00:00',
    '00:01',
    '00:59',
    '01:00',
  ]);
});

it('尚无链接时原图先展示加载提示，列表缩略图不显示大图提示', () => {
  const draw = (thumbnail: boolean) =>
    renderToStaticMarkup(createElement(MediaImg, { mediaId: 'waiting', thumbnail }));
  expect(draw(false)).toContain('正在加载原图');
  expect(draw(true)).not.toContain('正在加载原图');
});

function makeVoiceMessage(messageId: string, mediaId: string): Message {
  return {
    messageId,
    conversationId: 'conv-1',
    seq: 1,
    senderKind: 'character',
    senderParticipantId: 'p-char',
    status: 'normal',
    scope: 'normal',
    createdAt: '2026-12-16T00:00:00Z',
    recalledAt: null,
    clientMsgId: null,
    quote: null,
    labels: [],
    actionChoice: null,
    content: {
      type: 'voice',
      mediaId,
      durationMs: 5000,
      transcript: null,
    },
  };
}

let toasts: string[] = [];
let storage = new Map<string, string>();

beforeEach(() => {
  toasts = [];
  storage = new Map();
  apiCall.mockReset();
  saveImageFileMock.mockReset();
  const win = Object.assign(new EventTarget(), {
    setTimeout,
    clearTimeout,
    addEventListener: EventTarget.prototype.addEventListener,
    removeEventListener: EventTarget.prototype.removeEventListener,
    dispatchEvent: EventTarget.prototype.dispatchEvent,
  });
  win.addEventListener('weiban:toast', (event) => {
    toasts.push((event as CustomEvent<{ text: string }>).detail.text);
  });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', { body: {} });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('W-P1-6: GET /media/:id 挂起时仅处于 loading，500 失败后未读红点 100% 保留且不写 localStorage', async () => {
  let rejectMedia!: (err: Error) => void;
  apiCall.mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      rejectMedia = reject;
    }),
  );

  const player = new VoicePlayer();
  const msg = makeVoiceMessage('voice-msg-1', 'media-voice-1');

  const work = player.play(msg, () => undefined);
  expect(player.loading).toBe('voice-msg-1');
  expect(player.playing).toBeNull();
  expect(player.played.has('voice-msg-1')).toBe(false);
  expect(storage.get('weiban:voice-played')).toBeUndefined();

  rejectMedia(new Error('500 internal'));
  await work;

  expect(player.loading).toBeNull();
  expect(player.playing).toBeNull();
  expect(player.failed.has('voice-msg-1')).toBe(true);
  expect(player.played.has('voice-msg-1')).toBe(false);
  expect(storage.get('weiban:voice-played')).toBeUndefined();
  expect(toasts).toContain('语音加载失败，点击重试');
});

it('W-P1-6: audio.play() 被拦截或解码失败时保留未读红点，仅在 audio.play() 真正成功后清除红点', async () => {
  let playImpl: () => Promise<void> = () => Promise.reject(new Error('NotAllowedError'));
  class MockAudio {
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public src: string) {}
    pause() {}
    removeAttribute() {}
    load() {}
    play() {
      return playImpl();
    }
  }
  vi.stubGlobal('Audio', MockAudio);
  apiCall.mockResolvedValue({ url: 'https://cdn.test/voice.mp3', mimeType: 'audio/mpeg' });

  const player = new VoicePlayer();
  const msg = makeVoiceMessage('voice-msg-2', 'media-voice-2');

  await player.play(msg, () => undefined);
  expect(player.playing).toBeNull();
  expect(player.loading).toBeNull();
  expect(player.failed.has('voice-msg-2')).toBe(true);
  expect(player.played.has('voice-msg-2')).toBe(false);

  playImpl = () => Promise.resolve();
  await player.play(msg, () => undefined);
  expect(player.loading).toBeNull();
  expect(player.playing).toBe('voice-msg-2');
  expect(player.failed.has('voice-msg-2')).toBe(false);
  expect(player.played.has('voice-msg-2')).toBe(true);
  expect(JSON.parse(storage.get('weiban:voice-played') ?? '[]')).toContain('voice-msg-2');
});

it('W-P0-4: saveImage 拦截 4xx/5xx 与非 image/* 响应，仅对合法 image/* 触发保存', async () => {
  apiCall.mockResolvedValue({ url: 'https://cdn.test/pic.jpg', mimeType: 'image/jpeg' });
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);

  // 1) 403 JSON 错误响应：不得触发保存，提示失败
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify({ error: 'expired' }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    }),
  );
  await saveImage('media-img-403');
  expect(saveImageFileMock).not.toHaveBeenCalled();
  expect(toasts.at(-1)).toBe('保存失败，请稍后重试');

  // 2) 200 但 Content-Type 为 text/html：不得保存为损坏图片
  fetchMock.mockResolvedValueOnce(
    new Response('<html>error</html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }),
  );
  await saveImage('media-img-html');
  expect(saveImageFileMock).not.toHaveBeenCalled();
  expect(toasts.at(-1)).toBe('保存失败，请稍后重试');

  // 3) 200 且合法 image/jpeg：正常触发 saveImageFile
  saveImageFileMock.mockResolvedValueOnce('started');
  fetchMock.mockResolvedValueOnce(
    new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
      status: 200,
      headers: { 'content-type': 'image/jpeg' },
    }),
  );
  await saveImage('media-img-ok');
  expect(saveImageFileMock).toHaveBeenCalledTimes(1);
  const [blob, filename] = saveImageFileMock.mock.calls[0] as [Blob, string];
  expect(blob.type).toBe('image/jpeg');
  expect(filename).toBe('weiban-media-im.jpeg');
  expect(toasts.at(-1)).toBe('已发起保存');
});

it('W-P0-4: Lightbox 单击关闭仅认 <350ms 短按且排除 pointercancel；仅 iPhone 挂 ios-callout', () => {
  expect(shouldTreatAsLightboxTap({ moved: false, cancelled: false, heldMs: 120 })).toBe(true);
  expect(shouldTreatAsLightboxTap({ moved: false, cancelled: false, heldMs: 349 })).toBe(true);
  expect(shouldTreatAsLightboxTap({ moved: false, cancelled: false, heldMs: 350 })).toBe(false);
  expect(shouldTreatAsLightboxTap({ moved: false, cancelled: false, heldMs: 600 })).toBe(false);
  expect(shouldTreatAsLightboxTap({ moved: false, cancelled: true, heldMs: 100 })).toBe(false);
  expect(shouldTreatAsLightboxTap({ moved: true, cancelled: false, heldMs: 100 })).toBe(false);

  vi.stubGlobal('navigator', {
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
    platform: 'iPhone',
    maxTouchPoints: 5,
  });
  expect(isIPhone()).toBe(true);
  const iosHtml = renderToStaticMarkup(
    createElement(Lightbox, {
      items: [{ mediaId: 'm1' }],
      index: 0,
      onClose: () => {},
      hint: '长按图片保存',
    }),
  );
  expect(iosHtml).toContain('ios-callout');
  expect(iosHtml).toContain('长按图片保存');

  vi.stubGlobal('navigator', {
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l',
    maxTouchPoints: 5,
  });
  expect(isIPhone()).toBe(false);
  const androidHtml = renderToStaticMarkup(
    createElement(Lightbox, {
      items: [{ mediaId: 'm1' }],
      index: 0,
      onClose: () => {},
    }),
  );
  expect(androidHtml).not.toContain('ios-callout');
});
