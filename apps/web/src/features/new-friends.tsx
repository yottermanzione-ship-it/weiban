import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { NewFriendsEndpoints, RoleRequestEndpoints, type NewFriendItem } from '@weiban/contracts';
import { useChat } from '../app/chat.js';
import { api } from '../data/client.js';
import { useCharacterNames } from '../data/character-names.js';
import { useRemote, friendlyError } from '../data/use-remote.js';
import { useUpdates } from '../data/updates.js';
import { CharacterAvatar } from './character-avatar.js';
import { OldIcon } from './old-icons.js';
import { StatusTag } from './role-plaza.js';
import { markNewFriendsSeen, useNewFriendsDot } from './tab-badges.js';
import { NavBar, MenuGroup, MenuRow, GroupHeader, LongPressMenu } from './shell-kit.js';
import { SwipeRow } from './swipe-row.js';
import { showToast } from './toast.js';

export { useNewFriendsDot };

/*
 * 新的朋友（CHR-04、CHR-05；social-l4.md 第 4 节）。
 * 数据来自 GET /contacts/new-friends（L4 后端收尾补上），「不感兴趣」「已看过」「删除记录」都在服务器，多设备同步；
 * 收到 data.changed(new_friends) 重新拉取。
 * 删除只调用 NewFriendsEndpoints.remove（仅隐藏记录），绝不删除通讯录好友关系。
 */

function isNewFriendsChange(update: { type: string; data?: unknown }) {
  return (
    update.type === 'data.changed' &&
    (update.data as { section?: string } | undefined)?.section === 'new_friends'
  );
}

/** 「新的朋友」列表（随 data.changed 刷新）。 */
export function useNewFriends() {
  const remote = useRemote(NewFriendsEndpoints.list);
  const { refresh } = remote;
  useUpdates((update) => {
    if (isNewFriendsChange(update)) refresh();
  });
  return remote;
}

function RoleRequestsSection() {
  const requests = useRemote(RoleRequestEndpoints.listMine, {
    query: { limit: 5 },
    networkOnly: true,
  });
  useUpdates((update) => {
    if (
      update.type === 'data.changed' &&
      (update.data as { section?: string })?.section === 'role_requests'
    )
      requests.refresh();
  });
  return (
    <section>
      <MenuGroup>
        <MenuRow
          to="/plaza"
          chevron={false}
          right={<OldIcon name="wechat/search" size={21} className="ink-muted" />}
          label="搜索角色"
          subtitle="搜名字、绰号都可以；搜不到可以申请制作"
        />
        {requests.loading && !requests.data && (
          <MenuRow label="正在读取申请…" chevron={false} disabled />
        )}
        {requests.data?.items.map((item) => (
          <MenuRow
            key={item.requestId}
            to={`/role-requests/${item.requestId}`}
            label={item.roleName}
            subtitle={item.adminMessage || `提交于 ${item.createdAt.slice(0, 10)}`}
            value={<StatusTag status={item.status} />}
            dot={item.unseen}
          />
        ))}
        <MenuRow
          to="/role-requests"
          label="我的制作申请"
          subtitle={requests.data?.items.length === 0 ? '还没有制作申请' : '查看全部申请与进度'}
        />
      </MenuGroup>
      {requests.error && (
        <div role="alert" className="page-note">
          <p>{requests.error}</p>
          <button onClick={requests.refresh}>重试</button>
        </div>
      )}
    </section>
  );
}

const statusText: Record<string, string | null> = {
  can_add: null,
  pending: '等待中',
  added: '已添加',
  dismissed: '已忽略',
};

export function NewFriendsPage() {
  const navigate = useNavigate();
  const { state } = useChat();
  const remote = useNewFriends();
  const [removed, setRemoved] = useState<string[]>([]);
  const [swiped, setSwiped] = useState<string | null>(null);
  const [menuTarget, setMenuTarget] = useState<{
    item: NewFriendItem;
    at: { x: number; y: number };
  } | null>(null);
  const [error, setError] = useState('');
  const removing = useRef(new Set<string>());
  useEffect(() => {
    void markNewFriendsSeen().catch(() => {});
  }, []);
  const items = (remote.data?.items ?? []).filter((item) => !removed.includes(item.itemId));
  const names = useCharacterNames(
    items.flatMap((item) =>
      item.recommenderCharacterId
        ? [item.characterId, item.recommenderCharacterId]
        : [item.characterId],
    ),
  );
  const nameOf = (id: string) =>
    state.contacts.find((c) => c.characterId === id)?.remark || names[id] || '角色';
  const recent = Date.now() - 3 * 86400000;
  const groups: Array<[string, NewFriendItem[]]> = [
    ['近三天', items.filter((r) => new Date(r.createdAt).getTime() >= recent)],
    ['更早', items.filter((r) => new Date(r.createdAt).getTime() < recent)],
  ];
  function remove(item: NewFriendItem) {
    if (removing.current.has(item.itemId)) return;
    removing.current.add(item.itemId);
    setError('');
    setSwiped((current) => (current === item.itemId ? null : current));
    setMenuTarget((current) => (current?.item.itemId === item.itemId ? null : current));
    setRemoved((list) => (list.includes(item.itemId) ? list : [...list, item.itemId]));
    // 仅调用 NewFriendsEndpoints.remove 删除列表记录，绝不调用通讯录删除接口，不影响好友关系。
    void api
      .call(NewFriendsEndpoints.remove, { params: { itemId: item.itemId } })
      .then(() => {
        remote.refresh();
      })
      .catch((e) => {
        setRemoved((list) => list.filter((id) => id !== item.itemId));
        setSwiped(null);
        const message = friendlyError(e);
        setError(message);
        showToast(message, 2500, 'error');
      })
      .finally(() => {
        removing.current.delete(item.itemId);
      });
  }
  return (
    <main>
      <NavBar title="新的朋友" fallback="/contacts" />
      <RoleRequestsSection />
      <GroupHeader>新的朋友</GroupHeader>
      {error && (
        <p role="alert" className="notice-bar">
          {error}
        </p>
      )}
      {remote.loading && !remote.data && (
        <p role="status" className="empty">
          正在读取…
        </p>
      )}
      {remote.error && !remote.data && (
        <div className="empty">
          <p>加载失败</p>
          <button onClick={remote.refresh}>重试</button>
        </div>
      )}
      {remote.data && items.length === 0 && (
        <div className="empty">
          <p>还没有新朋友</p>
          <p className="hint">TA 的朋友们会通过名片介绍给你</p>
        </div>
      )}
      {groups.map(
        ([label, list]) =>
          list.length > 0 && (
            <section key={label}>
              <h2 className="group-label">{label}</h2>
              <div className="panel rows new-friends-rows">
                {list.map((item) => {
                  const status = statusText[item.status] ?? null;
                  const ref = item.recommenderCharacterId;
                  const to = `/characters/${item.characterId}${ref ? `?ref=${ref}` : ''}`;
                  const who = nameOf(item.characterId);
                  return (
                    <SwipeRow
                      key={item.itemId}
                      open={swiped === item.itemId}
                      othersOpen={swiped !== null && swiped !== item.itemId}
                      onOpenChange={(open) => setSwiped(open ? item.itemId : null)}
                      onCloseOthers={() => setSwiped(null)}
                      onLongPress={(at) => {
                        setSwiped(null);
                        setMenuTarget({ item, at });
                      }}
                      actions={[
                        {
                          label: '删除',
                          ariaLabel: `删除 ${who} 的新朋友记录`,
                          kind: 'delete',
                          onClick: () => remove(item),
                        },
                      ]}
                    >
                      <div
                        className="friend-row"
                        onKeyDown={(event) => {
                          if (
                            event.key === 'ContextMenu' ||
                            (event.shiftKey && event.key === 'F10')
                          ) {
                            event.preventDefault();
                            const rect = event.currentTarget.getBoundingClientRect();
                            setSwiped(null);
                            setMenuTarget({
                              item,
                              at: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
                            });
                          }
                        }}
                      >
                        <Link to={to} className="role-row grow-link" draggable={false}>
                          <CharacterAvatar id={item.characterId} size={48} />
                          <span className="conversation-copy">
                            <span>{who}</span>
                            <small>
                              {item.kind === 'card_recommendation' && ref
                                ? `${nameOf(ref)} 推荐`
                                : '来自 角色广场'}
                            </small>
                          </span>
                        </Link>
                        {status ? (
                          <small>{status}</small>
                        ) : (
                          <button type="button" className="primary" onClick={() => navigate(to)}>
                            添加
                          </button>
                        )}
                        <button
                          type="button"
                          className="friend-row-a11y-delete"
                          aria-label={`删除 ${who} 的新朋友记录`}
                          onFocus={() => setSwiped(null)}
                          onClick={() => remove(item)}
                        >
                          删除记录
                        </button>
                      </div>
                    </SwipeRow>
                  );
                })}
              </div>
            </section>
          ),
      )}
      {menuTarget && (
        <LongPressMenu
          at={menuTarget.at}
          onClose={() => setMenuTarget(null)}
          items={[
            {
              label: '删除记录',
              danger: true,
              onClick: () => remove(menuTarget.item),
            },
          ]}
        />
      )}
    </main>
  );
}
