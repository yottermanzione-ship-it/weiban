import {
  ChatEndpoints,
  GrowthEndpoints,
  ClientFrame,
  ServerFrame,
  SyncEndpoints,
  WS_PATH,
  WsCloseCode,
  CONTRACT_VERSION,
  type AuthResponse,
  type ClientSyncOperation,
} from '@weiban/contracts';
import {
  LocalSaveError,
  LocalSyncState,
  SyncRunner,
  freshSyncState,
  removeRetiredOfficialChats,
  linkedAbort,
  type ApiClient,
  type IndexedLocalStore,
} from '@weiban/client-core';
import { syncHttp } from './sync-http.js';
import { requirePhoneBinding } from './phone-binding.js';
import { announceUpdate } from './updates.js';
import { describeDevice } from './device-info.js';
/** 前台 WS 已鉴权时的兜底对账间隔（兼顾半开连接感知与 Q-043 时延边界）。 */
export const SYNC_POLL_CONNECTED_MS = 25_000;
/** 断连/重连恢复期间的快速对账间隔。 */
export const SYNC_POLL_DISCONNECTED_MS = 5_000;

export interface ChatDriverObserver {
  state(state: LocalSyncState): void;
  connection(online: boolean): void;
  typing(conversationId: string, participantId: string, active: boolean): void;
  /** fatal：同步已停止，需要重新打开；否则会自动恢复。 */
  error(message: string, kind?: 'fatal' | 'retry'): void;
}
export class ChatDriver {
  private runner: SyncRunner | null = null;
  private socket: WebSocket | null = null;
  private stopped = false;
  private paused = false;
  private authenticated = false;
  private replaced = false;
  private bootstrapping = false;
  private polling: AbortController | null = null;
  private syncFailures = 0;
  private restoring = false;
  private canSync = false;
  /**
   * U8：最近一次 runner 交给界面的状态（只读）。以前每 250ms 的 tick、补拉等待循环都读 runner.state，
   * 而 runner.state 每读一次就把整份本机聊天数据（全部消息、会话、联系人）深拷贝一遍，消息越多越卡。
   */
  private view: LocalSyncState | null = null;
  /** U8：上一次对账成功、引擎在线且没有中途离线过；为真时「服务器没有新内容」的轮询不必再走一遍对账。 */
  private upToDate = false;
  private focusId: string | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: number | undefined;
  private timer: number | undefined;
  private sendTimer: number | undefined;
  private sendAt: number | undefined;
  private lastPing = 0;
  private lastPong = 0;
  private openedAt = 0;
  private lastPoll = 0;
  private lifetime = new AbortController();
  private channel: BroadcastChannel | null = null;
  private readonly owner;
  private readonly key: string;
  private readonly historyPositions = new Map<string, { before: number; cursor: number }>();
  constructor(
    private readonly api: ApiClient,
    private readonly store: IndexedLocalStore,
    private readonly session: AuthResponse,
    private readonly observer: ChatDriverObserver,
  ) {
    this.owner = { userId: session.user.userId, sessionId: session.session.sessionId };
    this.key = `sync-state:${this.owner.userId}:${this.owner.sessionId}`;
  }
  get ownerKey(): string {
    return `${this.owner.userId}:${this.owner.sessionId}`;
  }
  async start(): Promise<void> {
    const parsed = LocalSyncState.safeParse(await this.store.get(this.key));
    if (this.stopped) return;
    const initial = parsed.success ? parsed.data : freshSyncState();
    const journal = await this.store.savedOutbox(this.owner);
    if (this.stopped) return;
    initial.outbox = Array.from(
      new Map(
        [...initial.outbox, ...journal].map((item) => [item.body.clientMsgId, item]),
      ).values(),
    );
    const previousOutbox = initial.outbox;
    const retired = removeRetiredOfficialChats(initial);
    // Migrate older single-record outboxes before a second tab can replace the legacy snapshot.
    if (
      (retired.size || initial.outbox.length) &&
      !(await this.store.saveChatState(
        this.owner,
        this.key,
        initial,
        retired.size ? previousOutbox.filter((item) => retired.has(item.conversationId)) : [],
      ))
    )
      return;
    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel('weiban-reply:' + this.ownerKey);
      this.channel.onmessage = (event) => {
        if (typeof event.data === 'string') this.edit(event.data, Date.now(), false);
      };
    }
    this.runner = new SyncRunner(initial, {
      save: (state) =>
        this.store.saveChatState(this.owner, this.key, state, this.view?.outbox ?? []),
      execute: (effect, signal) => syncHttp(this.api, effect, signal),
      changed: (state) => {
        this.view = state;
        this.scheduleSend();
        for (const id of this.announced.keys())
          if (!state.outbox.some((p) => p.conversationId === id)) this.announced.delete(id);
        for (const [id, pulse] of this.editPulses)
          if (Date.now() - pulse.at > 60_000) this.editPulses.delete(id);
        if (state.initialized) this.bootstrapping = false;
        this.observer.state(state);
      },
      failed: (error) => {
        if (this.stopped) return;
        this.syncFailures++;
        this.upToDate = false;
        // 只有真正写不进本机（IndexedDB）才停止同步并请用户处理；数据或网络问题自动重试。
        if (error instanceof LocalSaveError || this.runner?.active === false) {
          this.stop();
          this.observer.connection(false);
          this.observer.error(
            error instanceof LocalSaveError && error.quota
              ? '设备存储空间不足，聊天暂停保存。请清理空间后重新打开微伴'
              : '聊天没能保存到本机，请重新打开微伴',
            'fatal',
          );
          return;
        }
        this.bootstrapping = false;
        this.canSync = false;
        this.observer.connection(false);
        this.observer.error('同步暂未完成，将自动重试', 'retry');
        void this.runner?.dispatch({ type: 'offline' }).catch(() => {});
      },
    });
    this.view = this.runner.state;
    this.observer.state(this.view);
    this.connect();
    void this.poll();
    this.timer = window.setInterval(() => this.tick(), 1000);
    window.addEventListener('online', this.online);
    window.addEventListener('offline', this.offline);
    window.addEventListener('pageshow', this.online);
    document.addEventListener('visibilitychange', this.visibility);
  }
  stop(): void {
    this.channel?.close();
    this.channel = null;
    this.stopped = true;
    this.upToDate = false;
    this.lifetime.abort();
    this.runner?.stop();
    this.polling?.abort();
    this.polling = null;
    window.clearTimeout(this.reconnectTimer);
    this.scheduleSend();
    window.clearInterval(this.timer);
    this.releaseSocket();
    window.removeEventListener('online', this.online);
    window.removeEventListener('offline', this.offline);
    window.removeEventListener('pageshow', this.online);
    document.removeEventListener('visibilitychange', this.visibility);
  }
  async pause(): Promise<void> {
    this.paused = true;
    this.lifetime.abort();
    this.polling?.abort();
    this.polling = null;
    window.clearTimeout(this.reconnectTimer);
    this.scheduleSend();
    const socket = this.socket;
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        const done = () => {
          window.clearTimeout(timer);
          socket.removeEventListener('close', done);
          resolve();
        };
        const timer = window.setTimeout(done, 1000);
        socket.addEventListener('close', done);
        socket.close();
      });
    }
    // close() 只是开始关闭握手；不能让没有 close 回调的旧连接挡住 resume。
    this.releaseSocket();
    this.upToDate = false;
    await this.runner?.dispatch({ type: 'offline' });
  }
  resume(): void {
    if (this.stopped) return;
    this.paused = false;
    this.bootstrapping = false;
    this.lifetime = new AbortController();
    this.connect();
    void this.poll();
  }
  private readonly saving = new Map<string, { key: string; lastEdit: number }>();
  private readonly announced = new Map<string, string>();
  private readonly editPulses = new Map<string, { key: string; at: number }>();
  edit(conversationId: string, now = Date.now(), broadcast = true) {
    if (broadcast) this.channel?.postMessage(conversationId);
    const head = this.view?.outbox.find(
      (item) =>
        item.conversationId === conversationId && item.body.quietBatch && item.state === 'pending',
    );
    const transmitting = this.view?.outbox.find(
      (item) => item.conversationId === conversationId && item.state === 'sending',
    );
    const saving = this.saving.get(conversationId);
    if (saving) saving.lastEdit = now;
    const room = this.view?.conversations.find((c) => c.conversationId === conversationId);
    const lastUser = room?.lastMessage;
    const awaiting =
      lastUser &&
      room.participants.some(
        (p) => p.kind === 'user' && p.participantId === lastUser.senderParticipantId,
      ) &&
      (room.peerReadSeq ?? 0) < lastUser.seq;
    const key =
      head?.body.clientMsgId ??
      transmitting?.body.clientMsgId ??
      (awaiting ? lastUser.messageId : undefined);
    if (!key) return;
    const last = this.editPulses.get(conversationId);
    if (last?.key === key && now - last.at < 500) return;
    this.editPulses.set(conversationId, { key, at: now });
    // Cover keystrokes within the pulse interval even if the tab closes before the next tick.
    if (head) void this.dispatch({ type: 'edit', conversationId, now: now + 500 }).catch(() => {});
    if (awaiting || transmitting || this.announced.get(conversationId) !== key)
      this.signalBatch(conversationId, key);
  }
  private signalBatch(conversationId: string, batchKey: string) {
    this.announced.set(conversationId, batchKey);
    if (!this.stopped && this.api.owns(this.owner))
      void this.api
        .call(ChatEndpoints.recordEdit, {
          params: { conversationId },
          body: { batchKey },
          signal: this.lifetime.signal,
          networkOnly: true,
        })
        .catch(() => {});
  }
  async dispatch(operation: ClientSyncOperation): Promise<void> {
    const runner = this.runner;
    if (!runner || this.stopped || !runner.active) throw new Error('聊天尚未准备好');
    const saving =
      operation.type === 'enqueue' && operation.body.quietBatch
        ? { key: operation.body.clientMsgId, lastEdit: operation.now }
        : null;
    if (saving && operation.type === 'enqueue') this.saving.set(operation.conversationId, saving);
    try {
      await runner.dispatch(operation);
      if (saving && operation.type === 'enqueue' && saving.lastEdit > operation.now) {
        await runner.dispatch({
          type: 'edit',
          conversationId: operation.conversationId,
          now: saving.lastEdit,
        });
      }
    } finally {
      if (operation.type === 'enqueue' && this.saving.get(operation.conversationId) === saving)
        this.saving.delete(operation.conversationId);
    }
    if (!runner.active) throw new Error('聊天未保存，请重新打开微伴');
    if (operation.type === 'enqueue' && operation.body.quietBatch) {
      const head = this.view?.outbox.find(
        (item) => item.conversationId === operation.conversationId && item.state === 'pending',
      );
      if (head && this.announced.get(operation.conversationId) !== head.body.clientMsgId)
        this.signalBatch(operation.conversationId, head.body.clientMsgId);
    }
  }
  focus(conversationId: string | null): void {
    this.focusId = conversationId;
    this.presence();
    if (conversationId)
      void this.runner?.dispatch({ type: 'inspect', conversationId }).catch(() => {});
  }
  async older(id: string, beforeSeq: number): Promise<boolean> {
    const runner = this.runner;
    if (!runner || !runner.active || this.stopped || !this.api.owns(this.owner))
      throw new Error('聊天尚未准备好');
    const saved = this.historyPositions.get(id);
    let cursor = saved?.before === beforeSeq ? saved.cursor : beforeSeq;
    const cleared =
      this.view?.conversations.find((item) => item.conversationId === id)?.state
        .clearedThroughSeq ?? 0;
    for (let attempt = 0; attempt < 20 && cursor > cleared + 1; attempt++) {
      const page = await this.api.call(ChatEndpoints.listMessages, {
        params: { conversationId: id },
        query: { beforeSeq: cursor, limit: 50 },
        networkOnly: true,
        signal: this.lifetime.signal,
      });
      if (this.stopped || this.runner !== runner || !this.api.owns(this.owner))
        throw new Error('聊天会话已改变');
      await runner.history(id, cursor, page);
      if (!runner.active) throw new Error('聊天未保存，请检查本机存储后重试');
      const next = page.coverage?.fromSeq ?? Math.min(cursor, ...page.items.map((m) => m.seq));
      const more = page.hasMore && next > cleared + 1;
      // 空页也有扫描范围：继续往前，不能永远拿最早可见消息作为同一个游标重复请求。
      this.historyPositions.set(id, { before: beforeSeq, cursor: next });
      const visible = (this.view?.messages ?? []).some(
        (message) => message.conversationId === id && message.seq < beforeSeq,
      );
      if (visible || !more) {
        this.historyPositions.delete(id);
        return more;
      }
      if (!Number.isSafeInteger(next) || next <= 0 || next >= cursor)
        throw new Error('历史读取没有前进，请重试');
      cursor = next;
    }
    if (cursor <= cleared + 1) {
      this.historyPositions.delete(id);
      return false;
    }
    throw new Error('较早记录仍在读取，请点击重试继续');
  }
  /** 只在服务端已确认清除到这一序号后清理相同范围，本地不能再发第二个清空请求。 */
  async restartChat(id: string, characterId: string, throughSeq: number): Promise<void> {
    const runner = this.runner;
    if (!runner || this.stopped || !runner.active || !this.api.owns(this.owner))
      throw new Error('聊天尚未准备好');
    await this.api.call(GrowthEndpoints.restartChat, {
      params: { characterId },
      body: { conversationId: id, throughSeq, confirm: 'chat_and_familiarity' },
      networkOnly: true,
      signal: this.lifetime.signal,
    });
    if (this.stopped || this.runner !== runner || !this.api.owns(this.owner))
      throw new Error('聊天会话已改变');
    await runner.clearHistory(id, throughSeq);
    this.historyPositions.delete(id);
    if (!runner.active) throw new Error('服务器已重置，本机未同步，请重新打开微伴');
  }
  async clearHistory(id: string): Promise<void> {
    const runner = this.runner;
    if (!runner || this.stopped || !runner.active || !this.api.owns(this.owner))
      throw new Error('聊天尚未准备好');
    const confirmed = await this.api.call(ChatEndpoints.clearHistory, {
      params: { conversationId: id },
      networkOnly: true,
      signal: this.lifetime.signal,
    });
    if (this.stopped || this.runner !== runner || !this.api.owns(this.owner))
      throw new Error('聊天会话已改变');
    await runner.clearHistory(id, confirmed.clearedThroughSeq);
    if (!runner.active) throw new Error('聊天未保存，请重新打开微伴');
  }
  async restoreHistory(): Promise<void> {
    const runner = this.runner;
    if (
      !runner ||
      this.stopped ||
      this.paused ||
      !runner.active ||
      !this.api.owns(this.owner) ||
      !navigator.onLine
    )
      throw new Error('请联网后再恢复聊天记录');
    if (this.restoring || runner.isRebuilding) throw new Error('聊天记录正在同步，请稍后重试');
    this.restoring = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 30_000);
    const revision = runner.snapshotRevision,
      failures = this.syncFailures;
    try {
      // 中止旧网络回调，复用过期游标重建；保留待发消息和清除边界。
      this.upToDate = false;
      await runner.dispatch({ type: 'offline' });
      await runner.dispatch({ type: 'cursor.expired' });
      while (runner.snapshotRevision <= revision || runner.isRebuilding) {
        if (
          this.stopped ||
          this.paused ||
          this.runner !== runner ||
          !runner.active ||
          !navigator.onLine ||
          this.syncFailures !== failures ||
          !this.api.owns(this.owner) ||
          controller.signal.aborted
        )
          throw new Error('聊天记录恢复暂未完成，请联网后重试');
        await new Promise<void>((resolve) => window.setTimeout(resolve, 50));
      }
      await this.synchronize(controller.signal);
    } catch (error) {
      // 失败/超时终止本轮快照，下一次点击可真正重试，不留下重建锁。
      if (
        !this.stopped &&
        !this.paused &&
        this.runner === runner &&
        runner.active &&
        this.api.owns(this.owner)
      )
        await runner.dispatch({ type: 'offline' });
      throw error;
    } finally {
      window.clearTimeout(timer);
      controller.abort();
      this.restoring = false;
    }
  }
  async synchronize(signal: AbortSignal = this.lifetime.signal): Promise<void> {
    const runner = this.runner;
    if (!runner || this.stopped || this.paused || !runner.active || !this.api.owns(this.owner))
      throw new Error('聊天尚未准备好');
    const since = runner.lastUpdateSeq;
    const state = await this.api.call(SyncEndpoints.getState, {
      networkOnly: true,
      signal,
    });
    await this.reconnect(state.latestUpdateSeq, since);
    const deadline = Date.now() + 10_000;
    while (!this.view?.initialized || runner.lastUpdateSeq < state.latestUpdateSeq) {
      if (
        signal.aborted ||
        this.stopped ||
        this.paused ||
        !runner.active ||
        !this.api.owns(this.owner) ||
        Date.now() >= deadline
      )
        throw new Error('修改已在服务器提交，本机暂未同步，请联网后重试');
      await new Promise<void>((resolve) => window.setTimeout(resolve, 50));
    }
    if (
      this.stopped ||
      this.paused ||
      this.runner !== runner ||
      !runner.active ||
      !this.api.owns(this.owner)
    )
      throw new Error('聊天会话已改变');
  }
  private online = () => {
    this.replaced = false;
    this.connect();
    // 恢复时 online、pageshow、visibilitychange 可能连续触发，复用刚发出的读数。
    if (Date.now() - this.lastPoll >= 1000) void this.poll();
  };
  private retirePoll() {
    this.polling?.abort();
    this.polling = null;
    this.lastPoll = -Infinity;
  }
  private offline = () => {
    this.retirePoll();
    this.canSync = false;
    this.upToDate = false;
    this.bootstrapping = false;
    this.socket?.close();
    this.observer.connection(false);
    void this.runner?.dispatch({ type: 'offline' }).catch(() => {});
  };
  private visibility = () => {
    this.presence();
    if (document.visibilityState === 'hidden') {
      // 隐藏前的响应不能充当回到前台后的补查，也不应因主动取消而提示断网。
      this.retirePoll();
    } else if (document.visibilityState === 'visible') {
      this.online();
      if (this.focusId) this.focus(this.focusId);
    }
  };
  private presence(): void {
    this.send({
      v: 1,
      type: 'presence.focus',
      data: { conversationId: this.focusId, foreground: document.visibilityState === 'visible' },
    });
  }
  private send(frame: ClientFrame): void {
    if (this.authenticated && this.socket?.readyState === WebSocket.OPEN)
      this.socket.send(JSON.stringify(ClientFrame.parse(frame)));
  }
  private connect(): void {
    if (
      this.stopped ||
      this.paused ||
      this.replaced ||
      !navigator.onLine ||
      !this.api.owns(this.owner)
    )
      return;
    if (this.staleSocket(Date.now())) this.releaseSocket();
    if (this.socket) return;
    window.clearTimeout(this.reconnectTimer);
    const url = new URL(WS_PATH, window.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    this.socket = socket;
    let since = 0;
    this.authenticated = false;
    this.openedAt = Date.now();
    const current = () => !this.stopped && this.socket === socket;
    socket.onopen = () => {
      if (!current()) return;
      since = this.runner?.lastUpdateSeq ?? 0;
      socket.send(
        JSON.stringify(
          ClientFrame.parse({
            v: 1,
            type: 'auth',
            data: {
              token: this.session.session.token,
              contractVersion: CONTRACT_VERSION,
              device: describeDevice(),
              lastUpdateSeq: since,
            },
          }),
        ),
      );
    };
    socket.onmessage = (event) => {
      if (!current() || typeof event.data !== 'string') return;
      try {
        const frame = ServerFrame.parse(JSON.parse(event.data));
        switch (frame.type) {
          case 'auth.ok':
            if (
              frame.data.userId !== this.owner.userId ||
              frame.data.sessionId !== this.owner.sessionId
            ) {
              socket.close();
              return;
            }
            this.authenticated = true;
            this.reconnectAttempt = 0;
            runtimeLogs.connection(true);
            this.lastPong = this.lastPing = Date.now();
            this.presence();
            void this.reconnect(frame.data.latestUpdateSeq, since).catch(() => {});
            break;
          case 'pong':
            this.lastPong = Date.now();
            break;
          case 'update':
            if (this.authenticated && this.api.owns(this.owner)) {
              announceUpdate(frame.data);
              void this.runner?.dispatch({ type: 'update', update: frame.data }).catch(() => {});
            }
            break;
          case 'typing':
            if (this.authenticated)
              this.observer.typing(
                frame.data.conversationId,
                frame.data.participantId,
                frame.data.state === 'start',
              );
            break;
          case 'error':
            if (frame.data.code === 'unauthenticated') void this.api.forgetIf(this.owner);
            break;
          default:
            break;
        }
      } catch {
        try {
          socket.close(4002, 'invalid frame');
        } catch {
          socket.close();
        }
      }
    };
    socket.onerror = () => {
      if (current()) socket.close();
    };
    socket.onclose = (event) => {
      if (!current()) return;
      this.socket = null;
      this.authenticated = false;
      // 实时连接只是加速通道；HTTP 已能对账和发送时，不能仅因 WS 断开显示整页断网。
      if (!this.canSync) this.observer.connection(false);
      if (this.paused) return;
      if (event.code === WsCloseCode.unauthenticated) {
        this.observer.connection(false);
        void this.api.forgetIf(this.owner);
        return;
      }
      if (event.code === WsCloseCode.phoneBindingRequired) {
        // 不依赖下一次状态查询。即使手机网络在这一刻中断，也不能重连或清空原会话。
        if (this.api.owns(this.owner)) requirePhoneBinding(this.owner);
        this.stop();
        return;
      }
      if (event.code === WsCloseCode.clientTooOld) {
        this.observer.connection(false);
        this.observer.error('请更新微伴后继续', 'fatal');
        this.stop();
        return;
      }
      if (event.code === WsCloseCode.replaced) {
        this.replaced = true;
        return;
      }
      this.scheduleReconnect();
    };
  }
  private staleSocket(now: number): boolean {
    return Boolean(
      this.socket &&
      (this.socket.readyState === WebSocket.CLOSING ||
        this.socket.readyState === WebSocket.CLOSED ||
        (!this.authenticated && now - this.openedAt > 12_000) ||
        (this.authenticated && now - this.lastPong > 45_000)),
    );
  }
  private releaseSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.authenticated = false;
    if (!socket) return;
    // 放弃旧连接的所有回调；迟到的鉴权/关闭不能影响新连接或新账号。
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    socket.close();
  }
  private scheduleReconnect(): void {
    if (this.stopped || this.paused || this.replaced || !navigator.onLine) return;
    window.clearTimeout(this.reconnectTimer);
    const seconds = [0.5, 1, 2, 4, 8, 10][Math.min(this.reconnectAttempt++, 5)]!;
    runtimeLogs.connection(false, this.reconnectAttempt);
    this.reconnectTimer = window.setTimeout(
      () => this.connect(),
      seconds * 1000 * (0.8 + Math.random() * 0.4),
    );
  }
  /** since：读到 seq 时本机的游标；排队期间被推送超过的读数不算服务器倒退。 */
  private async reconnect(seq: number, since: number): Promise<void> {
    if (!this.runner || this.stopped || this.paused || !navigator.onLine || this.bootstrapping)
      return;
    this.bootstrapping = !this.view?.initialized;
    const lifetime = this.lifetime;
    await this.runner.reconnect(seq, since, Date.now());
    if (!this.stopped && !this.paused && this.lifetime === lifetime && this.api.owns(this.owner)) {
      this.upToDate = this.runner.active;
      this.canSync = true;
      this.scheduleSend();
      this.observer.connection(true);
    }
  }
  private async poll(): Promise<void> {
    if (
      document.visibilityState === 'hidden' ||
      this.stopped ||
      this.paused ||
      !navigator.onLine ||
      this.bootstrapping ||
      !this.api.owns(this.owner)
    )
      return;
    if (this.polling) {
      if (Date.now() - this.lastPoll < 20_000) return;
      // 浏览器挂起时请求定时器也可能暂停。按墙上时间放弃过期轮次，恢复后立即再试。
      this.polling.abort();
      // 轮次先被取消后，其 catch 会按过期回调忽略；必须在这里登记断网，
      // 否则每20秒替换一次挂起请求，界面与发件队列会永远沿用上一次“在线”。
      this.upToDate = false;
      this.canSync = false;
      this.observer.connection(false);
      void this.runner?.dispatch({ type: 'offline' }).catch(() => {});
    }
    const polling = new AbortController();
    this.polling = polling;
    const current = () =>
      this.polling === polling &&
      !polling.signal.aborted &&
      !this.stopped &&
      !this.paused &&
      this.api.owns(this.owner);
    this.lastPoll = Date.now();
    const since = this.runner?.lastUpdateSeq ?? 0;
    const cancellation = linkedAbort([this.lifetime.signal, polling.signal]);
    try {
      const state = await this.api.call(SyncEndpoints.getState, {
        networkOnly: true,
        signal: cancellation.signal,
      });
      if (!current()) return;
      /*
       * U8：服务器没有新内容（序号没涨，或只是排队期间被实时推送超过的过时读数）且上次对账成功时，
       * 不再走 reconnect：那一趟要把整份本机数据复制几遍、整份写回 IndexedDB、再通知界面整页重画，
       * 频繁轮询时，滑动列表时正好撞上就卡一下（实测每次 50～140ms 长任务）。到期的待发消息由 tick 照常发出。
       * 读数比 since 还小（服务器真倒退）、有待合并的更新、还没初始化时照旧对账。
       */
      const runner = this.runner;
      if (
        runner &&
        this.upToDate &&
        this.canSync &&
        this.view?.initialized &&
        this.view.pendingUpdates.length === 0 &&
        !runner.isRebuilding &&
        state.latestUpdateSeq >= since &&
        state.latestUpdateSeq <= runner.lastUpdateSeq
      ) {
        this.observer.connection(true);
        return;
      }
      await this.reconnect(state.latestUpdateSeq, since);
    } catch {
      if (current()) {
        this.upToDate = false;
        this.canSync = false;
        this.observer.connection(false);
        this.bootstrapping = false;
        // 已知服务不可用时暂停发件队列；恢复后沿用原消息编号补发。
        await this.runner?.dispatch({ type: 'offline' }).catch(() => {});
      }
    } finally {
      cancellation.dispose();
      if (this.polling === polling) this.polling = null;
    }
  }
  /** 只在可发送的队首到期时唤醒。每次状态提交（包括编辑、回执和重试）都重新核对期限。 */
  private scheduleSend(): void {
    const runner = this.runner;
    const due =
      runner?.active && this.canSync && navigator.onLine && !this.stopped && !this.paused
        ? runner.nextSendAt
        : undefined;
    if (due === this.sendAt) return;
    window.clearTimeout(this.sendTimer);
    this.sendAt = due;
    if (due === undefined || !runner) return;
    this.sendTimer = window.setTimeout(
      () => {
        this.sendAt = undefined;
        if (
          this.stopped ||
          this.paused ||
          !this.canSync ||
          !navigator.onLine ||
          !this.api.owns(this.owner)
        )
          return;
        void runner.dispatch({ type: 'tick', now: Date.now() }).catch(() => {});
      },
      Math.min(2_147_483_647, Math.max(0, due - Date.now())),
    );
  }
  private tick(): void {
    if (this.stopped || this.paused) return;
    const now = Date.now();
    if (document.visibilityState !== 'hidden') {
      const interval =
        this.authenticated && this.canSync && !this.polling
          ? SYNC_POLL_CONNECTED_MS
          : SYNC_POLL_DISCONNECTED_MS;
      if (now - this.lastPoll >= interval) void this.poll();
    }
    if (this.staleSocket(now)) {
      this.releaseSocket();
      this.scheduleReconnect();
    }
    if (this.authenticated) {
      if (now - this.lastPing >= 25_000) {
        this.lastPing = now;
        this.send({ v: 1, type: 'ping', data: {} });
        this.presence();
      }
    }
  }
}
import { runtimeLogs } from './runtime-logs.js';
