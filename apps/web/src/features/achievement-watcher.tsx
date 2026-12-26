import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { GrowthCardEndpoints, type Achievement } from '@weiban/contracts';
import { useRemote } from '../data/use-remote.js';
import { useSeenRecord } from '../data/seen.js';
import { useUpdates } from '../data/updates.js';
import { showToast } from './toast.js';

// 成就解锁后不会撤销。按服务端的编号和获得时间确认，避免设备时间偏差、同一毫秒多次解锁漏看。
type ReadMap = Record<number, string>;
type Seen = string | ReadMap;
function readMap(previous: Seen | null, items: Achievement[]): ReadMap {
  if (previous && typeof previous === 'object' && !Array.isArray(previous)) return previous;
  const result: ReadMap = {};
  for (const a of items) {
    if (
      a.unlockedAt &&
      (typeof previous !== 'string' || !(Date.parse(a.unlockedAt) > Date.parse(previous)))
    )
      result[a.no] = a.unlockedAt;
  }
  return result;
}
function useAchievementState() {
  const list = useRemote(
    GrowthCardEndpoints.listAchievements,
    { networkOnly: true },
    true,
    'weiban:refresh-achievements',
  );
  const { data, refresh } = list;
  const [seen, save] = useSeenRecord<Seen>('achievements');
  const known = useRef<Set<number> | null>(null);
  const timers = useRef(new Set<number>());
  useUpdates((update) => {
    if (
      update.type === 'data.changed' &&
      (update.data as { section?: string })?.section === 'achievements'
    )
      refresh();
  });
  useEffect(() => {
    const pending = timers.current;
    const resume = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
      pending.forEach((id) => window.clearTimeout(id));
      pending.clear();
    };
  }, [refresh]);
  useEffect(() => {
    if (!data) return;
    if (!seen || typeof seen === 'string' || Array.isArray(seen))
      save((current) => readMap(current, data.items));
    const unlocked = data.items.filter((a) => a.unlockedAt);
    const last = known.current;
    if (last) {
      const pending = timers.current;
      const fresh = unlocked.filter((a) => !last.has(a.no)).slice(0, Math.max(0, 3 - pending.size));
      for (const a of fresh) {
        const id = window.setTimeout(() => {
          pending.delete(id);
          showToast(`获得成就「${a.name}」`, 3000);
        }, pending.size * 3000);
        pending.add(id);
      }
    }
    known.current = new Set(unlocked.map((a) => a.no));
  }, [data, seen, save]);
  const read = readMap(seen, data?.items ?? []);
  const isNew = (a: Achievement) => !!a.unlockedAt && read[a.no] !== a.unlockedAt;
  return {
    list,
    isNew,
    any: !!data?.items.some(isNew),
    markSeen: (items: Achievement[]) => {
      if (!items.length) return;
      save((current) => {
        const next = { ...readMap(current, []) };
        for (const a of items) if (a.unlockedAt) next[a.no] = a.unlockedAt;
        return next;
      });
    },
  };
}

const Context = createContext<ReturnType<typeof useAchievementState> | null>(null);
export function useAchievementsDot() {
  const value = useContext(Context);
  if (!value) throw new Error('Missing AchievementWatcher');
  return value;
}
/** 登录后只有一份成就列表，切换账号时连同提醒计时器一起销毁。 */
export function AchievementWatcher({ children }: { children: ReactNode }) {
  const state = useAchievementState();
  return <Context.Provider value={state}>{children}</Context.Provider>;
}
