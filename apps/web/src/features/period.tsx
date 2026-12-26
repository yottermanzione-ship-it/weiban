import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { CaretLeft, CaretRight } from './old-icons.js';
import {
  HealthEndpoints,
  HealthTagEndpoints,
  latePeriodRuns,
  LocalDate,
  type PeriodDay,
  type CycleRecord,
  type DayLog,
  type HealthSettings,
  type PeriodFlow,
  type PeriodPain,
  type PredictionResult,
} from '@weiban/contracts';
import { ApiFailure } from '@weiban/client-core';
import { useAuth } from '../app/auth.js';
import { useChat } from '../app/chat.js';
import { api } from '../data/client.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { useCharacterNames } from '../data/character-names.js';
import { CharacterAvatar } from './character-avatar.js';
import { NavBar } from './shell-kit.js';
import { AlertDialog, Dialog } from './toast.js';
import { SelectField } from './wheel-picker.js';

/*
 * 经期日记（PLAY-01，设计见 docs/design/pages/period-diary.md）。
 * 健康数据一律 networkOnly：不写入本机响应缓存（IndexedDB），只在页面内存里。
 */

const DAY = 86400000;
function today(): string {
  return toDate(new Date());
}
function toDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function parse(date: string): Date {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d);
}
function addDays(date: string, days: number): string {
  const d = parse(date);
  d.setDate(d.getDate() + days);
  return toDate(d);
}
function diffDays(a: string, b: string): number {
  return Math.round((parse(b).getTime() - parse(a).getTime()) / DAY);
}
function monthDay(date: string): string {
  const d = parse(date);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}
function cycleEnd(cycle: CycleRecord): string {
  const cap = addDays(cycle.startDate, 14);
  return cycle.endDate ?? (cap < today() ? cap : today());
}
function cycleOf(cycles: CycleRecord[], date: string): CycleRecord | undefined {
  for (const cycle of cycles) {
    const end = cycleEnd(cycle);
    if (cycle.startDate <= date && date <= end) return cycle;
    if (date <= end) continue;
    const run = latePeriodRuns(cycle.dayLogs, end).find((days) =>
      days.some((day) => day.date === date),
    );
    // 晚记是已发生的短段，不提供会改写原周期的「经期结束了」操作。
    if (run) return { ...cycle, startDate: run[0]!.date, endDate: run.at(-1)!.date };
  }
  return undefined;
}

const introKey = (userId: string) => `weiban:period-intro:${userId}`;
function useIntro() {
  const { session } = useAuth();
  const key = introKey(session?.user.userId ?? '');
  const [seen, setSeen] = useState(() => {
    try {
      return localStorage.getItem(key) === '1';
    } catch {
      return false;
    }
  });
  const set = (value: boolean) => {
    try {
      if (value) localStorage.setItem(key, '1');
      else localStorage.removeItem(key);
    } catch {
      // 无法保存时，下次进入会再看到一次说明，不影响使用。
    }
    setSeen(value);
  };
  return [seen, set] as const;
}

/** 读取全部经期记录（游标翻页直到结束）、预测与设置。 */
function usePeriodData() {
  const [cycles, setCycles] = useState<CycleRecord[]>();
  const [prediction, setPrediction] = useState<PredictionResult>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setError('');
    void (async () => {
      try {
        const all: CycleRecord[] = [];
        let cursor: string | undefined;
        do {
          const page = await api.call(HealthEndpoints.listCycles, {
            query: { limit: 100, cursor },
            networkOnly: true,
          });
          all.push(...page.items);
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        const predicted = await api.call(HealthEndpoints.getPrediction, { networkOnly: true });
        if (!active) return;
        setCycles(all.sort((a, b) => b.startDate.localeCompare(a.startDate)));
        setPrediction(predicted);
      } catch (e) {
        if (active) setError(friendlyError(e));
      }
    })();
    return () => {
      active = false;
    };
  }, [revision]);
  return { cycles, prediction, error, refresh: () => setRevision((v) => v + 1) };
}

function conflictMessage(e: unknown): string {
  return e instanceof ApiFailure && e.status === 409
    ? '这段日期与已有的经期记录重叠'
    : friendlyError(e);
}

function Intro({ onStart }: { onStart(): void }) {
  return (
    <div className="period-intro stack">
      <div className="period-emblem" aria-hidden="true">
        <svg
          width="56"
          height="56"
          viewBox="0 0 56 56"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.7"
          strokeLinecap="round"
        >
          <rect x="6" y="10" width="44" height="40" rx="9" />
          <path d="M6 21h44M17 6v9M39 6v9" />
          <path
            fill="currentColor"
            stroke="none"
            d="M28 44a7 7 0 0 1-7-7c0-4 4-8 7-12 3 4 7 8 7 12a7 7 0 0 1-7 7"
          />
        </svg>
      </div>
      <h2>记录你的周期</h2>
      <p>记录加密保存，只与获授权的好友分享。不会出现在朋友圈、群聊、分享图或人设广场。</p>
      <p className="hint">预测仅供参考，不能用于避孕或医疗判断。</p>
      <div className="action-footer">
        <button className="primary" onClick={onStart}>
          开始记录
        </button>
      </div>
    </div>
  );
}

function StatusCard({
  cycles,
  prediction,
  busy,
  onStart,
  onEnd,
}: {
  cycles: CycleRecord[];
  prediction: PredictionResult;
  busy: boolean;
  onStart(): void;
  onEnd(cycle: CycleRecord): void;
}) {
  const now = today();
  const current = cycleOf(cycles, now);
  const uncertain = prediction.confidence !== 'normal';
  if (cycles.length === 0)
    return (
      <section className="panel stack period-status">
        <p>记下最近一次经期，就能帮你预测下一次</p>
        <button className="primary" disabled={busy} onClick={onStart}>
          记录一次经期
        </button>
      </section>
    );
  if (current) {
    const day = diffDays(current.startDate, now) + 1;
    const left =
      prediction.predictedDays !== null ? Math.max(prediction.predictedDays - day, 0) : null;
    return (
      <section className="panel stack period-status">
        <strong className="period-status-title">经期第 {day} 天</strong>
        <small>
          {uncertain
            ? '记录较少 / 不规律，预测可能不准'
            : left !== null
              ? `预计还有 ${left} 天`
              : ''}{' '}
          · {prediction.disclaimer}
        </small>
        <div className="button-row">
          <Link className="button primary" to={`/services/period/day/${now}`}>
            记录今天
          </Link>
          {!current.endDate && (
            <button disabled={busy} onClick={() => onEnd(current)}>
              经期结束了
            </button>
          )}
        </div>
      </section>
    );
  }
  const next = prediction.predictedNextStart;
  return (
    <section className="panel stack period-status">
      <strong className="period-status-title">
        {next && diffDays(now, next) >= 0 ? `距下次预计还有 ${diffDays(now, next)} 天` : '经期日记'}
      </strong>
      <small>
        {uncertain ? '记录较少 / 不规律，预测可能不准' : next ? `预计 ${monthDay(next)}开始` : ''} ·{' '}
        {prediction.disclaimer}
      </small>
      <div className="button-row">
        <button className="primary" disabled={busy} onClick={onStart}>
          经期开始了
        </button>
        <Link className="button" to={`/services/period/day/${now}`}>
          记录今天
        </Link>
      </div>
    </section>
  );
}

function Calendar({
  cycles,
  prediction,
  month,
  onMonth,
}: {
  cycles: CycleRecord[];
  prediction: PredictionResult;
  month: string;
  onMonth(month: string): void;
}) {
  const navigate = useNavigate();
  const now = today();
  const first = parse(`${month}-01`);
  const offset = (first.getDay() + 6) % 7;
  const count = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const recorded = new Set<string>();
  const logged = new Set<string>();
  for (const cycle of cycles) {
    const start = month + '-01',
      last = month + '-' + count;
    const upper = cycleEnd(cycle) > last ? last : cycleEnd(cycle);
    for (let d = cycle.startDate < start ? start : cycle.startDate; d <= upper; d = addDays(d, 1))
      recorded.add(d);
    for (const log of cycle.dayLogs) {
      // 旧版允许超过连续推算上限后继续记单日，只标记实际记录的日期。
      recorded.add(log.date);
      if (log.pain || log.flow || log.symptoms.length || log.notes) logged.add(log.date);
    }
  }
  const predicted = new Set<string>();
  if (prediction.predictedNextStart)
    for (let i = 0; i < (prediction.predictedDays ?? 5); i++)
      predicted.add(addDays(prediction.predictedNextStart, i));
  const shift = (n: number) => {
    const d = new Date(first.getFullYear(), first.getMonth() + n, 1);
    onMonth(toDate(d).slice(0, 7));
  };
  return (
    <section className="panel period-calendar">
      <header>
        <button className="icon-button" aria-label="上个月" onClick={() => shift(-1)}>
          <CaretLeft size={20} />
        </button>
        <strong>
          {first.getFullYear()} 年 {first.getMonth() + 1} 月
        </strong>
        <button className="icon-button" aria-label="下个月" onClick={() => shift(1)}>
          <CaretRight size={20} />
        </button>
      </header>
      <div className="calendar-grid" role="grid">
        {['一', '二', '三', '四', '五', '六', '日'].map((w) => (
          <span key={w} className="calendar-week">
            {w}
          </span>
        ))}
        {Array.from({ length: offset }, (_, i) => (
          <span key={`blank-${i}`} />
        ))}
        {Array.from({ length: count }, (_, i) => {
          const date = `${month}-${String(i + 1).padStart(2, '0')}`;
          const future = date > now;
          const classes = [
            'calendar-day',
            recorded.has(date) ? 'recorded' : '',
            !recorded.has(date) && predicted.has(date) ? 'predicted' : '',
            date === now ? 'today' : '',
          ].join(' ');
          return (
            <button
              key={date}
              className={classes}
              disabled={future}
              aria-label={`${monthDay(date)}${recorded.has(date) ? '，经期' : predicted.has(date) ? '，预测经期' : ''}`}
              onClick={() => navigate(`/services/period/day/${date}`)}
            >
              <span>{i + 1}</span>
              {logged.has(date) && <i className="calendar-dot" aria-hidden />}
              {date === now && <small>今天</small>}
            </button>
          );
        })}
      </div>
      <p className="calendar-legend">
        <span className="legend recorded" /> 已记录 <span className="legend predicted" />{' '}
        预测（仅供参考）
      </p>
    </section>
  );
}

/** 经期日记主页（period-diary.md 第 2、3 节）。 */
export function PeriodPage() {
  const [seen, setSeen] = useIntro();
  const data = usePeriodData();
  const auth = useRemote(HealthEndpoints.getAuthorization, { networkOnly: true });
  const { state } = useChat();
  const names = useCharacterNames(auth.data?.authorizedCharacterIds ?? []);
  const [params, setParams] = useSearchParams();
  const month = params.get('month') ?? today().slice(0, 7);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  async function run(operation: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await operation();
      setMessage('已记下');
      data.refresh();
    } catch (e) {
      setError(conflictMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const authorizedNames = (auth.data?.authorizedCharacterIds ?? [])
    .map((id) => state.contacts.find((c) => c.characterId === id)?.remark || names[id] || '角色')
    .join('、');
  return (
    <main className="period-page">
      <NavBar
        title="经期日记"
        fallback="/miniapps"
        right={
          seen ? (
            <Link className="text-button text-action" to="/services/period/settings">
              设置
            </Link>
          ) : undefined
        }
      />
      {!seen ? (
        <Intro onStart={() => setSeen(true)} />
      ) : data.error && !data.cycles ? (
        <div className="empty">
          <p role="alert">{data.error}</p>
          <button className="text-button" onClick={data.refresh}>
            重试
          </button>
        </div>
      ) : !data.cycles || !data.prediction ? (
        <div className="stack" role="status" aria-label="正在读取">
          <div className="skeleton-card" />
          <div className="skeleton-card" />
        </div>
      ) : (
        <>
          <StatusCard
            cycles={data.cycles}
            prediction={data.prediction}
            busy={busy}
            onStart={() =>
              void run(() =>
                api.call(HealthEndpoints.createCycle, { body: { startDate: today() } }),
              )
            }
            onEnd={(cycle) =>
              void run(() =>
                api.call(HealthEndpoints.updateCycle, {
                  params: { cycleId: cycle.cycleId },
                  body: { endDate: today() },
                }),
              )
            }
          />
          <Calendar
            cycles={data.cycles}
            prediction={data.prediction}
            month={month}
            onMonth={(value) => setParams({ month: value }, { replace: true })}
          />
          <div className="panel rows">
            <Link to="/services/period/authorization">
              与 TA 分享
              <small className="row-value">{authorizedNames || '还没有'}</small>
              <CaretRight />
            </Link>
            <Link to="/services/period/history">
              历史记录
              <CaretRight />
            </Link>
          </div>
          {message && <p role="status">{message}</p>}
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </main>
  );
}

const flows: Array<[PeriodFlow, string]> = [
  ['light', '少'],
  ['medium', '中'],
  ['heavy', '多'],
];
const pains: Array<[PeriodPain, string]> = [
  ['none', '无'],
  ['mild', '轻'],
  ['moderate', '中'],
  ['severe', '重'],
];

/** 读写都走请求体，日期、备注不进入接口地址或本机响应缓存。 */
export function PeriodDayPage() {
  const { date = today() } = useParams();
  if (!LocalDate.safeParse(date).success || date > today())
    return (
      <main>
        <NavBar title="经期日记" fallback="/services/period" />
        <p className="empty">{date > today() ? '未来的日子还不能记录' : '日期无效'}</p>
      </main>
    );
  return <PeriodDayEditor key={api.ownerKey() + '|' + date} date={date} />;
}

const blankDay = (date: string): DayLog => ({
  date,
  flow: null,
  pain: null,
  symptoms: [],
  notes: null,
});
function sameDayLog(a: DayLog | null, b: DayLog | null) {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.date === b.date &&
      a.notes === b.notes &&
      a.flow === b.flow &&
      a.pain === b.pain &&
      a.symptoms.length === b.symptoms.length &&
      a.symptoms.every((v, i) => v === b.symptoms[i]))
  );
}
function PeriodDayEditor({ date }: { date: string }) {
  const navigate = useNavigate();
  const owner = api.ownerKey();
  const tags = useRemote(HealthTagEndpoints.listSymptomTags);
  const [confirmed, setConfirmed] = useState<PeriodDay>();
  const [inPeriod, setInPeriod] = useState(false);
  const [log, setLog] = useState<DayLog>(() => blankDay(date));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [readAttempt, reload] = useState(0);
  const [waitForTyping, setWaitForTyping] = useState(false);
  const active = useRef(false);
  const sending = useRef(false);
  const desired = inPeriod ? log : null;
  const dirty = !!confirmed && !sameDayLog(confirmed.log, desired);
  const blocked = busy || dirty || !!(error && confirmed);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      blocked && owner === api.ownerKey() && currentLocation.pathname !== nextLocation.pathname,
  );

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void api
      .call(HealthEndpoints.readDay, {
        body: { date },
        networkOnly: true,
        signal: controller.signal,
      })
      .then((day) => {
        if (controller.signal.aborted || api.ownerKey() !== owner) return;
        setConfirmed(day);
        setLog(day.log ?? blankDay(date));
        setInPeriod(!!day.log);
      })
      .catch((e) => {
        if (!controller.signal.aborted && api.ownerKey() === owner) setError(friendlyError(e));
      });
    return () => controller.abort();
  }, [date, owner, readAttempt]);
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (!blocked) blocker.proceed();
    else setWaitForTyping(false);
  }, [blocked, blocker]);
  useEffect(() => {
    if (!blocked) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [blocked]);

  // 立即显示用户最后的选择。一次只发一笔，收到回执后只更新服务端基线，不用旧值重绘表单。
  useEffect(() => {
    if (!confirmed || busy || sending.current || error || !dirty) return;
    const previous = confirmed;
    const live = () => active.current && api.ownerKey() === owner;
    const save = async () => {
      if (!live() || sending.current) return;
      sending.current = true;
      setBusy(true);
      try {
        const result = await api.call(HealthEndpoints.writeDay, {
          body: { date, expectedRevision: previous.revision, log: desired },
          networkOnly: true,
        });
        if (live()) setConfirmed(result);
      } catch (e) {
        if (!live()) return;
        const stale = e instanceof ApiFailure && e.status === 409;
        // 先回读确认，避免因回执丢失重复改动，也不能用页面上的旧值覆盖另一台设备。
        const after = await api
          .call(HealthEndpoints.readDay, { body: { date }, networkOnly: true })
          .catch(() => null);
        if (!live()) return;
        if (after && sameDayLog(after.log, desired)) {
          setConfirmed(after);
          return;
        }
        if (after) setConfirmed(after);
        setUnknown(!after);
        const changed = stale || (!!after && !sameDayLog(after.log, previous.log));
        setConflict(changed);
        setError(
          changed
            ? '这一天的记录已在其他地方修改。'
            : !after
              ? '暂时无法确认是否保存。'
              : '没有保存成功，' + friendlyError(e),
        );
      } finally {
        sending.current = false;
        if (live()) setBusy(false);
      }
    };
    if (!waitForTyping) {
      void save();
      return;
    }
    const timer = window.setTimeout(() => setWaitForTyping(false), 450);
    return () => window.clearTimeout(timer);
  }, [busy, confirmed, date, desired, dirty, error, owner, waitForTyping]);
  const edit = (patch: Partial<DayLog>, typing = false) => {
    setLog((old) => ({ ...old, ...patch }));
    setWaitForTyping(typing);
  };
  const back = `/services/period?month=${date.slice(0, 7)}`;
  const existing = confirmed?.log;
  async function resolveFailure(discard: boolean) {
    if (!confirmed || busy) return;
    setBusy(true);
    try {
      const fresh = await api.call(HealthEndpoints.readDay, { body: { date }, networkOnly: true });
      if (!active.current || api.ownerKey() !== owner) return;
      setConfirmed(fresh);
      setUnknown(false);
      if (discard) {
        setInPeriod(!!fresh.log);
        setLog(fresh.log ?? blankDay(date));
      } else if (!sameDayLog(fresh.log, desired) && !sameDayLog(fresh.log, confirmed.log)) {
        setConflict(true);
        setError('这一天的记录已在其他地方修改。');
        return;
      }
      setConflict(false);
      setWaitForTyping(false);
      setError('');
    } catch {
      if (active.current && api.ownerKey() === owner) {
        setUnknown(true);
        setError('暂时无法确认是否保存。');
      }
    } finally {
      if (active.current && api.ownerKey() === owner) setBusy(false);
    }
  }
  const hasNotes = !!(log.notes || log.flow || log.pain || log.symptoms.length);
  return (
    <main className="period-day">
      <NavBar
        title={monthDay(date).replaceAll(' ', '')}
        fallback="/services/period"
        onBack={() => navigate(back, { replace: true })}
        right={
          busy || (!error && dirty) ? (
            <span role="status" className="hint">
              保存中…
            </span>
          ) : undefined
        }
      />
      {!confirmed ? (
        error ? (
          <div className="action-footer state-retry">
            <p role="alert">{error}</p>
            <button className="primary" onClick={() => reload((r) => r + 1)}>
              重新加载
            </button>
          </div>
        ) : (
          <p role="status" className="empty">
            正在读取…
          </p>
        )
      ) : (
        <div className="stack day-record">
          {error && (
            <div className="panel stack">
              <p role="alert">{error}</p>
              {conflict && (
                <p>
                  最新记录{existing ? '为经期中' : '已取消'}
                  {existing?.notes ? '，备注为「' + existing.notes + '」' : ''}
                </p>
              )}
              <div className="button-row">
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    void resolveFailure(true);
                  }}
                  disabled={busy}
                >
                  使用最新记录
                </button>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => {
                    if (unknown) {
                      void resolveFailure(false);
                      return;
                    }
                    setConflict(false);
                    setError('');
                    setWaitForTyping(false);
                  }}
                >
                  {unknown ? '重新核对' : conflict ? '改用我的修改' : '重试'}
                </button>
              </div>
            </div>
          )}
          <label className="check check-card">
            <input
              type="checkbox"
              checked={inPeriod}
              onChange={(e) => {
                setWaitForTyping(false);
                setInPeriod(e.target.checked);
              }}
            />
            这天在经期中
          </label>
          {!inPeriod && hasNotes && <p className="hint">重新开启可恢复本页的填写内容。</p>}
          {inPeriod && (
            <>
              <h2 className="group-label">流量</h2>
              <div className="chips">
                {flows.map(([value, label]) => (
                  <button
                    key={value}
                    className="chip"
                    aria-pressed={log.flow === value}
                    onClick={() => edit({ flow: log.flow === value ? null : value })}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <h2 className="group-label">痛感</h2>
              <div className="chips">
                {pains.map(([value, label]) => (
                  <button
                    key={value}
                    className="chip"
                    aria-pressed={log.pain === value}
                    onClick={() => edit({ pain: log.pain === value ? null : value })}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <h2 className="group-label">症状</h2>
              <div className="chips">
                {[
                  ...new Set([...(tags.data?.items.map((t) => t.name) ?? []), ...log.symptoms]),
                ].map((name) => (
                  <button
                    key={name}
                    className="chip"
                    aria-pressed={log.symptoms.includes(name)}
                    onClick={() =>
                      edit({
                        symptoms: log.symptoms.includes(name)
                          ? log.symptoms.filter((s) => s !== name)
                          : [...log.symptoms, name],
                      })
                    }
                  >
                    {name}
                  </button>
                ))}
              </div>
              <h2 className="group-label">备注</h2>
              <label>
                <textarea
                  aria-label="备注"
                  maxLength={200}
                  value={log.notes ?? ''}
                  onChange={(event) => edit({ notes: event.target.value || null }, true)}
                  onBlur={() => setWaitForTyping(false)}
                />
                <small>{(log.notes ?? '').length}/200 · 只有你自己能看到，不会告诉任何角色</small>
              </label>

              {hasNotes && (
                <button type="button" className="danger" onClick={() => edit(blankDay(date))}>
                  清空当天填写的内容
                </button>
              )}
            </>
          )}
        </div>
      )}
      {blocker.state === 'blocked' && error && (
        <AlertDialog
          title="还有更改没有确认"
          message="离开后将丢失本页尚未保存的内容。"
          confirmLabel="离开"
          cancelLabel="继续编辑"
          onCancel={() => blocker.reset()}
          onConfirm={() => blocker.proceed()}
        />
      )}
    </main>
  );
}

/** 历史记录（period-diary.md 3.3）。 */
export function PeriodHistoryPage() {
  const data = usePeriodData();
  const navigate = useNavigate();
  const [removing, setRemoving] = useState<CycleRecord | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const cycles = data.cycles ?? [];
  return (
    <main>
      <NavBar title="历史记录" fallback="/services/period" />
      {data.error && !data.cycles && (
        <div className="empty">
          <p role="alert">{data.error}</p>
          <button className="text-button" onClick={data.refresh}>
            重试
          </button>
        </div>
      )}
      {data.cycles && cycles.length === 0 && <p className="empty">还没有记录</p>}
      <div className="panel rows">
        {cycles.map((cycle, index) => {
          const end = cycleEnd(cycle);
          const previous = cycles[index + 1];
          return (
            <div key={cycle.cycleId}>
              <button
                className="row-button"
                onClick={() => navigate(`/services/period?month=${cycle.startDate.slice(0, 7)}`)}
              >
                <span>
                  {monthDay(cycle.startDate)} – {cycle.endDate ? monthDay(end) : '至今'} ·{' '}
                  {diffDays(cycle.startDate, end) + 1} 天
                </span>
                {previous && <small>周期 {diffDays(previous.startDate, cycle.startDate)} 天</small>}
              </button>
              <button
                className="text-button danger"
                disabled={busy}
                onClick={() => setRemoving(cycle)}
              >
                删除
              </button>
            </div>
          );
        })}
      </div>
      {/* U2：审计 #41 */}
      {removing && (
        <AlertDialog
          title="删除这次经期？"
          message={
            <>
              <p>这次经期的全部记录都会删除，不能恢复。</p>
              {error && <p role="alert">{error}</p>}
            </>
          }
          confirmLabel="删除经期"
          pending={busy}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            setBusy(true);
            setError('');
            void api
              .call(HealthEndpoints.deleteCycle, { params: { cycleId: removing.cycleId } })
              .then(() => {
                setRemoving(null);
                data.refresh();
              })
              .catch((e) => setError(friendlyError(e)))
              .finally(() => setBusy(false));
          }}
        />
      )}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}

/** 与 TA 分享（period-diary.md 第 4 节）。 */
export function PeriodAuthorizationPage() {
  const { state } = useChat();
  const contacts = state.contacts.filter((c) => c.status !== 'pending');
  const names = useCharacterNames(contacts.map((c) => c.characterId));
  const auth = useRemote(HealthEndpoints.getAuthorization, { networkOnly: true });
  const [ids, setIds] = useState<string[] | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const current = ids ?? auth.data?.authorizedCharacterIds ?? [];
  const nameOf = useCallback(
    (id: string) => contacts.find((c) => c.characterId === id)?.remark || names[id] || '角色',
    [contacts, names],
  );
  async function save(next: string[], done: string) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await api.call(HealthEndpoints.updateAuthorization, {
        body: { authorizedCharacterIds: next },
      });
      setIds(result.authorizedCharacterIds);
      setMessage(done);
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }
  const sorted = [...contacts].sort((a, b) =>
    nameOf(a.characterId).localeCompare(nameOf(b.characterId), 'zh-CN'),
  );
  return (
    <main className="period-sharing">
      <NavBar title="与 TA 分享" fallback="/services/period" />
      <p className="hint period-sharing-note">
        <span>
          TA 可了解经期状态、天数、<span className="phrase">下次预计日期</span>和当天的痛感与症状。
        </span>
        <span>流量、备注和历史记录仅自己可见。</span>
      </p>
      {auth.error && !auth.data && (
        <div className="empty">
          <p>加载失败</p>
          <button onClick={auth.refresh}>重试</button>
        </div>
      )}
      {auth.data && sorted.length === 0 && <p className="empty">还没有好友</p>}
      {auth.data && sorted.length > 0 && (
        <>
          <h2 className="group-label">通讯录好友</h2>
          <div className="panel rows">
            {sorted.map((c) => (
              <div key={c.characterId}>
                <CharacterAvatar id={c.characterId} size={40} />
                <label className="check grow">
                  <input
                    type="checkbox"
                    role="switch"
                    disabled={busy}
                    checked={current.includes(c.characterId)}
                    onChange={(event) => {
                      if (event.target.checked) setAsking(c.characterId);
                      else
                        void save(
                          current.filter((id) => id !== c.characterId),
                          `${nameOf(c.characterId)} 已不再知道`,
                        );
                    }}
                  />
                  {nameOf(c.characterId)}
                </label>
              </div>
            ))}
          </div>
        </>
      )}
      {/* U2：授权不是危险操作 → 普通对话框，主按钮绿字（审计 #42） */}
      {asking && (
        <Dialog
          title={`与 ${nameOf(asking)} 分享经期状态？`}
          manageFocus
          onDismiss={() => setAsking(null)}
          actions={[
            { label: '取消', disabled: busy, onClick: () => setAsking(null) },
            {
              label: '确认分享',
              tone: 'primary',
              disabled: busy,
              onClick: () => {
                const id = asking;
                setAsking(null);
                void save([...current, id], `已与 ${nameOf(id)} 分享`);
              },
            },
          ]}
        >
          <p>TA 会知道你的经期状态，并可能在合适的时候关心你</p>
        </Dialog>
      )}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}

/** 周期设置与清空经期日记（period-diary.md 3.4、3.5）。 */
export function PeriodSettingsPage() {
  const navigate = useNavigate();
  const [, setSeen] = useIntro();
  const settings = useRemote(HealthEndpoints.getSettings, { networkOnly: true });
  const [value, setValue] = useState<HealthSettings | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const current = value ?? settings.data;
  async function update(patch: Partial<HealthSettings>) {
    if (!current) return;
    const next = { ...current, ...patch };
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const saved = await api.call(HealthEndpoints.updateSettings, {
        body: { cycleLengthDays: next.cycleLengthDays, periodLengthDays: next.periodLengthDays },
      });
      setValue(saved);
      setMessage('已保存');
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="cycle-settings">
      <NavBar title="周期设置" fallback="/services/period" />
      {settings.error && !settings.data && (
        <div className="empty">
          <p>加载失败</p>
          <button onClick={settings.refresh}>重试</button>
        </div>
      )}
      {current && (
        <>
          <div className="setting-choices">
            <div className="choice-line">
              <span>周期长度</span>
              <SelectField<number>
                title="平时的周期长度"
                disabled={busy}
                value={current.cycleLengthDays}
                options={Array.from({ length: 46 }, (_, i) => i + 15).map((n) => ({
                  value: n,
                  label: `${n} 天`,
                }))}
                onChange={(cycleLengthDays) => void update({ cycleLengthDays })}
              />
            </div>
            <div className="choice-line">
              <span>经期天数</span>
              <SelectField<number>
                title="平时经期天数"
                disabled={busy}
                value={current.periodLengthDays}
                options={Array.from({ length: 15 }, (_, i) => i + 1).map((n) => ({
                  value: n,
                  label: `${n} 天`,
                }))}
                onChange={(periodLengthDays) => void update({ periodLengthDays })}
              />
            </div>
          </div>
          <p className="hint cycle-fallback">
            不足 <span className="phrase">2 个周期</span>时按此预测。
          </p>
        </>
      )}
      <button className="danger danger-row" disabled={busy} onClick={() => setConfirming(true)}>
        清空经期日记
      </button>
      {/* U2：审计 #43 */}
      {confirming && (
        <AlertDialog
          title="清空经期日记？"
          message={
            <>
              <p>所有记录都会删除，不能恢复。授权的角色也会立即不再知道。</p>
              {error && <p role="alert">{error}</p>}
            </>
          }
          confirmLabel="清空经期日记"
          pending={busy}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setBusy(true);
            setError('');
            void api
              .call(HealthEndpoints.clearAll, { body: { confirm: 'CLEAR' } })
              .then(() => {
                setSeen(false);
                navigate('/services/period', { replace: true });
              })
              .catch((e) => setError(friendlyError(e)))
              .finally(() => setBusy(false));
          }}
        />
      )}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
