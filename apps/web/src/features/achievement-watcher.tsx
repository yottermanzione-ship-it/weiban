import { useEffect, useRef } from 'react';
import { GrowthCardEndpoints } from '@weiban/contracts';
import { useAuth } from '../app/auth.js';
import { api } from '../data/client.js';
import { showToast } from './toast.js';

/**
 * 获得成就的轻提示（成就型 Toast 3 秒，最多连续 3 枚，cards-familiarity.md 第 6 节）。
 * 收到 data.changed(achievements) 后重拉，按 unlockedAt 找出新获得的（T-076 交接）。
 */
export function AchievementWatcher() {
  const { session } = useAuth();
  const known = useRef<Set<number> | null>(null);
  const timers = useRef<number[]>([]);
  useEffect(() => {
    known.current = null;
    const load = () =>
      void api
        .call(GrowthCardEndpoints.listAchievements, { networkOnly: true })
        .then((r) => {
          const now = new Set(r.items.filter((a) => a.unlockedAt).map((a) => a.no));
          if (known.current) {
            const fresh = r.items.filter((a) => a.unlockedAt && !known.current!.has(a.no));
            fresh.slice(0, 3).forEach((a, i) => {
              timers.current.push(
                window.setTimeout(() => showToast(`获得成就「${a.name}」`, 3000), i * 3000),
              );
            });
          }
          known.current = now;
        })
        .catch(() => {});
    load();
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ type: string; data?: { section?: string } }>).detail;
      if (detail?.type === 'data.changed' && detail.data?.section === 'achievements') load();
    };
    window.addEventListener('weiban:update', listener);
    const pending = timers.current;
    return () => {
      window.removeEventListener('weiban:update', listener);
      pending.forEach((t) => window.clearTimeout(t));
    };
  }, [session?.user.userId]);
  return null;
}
