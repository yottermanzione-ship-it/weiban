import { useEffect, useSyncExternalStore } from 'react';
import {
  MomentsEndpoints,
  NewFriendsEndpoints,
  RoleRequestEndpoints,
  type MomentsBadge,
} from '@weiban/contracts';
import { api } from '../data/client.js';
import type { BroadcastUpdate } from '../data/updates.js';

const TTL_MS = 30_000;

/** 同一登录会话的底栏、通讯录和发现页共用。切页保留在途请求，推送或已读使旧轮次失效。 */
class Badge<T> {
  private owner = '';
  private lastSeq = -1;
  private revision = 0;
  private value?: T;
  private expires = 0;
  private pending?: AbortController;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly load: (signal: AbortSignal) => Promise<T>) {}

  snapshot = (): T | undefined => (this.owner === api.ownerKey() ? this.value : undefined);

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private selectOwner() {
    const owner = api.ownerKey();
    if (this.owner !== owner) {
      this.pending?.abort();
      this.pending = undefined;
      this.owner = owner;
      this.lastSeq = -1;
      this.revision++;
      this.value = undefined;
      this.expires = 0;
    }
    return owner;
  }

  // 实时消息和补拉可能交错。只比较同一会话、同一种角标的序号，过期重读也不重置。
  receive(seq?: number, value?: T) {
    if (this.selectOwner() === 'public') return;
    if (seq !== undefined) {
      if (seq <= this.lastSeq) return;
      this.lastSeq = seq;
    }
    this.update(value);
  }

  // 发起已读时取号。新推送、已完成的重读或另一次已读都会让旧回执失效。
  async markSeen(send: () => Promise<T | undefined>) {
    listen();
    const owner = this.selectOwner();
    if (owner === 'public') return;
    const revision = ++this.revision;
    const value = await send();
    if (owner !== api.ownerKey() || revision !== this.revision) return;
    this.update(value);
  }

  private update(value?: T, revision = this.revision) {
    // 更早发出的 GET 可以先展示，但不能让之后发起的已读失效。
    if (revision === this.revision) this.revision++;
    this.pending?.abort();
    this.pending = undefined;
    this.value = value;
    this.expires = value === undefined ? 0 : Date.now() + TTL_MS;
    for (const listener of this.listeners) listener();
    if (value === undefined && this.listeners.size) this.refresh();
  }

  refreshIfMounted() {
    if (this.listeners.size) this.refresh();
  }

  refresh() {
    const owner = this.selectOwner();
    if (owner === 'public' || document.visibilityState === 'hidden' || navigator.onLine === false)
      return;
    if (this.pending || Date.now() < this.expires) return;
    const request = new AbortController();
    const revision = this.revision;
    this.pending = request;
    void this.load(request.signal)
      .then((value) => {
        if (this.pending !== request || owner !== api.ownerKey()) return;
        this.pending = undefined;
        this.update(value, revision);
      })
      .catch(() => {
        if (this.pending === request) this.pending = undefined;
      });
  }
}

const moments = new Badge((signal) =>
  api.call(MomentsEndpoints.getBadge, { networkOnly: true, signal }),
);
const friends = new Badge(
  // 角标不把断网时的旧列表回退当成重新验证成功，列表页面仍可离线读取。
  async (signal) =>
    (await api.call(NewFriendsEndpoints.list, { signal, networkOnly: true })).unseenCount,
);
const requests = new Badge(
  async (signal) =>
    (
      await api.call(RoleRequestEndpoints.listMine, {
        query: { limit: 1 },
        networkOnly: true,
        signal,
      })
    ).unseenCount,
);

// 底栏在聊天中会卸载，订阅更新要覆盖这段时间，否则返回列表会把旧角标当成新数据。
let listening = false;
function listen() {
  if (listening) return;
  listening = true;
  const recover = () => {
    moments.refreshIfMounted();
    friends.refreshIfMounted();
    requests.refreshIfMounted();
  };
  window.addEventListener('online', recover);
  window.addEventListener('pageshow', recover);
  document.addEventListener('visibilitychange', recover);
  window.addEventListener('weiban:update', (event) => {
    const update = (event as CustomEvent<BroadcastUpdate>).detail;
    if (update?.type === 'moments.badge_updated') {
      moments.receive(
        update.updateSeq,
        (update.data as { badge?: MomentsBadge } | undefined)?.badge,
      );
    }
    if (update?.type === 'data.changed') {
      const section = (update.data as { section?: string } | undefined)?.section;
      if (section === 'new_friends') friends.receive(update.updateSeq);
      if (section === 'role_requests') requests.receive(update.updateSeq);
    }
  });
  window.addEventListener('weiban:role-requests-seen', () => requests.receive());
  window.addEventListener('weiban:settings-updated', () => {
    moments.receive();
    friends.receive();
    requests.receive();
  });
}

export function preloadNewFriendsBadge() {
  listen();
  friends.refresh();
}
export function markMomentsSeen(scope: 'posts' | 'interactions') {
  return moments.markSeen(() => api.call(MomentsEndpoints.markSeen, { body: { scope } }));
}
export function markNewFriendsSeen() {
  return friends.markSeen(async () => {
    await api.call(NewFriendsEndpoints.markSeen);
    return 0;
  });
}
export function markRoleRequestsSeen() {
  return requests.markSeen(async () => {
    await api.call(RoleRequestEndpoints.markAllSeen);
    return undefined;
  });
}
export function announceRoleRequestsSeen() {
  window.dispatchEvent(new Event('weiban:role-requests-seen'));
}

function useBadge<T>(badge: Badge<T>) {
  const owner = api.ownerKey();
  const data = useSyncExternalStore(badge.subscribe, badge.snapshot, badge.snapshot);
  useEffect(() => {
    listen();
    badge.refresh();
  }, [owner, badge]);
  return data;
}

export function useMomentsBadge() {
  return useBadge(moments);
}
export function useRoleRequestBadge() {
  return useBadge(requests) ?? 0;
}
export function useNewFriendsDot() {
  const count = useBadge(friends);
  const unseen = useRoleRequestBadge();
  return (count ?? 0) > 0 || unseen > 0;
}
