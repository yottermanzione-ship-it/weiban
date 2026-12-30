import { isPreviewSite } from '../data/preview-site.js';
import { linkedAbort } from '@weiban/client-core';

export interface WebBuild {
  version: string;
  versionCode: number;
}
const RECEIPT = 'weiban:requested-web-build';
const guards = new Set<() => string | null>();
export function addRefreshGuard(guard: () => string | null): () => void {
  guards.add(guard);
  return () => {
    guards.delete(guard);
  };
}
export function assertCanRefresh() {
  for (const guard of guards) {
    const reason = guard();
    if (reason) throw new Error(reason);
  }
}
export async function readDeployedWebBuild(): Promise<WebBuild> {
  const request = new AbortController();
  const cancellation = linkedAbort([request.signal], 15_000);
  try {
    const response = await deadline(
      fetch(`/build-info.json?check=${Date.now()}`, {
        cache: 'no-store',
        redirect: 'error',
        signal: cancellation.signal,
      }),
      '检查更新超时，请检查网络后重试',
      15_000,
    );
    if (!response.ok) throw new Error(`版本服务暂时不可用（${response.status}），请稍后重试`);
    const value: unknown = await deadline(
      response.json(),
      '版本信息读取超时，请检查网络后重试',
      10_000,
    );
    if (
      !value ||
      typeof value !== 'object' ||
      !('versionCode' in value) ||
      !Number.isSafeInteger(value.versionCode) ||
      Number(value.versionCode) < 0 ||
      !('version' in value) ||
      typeof value.version !== 'string'
    )
      throw new Error('版本信息不完整，请稍后重试');
    return { version: value.version, versionCode: Number(value.versionCode) };
  } catch (error) {
    if (error instanceof Error && /^(版本|检查更新超时)/.test(error.message)) throw error;
    throw new Error('检查更新失败，请联网后重试', { cause: error });
  } finally {
    request.abort();
    cancellation.dispose();
  }
}
function deadline<T>(work: Promise<T>, message: string, ms = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
/** 同一分钟内重新构建时版本号可能相同。主动查找并等待下载，接管仍需用户确认。 */
export async function checkForWaitingWebUpdate(): Promise<boolean> {
  const container = navigator.serviceWorker;
  if (!container?.controller || new URL(container.controller.scriptURL).pathname !== '/sw.js')
    return false;
  const unavailable = '网页更新检查暂不可用，请稍后重试';
  const registration = await deadline(container.getRegistration(), unavailable, 1_000).catch(
    () => undefined,
  );
  if (!registration) throw new Error(unavailable);
  const hasInstalledWorker = () => registration.waiting?.state === 'installed';
  if (hasInstalledWorker()) return true;

  const timeout = '检查网页更新超时，请检查网络后重试';
  const limit = 15_000;
  const started = performance.now();
  let worker = registration.installing;
  if (!worker) {
    // update() 可能在安装结束前返回。记下安装对象，才能识别很快失败并被移除的 worker。
    const found = () => {
      worker = registration.installing ?? worker;
    };
    registration.addEventListener('updatefound', found);
    try {
      await deadline(
        registration.update().catch((cause: unknown) => {
          throw new Error('检查网页更新失败，请联网后重试', { cause });
        }),
        timeout,
        limit,
      );
      found();
    } finally {
      registration.removeEventListener('updatefound', found);
    }
  }
  if (hasInstalledWorker()) return true;
  if (!worker) return false;
  await waitForWorkerInstallation(
    worker,
    timeout,
    Math.max(0, limit - (performance.now() - started)),
  );
  return true;
}

async function prepareWorker() {
  if (isPreviewSite || !('serviceWorker' in navigator)) return null;
  const registration = await deadline(
    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }),
    '新版下载没有完成，请稍后重试',
  );
  await deadline(registration.update(), '新版下载没有完成，请稍后重试');
  const worker = registration.installing;
  if (worker) await waitForWorkerInstallation(worker, '新版下载没有完成，请稍后重试', 30_000);
  return registration;
}

function waitForWorkerInstallation(worker: ServiceWorker, timeout: string, ms: number) {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      worker.removeEventListener('statechange', changed);
      if (error) reject(error);
      else resolve();
    };
    const changed = () => {
      if (worker.state === 'installed' || worker.state === 'activated') finish();
      else if (worker.state === 'redundant') finish(new Error('新版下载失败，请重新检查更新'));
    };
    const timer = setTimeout(() => finish(new Error(timeout)), ms);
    worker.addEventListener('statechange', changed);
    changed();
  });
}
/** 等实际激活后再导航，不依赖 WebView 将下一次加载标记成 reload。 */
async function activatePreparedWorker(registration: ServiceWorkerRegistration | null) {
  const worker = registration?.waiting;
  if (!worker) return;
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      worker.removeEventListener('statechange', changed);
      if (error) reject(error);
      else resolve();
    };
    const changed = () => {
      if (worker.state === 'activated') finish();
      else if (worker.state === 'redundant') finish(new Error('新版接管失败，请重新检查更新'));
    };
    const timer = setTimeout(
      () => finish(new Error('新版尚未接管，请稍后重试；当前聊天已恢复')),
      15_000,
    );
    worker.addEventListener('statechange', changed);
    worker.postMessage({ type: 'SKIP_WAITING', reloadClient: false });
    changed();
  });
}
/** Called only after the user's refresh confirmation. Never unregister workers or erase app data. */
export async function refreshToLatestWeb(): Promise<void> {
  assertCanRefresh();
  const latest = await readDeployedWebBuild();
  const registration = await prepareWorker();
  await reloadAfterSaving(async () => {
    await activatePreparedWorker(registration);
    assertCanRefresh();
    sessionStorage.setItem(RECEIPT, JSON.stringify(latest));
  });
}

/** 分块丢失时只在用户点击后刷新当前页，保存期间已离开就恢复聊天。 */
export function reloadMissingPage(stillHere: () => boolean) {
  if (navigator.onLine === false) return Promise.reject(new Error('请联网后再重新加载'));
  return reloadAfterSaving(() => {
    if (!stillHere()) throw new Error('已离开此页');
  });
}

async function reloadAfterSaving(prepare: () => void | Promise<void>) {
  assertCanRefresh();
  try {
    const pending: Promise<void>[] = [];
    window.dispatchEvent(
      new CustomEvent('weiban:before-update', {
        detail: { waitUntil: (work: Promise<void>) => pending.push(work) },
      }),
    );
    const settled = Promise.allSettled(pending);
    let results: PromiseSettledResult<void>[];
    try {
      results = await deadline(settled, '本机消息尚未保存完成，请稍后再刷新', 15_000);
    } catch (error) {
      void settled.then(() => window.dispatchEvent(new Event('weiban:update-failed')));
      throw error;
    }
    if (results.some((result) => result.status === 'rejected'))
      throw new Error('本机消息尚未保存完成，请稍后再刷新');
    assertCanRefresh();
    await prepare();
    assertCanRefresh();
    window.location.reload();
  } catch (error) {
    window.dispatchEvent(new Event('weiban:update-failed'));
    throw error;
  }
}
export function consumeWebRefreshResult(currentBuild: number): string | null {
  const raw = sessionStorage.getItem(RECEIPT);
  if (!raw) return null;
  sessionStorage.removeItem(RECEIPT);
  try {
    const value = JSON.parse(raw) as Partial<WebBuild>;
    return value.versionCode === currentBuild
      ? '已更新到刚才检查到的版本'
      : '尚未切换到目标版本，请重新检查';
  } catch {
    return '无法确认更新结果，请重新检查';
  }
}
