import { useEffect, useMemo, useRef, useState, type ComponentType, type PointerEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  CalendarBlank,
  CaretLeft,
  CaretRight,
  Gift,
  Moon,
  PawPrint,
  Sparkle,
} from './old-icons.js';
import { AwardArt } from './award-art.js';
import { keepsakeName, keepsakePicture } from './keepsake.js';
import { memoryCopy } from './shared-memory-copy.js';
import {
  GrowthCardEndpoints,
  IdentityEndpoints,
  type Achievement,
  type CardAlbum,
  type GrowthCard,
} from '@weiban/contracts';
import { useChat } from '../app/chat.js';
import { useRemote } from '../data/use-remote.js';
import { useUpdates } from '../data/updates.js';
import { useCharacterNames } from '../data/character-names.js';
import { useSeenRecord } from '../data/seen.js';
import { CharacterAvatar } from './character-avatar.js';
import {
  familiarityCapHint,
  FamiliarityGuide,
  familiarityMoons,
  familiarityProgressText,
  stageNameOf,
} from './growth.js';
import { openShare } from './share-entry.js';
import { useAchievementsDot } from './achievement-watcher.js';
import { useCardsDot } from '../data/cards-dot.js';
import { NavBar, useBack, useEscape } from './shell-kit.js';

/*
 * 卡册、好感度总览、成就页（GRW-03、GRW-05、GRW-06；设计 cards-familiarity.md、me-and-services.md 3.1/3.2）。
 * 只奖励不催促：没有倒计时、没有百分比进度条、没有「再聊 X 条」。
 */

type IconType = ComponentType<{ size?: number; weight?: 'regular' | 'fill' | 'bold' }>;

/** 卡片类型 → 颜色令牌与占位图标（cards-familiarity.md 第 6 节「卡面素材占位」）。 */
export function cardStyle(kind: string): { color: string; Icon: IconType; group: string } {
  switch (kind) {
    case 'anniversary':
      return { color: 'var(--wb-color-card-memorial)', Icon: CalendarBlank, group: 'anniversary' };
    case 'familiarity':
      return { color: 'var(--wb-color-card-familiarity)', Icon: Moon, group: 'familiarity' };
    case 'holiday':
      return { color: 'var(--wb-color-card-festival)', Icon: Gift, group: 'holiday' };
    case 'pet':
      return { color: 'var(--wb-color-card-moment)', Icon: PawPrint, group: 'moment' };
    default:
      return { color: 'var(--wb-color-card-moment)', Icon: Sparkle, group: 'moment' };
  }
}

const cardGroups = [
  ['anniversary', '纪念卡', '和 TA 认识满 7 天，会收到第一张纪念卡'],
  ['familiarity', '好感度卡', '好感度升级时会收到好感度卡'],
  ['holiday', '节日卡', '节日当天和 TA 聊天，就会收到节日卡'],
  ['moment', '瞬间卡', '一起经历的特别时刻会变成瞬间卡'],
] as const;

function useDisplayName(ids: string[]) {
  const { state } = useChat();
  const names = useCharacterNames(ids);
  return (id: string) =>
    state.contacts.find((c) => c.characterId === id)?.remark || names[id] || '角色';
}

function shortDate(date: string) {
  const [, m, d] = date.split('-').map(Number);
  return `${m} 月 ${d} 日`;
}

// ---------- 卡册总览（服务 › 卡册） ----------

export function CardAlbumsPage() {
  const { albums, isNew } = useCardsDot();
  const items = albums.data?.items ?? [];
  const name = useDisplayName(items.map((a) => a.characterId));
  const sorted = [...items].sort(
    (a, b) =>
      Number(isNew(b.characterId, b.obtainedCount)) -
        Number(isNew(a.characterId, a.obtainedCount)) ||
      (b.latestObtainedOn ?? '').localeCompare(a.latestObtainedOn ?? ''),
  );
  const total = items.reduce((sum, a) => sum + a.obtainedCount, 0);
  return (
    <main className="album-index">
      <NavBar title="卡册" fallback="/miniapps" />
      {albums.loading && !albums.data && (
        <div className="stack" role="status" aria-label="正在读取卡册">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skeleton-line skeleton-row" />
          ))}
        </div>
      )}
      {albums.error && !albums.data && (
        <div className="empty">
          <p>加载失败</p>
          <button onClick={albums.refresh}>重试</button>
        </div>
      )}
      {albums.data && items.length === 0 && (
        <div className="empty">
          <p>还没有角色，去添加一个吧</p>
          <Link to="/plaza">去角色广场</Link>
        </div>
      )}
      {items.length > 0 && (
        <>
          <p className="big-count">
            共收集 <strong>{total}</strong> 张
          </p>
          <div className="panel rows">
            {sorted.map((album) => (
              <Link key={album.characterId} to={`/characters/${album.characterId}/cards`}>
                <CharacterAvatar id={album.characterId} size={40} />
                <span className="overview-name">{name(album.characterId)}</span>
                <small>{album.obtainedCount} 张</small>
                {isNew(album.characterId, album.obtainedCount) && (
                  <span className="red-dot" aria-label="有新卡片" />
                )}
                <CaretRight />
              </Link>
            ))}
          </div>
        </>
      )}
    </main>
  );
}

// ---------- 某角色的卡册 ----------

export function CardFace({ card, large = false }: { card: GrowthCard; large?: boolean }) {
  const [failed, setFailed] = useState<string>();
  const remote = card.face.url;
  return (
    <span className="card-face">
      <img
        src={remote && remote !== failed ? remote : keepsakePicture(card)}
        alt=""
        loading={large ? 'eager' : 'lazy'}
        onError={() => {
          if (remote) setFailed(remote);
        }}
      />
      <small className="card-serial">No.{String(card.serialNo).padStart(3, '0')}</small>
    </span>
  );
}

function LockedCondition({ kind, condition }: { kind: string; condition: string }) {
  const clean = condition.replaceAll('熟悉度', '好感度');
  const dated = kind === 'anniversary' ? /^(.+?)（(\d{4}-\d{2}-\d{2})）$/.exec(clean) : null;
  if (dated)
    return (
      <small>
        <span className="phrase">{dated[1]}</span>
        <time dateTime={dated[2]}>{dated[2]}</time>
      </small>
    );
  const familiar = /^好感度升到「(.+)」$/.exec(clean);
  if (familiar)
    return (
      <small>
        好感度升到<span className="phrase">「{familiar[1]}」</span>
      </small>
    );
  return <small>{clean}</small>;
}

export function CardAlbumPage() {
  const { characterId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const album = useRemote(GrowthCardEndpoints.getAlbum, { params: { characterId } });
  const nickname = useRemote(IdentityEndpoints.getProfile).data?.nickname;
  const { refresh } = album;
  const { markSeen } = useCardsDot();
  const name = useDisplayName([characterId]);
  const back = useBack(`/characters/${characterId}`);
  useUpdates((update) => {
    if (
      update.type === 'data.changed' &&
      (update.data as { section?: string })?.section === 'cards'
    )
      refresh();
  });
  const obtained = useMemo(
    () =>
      (album.data?.obtained ?? [])
        .map((card) => ({
          ...card,
          title: memoryCopy(card.title, nickname),
          line: memoryCopy(card.line, nickname),
        }))
        .sort((a, b) => a.serialNo - b.serialNo),
    [album.data, nickname],
  );
  useEffect(() => {
    if (album.data) markSeen(characterId, album.data.obtained.length);
  }, [album.data, characterId, markSeen]);
  const openId = params.get('card');
  const view = params.get('view') === 'moments' ? 'moments' : 'cards';
  const openIndex = obtained.findIndex((c) => c.cardId === openId);
  const latest = obtained.reduce<string | null>(
    (max, c) => (!max || c.obtainedOn > max ? c.obtainedOn : max),
    null,
  );
  const open = (cardId: string | null) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (cardId) next.set('card', cardId);
        else next.delete('card');
        return next;
      },
      { replace: true },
    );
  return (
    <main className="personal-album">
      <NavBar onBack={back} title="角色卡册" fallback="/services/cards" />
      <div className="album-title">
        <h2>
          {name(characterId)}
          <span className="phrase">的卡册</span>
        </h2>
        <svg
          viewBox="0 0 98 30"
          width="90"
          height="28"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path
            d="M1 22C18 1 26 31 44 20C56 13 36 7 40 21C44 33 53 24 66 16"
            strokeDasharray="3 4"
          />
          <path d="m65 10 31-8-20 24 1-12 19-12-23 13Z" />
        </svg>
      </div>
      {album.loading && !album.data && <AlbumSkeleton />}
      {album.error && !album.data && (
        <div className="empty">
          <p>加载失败</p>
          <button onClick={refresh}>重试</button>
        </div>
      )}
      {album.data && obtained.length === 0 && album.data.locked.length === 0 && (
        <div className="empty">
          <p>和 TA 认识满 7 天，会收到第一张纪念卡</p>
        </div>
      )}
      {album.data && (obtained.length > 0 || album.data.locked.length > 0) && (
        <>
          <p className="big-count">
            已收集 <strong>{obtained.length}</strong> 张
            {latest && <small className="hint"> 最近获得：{shortDate(latest)}</small>}
          </p>
          <div className="plaza-tabs" role="tablist">
            <button
              role="tab"
              aria-selected={view === 'cards'}
              onClick={() =>
                setParams(
                  (p) => {
                    const next = new URLSearchParams(p);
                    next.delete('view');
                    return next;
                  },
                  { replace: true },
                )
              }
            >
              <span className="tab-label" data-tab="cards">
                卡片
              </span>
            </button>
            <button
              role="tab"
              aria-selected={view === 'moments'}
              onClick={() =>
                setParams(
                  (p) => {
                    const next = new URLSearchParams(p);
                    next.set('view', 'moments');
                    return next;
                  },
                  { replace: true },
                )
              }
            >
              <span className="tab-label" data-tab="moments">
                我们的瞬间
              </span>
            </button>
          </div>
          {view === 'cards' ? (
            <AlbumGroups album={album.data} obtained={obtained} onOpen={open} />
          ) : (
            <MomentsTimeline cards={obtained} onOpen={open} />
          )}
        </>
      )}
      {openIndex >= 0 && (
        <CardDetail
          cards={obtained}
          index={openIndex}
          onIndex={(i) => open(obtained[i]?.cardId ?? null)}
          onClose={() => open(null)}
        />
      )}
    </main>
  );
}

function AlbumSkeleton() {
  return (
    <div className="stack" role="status" aria-label="正在读取卡册">
      <div className="skeleton-line" />
      {[0, 1].map((g) => (
        <div key={g} className="card-grid">
          {[0, 1, 2].map((i) => (
            <span key={i} className="card-tile skeleton-card" />
          ))}
        </div>
      ))}
    </div>
  );
}

function AlbumGroups({
  album,
  obtained,
  onOpen,
}: {
  album: CardAlbum;
  obtained: GrowthCard[];
  onOpen(cardId: string): void;
}) {
  return (
    <>
      {cardGroups.map(([group, title, emptyText]) => {
        const cards = obtained.filter((c) => cardStyle(c.kind).group === group);
        const locked =
          group === 'anniversary' || group === 'familiarity'
            ? album.locked.filter((c) => cardStyle(c.kind).group === group)
            : [];
        const { color } = cardStyle(group);
        return (
          <section key={group}>
            <h2 className="section-label">
              <span className="type-dot" style={{ background: color }} aria-hidden />
              {title}
            </h2>
            {cards.length === 0 && locked.length === 0 ? (
              <p className="hint">{emptyText}</p>
            ) : (
              <div className="card-grid">
                {cards.map((card) => (
                  <button
                    key={card.cardId}
                    className="card-tile"
                    onClick={() => onOpen(card.cardId)}
                    aria-label={`No.${String(card.serialNo).padStart(3, '0')} ${keepsakeName(card)}`}
                  >
                    <CardFace card={card} />
                    <span className="card-tile-title">{keepsakeName(card)}</span>
                  </button>
                ))}
                {locked.map((card, i) => (
                  <div key={`locked-${i}`} className="card-tile locked" aria-label="未获得">
                    <span className="card-face silhouette" aria-hidden>
                      <img alt="" src={keepsakePicture(card)} loading="lazy" />
                      <span className="card-lock" aria-hidden="true">
                        <svg
                          width="14"
                          height="14"
                          viewBox="0 0 16 16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                        >
                          <rect x="3" y="7" width="10" height="7" rx="2" />
                          <path d="M5 7V5a3 3 0 0 1 6 0v2M8 10v2" />
                        </svg>
                      </span>
                    </span>
                    <span className="card-tile-title">{keepsakeName(card)}</span>
                    <LockedCondition kind={card.kind} condition={card.condition} />
                  </div>
                ))}
              </div>
            )}
          </section>
        );
      })}
    </>
  );
}

/** 卡片详情（cards-familiarity.md 3.3）：全屏遮罩、点卡片翻面、左右切换、生成分享图。 */
function CardDetail({
  cards,
  index,
  onIndex,
  onClose,
}: {
  cards: GrowthCard[];
  index: number;
  onIndex(index: number): void;
  onClose(): void;
}) {
  const navigate = useNavigate();
  useEscape(onClose);
  const card = cards[index]!;
  const [back, setBack] = useState(false);
  const [opened, saveOpened] = useSeenRecord<string[]>('cards-opened');
  const [pop, setPop] = useState(false);
  const start = useRef<number | null>(null);
  useEffect(() => {
    setBack(false);
    if (opened && !opened.includes(card.cardId)) {
      setPop(true);
      saveOpened([...opened.slice(-500), card.cardId]);
    } else if (!opened) saveOpened([card.cardId]);
  }, [card.cardId, opened, saveOpened]);
  const serial = `No.${String(card.serialNo).padStart(3, '0')}`;
  return (
    <div
      className="card-detail-scrim"
      role="dialog"
      aria-label="卡片详情"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`card-detail ${pop ? 'card-pop' : ''}`}
        onAnimationEnd={() => setPop(false)}
        onPointerDown={(e: PointerEvent) => {
          start.current = e.clientX;
        }}
        onPointerUp={(e: PointerEvent) => {
          const dx = start.current === null ? 0 : e.clientX - start.current;
          start.current = null;
          if (dx < -50 && index < cards.length - 1) onIndex(index + 1);
          else if (dx > 50 && index > 0) onIndex(index - 1);
          else setBack((b) => !b);
        }}
      >
        <div className="card-side" style={{ opacity: back ? 0 : 1 }} aria-hidden={back}>
          <CardFace card={card} large />
          <strong>{keepsakeName(card)}</strong>
          <p>{card.line}</p>
          <small className="hint">
            {serial} · {card.obtainedOn}
          </small>
        </div>
        <div className="card-side card-back" style={{ opacity: back ? 1 : 0 }} aria-hidden={!back}>
          <small className="hint">{serial}</small>
          <p>{card.line || keepsakeName(card)}</p>
          <small className="hint">获得于 {card.obtainedOn}</small>
        </div>
      </div>
      <div className="button-row">
        <button
          className="icon-button"
          aria-label="上一张"
          disabled={index === 0}
          onClick={() => onIndex(index - 1)}
        >
          <CaretLeft size={20} />
        </button>
        <button
          className="tonal"
          onClick={() => openShare(navigate, { kind: 'card', cardId: card.cardId })}
        >
          生成分享图
        </button>
        <button className="text-button" onClick={onClose}>
          关闭
        </button>
        <button
          className="icon-button"
          aria-label="下一张"
          disabled={index >= cards.length - 1}
          onClick={() => onIndex(index + 1)}
        >
          <CaretRight size={20} />
        </button>
      </div>
    </div>
  );
}

// ---------- 好感度总览（服务 › 好感度） ----------

const moons = familiarityMoons;

export function FamiliarityOverviewPage() {
  const list = useRemote(GrowthCardEndpoints.listFamiliarity);
  const items = list.data?.items ?? [];
  const name = useDisplayName(items.map((i) => i.characterId));
  return (
    <main className="familiarity-index">
      <NavBar title="好感度" fallback="/me" />
      {list.loading && !list.data && <div className="skeleton-line" role="status" />}
      {list.error && !list.data && (
        <div className="empty">
          <p>加载失败</p>
          <button onClick={list.refresh}>重试</button>
        </div>
      )}
      {list.data && items.length === 0 && (
        <div className="empty">
          <p>还没有角色，去添加一个吧</p>
          <Link to="/plaza">去角色广场</Link>
        </div>
      )}
      <div className="panel rows">
        {items.map((info) => {
          const progress =
            info.pointsToNextLevel === null || familiarityCapHint(info)
              ? 1
              : info.pointsInLevel / (info.pointsInLevel + info.pointsToNextLevel);
          return (
            <Link key={info.characterId} to={`/characters/${info.characterId}`}>
              <CharacterAvatar id={info.characterId} size={40} />
              <span className="overview-name">
                {name(info.characterId)}
                <small className="hint familiarity-current">
                  <span className="phrase">
                    <span
                      aria-hidden
                      style={{ color: `var(--wb-color-familiarity-l${info.level})` }}
                    >
                      {moons[info.level - 1]}
                    </span>{' '}
                    {stageNameOf(info)}
                  </span>
                  <span className="phrase tabular">{info.totalPoints} 点</span>
                </small>
                <span className="meter" aria-hidden>
                  <span style={{ transform: `scaleX(${progress})` }} />
                </span>
                <small className="hint familiarity-next">{familiarityProgressText(info)}</small>
              </span>
              <CaretRight />
            </Link>
          );
        })}
      </div>
      {items[0]?.progressRules && (
        <details className="overview-guide">
          <summary>好感度怎么提升</summary>
          <FamiliarityGuide info={items[0]} overview />
        </details>
      )}
    </main>
  );
}

// ---------- 成就 ----------

const achievementGroups = [
  ['acquaintance', '相识'],
  ['chat_call', '聊天与通话'],
  ['group_moments', '群聊与朋友圈'],
  ['collect', '收藏与卡片'],
  ['anniversary', '纪念日与好感度'],
  ['play', '互动玩法'],
] as const;

function focusBadge(cell: HTMLButtonElement) {
  cell.focus({ preventScroll: true });
  cell.scrollIntoView({ block: 'center', inline: 'nearest' });
}

export function AchievementsPage() {
  const { list, isNew, markSeen } = useAchievementsDot();
  const [open, setOpen] = useState<Achievement | null>(null);
  useEscape(() => setOpen(null));
  const grid = useRef<HTMLElement>(null);
  const viewed = useRef(new Map<number, Achievement>());
  const initialJump = useRef(false);
  const markRef = useRef(markSeen);
  const items = list.data?.items ?? [];
  const unread = items.filter(isNew);
  const next = () => {
    const cells = Array.from(
      grid.current?.querySelectorAll<HTMLButtonElement>('[data-unread]') ?? [],
    );
    const index = cells.findIndex((cell) => !viewed.current.has(Number(cell.dataset.unread)));
    const nextCell = cells[index < 0 ? 0 : index];
    if (nextCell) focusBadge(nextCell);
  };
  useEffect(() => {
    markRef.current = markSeen;
  });
  useEffect(() => {
    const shown = viewed.current;
    // 只有真正出现在视口中的成就才会在离开时消点。失败、未加载、未看到的项目仍保持未读。
    return () => {
      if (shown.size) markRef.current([...shown.values()]);
    };
  }, []);
  useEffect(() => {
    const cells = grid.current?.querySelectorAll<HTMLButtonElement>('[data-unread]');
    if (!cells?.length || !list.data || open) return;
    const byNo = new Map(list.data.items.map((a) => [a.no, a]));
    const observer =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(
            (entries) => {
              if (document.hidden || document.querySelector('[role="dialog"]')) return;
              for (const entry of entries) {
                if (!entry.isIntersecting || entry.intersectionRatio < 0.65) continue;
                const a = byNo.get(Number((entry.target as HTMLButtonElement).dataset.unread));
                if (a) viewed.current.set(a.no, a);
              }
            },
            { threshold: 0.65, rootMargin: '-60px 0px -8px' },
          )
        : null;
    const frame = requestAnimationFrame(() => {
      if (!initialJump.current && !document.hidden && !document.querySelector('[role="dialog"]')) {
        initialJump.current = true;
        if (cells[0]?.isConnected) focusBadge(cells[0]);
      }
      cells.forEach((cell) => observer?.observe(cell));
    });
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [list.data, open]);
  const unlocked = items.filter((a) => a.unlockedAt).length;
  return (
    <main ref={grid} className="achievement-page">
      <NavBar title="成就" fallback="/miniapps" />
      <p className="big-count center">
        已获得{' '}
        <strong>
          {list.data ? unlocked : '—'} / {list.data ? items.length : '—'}
        </strong>
      </p>
      {unread.length > 0 && (
        <button type="button" className="achievement-jump" onClick={next}>
          查看新成就 · {unread.length}
        </button>
      )}
      {list.loading && !list.data && (
        <div className="badge-grid" role="status" aria-label="正在读取成就">
          {[0, 1, 2, 3].map((i) => (
            <span key={i} className="badge skeleton-badge" />
          ))}
        </div>
      )}
      {list.error && !list.data && (
        <div className="empty">
          <p>加载失败</p>
          <button onClick={list.refresh}>重试</button>
        </div>
      )}
      {achievementGroups.map(([group, title]) => {
        const groupItems = items
          .filter((a) => a.group === group)
          .sort((a, b) =>
            a.unlockedAt && b.unlockedAt
              ? a.unlockedAt.localeCompare(b.unlockedAt)
              : a.unlockedAt
                ? -1
                : b.unlockedAt
                  ? 1
                  : a.no - b.no,
          );
        if (groupItems.length === 0) return null;
        return (
          <section key={group}>
            <h2 className="section-label">{title}</h2>
            <div className="badge-grid">
              {groupItems.map((a) => {
                return (
                  <button
                    key={a.no}
                    className="badge-cell"
                    data-unread={isNew(a) ? a.no : undefined}
                    onClick={() => {
                      if (isNew(a)) viewed.current.set(a.no, a);
                      setOpen(a);
                    }}
                  >
                    <span
                      className={`badge ${a.unlockedAt ? '' : 'locked'}`}
                      aria-label={a.unlockedAt ? '已获得' : '未获得'}
                    >
                      <AwardArt no={a.no} group={a.group} />
                      {isNew(a) && <span className="red-dot" role="img" aria-label="新获得" />}
                    </span>
                    <small>{a.name}</small>
                    {!a.unlockedAt && a.progress && (
                      <span className="badge-progress">
                        {a.progress.current} / {a.progress.target}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </section>
        );
      })}
      {open && (
        <div
          className="dialog-scrim"
          onClick={(e) => {
            if (e.target === e.currentTarget) setOpen(null);
          }}
        >
          <div
            className="sheet-panel award-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={open.name}
          >
            <AwardArt no={open.no} group={open.group} />
            <strong>{open.name}</strong>
            <p>{open.condition.replaceAll('熟悉度', '好感度')}</p>
            {open.unlockedAt ? (
              <small className="hint">
                获得于 {new Date(open.unlockedAt).toLocaleDateString('zh-CN')}
              </small>
            ) : open.progress ? (
              <small className="hint">
                {open.progress.current} / {open.progress.target}
              </small>
            ) : (
              <small className="hint">还没有获得</small>
            )}
            <button className="primary" onClick={() => setOpen(null)}>
              知道了
            </button>
          </div>
        </div>
      )}
    </main>
  );
}

/**
 * 「我们的瞬间」视图（保留旧版好交互，docs/refactor/02 第 7.2 节）：
 * 把已获得的卡片按获得日期排成一条时间线，像回看你们的「第一次……」。只用已有卡片数据。
 */
function MomentsTimeline({ cards, onOpen }: { cards: GrowthCard[]; onOpen(cardId: string): void }) {
  const list = [...cards].sort(
    (a, b) => a.obtainedOn.localeCompare(b.obtainedOn) || a.serialNo - b.serialNo,
  );
  if (list.length === 0) return <p className="empty">还没有瞬间，慢慢来</p>;
  return (
    <ol className="moments-line" aria-label="我们的瞬间">
      {list.map((card) => (
        <li key={card.cardId}>
          <time dateTime={card.obtainedOn}>{shortDate(card.obtainedOn)}</time>
          <button type="button" className="moment-keepsake" onClick={() => onOpen(card.cardId)}>
            <strong>{keepsakeName(card)}</strong>
            {card.line && <small className="hint">{card.line}</small>}
          </button>
        </li>
      ))}
    </ol>
  );
}
