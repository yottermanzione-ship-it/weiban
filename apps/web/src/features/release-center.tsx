/*
 * 公告状态与弹窗（契约 3.2；后端说明 docs/backend/announcements.md）。
 * 与 AboutPage / AnnouncementsPage / ReleaseNotesPage 分离，避免首屏主包引入设置子页。
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { AnnouncementEndpoints, type Announcement } from '@weiban/contracts';
import { api } from '../data/client.js';
import { AnnouncementDialog as Dialog } from './initial-prompts.js';

export const WEB_BUILD = __WEB_BUILD__;
export const WEB_VERSION = __WEB_VERSION__;
export const releasePlatform = 'web' as const;

let announcements: Announcement[] = [];
let unread = 0;
const listeners = new Set<() => void>();
function emit() {
  for (const listener of listeners) listener();
}

export async function loadAnnouncements() {
  const result = await api.call(AnnouncementEndpoints.listAnnouncements, {
    query: { platform: releasePlatform },
    networkOnly: true,
  });
  announcements = result.items;
  unread = result.unreadCount;
  emit();
  return result.items;
}

export async function markAnnouncementsRead(ids: string[]) {
  const pending = ids.filter((id) =>
    announcements.some((a) => a.announcementId === id && !a.readAt),
  );
  if (pending.length === 0) return;
  const now = new Date().toISOString();
  announcements = announcements.map((a) =>
    pending.includes(a.announcementId) ? { ...a, readAt: now } : a,
  );
  unread = Math.max(0, unread - pending.length);
  emit();
  await api
    .call(AnnouncementEndpoints.markAnnouncementsRead, { body: { announcementIds: pending } })
    .catch(() => {});
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useAnnouncementUnread() {
  return useSyncExternalStore(subscribe, () => unread);
}

export function useAnnouncementList() {
  return useSyncExternalStore(subscribe, () => announcements);
}

type Popup = { kind: 'announcement'; item: Announcement };

/** 挂在已登录的 Shell 里。 */
export function ReleaseCenter() {
  const [queue, setQueue] = useState<Popup[]>([]);
  const run = useCallback(async () => {
    const next: Popup[] = [];
    try {
      const items = await loadAnnouncements();
      for (const item of items
        .filter((a) => a.popup && !a.readAt)
        .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt)))
        next.push({ kind: 'announcement', item });
    } catch {
      // 网络暂不可用时静默跳过，下次回到前台再查
    }
    setQueue((current) => {
      const key = (p: Popup) => p.item.announcementId;
      const seen = new Set(current.map(key));
      return [...current, ...next.filter((p) => !seen.has(key(p)))];
    });
  }, []);
  useEffect(() => {
    void run();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void run();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [run]);
  const popup = queue[0];
  if (!popup) return null;
  const dismiss = () => setQueue((q) => q.slice(1));
  return (
    <Dialog
      title={popup.item.title}
      actions={[
        {
          label: '知道了',
          tone: 'primary',
          onClick: () => {
            void markAnnouncementsRead([popup.item.announcementId]);
            dismiss();
          },
        },
      ]}
    >
      <p className="announcement-body">{popup.item.body}</p>
    </Dialog>
  );
}
