import { IndexedLocalStore, sameOwner, type StoreOwner } from '@weiban/client-core';
import { localStore } from './client.js';
import { pausePush } from '../notifications/client.js';

let fallback: IndexedLocalStore | undefined;
export async function withSessionTransition<T>(work: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request('weiban-session-transition', work);
  fallback ??= new IndexedLocalStore('weiban-session-transition');
  return fallback.exclusive(work);
}

/** 在会话锁内调用。已经换号或旧会话仍有效时，都保留现有数据。 */
export async function finishLocalDeletion(owner?: StoreOwner): Promise<boolean> {
  const intent = await localStore.deletionIntent();
  if (!intent?.invalidated || (owner && !sameOwner(intent, owner))) return false;
  if ((await localStore.get('session')) !== undefined) return false;
  // sessionStorage 按标签隔离，已经做过共享清理的标签仍需清各自的内容。
  try {
    sessionStorage.clear();
  } catch {
    // 隐私模式也应能完成注销。
  }
  if (intent.cleaned) return true;
  if (!intent.pushPaused && (await localStore.updateDeletion(intent.attempt, { pushPaused: true })))
    void pausePush(intent).catch(() => {});
  let preferencesCleared = false;
  try {
    localStorage.clear();
    preferencesCleared = true;
  } catch {
    // 同上。
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let active = true;
  const work = Promise.allSettled([
    new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase('weiban-stickers');
      request.onsuccess = () => resolve();
      request.onerror = () => reject();
    }),
    (async () => {
      const keys = (await globalThis.caches?.keys()) ?? [];
      if (active) await Promise.all(keys.map((key) => caches.delete(key)));
    })(),
    (async () => {
      const registration = await navigator.serviceWorker?.getRegistration();
      const subscription = await registration?.pushManager.getSubscription();
      if (active) await subscription?.unsubscribe();
    })(),
  ]);
  const results = await Promise.race([
    work,
    new Promise<null>((resolve) => {
      timeout = setTimeout(() => resolve(null), 2500);
    }),
  ]);
  active = false;
  clearTimeout(timeout);
  if (preferencesCleared && results?.every((result) => result.status === 'fulfilled'))
    await localStore.updateDeletion(intent.attempt, { cleaned: true });
  return true;
}
