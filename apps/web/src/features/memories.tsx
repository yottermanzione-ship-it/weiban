import { useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  IdentityEndpoints,
  MemoryEndpoints,
  MemoryTierEndpoints,
  type MemoryEntry,
  type MemoryTierStatus,
} from '@weiban/contracts';
import { useChat } from '../app/chat.js';
import { memoryView } from './shared-memory-copy.js';
import { api } from '../data/client.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { CharacterAvatar } from './character-avatar.js';
import { CharacterName } from './chat.js';
import {
  NavBar,
  NavIcon,
  MenuGroup,
  MenuRow,
  GroupHeader,
  EmptyState,
  SyncPendingState,
} from './shell-kit.js';
import { AlertDialog } from './toast.js';
import { SubPageLayer } from './edit-page.js';
import { SelectField } from './wheel-picker.js';
const categories = {
  basic: '关于我',
  preference: '偏好',
  status: '近况',
  people: '身边的人',
  dates: '重要日期',
  episode: '共同经历',
  commitment: '我们说好的',
};
export function MemoriesPage() {
  const { characterId = '' } = useParams();
  return <MemoryList key={api.ownerKey() + '|' + characterId} characterId={characterId} />;
}
function MemoryList({ characterId }: { characterId: string }) {
  const profile = useRemote(IdentityEndpoints.getProfile);
  const { state, assertOwner } = useChat();
  const contact = state.contacts.find(
    (c) => c.characterId === characterId && c.status === 'active',
  );
  const [afterId, setAfterId] = useState<string>();
  const records = useRemote(MemoryEndpoints.list, {
    networkOnly: true,
    params: { characterId },
    query: { limit: 50, ...(afterId ? { afterId } : {}) },
  });
  // v5 批 B：按档位显示 TA 实际能记住的范围（只陈述事实，不放开通引导）。
  const tier = useRemote(MemoryTierEndpoints.status, {
    networkOnly: true,
    params: { characterId },
  });
  const [editing, setEditing] = useState<MemoryEntry | 'new' | null>(null);
  const [removing, setRemoving] = useState<MemoryEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const changing = useRef(false);
  async function change(operation: () => Promise<MemoryEntry | void | null>) {
    if (changing.current) return;
    changing.current = true;
    setBusy(true);
    setError('');
    try {
      assertOwner();
      const saved = await operation();
      assertOwner();
      const removedId = removing?.memoryId;
      records.reconcile((list) => {
        if (removedId)
          return { ...list, items: list.items.filter((item) => item.memoryId !== removedId) };
        if (!saved || saved.characterId !== characterId) return list;
        const found = list.items.some((item) => item.memoryId === saved.memoryId);
        return {
          ...list,
          items: found
            ? list.items.map((item) => (item.memoryId === saved.memoryId ? saved : item))
            : [saved, ...list.items],
        };
      });
      setEditing(null);
      setRemoving(null);
      tier.refresh();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      changing.current = false;
      setBusy(false);
    }
  }
  const open = (entry: MemoryEntry | 'new') => {
    if (changing.current) return;
    setError('');
    setEditing(entry);
  };
  return (
    <main className="memories-page">
      <NavBar
        title="我们的记忆"
        fallback={`/characters/${characterId}`}
        right={
          contact ? (
            <NavIcon name="wechat/add" label="添加记忆" onClick={() => open('new')} />
          ) : undefined
        }
      />
      {!contact && !state.initialized ? (
        <SyncPendingState label="正在读取记忆…" />
      ) : !contact ? (
        <EmptyState icon="wechat/person" title="好友不存在或已被删除" />
      ) : (
        <>
          <Link className="memory-owner" to={`/characters/${characterId}`}>
            <CharacterAvatar id={characterId} size={44} />
            <span>
              <CharacterName id={characterId} fallback={contact.remark} />
              <small>你和 TA 共同记下的事</small>
            </span>
          </Link>
          {tier.data && (
            <details className="memory-explainer">
              <summary>查看 TA 能记住的范围</summary>
              <MemoryRange status={tier.data} />
            </details>
          )}
          {tier.error && !tier.data && (
            <button className="text-button" onClick={tier.refresh}>
              重新读取记忆范围
            </button>
          )}
          {records.loading && (
            <p role="status" className="empty">
              正在读取…
            </p>
          )}
          {records.error && (
            <div className="empty" role="alert">
              <p>{records.error}</p>
              <button onClick={records.refresh}>重试</button>
            </div>
          )}
          {error && !editing && !removing && (
            <p role="alert" className="notice-bar">
              {error}
            </p>
          )}
          {records.data?.items.length === 0 && !records.loading && (
            <EmptyState
              icon="wechat/note"
              title="还没有记下的事情"
              desc="点右上角，告诉 TA 一件你想记住的事"
            />
          )}
          {Object.entries(categories).map(([category, label]) => {
            const entries =
              records.data?.items
                .filter((e) => e.category === category)
                .map((e) => memoryView(e, profile.data?.nickname)) ?? [];
            return entries.length ? (
              <section key={category}>
                <GroupHeader>{label}</GroupHeader>
                <MenuGroup>
                  {entries.map((entry) => (
                    <button
                      type="button"
                      className="memory-entry"
                      key={entry.memoryId}
                      onClick={() => open(entry)}
                    >
                      <span className="memory-entry-content">{entry.content}</span>
                      <small className="memory-meta">
                        <span>
                          {entry.status === 'past' ? '过去' : '现在'} ·{' '}
                          {entry.createdBy === 'user_manual'
                            ? '你告诉 TA 的'
                            : entry.origin === 'group'
                              ? '来自群聊'
                              : entry.origin === 'call'
                                ? '来自电话'
                                : entry.origin === 'system'
                                  ? '来自互动'
                                  : '来自私聊'}
                        </span>
                        <span>{entry.scope === 'adult' ? '私密模式' : '日常'}</span>
                        <time dateTime={entry.createdAt}>{entry.createdAt.slice(0, 10)}</time>
                      </small>
                    </button>
                  ))}
                </MenuGroup>
              </section>
            ) : null;
          })}
          {(afterId || records.data?.nextCursor) && (
            <nav className="pager-row">
              <button disabled={busy || !afterId} onClick={() => setAfterId(undefined)}>
                第一页
              </button>
              <button
                disabled={busy || !records.data?.nextCursor}
                onClick={() => setAfterId(records.data?.nextCursor ?? undefined)}
              >
                下一页
              </button>
            </nav>
          )}
          <details className="memory-explainer">
            <summary>如何编辑和删除记忆</summary>
            <div className="memory-help">
              <p>点一条记忆，可以修改内容，或把它标为过去的事。右上角的「＋」可以添加记忆。</p>
              <p>
                要删除，打开这条记忆，点「删除这条记忆」并确认。删除后不会再从旧消息中记下它，你再次提起时，TA
                仍可重新记住。
              </p>
            </div>
          </details>
        </>
      )}
      {editing && (
        <MemorySheet
          key={editing === 'new' ? 'new' : editing.memoryId}
          entry={editing === 'new' ? null : editing}
          busy={busy}
          error={error}
          onClose={() => {
            if (!busy) setEditing(null);
          }}
          onDelete={() => {
            if (editing !== 'new') setRemoving(editing);
          }}
          onSave={(content, category, status, clientMemoryId) =>
            void change(() =>
              editing === 'new'
                ? api.call(MemoryEndpoints.create, {
                    networkOnly: true,
                    params: { characterId },
                    body: { clientMemoryId, content, category },
                  })
                : api.call(MemoryEndpoints.update, {
                    networkOnly: true,
                    params: { characterId, memoryId: editing.memoryId },
                    body: {
                      ...(content !== editing.content.trim() ? { content } : {}),
                      ...(status !== editing.status ? { status } : {}),
                    },
                  }),
            )
          }
        />
      )}
      {/* U2：删除记忆不可撤销 → Alert Dialog */}
      {removing && (
        <AlertDialog
          title="删除这条记忆？"
          message={
            <div className="dialog-copy centered">
              <p>TA 会忘记这件事。</p>
              <p>旧消息不会让 TA 再次记起。</p>
              {error && <p role="alert">{error}</p>}
            </div>
          }
          confirmLabel="删除记忆"
          pending={busy}
          onCancel={() => {
            if (!busy) setRemoving(null);
          }}
          onConfirm={() => {
            if (!busy)
              void change(() =>
                api.call(MemoryEndpoints.remove, {
                  networkOnly: true,
                  params: { characterId, memoryId: removing.memoryId },
                }),
              );
          }}
        />
      )}
    </main>
  );
}
/** 记忆页「TA 能记住的范围」：按当前档位陈述实际可用范围（docs/refactor/16 §5.3，不放诱导文案）。 */
function MemoryRange({ status }: { status: MemoryTierStatus }) {
  const l = status.limits;
  const days = (n: number | null, all: string) => (n === null ? all : `最近 ${n} 天`);
  const basis =
    status.basis === 'member'
      ? 'PRO+'
      : status.basis === 'new_user'
        ? `新用户体验（至 ${status.trialEndsAt?.slice(0, 10) ?? ''}）`
        : '免费';
  return (
    <section aria-label="TA 能记住的范围">
      <GroupHeader right={basis}>TA 能记住的范围</GroupHeader>
      <MenuGroup>
        <MenuRow label="每次都记得的重要事" value={`${l.residentLimit} 条`} chevron={false} />
        <MenuRow
          label="记忆库"
          value={
            l.libraryLimit === null
              ? `不限（已记 ${status.libraryCount} 条）`
              : `最早记下的 ${l.libraryLimit} 条参与聊天`
          }
          chevron={false}
        />
        <MenuRow label="聊天摘要" value={days(l.summaryDays, '全部')} chevron={false} />
        <MenuRow label="每次按话题回想" value={`${l.retrieveLimit} 条`} chevron={false} />
        <MenuRow
          label="翻聊天记录"
          subtitle="你提到以前的事时，TA 会去翻原话"
          value={days(l.recallDays, '从认识第一天起')}
          chevron={false}
        />
      </MenuGroup>
    </section>
  );
}
function MemorySheet({
  entry,
  busy,
  error,
  onClose,
  onSave,
  onDelete,
}: {
  entry: MemoryEntry | null;
  busy: boolean;
  error: string;
  onClose(): void;
  onDelete(): void;
  onSave(
    content: string,
    category: MemoryEntry['category'],
    status: MemoryEntry['status'],
    id: string,
  ): void;
}) {
  const [content, setContent] = useState(entry?.content ?? '');
  const [category, setCategory] = useState<MemoryEntry['category']>(entry?.category ?? 'basic');
  const [status, setStatus] = useState<MemoryEntry['status']>(entry?.status ?? 'current');
  const [id, setId] = useState(() => crypto.randomUUID());
  // 10-21 G2：编辑已有记忆时没改动，「完成」保持灰色
  const canSave =
    !!content.trim() &&
    !(
      !!entry &&
      content.trim() === entry.content.trim() &&
      category === entry.category &&
      status === entry.status
    );
  // U2：添加 / 编辑记忆改整页二级页面（顶栏 取消 / 标题 / 完成），不再是底部弹层
  return (
    <SubPageLayer
      title={entry ? '编辑记忆' : '添加记忆'}
      canSave={canSave}
      pending={busy}
      onCancel={onClose}
      onSave={() => onSave(content.trim(), category, status, id)}
    >
      <form
        className="memory-form"
        onChange={() => setId(crypto.randomUUID())}
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave) onSave(content.trim(), category, status, id);
        }}
      >
        <fieldset disabled={busy}>
          <label>
            内容
            <textarea
              aria-label="记忆内容"
              value={content}
              required
              maxLength={1000}
              onChange={(e) => setContent(e.target.value)}
            />
          </label>
          <small className="hint">{content.length}/1000</small>
          {/* 选择弹层含多个按钮，不能嵌进 label；否则点蒙层关闭后会默认激活触发器、重新打开。 */}
          {!entry ? (
            <div className="memory-select-field">
              分类
              <SelectField
                title="分类"
                value={category}
                options={Object.entries(categories).map(([value, label]) => ({
                  value: value as MemoryEntry['category'],
                  label,
                }))}
                onChange={(value) => {
                  setCategory(value);
                  setId(crypto.randomUUID());
                }}
              />
            </div>
          ) : (
            <>
              <p className="hint">{categories[entry.category]}</p>
              <div className="memory-select-field">
                状态
                <SelectField
                  title="状态"
                  value={status}
                  options={[
                    { value: 'current', label: '现在' },
                    { value: 'past', label: '过去' },
                  ]}
                  onChange={(value) => {
                    setStatus(value);
                    setId(crypto.randomUUID());
                  }}
                />
              </div>
              <button type="button" className="danger danger-row" onClick={onDelete}>
                删除这条记忆
              </button>
            </>
          )}
          {error && <p role="alert">{error}</p>}
        </fieldset>
      </form>
    </SubPageLayer>
  );
}
