import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ChatSearchEndpoints,
  IdentityEndpoints,
  LibraryEndpoints,
  MomentsEndpoints,
  type Favorite,
  type MomentsPost,
  type Conversation,
  type Message,
  type MessageSearchHit,
} from '@weiban/contracts';
import { useChat } from '../app/chat.js';
import { api } from '../data/client.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { useCharacterNames } from '../data/character-names.js';
import { CharacterAvatar } from './character-avatar.js';
import { UserAvatar } from './user-avatar.js';
import { GroupAvatar } from './groups.js';
import { Name } from './chat.js';
import { MediaImg as LazyMedia } from './media.js';
import { OldIcon } from './old-icons.js';
import { Chevron, NavBar, useBack } from './shell-kit.js';
import { SearchField } from './search-field.js';
import { DateField, SelectField } from './wheel-picker.js';

/*
 * 聊天搜索（search.md；CHAT-12）。只搜文字内容；结果点开都定位到那条消息的上下文
 * （聊天页读 ?seq= 参数，见 chat.tsx）。
 */

/** 关键词高亮（C 21.1）。 */
export function Highlight({ text, keyword }: { text: string; keyword: string }) {
  if (!keyword) return <>{text}</>;
  const parts = text.split(keyword);
  return (
    <>
      {parts.map((part, i) => (
        <span key={i}>
          {part}
          {i < parts.length - 1 && <mark className="keyword">{keyword}</mark>}
        </span>
      ))}
    </>
  );
}

function shortDate(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString())
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  return d.getFullYear() === now.getFullYear()
    ? `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`
    : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function locateLink(conversationId: string, seq: number) {
  return `/chat/${conversationId}?seq=${seq}`;
}

function ConversationAvatar({ conversation }: { conversation: Conversation }) {
  const ids = conversation.participants.filter((p) => p.kind === 'character').map((p) => p.refId);
  return conversation.type === 'group' ? (
    <GroupAvatar ids={ids} mediaId={conversation.group?.avatarMediaId} />
  ) : (
    <CharacterAvatar id={ids[0] ?? conversation.conversationId} size={40} />
  );
}

// ---------- 全局搜索（总经理 10-14 总对照表 T1.2：照微信搜索页，皮肤用旧版） ----------

type Scope = 'all' | 'characters' | 'groups' | 'messages' | 'moments' | 'favorites';
const scopes: Array<{ key: Exclude<Scope, 'all'>; label: string }> = [
  { key: 'characters', label: '角色' },
  { key: 'groups', label: '群聊' },
  { key: 'messages', label: '聊天记录' },
  { key: 'moments', label: '朋友圈' },
  { key: 'favorites', label: '收藏' },
];
const isScope = (value: string | null): value is Scope =>
  value === 'all' || scopes.some((s) => s.key === value);

function favoriteText(favorite: Favorite): string {
  const content = favorite.content as { type: string; text?: string; title?: string };
  if (content.type === 'text' && content.text) return content.text;
  if (content.title) return content.title;
  return (
    { image: '[图片]', voice: '[语音]', sticker: '[表情]', link: '[链接]' }[content.type] ??
    '[收藏]'
  );
}

type SectionResult<T> = { key: string; data?: T; failed: boolean };

function useSearchSection<T>(
  keyword: string,
  search: (q: string, signal: AbortSignal) => Promise<T>,
) {
  const owner = api.ownerKey();
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<SectionResult<T>>();
  const key = JSON.stringify([owner, keyword, revision]);

  useEffect(() => {
    setResult(undefined);
    if (!keyword) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && api.ownerKey() === owner;
    void search(keyword, controller.signal).then(
      (data) => {
        if (current()) setResult({ key, data, failed: false });
      },
      () => {
        if (current()) setResult({ key, failed: true });
      },
    );
    return () => controller.abort();
  }, [key, owner, keyword, search]);

  const match = keyword && result?.key === key ? result : undefined;
  return {
    data: match?.data,
    failed: match?.failed ?? false,
    loading: !!keyword && !match,
    retry: () => setRevision((n) => n + 1),
  };
}

const searchChats = (q: string, signal: AbortSignal) =>
  api.call(ChatSearchEndpoints.searchAll, { query: { q }, networkOnly: true, signal });

async function searchMoments(q: string, signal: AbortSignal) {
  const found: MomentsPost[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 2; page++) {
    const feed = await api.call(MomentsEndpoints.listFeed, {
      query: { cursor, limit: 30 },
      networkOnly: true,
      signal,
    });
    found.push(...feed.items.filter((post) => post.text.includes(q)));
    if (!feed.nextCursor) break;
    cursor = feed.nextCursor;
  }
  return found;
}

const searchFavorites = async (q: string, signal: AbortSignal) =>
  (
    await api.call(LibraryEndpoints.listFavorites, {
      query: { q, limit: 20 },
      networkOnly: true,
      signal,
    })
  ).items;

export function GlobalSearchPage() {
  const back = useBack('/chat');
  const { state } = useChat();
  const [params, setParams] = useSearchParams();
  const initial = params.get('q') ?? '';
  const fromUrl = params.get('scope');
  const [scope, setScope] = useState<Scope>(isScope(fromUrl) ? fromUrl : 'all');
  const [input, setInput] = useState(initial);
  const [keyword, setKeyword] = useState(initial.trim());
  const term = input.trim().slice(0, 50);
  const query = term === keyword ? keyword : '';
  const chatSection = useSearchSection(
    scope !== 'moments' && scope !== 'favorites' ? query : '',
    searchChats,
  );
  const momentsSection = useSearchSection(
    scope === 'moments' || scope === 'all' ? query : '',
    searchMoments,
  );
  const favoritesSection = useSearchSection(
    scope === 'favorites' || scope === 'all' ? query : '',
    searchFavorites,
  );
  const result = chatSection.data;
  const moments = momentsSection.data;
  const favorites = favoritesSection.data;
  const scopeLabel = scopes.find((s) => s.key === scope)?.label;
  const sections = [
    { label: scopeLabel ?? '角色、群聊和聊天记录', ...chatSection },
    { label: '朋友圈', ...momentsSection },
    { label: '收藏', ...favoritesSection },
  ];
  const failures = sections.filter((section) => section.failed);
  const loading = sections.some((section) => section.loading);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const inputRef = useRef<HTMLInputElement>(null);
  const names = useCharacterNames([
    ...(result?.characterIds ?? []),
    ...(moments ?? []).filter((p) => p.author.kind === 'character').map((p) => p.author.refId),
  ]);
  useEffect(() => {
    const timer = window.setTimeout(() => setKeyword(input.trim().slice(0, 50)), 300);
    return () => window.clearTimeout(timer);
  }, [input]);
  useEffect(() => {
    const next: Record<string, string> = {};
    if (keyword) next.q = keyword;
    if (scope !== 'all') next.scope = scope;
    if (new URLSearchParams(next).toString() !== params.toString())
      setParams(next, { replace: true });
    setExpanded({});
  }, [keyword, scope, params, setParams]);
  const conversation = (id: string) => state.conversations.find((c) => c.conversationId === id);
  const nameOf = (id: string) =>
    state.contacts.find((c) => c.characterId === id)?.remark || names[id] || '角色';
  const show = (s: Scope) => scope === 'all' || scope === s;
  const limit = (key: string, list: unknown[]) =>
    scope !== 'all' || expanded[key] ? list.length : 3;
  const counts = {
    characters: show('characters') ? (result?.characterIds.length ?? 0) : 0,
    groups: show('groups') ? (result?.groupConversationIds.length ?? 0) : 0,
    messages: show('messages') ? (result?.messages.length ?? 0) : 0,
    moments: moments?.length ?? 0,
    favorites: favorites?.length ?? 0,
  };
  const empty =
    !!query &&
    !loading &&
    failures.length === 0 &&
    Object.values(counts).every((count) => count === 0);
  const more = (key: string, total: number, label: string) =>
    scope === 'all' &&
    total > 3 &&
    !expanded[key] && (
      <button
        type="button"
        className="wx-search-more"
        onClick={() => setExpanded((v) => ({ ...v, [key]: true }))}
      >
        <OldIcon name="wechat/search" size={15} />
        更多{label}
        <Chevron />
      </button>
    );
  return (
    <main className="search-page wx-search">
      <form
        className="wx-search-head"
        role="search"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setKeyword(input.trim().slice(0, 50));
        }}
      >
        <SearchField
          inputRef={inputRef}
          autoFocus
          enterKeyHint="search"
          value={input}
          maxLength={50}
          onChange={(e) => setInput(e.target.value)}
          placeholder="搜索"
          prefix={
            scopeLabel && (
              <button
                type="button"
                className="wx-search-scope"
                aria-label={`取消只搜${scopeLabel}`}
                onClick={() => {
                  setScope('all');
                  inputRef.current?.focus();
                }}
              >
                {scopeLabel}
              </button>
            )
          }
        >
          {input && (
            <button
              type="button"
              className="wx-search-clear"
              aria-label="清除"
              onClick={() => {
                setInput('');
                setKeyword('');
                inputRef.current?.focus();
              }}
            >
              <OldIcon name="wechat/close" size={12} />
            </button>
          )}
        </SearchField>
        <button type="button" className="wx-search-cancel" onClick={back}>
          取消
        </button>
      </form>
      {!keyword && scope === 'all' && (
        <section className="wx-search-scopes" aria-label="搜索指定内容">
          <p>搜索指定内容</p>
          <div>
            {scopes.map((s) => (
              <button
                key={s.key}
                type="button"
                onClick={() => {
                  setScope(s.key);
                  inputRef.current?.focus();
                }}
              >
                {s.label}
              </button>
            ))}
          </div>
        </section>
      )}
      {!keyword && scope !== 'all' && <p className="wx-search-tip">搜索{scopeLabel}，输入关键词</p>}
      {loading && <span className="spinner" role="status" aria-label="正在搜索" />}
      {failures.length > 0 && (
        <div className="wx-search-unavailable">
          <span role="status">{failures.map((section) => section.label).join('、')}暂未加载</span>
          <button type="button" onClick={() => failures.forEach((section) => section.retry())}>
            重试
          </button>
        </div>
      )}
      {empty && (
        <p className="empty" role="status">
          {scope === 'moments' ? '最近 60 条朋友圈中' : ''}没有找到「{keyword}」相关结果
        </p>
      )}
      {result && counts.characters > 0 && (
        <section className="wx-search-group">
          <h2>角色</h2>
          {result.characterIds.slice(0, limit('c', result.characterIds)).map((id) => {
            const contact = state.contacts.find((c) => c.characterId === id);
            return (
              <Link key={id} to={`/characters/${id}`} className="wx-search-row">
                <CharacterAvatar id={id} size={40} />
                <span className="wx-search-text">
                  <span>
                    <Highlight text={nameOf(id)} keyword={keyword} />
                  </span>
                  {contact?.remark && names[id] && (
                    <small>
                      昵称：
                      <Highlight text={names[id]} keyword={keyword} />
                    </small>
                  )}
                </span>
              </Link>
            );
          })}
          {more('c', counts.characters, '角色')}
        </section>
      )}
      {result && counts.groups > 0 && (
        <section className="wx-search-group">
          <h2>群聊</h2>
          {result.groupConversationIds
            .slice(0, limit('g', result.groupConversationIds))
            .map((id) => {
              const group = conversation(id);
              return (
                <Link key={id} to={`/chat/${id}`} className="wx-search-row">
                  {group && <ConversationAvatar conversation={group} />}
                  <span className="wx-search-text">
                    <span>{group ? <Name conversation={group} /> : '群聊'}</span>
                  </span>
                </Link>
              );
            })}
          {more('g', counts.groups, '群聊')}
        </section>
      )}
      {result && counts.messages > 0 && (
        <section className="wx-search-group">
          <h2>聊天记录</h2>
          {result.messages.slice(0, limit('m', result.messages)).map((group) => {
            const item = conversation(group.conversationId);
            const single = group.matchCount === 1;
            return (
              <Link
                key={group.conversationId}
                to={
                  single
                    ? locateLink(group.conversationId, group.latestHit.seq)
                    : `/search/${group.conversationId}?q=${encodeURIComponent(keyword)}`
                }
                className="wx-search-row"
              >
                {item && <ConversationAvatar conversation={item} />}
                <span className="wx-search-text">
                  <span>{item ? <Name conversation={item} /> : '会话'}</span>
                  <small>
                    {single ? (
                      <Highlight text={group.latestHit.snippet} keyword={keyword} />
                    ) : (
                      `${group.matchCount} 条相关聊天记录`
                    )}
                  </small>
                </span>
                {single && (
                  <small className="wx-search-time">{shortDate(group.latestHit.createdAt)}</small>
                )}
              </Link>
            );
          })}
          {more('m', counts.messages, '聊天记录')}
        </section>
      )}
      {moments && counts.moments > 0 && (
        <section className="wx-search-group">
          <h2>朋友圈</h2>
          {moments.slice(0, limit('p', moments)).map((post) => (
            <Link key={post.postId} to={`/moments/posts/${post.postId}`} className="wx-search-row">
              {post.author.kind === 'character' ? (
                <CharacterAvatar id={post.author.refId} size={40} />
              ) : (
                <UserAvatar size={40} />
              )}
              <span className="wx-search-text">
                <span>{post.author.kind === 'character' ? nameOf(post.author.refId) : '我'}</span>
                <small>
                  <Highlight text={post.text} keyword={keyword} />
                </small>
              </span>
              <small className="wx-search-time">{shortDate(post.createdAt)}</small>
            </Link>
          ))}
          {more('p', counts.moments, '朋友圈')}
        </section>
      )}
      {favorites && counts.favorites > 0 && (
        <section className="wx-search-group">
          <h2>收藏</h2>
          {favorites.slice(0, limit('f', favorites)).map((favorite) => (
            <Link
              key={favorite.favoriteId}
              to={`/me/favorites/${favorite.favoriteId}`}
              className="wx-search-row"
            >
              {favorite.characterId ? (
                <CharacterAvatar id={favorite.characterId} size={40} />
              ) : (
                <UserAvatar size={40} />
              )}
              <span className="wx-search-text">
                <span>
                  {favorite.characterNameSnapshot ??
                    (favorite.characterId ? nameOf(favorite.characterId) : '我')}
                </span>
                <small>
                  <Highlight text={favoriteText(favorite)} keyword={keyword} />
                </small>
              </span>
              <small className="wx-search-time">{shortDate(favorite.createdAt)}</small>
            </Link>
          ))}
          {more('f', counts.favorites, '收藏')}
        </section>
      )}
    </main>
  );
}

// ---------- 某个会话的命中列表（全局搜索推入 / 会话内搜索共用） ----------

function HitList({
  conversationId,
  keyword,
  senderParticipantId,
}: {
  conversationId: string;
  keyword: string;
  senderParticipantId?: string;
}) {
  const { state } = useChat();
  const conversation = state.conversations.find((c) => c.conversationId === conversationId);
  const profile = useRemote(IdentityEndpoints.getProfile);
  const [hits, setHits] = useState<MessageSearchHit[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const everyone = useMemo(
    () => [
      ...(conversation?.participants ?? []),
      ...(conversation?.group?.formerParticipants ?? []),
    ],
    [conversation],
  );
  const names = useCharacterNames(
    everyone.filter((p) => p.kind === 'character').map((p) => p.refId),
  );
  useEffect(() => {
    if (!keyword) return;
    let active = true;
    setLoading(true);
    setError('');
    void api
      .call(ChatSearchEndpoints.searchConversation, {
        params: { conversationId },
        query: { q: keyword, limit: 20, senderParticipantId },
        networkOnly: true,
      })
      .then((r) => {
        if (!active) return;
        setHits(r.items);
        setMore(r.hasMore);
      })
      .catch((e) => {
        if (active) setError(friendlyError(e));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [conversationId, keyword, retry, senderParticipantId]);
  function loadMore() {
    const last = hits.at(-1);
    if (!last) return;
    setLoading(true);
    void api
      .call(ChatSearchEndpoints.searchConversation, {
        params: { conversationId },
        query: { q: keyword, beforeSeq: last.seq, limit: 20, senderParticipantId },
        networkOnly: true,
      })
      .then((r) => {
        setHits((list) => [...list, ...r.items]);
        setMore(r.hasMore);
      })
      .catch(() => setError('加载失败，点击重试'))
      .finally(() => setLoading(false));
  }
  const sender = (hit: MessageSearchHit) =>
    everyone.find((p) => p.participantId === hit.senderParticipantId);
  const nameOf = (id: string) =>
    state.contacts.find((c) => c.characterId === id)?.remark || names[id] || '角色';
  return (
    <>
      {loading && hits.length === 0 && <span className="spinner" role="status" />}
      {error && (
        <button className="plain full" onClick={() => setRetry((v) => v + 1)}>
          {error === '加载失败，点击重试' ? error : '搜索失败，点击重试'}
        </button>
      )}
      {!loading && !error && hits.length === 0 && (
        <p className="empty">没有找到「{keyword}」相关结果</p>
      )}
      <div className="panel rows">
        {hits.map((hit) => {
          const who = sender(hit);
          const mine = hit.senderKind === 'user';
          return (
            <Link
              key={hit.messageId}
              to={locateLink(conversationId, hit.seq)}
              className="search-result-row"
            >
              {mine ? (
                <UserAvatar profile={profile.data} size={40} />
              ) : (
                <CharacterAvatar id={who?.refId ?? conversationId} size={40} />
              )}
              <span className="overview-name">
                {mine ? '我' : who ? nameOf(who.refId) : '角色'}
                <small className="hint">
                  <Highlight text={hit.snippet} keyword={keyword} />
                </small>
              </span>
              <small className="hint">{shortDate(hit.createdAt)}</small>
            </Link>
          );
        })}
      </div>
      {more && (
        <button className="plain full" disabled={loading} onClick={loadMore}>
          {loading ? '正在加载…' : '加载更多'}
        </button>
      )}
    </>
  );
}

export function ConversationHitsPage() {
  const { conversationId = '' } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { state } = useChat();
  const keyword = (params.get('q') ?? '').trim();
  const conversation = state.conversations.find((c) => c.conversationId === conversationId);
  return (
    <main className="search-page conversation-hits">
      <NavBar title="历史聊天记录" onBack={() => navigate(-1)} />
      <div className="history-context">
        {conversation && (
          <h2>
            <Name conversation={conversation} />
          </h2>
        )}
        <p className="hint">搜索「{keyword}」</p>
      </div>
      <HitList conversationId={conversationId} keyword={keyword} />
    </main>
  );
}

// ---------- 会话内查找聊天记录 ----------

type QuickMode = 'none' | 'date' | 'images' | 'links';

export function ConversationSearchPage() {
  const { conversationId = '' } = useParams();
  const navigate = useNavigate();
  const back = useBack(`/chat/${conversationId}/settings`);
  const chat = useChat();
  const [params, setParams] = useSearchParams();
  const [input, setInput] = useState(params.get('q') ?? '');
  const [keyword, setKeyword] = useState((params.get('q') ?? '').trim());
  const [mode, setMode] = useState<QuickMode>('none');
  const [dateHint, setDateHint] = useState('');
  const [jumpDate, setJumpDate] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => setKeyword(input.trim().slice(0, 50)), 300);
    return () => window.clearTimeout(timer);
  }, [input]);
  useEffect(() => {
    setParams(keyword ? { q: keyword } : {}, { replace: true });
  }, [keyword, setParams]);
  const [senderParticipantId, setSenderParticipantId] = useState('');
  const [messages, setMessages] = useState<Message[]>([]);
  const [quickMore, setQuickMore] = useState(false);
  const [quickLoading, setQuickLoading] = useState(false);
  const [quickError, setQuickError] = useState('');
  const [quickRetry, setQuickRetry] = useState(0);
  const conversation = chat.state.conversations.find(
    (item) => item.conversationId === conversationId,
  );
  const members = [
    ...(conversation?.participants ?? []),
    ...(conversation?.group?.formerParticipants ?? []),
  ];
  const memberNames = useCharacterNames(
    members.filter((member) => member.kind === 'character').map((member) => member.refId),
  );
  const quickKey = `${conversationId}:${mode}:${senderParticipantId}`;
  const quickKeyRef = useRef(quickKey);
  quickKeyRef.current = quickKey;
  const dateRequestRef = useRef(0);
  useEffect(
    () => () => {
      dateRequestRef.current++;
    },
    [conversationId, mode],
  );
  useEffect(() => {
    setMessages([]);
    setQuickMore(false);
    setQuickError('');
    setQuickLoading(false);
    if (mode !== 'images' && mode !== 'links') return;
    const controller = new AbortController();
    setQuickLoading(true);
    void api
      .call(ChatSearchEndpoints.listByType, {
        params: { conversationId },
        query: {
          contentType: mode === 'images' ? 'image' : 'link',
          senderParticipantId: senderParticipantId || undefined,
          limit: 50,
        },
        networkOnly: true,
        signal: controller.signal,
      })
      .then((page) => {
        if (controller.signal.aborted) return;
        setMessages(page.items);
        setQuickMore(page.hasMore);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setQuickError(friendlyError(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setQuickLoading(false);
      });
    return () => controller.abort();
  }, [conversationId, mode, senderParticipantId, quickRetry]);
  async function loadQuickMore() {
    const last = messages.at(-1);
    if (!last || quickLoading || (mode !== 'images' && mode !== 'links')) return;
    const owner = quickKey;
    setQuickLoading(true);
    setQuickError('');
    try {
      const page = await api.call(ChatSearchEndpoints.listByType, {
        params: { conversationId },
        query: {
          contentType: mode === 'images' ? 'image' : 'link',
          senderParticipantId: senderParticipantId || undefined,
          beforeSeq: last.seq,
          limit: 50,
        },
        networkOnly: true,
      });
      if (owner === quickKeyRef.current) {
        setMessages((items) => [...items, ...page.items]);
        setQuickMore(page.hasMore);
      }
    } catch (error) {
      if (owner === quickKeyRef.current) setQuickError(friendlyError(error));
    } finally {
      if (owner === quickKeyRef.current) setQuickLoading(false);
    }
  }
  const images = messages.filter((message) => message.content?.type === 'image');
  const links = messages.filter((message) => message.content?.type === 'link');
  const byMonth = useMemo(() => {
    const groups = new Map<string, Message[]>();
    for (const message of images) {
      const date = new Date(message.createdAt);
      const key = `${date.getFullYear()} 年 ${date.getMonth() + 1} 月`;
      groups.set(key, [...(groups.get(key) ?? []), message]);
    }
    return [...groups.entries()];
  }, [images]);
  async function jumpToDate(value: string) {
    const request = ++dateRequestRef.current;
    if (!value) return;
    setDateHint('正在查找…');
    try {
      const target = await api.call(ChatSearchEndpoints.locateByDate, {
        params: { conversationId },
        query: { date: value },
        networkOnly: true,
      });
      if (request !== dateRequestRef.current) return;
      if (target.seq !== null) navigate(locateLink(conversationId, target.seq));
      else setDateHint('这个日期之后没有聊天记录');
    } catch (error) {
      if (request === dateRequestRef.current) setDateHint(friendlyError(error));
    }
  }
  return (
    <main className="search-page wx-search chat-search">
      <NavBar title="查找聊天记录" onBack={back} />
      <form
        className="wx-search-head"
        onSubmit={(e) => {
          e.preventDefault();
          if (!input.trim()) {
            inputRef.current?.focus();
            return;
          }
          dateRequestRef.current++;
          setMode('none');
          inputRef.current?.blur();
          setKeyword(input.trim().slice(0, 50));
        }}
      >
        <SearchField
          inputRef={inputRef}
          autoFocus
          value={input}
          maxLength={50}
          placeholder="搜索"
          onClear={() => {
            dateRequestRef.current++;
            setInput('');
            setKeyword('');
            setMode('none');
          }}
          onChange={(e) => {
            dateRequestRef.current++;
            setInput(e.target.value);
            setMode('none');
          }}
        />
        <button type="submit" className="wx-search-cancel">
          搜索
        </button>
      </form>
      {conversation?.type === 'group' && (
        <label className="panel">
          发送者
          <SelectField<string>
            title="发送者"
            value={senderParticipantId}
            onChange={setSenderParticipantId}
            options={[
              { value: '', label: '全部成员' },
              ...members.map((member) => ({
                value: member.participantId,
                label: member.kind === 'user' ? '我' : (memberNames[member.refId] ?? '角色'),
              })),
            ]}
          />
        </label>
      )}
      {keyword ? (
        <HitList
          key={senderParticipantId}
          conversationId={conversationId}
          keyword={keyword}
          senderParticipantId={senderParticipantId || undefined}
        />
      ) : mode === 'none' ? (
        <div className="quick-find">
          <h2 className="lookup-heading">快速查找</h2>
          <div className="button-row center">
            <button className="plain" onClick={() => setMode('date')}>
              日期
            </button>
            <button className="plain" onClick={() => setMode('images')}>
              图片
            </button>
            <button className="plain" onClick={() => setMode('links')}>
              链接
            </button>
          </div>
        </div>
      ) : (
        <section className="lookup-choices">
          <button
            className="text-button lookup-back"
            onClick={() => {
              dateRequestRef.current++;
              setDateHint('');
              setMode('none');
            }}
          >
            ‹ 快速查找
          </button>
          {mode === 'date' && (
            <div className="lookup-date">
              <h2 className="lookup-heading">选择日期</h2>
              <DateField
                title="选择日期"
                placeholder="年 / 月 / 日"
                value={jumpDate}
                max={new Date().toLocaleDateString('sv-SE')}
                onChange={(value) => {
                  setJumpDate(value);
                  setDateHint('');
                  jumpToDate(value);
                }}
              />
              {dateHint && (
                <small role="status" className="hint">
                  {dateHint}
                </small>
              )}
            </div>
          )}
          {quickLoading && <span className="spinner" role="status" />}
          {quickError && (
            <button onClick={() => setQuickRetry((value) => value + 1)}>{quickError} · 重试</button>
          )}
          {mode === 'images' &&
            (images.length === 0 ? (
              <p className="empty">还没有图片</p>
            ) : (
              byMonth.map(([month, list]) => (
                <div key={month}>
                  <h2 className="section-label">{month}</h2>
                  <div className="image-wall">
                    {list.map((m) =>
                      m.content?.type === 'image' ? (
                        <Link
                          key={m.messageId}
                          to={locateLink(conversationId, m.seq)}
                          aria-label="定位到聊天位置"
                        >
                          <MediaThumb mediaId={m.content.mediaId} />
                        </Link>
                      ) : null,
                    )}
                  </div>
                </div>
              ))
            ))}
          {mode === 'links' &&
            (links.length === 0 ? (
              <p className="empty">还没有链接</p>
            ) : (
              <div className="panel rows">
                {links.map((m) =>
                  m.content?.type === 'link' ? (
                    <div key={m.messageId} className="link-row">
                      <a href={m.content.url} target="_blank" rel="noopener noreferrer">
                        <strong className="clamp-2">{m.content.title}</strong>
                        <small className="hint">
                          {m.content.source ?? ''} {shortDate(m.createdAt)}
                        </small>
                      </a>
                      <Link className="text-button" to={locateLink(conversationId, m.seq)}>
                        定位到聊天位置
                      </Link>
                    </div>
                  ) : null,
                )}
              </div>
            ))}
          {quickMore && (
            <button disabled={quickLoading} onClick={() => void loadQuickMore()}>
              加载更多
            </button>
          )}
        </section>
      )}
    </main>
  );
}

function MediaThumb({ mediaId }: { mediaId: string }) {
  return (
    <span className="image-wall-cell">
      <LazyMedia mediaId={mediaId} />
    </span>
  );
}
