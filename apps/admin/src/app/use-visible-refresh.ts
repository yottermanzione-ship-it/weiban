import { useCallback, useEffect, useEffectEvent, useRef } from 'react';

/** Refresh visible display data. A change during an active read needs one follow-up read. */
export function useVisibleRefresh(
  intervalMs: number,
  load: (signal: AbortSignal) => Promise<void>,
) {
  const read = useEffectEvent(load);
  const invalidate = useRef<() => void>(() => {});

  useEffect(() => {
    let dueAt = 0;
    let dirty = false;
    let disposed = false;
    let timer: number | undefined;
    let request: AbortController | undefined;
    function schedule() {
      window.clearTimeout(timer);
      if (disposed || document.visibilityState === 'hidden' || request) return;
      timer = window.setTimeout(start, dirty ? 0 : Math.max(0, dueAt - Date.now()));
    }
    function start() {
      if (disposed || document.visibilityState === 'hidden' || request) return;
      dirty = false;
      request = new AbortController();
      const finish = () => {
        request = undefined;
        dueAt = Date.now() + intervalMs;
        schedule();
      };
      void read(request.signal).then(finish, finish);
    }
    invalidate.current = () => {
      dirty = true;
      schedule();
    };
    document.addEventListener('visibilitychange', schedule);
    schedule();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      request?.abort();
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [intervalMs]);

  return useCallback(() => invalidate.current(), []);
}
