/*
 * 公告与手动更新日志（契约 3.2；后端说明 docs/backend/announcements.md）。
 * 网页不再显示版本提示；打开应用与回到前台只读取未读公告。
 * 网页版本号 = 构建号 __WEB_BUILD__（vite.config.ts 注入，每次打包递增）。
 */
import { useEffect } from 'react';
import { ReleaseEndpoints } from '@weiban/contracts';
import { shellBuild, shellVersion } from '../data/device-info.js';
import { useRemote } from '../data/use-remote.js';
import { MenuGroup, MenuRow, NavBar } from './shell-kit.js';
import {
  WEB_BUILD,
  WEB_VERSION,
  loadAnnouncements,
  markAnnouncementsRead,
  releasePlatform as platform,
  ReleaseCenter,
  useAnnouncementState,
  useAnnouncementUnread,
} from './release-center.js';

export { WEB_BUILD, WEB_VERSION, markAnnouncementsRead, ReleaseCenter, useAnnouncementUnread };

// ---------- 页面 ----------

/** 我 › 设置 › 关于微伴。 */
export function AboutPage() {
  const unreadCount = useAnnouncementUnread();
  const androidVersion = shellVersion();
  const androidBuild = shellBuild();
  return (
    <main>
      <NavBar title="关于微伴" fallback="/settings" />
      <div className="coming-soon-body">
        <img className="brand-logo" src="/Icon-192.png" alt="" />
        <h2>微伴</h2>
        {androidVersion && (
          <p className="hint">
            安卓版 {androidVersion}
            {androidBuild ? `（构建 ${androidBuild}）` : ''}
          </p>
        )}
        <p className="hint">
          网页版本 {WEB_VERSION}（构建 {WEB_BUILD}）
        </p>
        <p className="hint">
          本应用使用小米 MiSans 字体。
          <a href="/assets/old-ui/fonts/MiSans-License.pdf">字体许可协议</a>
        </p>
      </div>
      <MenuGroup>
        <MenuRow to="/settings/announcements" label="公告" dot={unreadCount > 0} />
        <MenuRow to="/settings/release-notes" label="更新日志" />
      </MenuGroup>
    </main>
  );
}

export function AnnouncementsPage() {
  const { items, status, reads } = useAnnouncementState();
  const ids = items.filter((item) => !item.readAt).map((item) => item.announcementId);
  const needsCheck = ids.some((id) => reads.get(id)?.status === 'unknown');
  const canRetry = ids.filter((id) => {
    const status = reads.get(id)?.status;
    return status === 'rejected' || status === 'unread';
  });
  useEffect(() => {
    void loadAnnouncements();
  }, []);
  useEffect(() => {
    if (status === 'ready')
      void markAnnouncementsRead(items.filter((a) => !a.readAt).map((a) => a.announcementId));
  }, [items, status]);
  return (
    <main>
      <NavBar title="公告" fallback="/settings/about" />
      {status === 'error' && (
        <div className="empty">
          <p role="alert">公告加载失败</p>
          <button type="button" className="btn" onClick={() => void loadAnnouncements(true)}>
            重试
          </button>
        </div>
      )}
      {(status === 'idle' || (status === 'loading' && items.length === 0)) && (
        <div className="skeleton-row" role="status" />
      )}
      {status === 'ready' && items.length === 0 && <p className="empty">暂时没有公告</p>}
      {(needsCheck || canRetry.length > 0) && (
        <div className="empty">
          {needsCheck && (
            <>
              <p role="alert">已读结果未知，请先检查。</p>
              <button
                type="button"
                className="btn"
                disabled={status === 'loading'}
                onClick={() => void loadAnnouncements(true)}
              >
                检查已读状态
              </button>
            </>
          )}
          {canRetry.length > 0 && (
            <>
              <p role="alert">有公告仍未读。</p>
              <button
                type="button"
                className="btn"
                onClick={() => void markAnnouncementsRead(canRetry, true)}
              >
                重试标记已读
              </button>
            </>
          )}
        </div>
      )}
      <div className="menu-group">
        {items.map((item) => (
          <article key={item.announcementId} className="announcement-item">
            <strong>
              {item.pinned && <span className="tag">置顶</span>} {item.title}
            </strong>
            <small className="hint">
              {new Date(item.publishedAt).toLocaleDateString('zh-CN', {
                year: 'numeric',
                month: 'long',
                day: 'numeric',
              })}
            </small>
            <p>{item.body}</p>
          </article>
        ))}
      </div>
    </main>
  );
}

export function ReleaseNotesPage() {
  const notes = useRemote(ReleaseEndpoints.listReleaseNotes, {
    query: { platform, versionCode: WEB_BUILD },
  });
  return (
    <main>
      <NavBar title="更新日志" fallback="/settings/about" />
      {notes.error && <p role="alert">{notes.error}</p>}
      {notes.data?.items.length === 0 && <p className="empty">暂时没有更新日志</p>}
      <div className="menu-group">
        {notes.data?.items.map((note) => (
          <article key={note.releaseNoteId} className="announcement-item">
            <strong>
              {note.version}
              {note.title ? ` · ${note.title}` : ''}
            </strong>
            <small className="hint">{new Date(note.publishedAt).toLocaleDateString('zh-CN')}</small>
            <p>{note.body}</p>
          </article>
        ))}
      </div>
    </main>
  );
}
