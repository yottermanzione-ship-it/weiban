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

  update(value?: T) {
    this.pending?.abort();
    this.pending = undefined;
    this.owner = api.ownerKey();
    this.value = value;
    this.expires = value === undefined ? 0 : Date.now() + TTL_MS;
    for (const listener of this.listeners) listener();
    if (value === undefined && this.listeners.size) this.refresh();
  }

  refresh() {
    const owner = api.ownerKey();
    if (owner === 'public') return;
    if (owner !== this.owner) {
      this.pending?.abort();
      this.owner = owner;
      this.pending = undefined;
      this.value = undefined;
      this.expires = 0;
    }
    if (this.pending || Date.now() < this.expires) return;
    const request = new AbortController();
    this.pending = request;
    void this.load(request.signal)
      .then((value) => {
        if (this.pending !== request || owner !== api.ownerKey()) return;
        this.pending = undefined;
        this.update(value);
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
  async (signal) => (await api.call(NewFriendsEndpoints.list, { signal })).unseenCount,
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
  window.addEventListener('weiban:update', (event) => {
    const update = (event as CustomEvent<BroadcastUpdate>).detail;
    if (update?.type === 'moments.badge_updated') {
      moments.update((update.data as { badge?: MomentsBadge } | undefined)?.badge);
    }
    if (update?.type === 'data.changed') {
      const section = (update.data as { section?: string } | undefined)?.section;
      if (section === 'new_friends') friends.update();
      if (section === 'role_requests') requests.update();
    }
  });
  window.addEventListener('weiban:role-requests-seen', () => requests.update());
  window.addEventListener('weiban:settings-updated', () => {
    moments.update();
    friends.update();
    requests.update();
  });
}

export function preloadNewFriendsBadge() {
  listen();
  friends.refresh();
}
export function announceMomentsSeen(badge: MomentsBadge) {
  moments.update(badge);
}
export function announceNewFriendsSeen() {
  friends.update(0);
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
