import type { DeletionIntent } from '@weiban/client-core';

const databaseName = (attempt: string) => `weiban-deletion-${attempt}`;
const probes = new Map<string, Promise<boolean>>();

/** An empty database connection lives with the submitting document, even when its timers pause. */
export async function holdDeletionAttempt(
  attempt: string,
  onStorageClosed: () => void,
): Promise<() => void> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(databaseName(attempt));
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  database.onclose = onStorageClosed;
  return () => {
    database.close();
    // A queued probe can now finish too. The database never contains data.
    try {
      indexedDB.deleteDatabase(databaseName(attempt));
    } catch {
      // Storage access can be revoked; the connection has already been released.
    }
  };
}

/** Only a completed deletion of the empty database proves the old document released its handle. */
export function deletionAttemptEnded(intent: DeletionIntent): Promise<boolean> {
  if (!intent.active) return Promise.resolve(true);
  const existing = probes.get(intent.attempt);
  if (existing) return existing;
  const pending = new Promise<boolean>((resolve, reject) => {
    const remove = indexedDB.deleteDatabase(databaseName(intent.attempt));
    const timer = window.setTimeout(() => resolve(false), 1000);
    remove.onblocked = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    remove.onsuccess = () => {
      window.clearTimeout(timer);
      probes.delete(intent.attempt);
      resolve(true);
    };
    remove.onerror = () => {
      window.clearTimeout(timer);
      probes.delete(intent.attempt);
      reject(remove.error);
    };
  });
  probes.set(intent.attempt, pending);
  void pending.catch(() => probes.delete(intent.attempt));
  return pending;
}
