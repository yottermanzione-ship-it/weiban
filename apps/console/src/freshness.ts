import { onBeforeUnmount, onMounted, watch } from 'vue';

// 只在当前页面可见且没有编辑任务时刷新。弹窗期间的多次通知合并成一次读取。
export function whenVisible(reload: () => Promise<void>, blocked: () => boolean, interval = 0) {
  let waiting = false,
    running = false,
    stopped = false,
    job: number | undefined;
  function ready() {
    return !document.hidden && navigator.onLine !== false && !blocked();
  }
  function schedule() {
    window.clearTimeout(job);
    if (stopped || running || !ready()) return;
    if (waiting || interval) job = window.setTimeout(run, waiting ? 100 : interval);
  }
  async function run() {
    if (stopped || running || !ready()) return;
    waiting = false;
    running = true;
    try {
      await reload();
    } finally {
      running = false;
      schedule();
    }
  }
  function request() {
    waiting = true;
    schedule();
  }
  function visible() {
    if (document.hidden) window.clearTimeout(job);
    else request();
  }
  watch(blocked, () => schedule());
  onMounted(() => {
    window.addEventListener('online', request);
    document.addEventListener('visibilitychange', visible);
    schedule();
  });
  onBeforeUnmount(() => {
    stopped = true;
    window.clearTimeout(job);
    window.removeEventListener('online', request);
    document.removeEventListener('visibilitychange', visible);
  });
  return request;
}
