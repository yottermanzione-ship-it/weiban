/** 会话、同步库和草稿由 ApiClient 清理。这里只清额外的页面缓存和推送。 */
export async function clearDeletedAccountData(): Promise<void> {
  try {
    localStorage.clear();
  } catch {
    // 隐私模式也应能完成注销。
  }
  try {
    sessionStorage.clear();
  } catch {
    // 同上。
  }
  try {
    indexedDB.deleteDatabase('weiban-stickers');
  } catch {
    // 部分浏览器禁用本地数据库。
  }
  await Promise.allSettled([
    (async () => {
      const registration = await navigator.serviceWorker?.getRegistration();
      const subscription = await registration?.pushManager.getSubscription();
      await subscription?.unsubscribe();
    })(),
    (async () => {
      const keys = (await globalThis.caches?.keys()) ?? [];
      await Promise.all(keys.map((key) => caches.delete(key)));
    })(),
  ]);
}
