/*
 * 公告状态与弹窗（契约 3.2；后端说明 docs/backend/announcements.md）。
 * 与 AboutPage / AnnouncementsPage / ReleaseNotesPage 分离，避免首屏主包引入设置子页。
 */
import { useEffect, useSyncExternalStore } from 'react';
import { AnnouncementEndpoints, type Announcement } from '@weiban/contracts';
import { useAuth } from '../app/auth.js';
import { api } from '../data/client.js';
import { Dialog } from './toast.js';

export const WEB_BUILD = __WEB_BUILD__;
export const WEB_VERSION = __WEB_VERSION__;
export const releasePlatform = 'web' as const;

type AnnouncementState = {
  items: Announcement[];
  unread: number;
  status: 'idle' | 'loading' | 'ready' | 'error';
};
const empty: AnnouncementState = { items: [], unread: 0, status: 'idle' };
const refreshIntervalMs = 15_000;
let state = empty;
let ownerKey = '';
let nextCheck = 0;
let submittingReads = new Map<string, string>();
let refreshReads: Map<string, string> | undefined;
const listeners = new Set<() => void>();
function emit() {
  for (const listener of listeners) listener();
}

export async function loadAnnouncements(retry = false) {
  const owner = api.ownerKey();
  if (owner === 'public' || document.visibilityState !== 'visible') return;
  if (ownerKey !== owner) {
    ownerKey = owner;
    state = empty;
    nextCheck = 0;
    submittingReads = new Map();
    refreshReads = undefined;
  }
  if (state.status === 'loading') return;
  if (!navigator.onLine) {
    if (state.status === 'idle') {
      state = { ...state, status: 'error' };
      emit();
    }
    return;
  }
  if (!retry && performance.now() < nextCheck) return;
  const overlappingReads = new Map(submittingReads);
  refreshReads = overlappingReads;
  state = { ...state, status: 'loading' };
  emit();
  try {
    const result = await api.call(AnnouncementEndpoints.listAnnouncements, {
      query: { platform: releasePlatform },
      networkOnly: true,
    });
    if (ownerKey !== owner || api.ownerKey() !== owner) return;
    // A list response can predate a read that was sent while it was in flight.
    let unread = result.unreadCount;
    const items = result.items.map((item) => {
      const readAt = overlappingReads.get(item.announcementId);
      if (item.readAt || !readAt) return item;
      unread--;
      return { ...item, readAt };
    });
    state = { items, unread: Math.max(0, unread), status: 'ready' };
  } catch {
    if (ownerKey !== owner || api.ownerKey() !== owner) return;
    state = { ...state, status: 'error' };
  } finally {
    if (refreshReads === overlappingReads) refreshReads = undefined;
  }
  nextCheck = performance.now() + refreshIntervalMs;
  emit();
}

export async function markAnnouncementsRead(ids: string[]) {
  if (ownerKey !== api.ownerKey()) return;
  const pending = ids.filter((id) => state.items.some((a) => a.announcementId === id && !a.readAt));
  if (pending.length === 0) return;
  const now = new Date().toISOString();
  const submitted = submittingReads;
  for (const id of pending) {
    submitted.set(id, now);
    refreshReads?.set(id, now);
  }
  state = {
    ...state,
    items: state.items.map((a) => (pending.includes(a.announcementId) ? { ...a, readAt: now } : a)),
    unread: Math.max(0, state.unread - pending.length),
  };
  emit();
  await api
    .call(AnnouncementEndpoints.markAnnouncementsRead, { body: { announcementIds: pending } })
    .catch(() => {})
    .finally(() => {
      for (const id of pending) submitted.delete(id);
    });
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useAnnouncementUnread() {
  return useAnnouncementState().unread;
}

export function useAnnouncementState() {
  return useSyncExternalStore(subscribe, () => (ownerKey === api.ownerKey() ? state : empty));
}

/** 挂在已登录的 Shell 里。 */
export function ReleaseCenter() {
  const { session } = useAuth();
  const sessionId = session?.session.sessionId;
  const { items } = useAnnouncementState();
  useEffect(() => {
    if (!sessionId) return;
    const refresh = () => void loadAnnouncements();
    refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [sessionId]);
  const [popup] = items
    .filter((a) => a.popup && !a.readAt)
    .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
  if (!popup) return null;
  return (
    <Dialog
      title={popup.title}
      actions={[
        {
          label: '知道了',
          tone: 'primary',
          onClick: () => {
            void markAnnouncementsRead([popup.announcementId]);
          },
        },
      ]}
    >
      <p className="announcement-body">{popup.body}</p>
    </Dialog>
  );
}
