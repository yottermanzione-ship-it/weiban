import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useAuth } from '../app/auth.js';

/**
 * 「看过了」记录（卡册、成就宫格红点用）：只存本机，读写失败时当作没有红点。
 * 第一次使用时把当前状态记为基线，已有的卡片 / 成就不亮红点。
 */
const EVENT = 'weiban:seen-changed';

function snapshot(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function decode<T>(raw: string | null): T | null {
  try {
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function subscribe(refresh: () => void) {
  window.addEventListener(EVENT, refresh);
  window.addEventListener('storage', refresh);
  return () => {
    window.removeEventListener(EVENT, refresh);
    window.removeEventListener('storage', refresh);
  };
}

export function useSeenRecord<T>(name: string) {
  const { session } = useAuth();
  const key = `wb.seen.${name}.${session?.user.userId ?? 'anon'}`;
  const raw = useSyncExternalStore(subscribe, () => snapshot(key));
  const value = useMemo(() => decode<T>(raw), [raw]);
  const save = useCallback(
    (next: T | ((current: T | null) => T)) => {
      const previous = snapshot(key);
      const updated =
        typeof next === 'function' ? (next as (current: T | null) => T)(decode<T>(previous)) : next;
      try {
        const encoded = JSON.stringify(updated);
        if (encoded === previous) return;
        localStorage.setItem(key, encoded);
      } catch {
        return;
      }
      window.dispatchEvent(new Event(EVENT));
    },
    [key],
  );
  return [value, save] as const;
}
