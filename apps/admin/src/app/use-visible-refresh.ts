import { useCallback, useEffect, useEffectEvent, useRef } from 'react';

/** Refresh visible display data. A change during an active read needs one follow-up read. */
export function useVisibleRefresh(
  intervalMs: number | null,
  load: (signal: AbortSignal) => Promise<void>,
) {
  const read = useEffectEvent(load);
  const invalidate = useRef<() => void>(() => {});

  useEffect(() => {
    let dueAt = 0;
    let dirty = true;
    let disposed = false;
    let timer: number | undefined;
    let request: AbortController | undefined;
    function schedule() {
      window.clearTimeout(timer);
      if (disposed || document.visibilityState === 'hidden' || request) return;
      if (!dirty && intervalMs === null) return;
      timer = window.setTimeout(start, dirty ? 0 : Math.max(0, dueAt - Date.now()));
    }
    function start() {
      if (disposed || document.visibilityState === 'hidden' || request) return;
      dirty = false;
      request = new AbortController();
      const finish = () => {
        request = undefined;
        dueAt = Date.now() + (intervalMs ?? 0);
        schedule();
      };
      void read(request.signal).then(finish, finish);
    }
    invalidate.current = () => {
      dirty = true;
      schedule();
    };
    // Event-driven consumers read on return even when no polling timer is running.
    const wake = intervalMs === null ? invalidate.current : schedule;
    document.addEventListener('visibilitychange', wake);
    if (intervalMs === null) window.addEventListener('online', wake);
    schedule();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      request?.abort();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    };
  }, [intervalMs]);

  return useCallback(() => invalidate.current(), []);
}
