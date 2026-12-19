import type { LocalStore } from '@weiban/client-core';
import { AuthResponse } from '@weiban/contracts';
import { SessionEnded } from './runtime';

// 一个管理客户端只绑定一次会话。此库不存任何 API 响应。
// 生产后台与原管理站同源，沿用 weiban-admin 的 records/session。
// 只复用会话，启动后仍须向服务端核对管理员身份。清除和更新在同一写事务里核对归属。
function owner(value: unknown) {
  const auth = AuthResponse.safeParse(value);
  if (!auth.success) return null;
  return auth.data.user.userId + ':' + auth.data.session.sessionId;
}
export function adminSessions(factory: IDBFactory = indexedDB) {
  let connection: Promise<IDBDatabase> | undefined;
  function db() {
    if (!connection) {
      const opening = new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open('weiban-admin', 1);
        request.onupgradeneeded = () => {
          for (const name of ['records', 'outbox', 'sync']) request.result.createObjectStore(name);
        };
        request.onsuccess = () => {
          const database = request.result;
          const release = () => {
            if (connection === opening) connection = undefined;
          };
          database.onclose = release;
          database.onversionchange = () => {
            release();
            database.close();
          };
          resolve(database);
        };
        request.onerror = () => reject(request.error ?? new Error('无法打开管理会话'));
      });
      connection = opening;
      void opening.catch(() => {
        if (connection === opening) connection = undefined;
      });
    }
    return connection;
  }
  async function perform<T>(
    mode: IDBTransactionMode,
    action: (record: IDBObjectStore, auth: unknown) => T,
  ) {
    const database = await db();
    return new Promise<T>((resolve, reject) => {
      const tx = database.transaction('records', mode);
      const records = tx.objectStore('records');
      let result: T;
      const request = records.get('session');
      request.onsuccess = () => {
        try {
          result = action(records, request.result);
        } catch (e) {
          tx.abort();
          reject(e);
        }
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error ?? new Error('管理会话未保存'));
    });
  }
  return {
    identity: () => perform('readonly', (_, value) => owner(value)),
    bind(): LocalStore {
      let scope: string | null = null;
      return {
        async get(key) {
          if (key !== 'session') return undefined;
          const auth = await perform('readonly', (_, value) => value);
          scope = owner(auth);
          return auth;
        },
        async set(key, value) {
          const next = owner(value);
          if (key !== 'session' || !next) throw new SessionEnded();
          await perform('readwrite', (records, prior) => {
            if (scope && (next !== scope || owner(prior) !== scope)) throw new SessionEnded();
            records.put(value, 'session');
          });
          scope = next;
        },
        async clear() {
          // authenticate 先调 clear 再写登录结果。新客户端尚未绑定时，不能清掉其他窗口的登录。
          if (!scope) return;
          await perform('readwrite', (records, prior) => {
            if (owner(prior) === scope) records.delete('session');
          });
        },
      };
    },
  };
}
