import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { IdentityEndpoints, AuthResponse } from '@weiban/contracts';
import { ApiFailure, sameOwner, sessionOwner, type StoreOwner } from '@weiban/client-core';
import { pausePush } from '../notifications/client.js';
import { api, localStore } from '../data/client.js';
import { currentDevice } from '../data/device-info.js';
import { finishLocalDeletion, withSessionTransition } from '../data/deletion-cleanup.js';
interface AuthState {
  session: AuthResponse | null;
  loading: boolean;
  onboarding: boolean;
  accountDeleted: boolean;
  completeDeletion(owner: StoreOwner): void;
  dismissDeletion(): Promise<void>;
  finishOnboarding(): Promise<boolean>;
  accept(auth: AuthResponse): Promise<void>;
  logout(): Promise<void>;
  refreshUser(): Promise<void>;
}
const AuthContext = createContext<AuthState | null>(null);
/** U8：启动时等服务器确认登录状态的上限（本机已有会话时）；超过就先用本机会话进入。 */
const ME_WAIT_MS = 3500;
export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<AuthResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [onboarding, setOnboarding] = useState(false);
  const [accountDeleted, setAccountDeleted] = useState(false);
  const deletionCleanup = useRef<Promise<unknown>>(undefined);
  const latest = useRef<AuthResponse | null>(null);
  useEffect(() => {
    let active = true;
    void api
      .restore()
      .then(async (auth) => {
        // StrictMode 会清理后重跑 effect；旧恢复链不能再刷新或恢复会话。
        if (!active) return;
        if (auth) {
          const cached = auth;
          const owner = { userId: cached.user.userId, sessionId: cached.session.sessionId };
          const intent = await localStore.deletionIntent().catch(() => undefined);
          if (!active) return;
          const fresh = api
            .call(IdentityEndpoints.me, { networkOnly: sameOwner(intent, owner) })
            .then((user) => api.updateUser(user));
          // U8：本机已有会话时最多等 ME_WAIT_MS。弱网先用本机会话进入（启动页不再等满 20 秒超时），
          // 资料晚到再更新；会话失效（401）时 api-client 照常清库并发 weiban:unauthenticated 退出。
          const settled = await Promise.race([
            fresh.then(
              (value) => ({ value }),
              () => ({ failed: true as const }),
            ),
            new Promise<null>((resolve) => window.setTimeout(() => resolve(null), ME_WAIT_MS)),
          ]);
          if (!active) return;
          if (settled === null) {
            void fresh
              .then((updated) => {
                if (!active || latest.current !== cached || !api.owns(owner)) return;
                latest.current = updated;
                setSession(updated);
              })
              .catch(() => {});
          } else if ('value' in settled) {
            auth = settled.value;
          } else {
            // 失效请求已经清库，不能在其回调后又恢复旧会话。
            auth = await api.restore();
            if (!active) return;
          }
        }
        if (!active) return;
        if (!auth) await withSessionTransition(() => finishLocalDeletion()).catch(() => {});
        if (!active) return;
        const pending =
          auth && (!auth.user.profileCompleted || (await localStore.get('ui:onboarding')) === true);
        if (!active) return;
        if (auth && !api.owns({ userId: auth.user.userId, sessionId: auth.session.sessionId }))
          auth = null;
        if (active) {
          latest.current = auth;
          setOnboarding(!!auth && !!pending);
          setSession(auth);
        }
      })
      .catch(() => {
        if (active) setSession(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    const expired = (event: Event) => {
      const owner = (event as CustomEvent<StoreOwner>).detail;
      if (!owner || (latest.current && !sameOwner(sessionOwner(latest.current), owner))) return;
      latest.current = null;
      deletionCleanup.current = withSessionTransition(async () => {
        if (await finishLocalDeletion(owner)) return;
        if ((await localStore.get('session')) === undefined) void pausePush(owner).catch(() => {});
      }).catch(() => {});
      setSession(null);
    };
    window.addEventListener('weiban:unauthenticated', expired);
    return () => {
      active = false;
      window.removeEventListener('weiban:unauthenticated', expired);
    };
  }, []);
  const userId = session?.user.userId;
  const sessionId = session?.session.sessionId;
  useEffect(() => {
    if (!userId || !sessionId) return;
    let active = true;
    const owner = { userId, sessionId };
    void currentDevice()
      .then(async (device) => {
        if (active && api.owns(owner))
          await api.call(IdentityEndpoints.updateCurrentDevice, { body: device });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [userId, sessionId]);
  useEffect(() => {
    if (!userId || !sessionId) return;
    const owner = { userId, sessionId };
    const check = async () => {
      const intent = await localStore.deletionIntent();
      if (sameOwner(intent, owner) && api.owns(owner))
        await api.call(IdentityEndpoints.me, { networkOnly: true });
    };
    const online = () => void check().catch(() => {});
    window.addEventListener('online', online);
    return () => window.removeEventListener('online', online);
  }, [userId, sessionId]);
  const finishOnboarding = useCallback(async () => {
    if (!userId || !sessionId) return false;
    const owner = { userId, sessionId };
    if (
      !api.owns(owner) ||
      !(await localStore.setOwnedValues(owner, {
        'ui:onboarding': false,
        'ui:onboardingDraft': null,
      })) ||
      !api.owns(owner)
    )
      return false;
    setOnboarding(false);
    return true;
  }, [userId, sessionId]);
  return (
    <AuthContext.Provider
      value={{
        session,
        loading,
        onboarding,
        accountDeleted,
        completeDeletion: (owner) => {
          const cleared = api.clearAfterDeletion(owner);
          if (!cleared) return;
          latest.current = null;
          setSession(null);
          void cleared.catch(() => {});
          deletionCleanup.current = withSessionTransition(async () => {
            await cleared;
            const stored = AuthResponse.safeParse(await localStore.get('session')).data;
            if (stored && !sameOwner(sessionOwner(stored), owner)) return;
            try {
              await finishLocalDeletion(owner);
            } finally {
              setAccountDeleted(true);
            }
          }).catch(() => {});
        },
        dismissDeletion: async () => {
          await deletionCleanup.current;
          setAccountDeleted(false);
        },
        finishOnboarding,
        accept: (auth) =>
          withSessionTransition(async () => {
            await finishLocalDeletion().catch(() => {});
            setAccountDeleted(false);
            const previous = latest.current;
            if (previous) void pausePush(sessionOwner(previous)).catch(() => {});
            await api.authenticate(auth);
            await localStore.setOwned(
              { userId: auth.user.userId, sessionId: auth.session.sessionId },
              'ui:onboarding',
              !auth.user.profileCompleted,
            );
            setOnboarding(!auth.user.profileCompleted);
            latest.current = auth;
            setSession(auth);
          }),
        refreshUser: async () => {
          const auth = await api.updateUser(await api.call(IdentityEndpoints.me));
          latest.current = auth;
          setSession(auth);
        },
        logout: async () => {
          const pending = await withSessionTransition(async () => {
            const captured = latest.current;
            const stored = AuthResponse.safeParse(await localStore.get('session')).data;
            if (stored && (!captured || !sameOwner(sessionOwner(stored), sessionOwner(captured))))
              throw new ApiFailure('session_changed', '登录状态已改变', 0);
            const paused = captured
              ? pausePush({
                  userId: captured.user.userId,
                  sessionId: captured.session.sessionId,
                }).catch(() => {})
              : Promise.resolve();
            // 在清令牌之前发起服务器撤销；迟到响应不能再修改本机或后来登录的会话。
            const revoked = api.call(IdentityEndpoints.logout).catch(() => {});
            await api.forget();
            latest.current = null;
            setSession(null);
            return [paused, revoked];
          });
          await Promise.all(pending);
        },
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error('AuthProvider missing');
  return value;
}
