/*
 * 公告状态与弹窗（契约 3.2；后端说明 docs/backend/announcements.md）。
 * 与 AboutPage / AnnouncementsPage / ReleaseNotesPage 分离，避免首屏主包引入设置子页。
 */
import { useEffect, useSyncExternalStore } from 'react';
import { AnnouncementEndpoints, type Announcement } from '@weiban/contracts';
import { ApiFailure } from '@weiban/client-core';
import { useAuth } from '../app/auth.js';
import { api } from '../data/client.js';
import { AnnouncementDialog as Dialog } from './initial-prompts.js';

export const WEB_BUILD = __WEB_BUILD__;
export const WEB_VERSION = __WEB_VERSION__;
export const releasePlatform = 'web' as const;

type ReadAttempt = { revision: string; readAt?: string };
type ReadState = {
  status: 'sending' | 'rejected' | 'unknown' | 'unread';
  dismissed?: boolean;
};
type AnnouncementState = {
  items: Announcement[];
  unread: number;
  status: 'idle' | 'loading' | 'ready' | 'error';
  reads: ReadonlyMap<string, ReadState>;
};
const empty: AnnouncementState = { items: [], unread: 0, status: 'idle', reads: new Map() };
const refreshIntervalMs = 15_000;
let state = empty;
let ownerKey = '';
let nextCheck = 0;
let submittingReads = new Map<string, ReadAttempt>();
let refreshReads: Map<string, ReadAttempt> | undefined;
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
    if (state.status === 'idle' || retry) {
      state = { ...state, status: 'error' };
      emit();
    }
    return;
  }
  if (!retry && performance.now() < nextCheck) return;
  const overlappingReads = new Map(submittingReads);
  const readsAtStart = state.reads;
  refreshReads = overlappingReads;
  state = { ...state, status: 'loading' };
  emit();
  try {
    const result = await api.call(AnnouncementEndpoints.listAnnouncements, {
      query: { platform: releasePlatform },
      networkOnly: true,
    });
    if (ownerKey !== owner || api.ownerKey() !== owner) return;
    // An overlapping list can predate a successful write. Keep the server's state
    // for pending or failed writes and when the announcement revision has changed.
    let unread = result.unreadCount;
    const reads = new Map(state.reads);
    const items = result.items.map((item) => {
      const id = item.announcementId;
      const attempt = overlappingReads.get(id);
      const current = reads.get(id);
      if (item.readAt) {
        // A reset may arrive while our write is still pending.
        if (current?.status === 'sending') reads.set(id, { status: 'sending' });
        else reads.delete(id);
      } else if (attempt?.readAt && attempt.revision === item.updatedAt) {
        reads.delete(id);
        unread--;
        return { ...item, readAt: attempt.readAt };
      } else {
        // Edits and temporary absence from the list do not resolve a read attempt.
        // A newer revision overlapping a 204 needs a fresh read, since it may be a reset.
        if (!current && attempt?.readAt) reads.set(id, { status: 'unknown' });
        else if (current?.status === 'unknown' && readsAtStart.get(id)?.status === 'unknown')
          reads.set(id, { ...current, status: 'unread' });
      }
      return item;
    });
    state = { items, unread: Math.max(0, unread), status: 'ready', reads };
  } catch {
    if (ownerKey !== owner || api.ownerKey() !== owner) return;
    state = { ...state, status: 'error' };
  } finally {
    if (refreshReads === overlappingReads) refreshReads = undefined;
  }
  nextCheck = performance.now() + refreshIntervalMs;
  emit();
}

export async function markAnnouncementsRead(ids: string[], retry = false) {
  const owner = ownerKey;
  if (owner !== api.ownerKey()) return;
  const selected = new Set(ids);
  const pending = state.items.filter((item) => {
    const id = item.announcementId;
    if (item.readAt || !selected.has(id) || submittingReads.has(id)) return false;
    const read = state.reads.get(id);
    return !read || (retry && (read.status === 'rejected' || read.status === 'unread'));
  });
  if (!pending.length) return;
  const submitted = submittingReads;
  const pendingIds = new Set(pending.map((item) => item.announcementId));
  const reads = new Map(state.reads);
  for (const { announcementId: id, updatedAt: revision } of pending) {
    const attempt: ReadAttempt = { revision };
    submitted.set(id, attempt);
    refreshReads?.set(id, attempt);
    reads.set(id, { status: 'sending', dismissed: reads.get(id)?.dismissed });
  }
  state = { ...state, reads };
  emit();
  let failure: 'rejected' | 'unknown' | undefined;
  try {
    await api.call(AnnouncementEndpoints.markAnnouncementsRead, {
      body: { announcementIds: pending.map((item) => item.announcementId) },
    });
  } catch (error) {
    failure =
      error instanceof ApiFailure &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408
        ? 'rejected'
        : 'unknown';
  }
  if (submittingReads !== submitted || api.ownerKey() !== owner) return;
  const settled = new Map(state.reads);
  const now = new Date().toISOString();
  for (const id of pendingIds) {
    const read = settled.get(id);
    if (read?.status !== 'sending') continue;
    if (!failure) submitted.get(id)!.readAt = now;
    settled.set(id, failure ? { ...read, status: failure } : { status: 'unknown' });
  }
  let unread = state.unread;
  const items = state.items.map((item) => {
    const id = item.announcementId;
    if (!pendingIds.has(id)) return item;
    if (item.readAt) {
      settled.delete(id);
      return item;
    }
    const attempt = submitted.get(id);
    if (!attempt?.readAt || attempt.revision !== item.updatedAt) return item;
    settled.delete(id);
    unread--;
    return { ...item, readAt: attempt.readAt };
  });
  for (const id of pendingIds) submitted.delete(id);
  state = { ...state, items, unread: Math.max(0, unread), reads: settled };
  emit();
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
  const { items, reads, status } = useAnnouncementState();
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
    .filter((a) => a.popup && !a.readAt && !reads.get(a.announcementId)?.dismissed)
    .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
  if (!popup) return null;
  const id = popup.announcementId;
  const read = reads.get(id);
  const unknown = read?.status === 'unknown';
  const failed = read && read.status !== 'sending';
  return (
    <Dialog
      title={popup.title}
      actions={[
        {
          label: unknown ? '检查已读状态' : failed ? '重试标记已读' : '知道了',
          tone: 'primary',
          busy: read?.status === 'sending' || (unknown && status === 'loading'),
          onClick: () => {
            if (unknown) void loadAnnouncements(true);
            else void markAnnouncementsRead([id], true);
          },
        },
        ...(failed
          ? [
              {
                label: '稍后',
                onClick: () => {
                  if (ownerKey !== api.ownerKey() || state.reads.get(id) !== read) return;
                  state = {
                    ...state,
                    reads: new Map(state.reads).set(id, { ...read, dismissed: true }),
                  };
                  emit();
                },
              },
            ]
          : []),
      ]}
    >
      <p className="announcement-body">{popup.body}</p>
      {failed && (
        <p role="alert">
          {unknown ? '已读结果未知，请先检查。' : '公告仍未读，可重试或稍后处理。'}
        </p>
      )}
      {unknown && status === 'error' && <p role="alert">暂时无法检查已读状态</p>}
    </Dialog>
  );
}
