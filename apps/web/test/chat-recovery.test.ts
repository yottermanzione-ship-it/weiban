import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  AuthResponse,
  ChatEndpoints,
  REPLY_QUIET_MS,
  SyncEndpoints,
  WsCloseCode,
} from '@weiban/contracts';
import {
  ApiFailure,
  freshSyncState,
  type ApiClient,
  type IndexedLocalStore,
  type LocalSyncState,
} from '@weiban/client-core';
import { ChatDriver, SYNC_POLL_CONNECTED_MS } from '../src/data/chat-driver.js';
import { syncHttp } from '../src/data/sync-http.js';

vi.mock('../src/data/runtime-logs.js', () => ({ runtimeLogs: { connection: vi.fn() } }));
const id = '11111111-1111-4111-8111-111111111111';
const session = AuthResponse.parse({
  user: {
    userId: id,
    username: 'recovery_fixture',
    role: 'user',
    profileCompleted: true,
    createdAt: '2026-11-05T00:00:00Z',
  },
  session: {
    sessionId: id,
    kind: 'app',
    token: 'synthetic-recovery-session'.padEnd(40, 'x'),
    expiresAt: '2027-01-01T00:00:00Z',
  },
});

/** 只替换传输，真实 ChatDriver + SyncRunner 处理状态；close 故意不完成，模拟握手卡住。 */
class Socket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: Socket[] = [];
  readyState = Socket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  throwOnCloseCode = false;
  constructor(_url: URL) {
    super();
    Socket.instances.push(this);
  }
  send(_data: string) {}
  close(code?: number, reason?: string) {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException(
        `Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`,
        'InvalidAccessError',
      );
    }
    if (code !== undefined && this.throwOnCloseCode) {
      throw new Error('forced close(code) failure');
    }
    this.closeCalls.push({ code, reason });
    this.readyState = Socket.CLOSING;
  }
  authenticated() {
    this.readyState = Socket.OPEN;
    this.onopen?.();
    this.onmessage?.({
      data: JSON.stringify({
        v: 1,
        type: 'auth.ok',
        data: {
          userId: id,
          sessionId: id,
          latestUpdateSeq: 0,
          minClientVersion: '2.0',
          serverTime: '2026-11-05T00:00:00Z',
        },
      }),
    });
  }
  closed(code = 1012) {
    this.readyState = Socket.CLOSED;
    this.onclose?.({ code });
    this.dispatchEvent(new Event('close'));
  }
}
let driver: ChatDriver;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-05T00:00:00Z'));
  Socket.instances = [];
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      location: { href: 'https://fixture.invalid/chat' },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    }),
  );
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal('navigator', { onLine: true });
});
afterEach(() => {
  driver?.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function start(outbox: LocalSyncState['outbox'] = []) {
  const state = { ...freshSyncState(), initialized: true, outbox };
  const call = vi.fn(async (_endpoint: unknown, _options?: { signal?: AbortSignal }) => ({
    latestUpdateSeq: 0,
  }));
  const forgetIf = vi.fn();
  const connection = vi.fn();
  const error = vi.fn();
  const owns = vi.fn(() => true);
  const api = { owns, call, forgetIf } as unknown as ApiClient;
  const saveChatState = vi.fn(async () => true);
  const store = {
    get: async () => state,
    savedOutbox: async () => [],
    saveChatState,
  } as unknown as IndexedLocalStore;
  driver = new ChatDriver(api, store, session, {
    state: () => {},
    connection,
    error,
    typing: () => {},
  });
  await driver.start();
  Socket.instances.at(-1)!.authenticated();
  await vi.advanceTimersByTimeAsync(1);
  expect(connection).toHaveBeenLastCalledWith(true);
  return { call, forgetIf, connection, error, owns, saveChatState };
}

it('前一条发送失败时，后面排队的消息不触发空写盘；其他会话仍在静默期结束后发送', async () => {
  const pending = {
    conversationId: id,
    body: { clientMsgId: id, content: { type: 'text' as const, text: 'fixture' } },
    failures: 0,
    retryAt: 0,
  };
  const { call, saveChatState } = await start([
    { ...pending, state: 'failed' },
    { ...pending, state: 'pending', body: { ...pending.body, clientMsgId: crypto.randomUUID() } },
  ]);
  saveChatState.mockClear();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(saveChatState.mock.calls.length).toBe(0);

  const otherRoom = crypto.randomUUID();
  call.mockImplementation(async (endpoint) => {
    if (endpoint === ChatEndpoints.sendBatch) return new Promise<never>(() => {});
    return { latestUpdateSeq: 0 };
  });
  await driver.dispatch({
    type: 'enqueue',
    conversationId: otherRoom,
    body: { ...pending.body, clientMsgId: crypto.randomUUID(), quietBatch: true },
    now: Date.now(),
  });
  const batches = () =>
    call.mock.calls.filter(([endpoint]) => endpoint === ChatEndpoints.sendBatch);
  await vi.advanceTimersByTimeAsync(REPLY_QUIET_MS - 1000);
  await driver.dispatch({ type: 'edit', conversationId: otherRoom, now: Date.now() });
  await vi.advanceTimersByTimeAsync(REPLY_QUIET_MS - 1);
  expect(batches()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(250);
  expect(batches()).toHaveLength(1);
  // 回执在途时，同一会话的下一条到期也不能绕过队首或反复写本机。
  await driver.dispatch({
    type: 'enqueue',
    conversationId: otherRoom,
    body: { ...pending.body, clientMsgId: crypto.randomUUID(), quietBatch: true },
    now: Date.now(),
  });
  saveChatState.mockClear();
  await vi.advanceTimersByTimeAsync(REPLY_QUIET_MS + 5000);
  expect(saveChatState.mock.calls.length).toBe(0);
  expect(batches()).toHaveLength(1);
});

it('前台鉴权成功 25 秒对账，后台和后台联网不轮询，重新可见立即补查一次', async () => {
  const { call } = await start();
  const reads = () => call.mock.calls.filter(([endpoint]) => endpoint === SyncEndpoints.getState);
  expect(reads()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(24_000);
  expect(reads()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(reads()).toHaveLength(2);
  Object.assign(document, { visibilityState: 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(61_000);
  expect(reads()).toHaveLength(2);
  Object.assign(document, { visibilityState: 'visible' });
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(1);
  expect(reads()).toHaveLength(3);
});

it('短暂切后台淘汰在途旧读，恢复事件只补查一次，迟到失败不影响新读', async () => {
  const { call, connection } = await start();
  call.mockClear();
  connection.mockClear();
  let rejectOld!: (error: Error) => void;
  let completeNew!: (state: { latestUpdateSeq: number }) => void;
  call
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectOld = reject;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeNew = resolve;
        }),
    );
  await vi.advanceTimersByTimeAsync(SYNC_POLL_CONNECTED_MS);
  const old = call.mock.calls[0]![1]!.signal!;
  expect(old.aborted).toBe(false);
  Object.assign(document, { visibilityState: 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(700);
  window.dispatchEvent(new Event('online'));
  expect(old.aborted).toBe(true);
  expect(call).toHaveBeenCalledTimes(1);
  Object.assign(document, { visibilityState: 'visible' });
  window.dispatchEvent(new Event('pageshow'));
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('online'));
  expect(call).toHaveBeenCalledTimes(2);
  const fresh = call.mock.calls[1]![1]!.signal!;
  rejectOld(new Error('obsolete'));
  await vi.advanceTimersByTimeAsync(1);
  expect(fresh.aborted).toBe(false);
  expect(connection).not.toHaveBeenCalledWith(false);
  completeNew({ latestUpdateSeq: 0 });
  await vi.advanceTimersByTimeAsync(1);
  window.dispatchEvent(new Event('pageshow'));
  expect(call).toHaveBeenCalledTimes(2);
  expect(connection).toHaveBeenLastCalledWith(true);
});

it('长连接因发布断开后，HTTP对账成功即恢复在线显示，不等新消息或刷新', async () => {
  const { connection, call } = await start();
  Socket.instances[0]!.closed();
  // 后续长连接尚未鉴权；状态序号没有变化，仍必须按成功的 HTTP 路径显示在线。
  await vi.advanceTimersByTimeAsync(5500);
  expect(
    call.mock.calls.filter(([endpoint]) => endpoint === SyncEndpoints.getState).length,
  ).toBeGreaterThan(1);
  expect(connection).toHaveBeenLastCalledWith(true);
});

it.each([400, 422])('整批收到 HTTP %i 后逐条隔离失败，保留原消息 ID', async (status) => {
  const rejected = {
    clientMsgId: crypto.randomUUID(),
    content: { type: 'text', text: '失败夹具' },
  } as const;
  const valid = {
    clientMsgId: crypto.randomUUID(),
    content: { type: 'text', text: '有效夹具' },
  } as const;
  const failure = new ApiFailure('bad_request', '夹具拒绝', status);
  const ack = { clientMsgId: valid.clientMsgId };
  const call = vi.fn(async (endpoint: unknown, options: { body: { clientMsgId?: string } }) => {
    if (endpoint === ChatEndpoints.sendBatch || options.body.clientMsgId === rejected.clientMsgId)
      throw failure;
    return ack;
  });
  const signal = new AbortController().signal;
  const results = await syncHttp(
    { call } as unknown as ApiClient,
    { type: 'send-batch', conversationId: id, items: [rejected, valid], more: false },
    signal,
  );
  expect(
    call.mock.calls.map(([endpoint, options]) => [endpoint, options.body.clientMsgId]),
  ).toEqual([
    [ChatEndpoints.sendBatch, undefined],
    [ChatEndpoints.sendMessage, rejected.clientMsgId],
    [ChatEndpoints.sendMessage, valid.clientMsgId],
  ]);
  expect(results).toMatchObject([
    { type: 'send.failed', clientMsgId: rejected.clientMsgId, httpStatus: status },
    { type: 'ack', ack },
  ]);
});

it('失去心跳且关闭握手不结束时主动换连接，迟到的旧连接不能退出账号', async () => {
  const { forgetIf } = await start();
  const previous = Socket.instances[0]!;
  await vi.advanceTimersByTimeAsync(52_000);
  expect(Socket.instances.length).toBeGreaterThan(1);
  const current = Socket.instances.at(-1)!;
  current.authenticated();
  previous.closed(WsCloseCode.unauthenticated);
  await vi.advanceTimersByTimeAsync(1);
  expect(forgetIf).not.toHaveBeenCalled();
});

it('后台暂停超过请求时限后，卡住的状态读取不会永久挡住后续对账', async () => {
  const { call, connection } = await start();
  let pendingSignal: AbortSignal | undefined;
  call.mockImplementationOnce((_endpoint, options) => {
    pendingSignal = options?.signal;
    // 模拟被冻结的请求尚未结算；驱动须放弃旧轮次，迟到回调也不能改新轮次。
    return new Promise(() => {});
  });
  await vi.advanceTimersByTimeAsync(SYNC_POLL_CONNECTED_MS);
  expect(pendingSignal?.aborted).toBe(false);
  const calls = call.mock.calls.length;
  await vi.advanceTimersByTimeAsync(25_000);
  expect(pendingSignal?.aborted).toBe(true);
  expect(call.mock.calls.length).toBeGreaterThan(calls);
  expect(connection).toHaveBeenLastCalledWith(true);
});

it('真正失效的登录和不兼容版本仍拦截，不借自动恢复绕过验证', async () => {
  const { forgetIf, error } = await start();
  Socket.instances[0]!.closed(WsCloseCode.unauthenticated);
  expect(forgetIf).toHaveBeenCalledWith({ userId: id, sessionId: id });
  driver.stop();
  const second = await start();
  Socket.instances.at(-1)!.closed(WsCloseCode.clientTooOld);
  expect(second.error).toHaveBeenCalledWith('请更新微伴后继续', 'fatal');
  expect(error).not.toHaveBeenCalled();
});

it('连续挂起请求被替换时明确离线，恢复后原页面重新上线', async () => {
  const { call, connection } = await start();
  Socket.instances[0]!.closed();
  call.mockImplementation(() => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(26_000);
  expect(connection).toHaveBeenLastCalledWith(false);
  call.mockResolvedValue({ latestUpdateSeq: 0 });
  await vi.advanceTimersByTimeAsync(21_000);
  expect(connection).toHaveBeenLastCalledWith(true);
});

it('超时旧轮次的迟到失败不会把已经恢复的页面改回离线', async () => {
  const { call, connection } = await start();
  call.mockClear();
  connection.mockClear();
  let rejectPrevious!: (error: Error) => void;
  let previousSignal: AbortSignal | undefined;
  call.mockImplementationOnce(
    (_, options) =>
      new Promise((_resolve, reject) => {
        previousSignal = options?.signal;
        rejectPrevious = reject;
      }),
  );
  await vi.advanceTimersByTimeAsync(SYNC_POLL_CONNECTED_MS);
  expect(previousSignal?.aborted).toBe(false);
  expect(call).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(previousSignal?.aborted).toBe(true);
  expect(call.mock.calls.map(([endpoint]) => endpoint)).toEqual([
    SyncEndpoints.getState,
    SyncEndpoints.getState,
  ]);
  await expect(call.mock.results[1]!.value).resolves.toEqual({ latestUpdateSeq: 0 });
  expect(connection).toHaveBeenCalledWith(false);
  expect(connection).toHaveBeenLastCalledWith(true);
  const notifications = connection.mock.calls.length;
  rejectPrevious(new Error('obsolete request'));
  await vi.advanceTimersByTimeAsync(1);
  expect(connection).toHaveBeenCalledTimes(notifications);
  expect(connection).toHaveBeenLastCalledWith(true);
});

it('更新接续失败后恢复聊天，即使旧连接没有完成关闭也能重新鉴权', async () => {
  await start();
  const count = Socket.instances.length;
  const pausing = driver.pause();
  await vi.advanceTimersByTimeAsync(1001);
  await pausing;
  driver.resume();
  await vi.advanceTimersByTimeAsync(1);
  expect(Socket.instances.length).toBe(count + 1);
});

it('从页面缓存唤醒时丢弃过期连接；退出归属后不重建旧账号的连接', async () => {
  const { owns, call } = await start();
  vi.setSystemTime(Date.now() + 60_000);
  window.dispatchEvent(new Event('pageshow'));
  await vi.advanceTimersByTimeAsync(1);
  expect(Socket.instances.length).toBe(2);
  Socket.instances[1]!.authenticated();
  owns.mockReturnValue(false);
  const calls = call.mock.calls.length;
  vi.setSystemTime(Date.now() + 60_000);
  window.dispatchEvent(new Event('pageshow'));
  await vi.advanceTimersByTimeAsync(1001);
  expect(Socket.instances.length).toBe(2);
  expect(call).toHaveBeenCalledTimes(calls);
});

it('W-P0-5: 收到非法 WS 帧时使用合规关闭码 4002 而不抛 InvalidAccessError，并在 close(4002) 失败时降级无参 close()', async () => {
  await start();
  const socket = Socket.instances.at(-1)!;
  expect(() => socket.onmessage?.({ data: '{not valid json' })).not.toThrow();
  expect(socket.closeCalls).toEqual([{ code: 4002, reason: 'invalid frame' }]);
  expect(socket.readyState).toBe(Socket.CLOSING);

  socket.closeCalls = [];
  socket.readyState = Socket.OPEN;
  socket.throwOnCloseCode = true;
  expect(() => socket.onmessage?.({ data: '{broken-again' })).not.toThrow();
  expect(socket.closeCalls).toEqual([{ code: undefined, reason: undefined }]);
  expect(socket.readyState).toBe(Socket.CLOSING);
});
