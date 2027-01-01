import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { DotsThree } from './old-icons.js';
import {
  EcologyEndpoints,
  type EcologySettings,
  DailyEventEndpoints,
  TimelineEndpoints,
  CharacterHighlightEndpoints,
  type DailyEvent,
  type TimelineEntry,
} from '@weiban/contracts';
import { ApiFailure } from '@weiban/client-core';
import { useChat } from '../app/chat.js';
import { api } from '../data/client.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { CharacterName } from './chat.js';
import { ActionSheet, NavBar } from './shell-kit.js';
import { CharacterAvatar } from './character-avatar.js';
import { AlertDialog } from './toast.js';
import { useAuth } from '../app/auth.js';
import { PublicActivityList } from './public-highlights.js';
import './timeline.css';

/** 页面内部统一的条目形状：优先来自时间线列表接口（契约 3.0），服务器未提供时退回日常事件接口。 */
interface Item {
  id: string;
  date: string;
  time: string;
  summary: string;
  source: 'daily_event' | 'character_interaction' | 'public_update' | 'shared_episode' | 'other';
  withCharacterIds: string[];
  ref: TimelineEntry['ref'];
}

function localDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fromEntry(entry: TimelineEntry): Item {
  const at = new Date(entry.occurredAt);
  const known = ['daily_event', 'character_interaction', 'public_update', 'shared_episode'];
  return {
    id: entry.entryId,
    date: entry.source === 'public_update' ? entry.occurredAt.slice(0, 10) : localDate(at),
    time:
      entry.source === 'public_update'
        ? ''
        : at.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
    summary: entry.summary,
    source: known.includes(entry.source) ? (entry.source as Item['source']) : 'other',
    withCharacterIds: entry.withCharacterIds,
    ref: entry.ref,
  };
}
function fromDailyEvent(event: DailyEvent): Item {
  return {
    id: event.eventId,
    date: event.eventDate,
    time: event.eventTime ?? '',
    summary: event.summary,
    source: event.source === 'public_feed' ? 'public_update' : 'daily_event',
    withCharacterIds: event.withCharacterId ? [event.withCharacterId] : [],
    ref: null,
  };
}

async function fetchPage(
  characterId: string,
  cursor: string | undefined,
  legacy: boolean,
): Promise<{ items: Item[]; nextCursor: string | null; legacy: boolean }> {
  if (!legacy) {
    const query = { params: { characterId }, query: { limit: 20, cursor } };
    try {
      const page = await api.call(TimelineEndpoints.listTimeline, {
        ...query,
        skipOfflineFallback: true,
      });
      return { items: page.items.map(fromEntry), nextCursor: page.nextCursor, legacy: false };
    } catch (e) {
      // 离线时仍可看日常，但不能用历史缓存复活已经改期、撤回的公告。
      if (e instanceof ApiFailure && ['network_error', 'no_response', 'timeout'].includes(e.code)) {
        const cached = await api
          .cached(TimelineEndpoints.listTimeline, query)
          .catch(() => undefined);
        if (cached)
          return {
            items: cached.items.filter((item) => item.source !== 'public_update').map(fromEntry),
            nextCursor: cached.nextCursor,
            legacy: false,
          };
      }
      if (!(e instanceof ApiFailure && e.status === 404) || cursor) throw e;
    }
  }
  const page = await api.call(DailyEventEndpoints.listByCharacter, {
    params: { characterId },
    query: { limit: 30, cursor },
  });
  return { items: page.items.map(fromDailyEvent), nextCursor: page.nextCursor, legacy: true };
}

function dayLabel(date: string): string {
  const today = new Date();
  if (date === localDate(today)) return '今天';
  if (date === localDate(new Date(today.getTime() - 86400000))) return '昨天';
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const week = ['日', '一', '二', '三', '四', '五', '六'][new Date(y, m - 1, d).getDay()];
  return `${m} 月 ${d} 日 星期${week}`;
}

/** 按实际排版判断是否有第五行，字号和屏宽变化时重新计算。 */
function ActivityText({ summary, children }: { summary: string; children: ReactNode }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [canExpand, setCanExpand] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || open) return;
    const check = () => setCanExpand(node.scrollHeight > node.clientHeight + 1);
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(check);
    observer.observe(node);
    return () => observer.disconnect();
  }, [summary, open]);
  return (
    <>
      <p ref={ref} className={open ? '' : 'clamp-4'}>
        {summary}
      </p>
      <div className="activity-actions">
        {(canExpand || open) && (
          <button
            type="button"
            className="plain activity-expand"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? '收起' : '展开'}
          </button>
        )}
        {children}
      </div>
    </>
  );
}

function TimelineItem({
  item,
  onAsk,
  onRemove,
}: {
  item: Item;
  onAsk?(text: string): void;
  onRemove?(item: Item): void;
}) {
  const [more, setMore] = useState(false);
  const episode = item.source === 'shared_episode' ? item : undefined;
  const time = item.time;
  const source =
    item.source === 'public_update'
      ? '公开资料'
      : item.source === 'shared_episode'
        ? '我们一起'
        : '';
  return (
    <li className="activity-item">
      <div className="timeline-meta">
        {time && <time>{time}</time>}
        {source && <span>{source}</span>}
        {item.withCharacterIds.map((id) => (
          <Link key={id} to={`/characters/${id}`}>
            <CharacterName id={id} />
          </Link>
        ))}
      </div>
      <ActivityText summary={item.summary}>
        {item.source === 'public_update' &&
          item.ref?.kind === 'url' &&
          item.ref.id.startsWith('https://') && (
            <a href={item.ref.id} target="_blank" rel="noreferrer noopener">
              查看出处
            </a>
          )}
        {onAsk && (
          <button
            type="button"
            className="plain"
            onClick={() => onAsk(`${item.summary}是怎么回事？`)}
          >
            问问 TA
          </button>
        )}
        {episode && (
          <button
            type="button"
            className="plain activity-more"
            aria-label="更多操作"
            aria-haspopup="menu"
            onClick={() => setMore(true)}
          >
            <DotsThree size={20} aria-hidden />
          </button>
        )}
      </ActivityText>
      {episode && more && (
        <ActionSheet
          title="这段共同经历"
          onClose={() => setMore(false)}
          items={[{ label: '删除并忘记', danger: true, onClick: () => onRemove?.(episode) }]}
        />
      )}
    </li>
  );
}

function TimelineEcologyNotice({
  settings,
  characterId,
  conversationId,
}: {
  settings: EcologySettings;
  characterId: string;
  conversationId?: string | null;
}) {
  const character = settings.characters.find((item) => item.characterId === characterId);
  let message: string[];
  let to = '/services/ecology';
  if (!settings.eligible) message = ['自动生成日常需要\u00a0', 'PRO+ 会员。'];
  else if (!settings.enabled) message = ['角色生态尚未开启，', '暂不自动生成日常。'];
  else if (settings.pausedReason === 'insufficient_balance')
    message = ['积分不足，', '日常已暂停生成。'];
  else if (character?.enabled === false) {
    message = ['TA 未参与角色生态，', '暂不自动生成日常。'];
    if (conversationId) to = `/chat/${conversationId}/settings`;
  } else return null;
  return (
    <section className="inline-tip timeline-daily-note" aria-label="TA 的日常">
      <p>
        {message.map((phrase) => (
          <span className="phrase" key={phrase}>
            {phrase}
          </span>
        ))}
      </p>
      <Link to={to}>查看生态设置</Link>
    </section>
  );
}

/** 时间线页「TA 的动态」（while-away-timeline.md 第 3 节、l3-companion.md 第 3 节）。 */
export function TimelinePage() {
  const { characterId = '' } = useParams();
  const navigate = useNavigate();
  const { state } = useChat();
  const { session } = useAuth();
  const owner = session
    ? { userId: session.user.userId, sessionId: session.session.sessionId }
    : null;
  const ownerKey = `${owner?.userId}:${owner?.sessionId}:${characterId}`;
  const currentOwner = useRef(ownerKey);
  currentOwner.current = ownerKey;
  const contact = state.contacts.find((item) => item.characterId === characterId);
  const ecology = useRemote(
    EcologyEndpoints.get,
    { networkOnly: true },
    true,
    'weiban:ecology-updated',
  );
  const [items, setItems] = useState<Item[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [legacy, setLegacy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState<Item | null>(null);
  const [removingBusy, setRemovingBusy] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const sentinel = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const publicRevision = useRef(0);
  const shownHighlights = useRef(new Set<string>());
  const done = cursor === null;
  const load = useCallback(async () => {
    if (busy.current || cursor === null) return;
    busy.current = true;
    setLoading(true);
    setError('');
    try {
      let version = publicRevision.current;
      let page = await fetchPage(characterId, cursor, legacy);
      if (currentOwner.current !== ownerKey) return;
      // 回前台重读过官宣时，仍在路上的旧时间线可能带着已改期的另一份副本。
      // 同一页最多重读一次。若再次失效，只保留普通日常，绝不循环重试。
      if (
        version !== publicRevision.current &&
        page.items.some((i) => i.source === 'public_update')
      ) {
        version = publicRevision.current;
        page = await fetchPage(characterId, cursor, legacy);
        if (currentOwner.current !== ownerKey) return;
      }
      const additions = page.items.filter(
        (i) =>
          i.source !== 'public_update' ||
          (version === publicRevision.current && !shownHighlights.current.has(i.id)),
      );
      setItems((previous) => [...previous, ...additions]);
      setCursor(page.nextCursor);
      setLegacy(page.legacy);
    } catch (e) {
      if (currentOwner.current !== ownerKey) return;
      setError(friendlyError(e));
    } finally {
      if (currentOwner.current === ownerKey) {
        busy.current = false;
        setLoading(false);
      }
    }
  }, [characterId, cursor, legacy, ownerKey]);
  useEffect(() => {
    busy.current = false;
    publicRevision.current++;
    shownHighlights.current.clear();
    setItems([]);
    setCursor(undefined);
    setLegacy(false);
    setError('');
    setLoading(false);
    setRemoving(null);
    setRemovingBusy(false);
    setRemoveError('');
  }, [ownerKey]);
  const removeEpisode = async () => {
    if (!removing || !owner || removingBusy || !api.owns(owner)) return;
    setRemovingBusy(true);
    setRemoveError('');
    try {
      await api.call(TimelineEndpoints.removeEpisode, {
        networkOnly: true,
        params: { characterId, episodeId: removing.id },
      });
      if (!api.owns(owner) || currentOwner.current !== ownerKey) return;
      setItems((items) => items.filter((item) => item.id !== removing.id));
      setRemoving(null);
    } catch (error) {
      if (api.owns(owner) && currentOwner.current === ownerKey)
        setRemoveError(friendlyError(error));
    } finally {
      if (api.owns(owner) && currentOwner.current === ownerKey) setRemovingBusy(false);
    }
  };
  useEffect(() => {
    const element = sentinel.current;
    if (!element || done || error) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void load();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [done, error, load]);
  const highlights = useRemote(
    CharacterHighlightEndpoints.list,
    { params: { characterId }, networkOnly: true },
    !!contact,
    'focus',
  );
  // 部分手机从后台切回时只触发可见性变化。恢复时也获取最新官宣与撤回。
  const refreshHighlights = highlights.refresh;
  useEffect(() => {
    if (!contact) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        publicRevision.current++;
        refreshHighlights();
      }
    };
    // useRemote 已在 focus 时刷新上方的作品列表，此处只标记旧时间线。
    const onFocus = () => {
      publicRevision.current++;
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
    };
  }, [contact, refreshHighlights]);
  const recent = highlights.error ? undefined : highlights.data;
  const pinned = new Set(recent?.items?.map((r) => r.updateId));
  // 同一条公开活动可能也在首屏时间线中。重新核对到撤回时，不露出旧时间线副本。
  useEffect(() => {
    if (!recent?.items?.length) return;
    const ids = shownHighlights.current;
    for (const item of recent.items) ids.add(item.updateId);
    setItems((previous) =>
      previous.some((i) => i.source === 'public_update' && ids.has(i.id))
        ? previous.filter((i) => i.source !== 'public_update' || !ids.has(i.id))
        : previous,
    );
  }, [recent, items.length]);
  const groups: Array<[string, Item[]]> = [];
  for (const item of items) {
    if (item.source === 'public_update' && pinned.has(item.id)) continue;
    const last = groups.at(-1);
    if (last && last[0] === item.date) last[1].push(item);
    else groups.push([item.date, [item]]);
  }
  const ask = contact?.conversationId
    ? (text: string) => navigate(`/chat/${contact.conversationId}`, { state: { prefill: text } })
    : undefined;
  return (
    <main className="character-activity">
      <NavBar title="TA 的动态" fallback={`/characters/${characterId}`} />
      <div className="timeline-owner">
        <CharacterAvatar id={characterId} size={40} radius={6} />
        <h2>
          <CharacterName id={characterId} fallback={contact?.remark} />
        </h2>
      </div>
      {!!recent?.items?.length && <PublicActivityList data={recent} onAsk={ask} />}
      {highlights.error && contact && highlights.errorCode !== 'not_found' && (
        <div className="panel public-state" role="alert">
          <span>作品与公开活动加载失败</span>
          <button type="button" className="plain" onClick={refreshHighlights}>
            重试
          </button>
        </div>
      )}
      <h2 className="activity-heading">日常记录</h2>
      {ecology.data && !ecology.error && (
        <TimelineEcologyNotice
          settings={ecology.data}
          characterId={characterId}
          conversationId={contact?.conversationId}
        />
      )}
      {items.length === 0 && !error && !done && (
        <div className="stack" role="status" aria-label="正在读取">
          <div className="skeleton-row" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
        </div>
      )}
      {items.length === 0 && !loading && error && (
        <div className="empty">
          <p>加载失败</p>
          <button onClick={() => void load()}>重试</button>
        </div>
      )}
      {!groups.length && !loading && !error && done && (
        <p className="hint center activity-empty">近 90 天没有日常记录</p>
      )}
      {groups.map(([date, list]) => (
        <section key={date} className="activity-day">
          <h3>
            <time dateTime={date}>{dayLabel(date)}</time>
          </h3>
          <ul>
            {list.map((item) => (
              <TimelineItem
                key={item.id}
                item={item}
                onAsk={ask}
                onRemove={(item) => {
                  setRemoving(item);
                  setRemoveError('');
                }}
              />
            ))}
          </ul>
        </section>
      ))}
      {items.length > 0 && error && (
        <button className="text-button" onClick={() => void load()}>
          加载失败，点击重试
        </button>
      )}
      {groups.length > 0 && done && <p className="hint center">仅显示最近 90 天的日常记录</p>}
      {!done && <div ref={sentinel} className="timeline-sentinel" aria-hidden />}
      {items.length > 0 && loading && <p role="status">正在读取…</p>}
      {removing && (
        <AlertDialog
          title="删除这段共同经历？"
          message={
            <>
              <p>TA 将不再通过共同经历想起这件事。</p>
              {removeError && <p role="alert">{removeError}</p>}
            </>
          }
          confirmLabel="删除并忘记"
          pending={removingBusy}
          onCancel={() => setRemoving(null)}
          onConfirm={() => void removeEpisode()}
        />
      )}
    </main>
  );
}

/** 资料页「TA 的动态」行：右侧显示最近一条事件文字。 */
export function RecentRow({ characterId }: { characterId: string }) {
  const [latest, setLatest] = useState('');
  useEffect(() => {
    let active = true;
    void fetchPage(characterId, undefined, false)
      .then((page) => {
        if (active) setLatest(page.items[0]?.summary ?? '');
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [characterId]);
  return (
    <Link className="panel row-link" to={`/characters/${characterId}/timeline`}>
      <span>TA 的动态</span>
      <small className="row-value">{latest}</small>
    </Link>
  );
}
