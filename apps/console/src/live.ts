import { z } from 'zod';
import { AdminModelPreview, AdminModel } from '@weiban/contracts';
import { ApiClient, ApiFailure } from '@weiban/client-core';
import { verifyTarget } from './verification';
import { adminSessions } from './admin-session';
import type { AuthResponse, EndpointDef } from '@weiban/contracts';
import { endpoints, entity, textOf, type Op, type RequestData } from './ops';
import { SessionEnded, type Gateway } from './runtime';

// 管理会话独立保存，禁止缓存后台响应。退出后中止请求并丢弃迟到的结果。
export function createGateway(): Gateway {
  let epoch = 0;
  let controller = new AbortController();
  let expire = () => {};
  const clear = () => {
    epoch++;
    controller.abort();
    controller = new AbortController();
  };
  const sessions = adminSessions();
  const channel =
    typeof BroadcastChannel === 'function' ? new BroadcastChannel('weiban-console-auth-v1') : null;
  // 标签之间只发变化通知，登录凭据不经过消息通道。
  function notify() {
    channel?.postMessage('changed');
  }
  function client() {
    const instance = new ApiClient(
      sessions.bind(),
      fetch,
      () => {
        if (api !== instance) return;
        clear();
        expire();
        notify();
      },
      false,
    );
    return instance;
  }
  let api = client();
  async function checkOwner() {
    const current = epoch;
    const key = api.ownerKey();
    if (key === 'public') return;
    const stored = await sessions.identity();
    if (current !== epoch || api.ownerKey() !== key) return;
    if (stored !== key) {
      clear();
      api = client();
      expire();
    }
  }
  if (channel)
    channel.onmessage = () => {
      void checkOwner().catch(() => {});
    };
  async function checkFailure(err: unknown, current: number): Promise<never> {
    // 网关可能返回没有标准错误体的 401。403 仍保留管理员会话。
    if (
      err instanceof ApiFailure &&
      err.status === 401 &&
      current === epoch &&
      api.ownerKey() !== 'public'
    ) {
      clear();
      expire();
      try {
        await api.forget();
      } finally {
        notify();
      }
    }
    throw err;
  }
  function requireAdmin(auth: AuthResponse) {
    if (auth.session.kind !== 'admin' || auth.user.role !== 'admin')
      throw new Error('需要管理员账号');
    return { username: auth.user.username, userId: auth.user.userId };
  }
  return {
    sample: false,
    onEnd(fn) {
      expire = fn;
    },
    async restore() {
      const active = api;
      const auth = await active.restore();
      if (api !== active) throw new SessionEnded();
      if (!auth) return null;
      if (auth.session.kind !== 'admin' || auth.user.role !== 'admin') {
        await api.forget();
        return null;
      }
      const current = epoch;
      const user = await api
        .call(endpoints.me, { networkOnly: true, signal: controller.signal })
        .catch((e) => checkFailure(e, current));
      if (current !== epoch) throw new SessionEnded();
      if (user.userId !== auth.user.userId || user.role !== 'admin') {
        await api.forget();
        return null;
      }
      await checkOwner();
      if (current !== epoch || active !== api) throw new SessionEnded();
      return requireAdmin({ ...auth, user });
    },
    async signIn(username, password) {
      clear();
      const current = epoch;
      const active = client();
      api = active;
      const auth = await active.call(endpoints.login, {
        body: {
          username: username.trim(),
          password,
          kind: 'admin',
          device: {
            platform: 'web',
            name: '微伴管理中心',
            appVersion: '0.1.0',
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          },
        },
        signal: controller.signal,
      });
      if (epoch !== current) throw new SessionEnded();
      const profile = requireAdmin(auth);
      await active.authenticate(auth);
      if (epoch !== current) throw new SessionEnded();
      notify();
      return profile;
    },
    async signOut() {
      const active = api;
      clear();
      api = client();
      try {
        await active.call(endpoints.logout, { signal: AbortSignal.timeout(8000) });
      } finally {
        try {
          await active.forget();
        } finally {
          notify();
        }
      }
    },
    async health(signal) {
      await checkOwner();
      const response = await fetch('/health', {
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(6000),
          ...(signal ? [signal] : []),
        ]),
        cache: 'no-store',
        redirect: 'error',
      });
      if (!response.ok) throw new Error('服务状态不可用');
      const result = entity(await response.json());
      return textOf(result.contractVersion) || textOf(result.version);
    },
    async send(id: Op, input: RequestData = {}) {
      const current = epoch;
      await checkOwner();
      if (current !== epoch || api.ownerKey() === 'public') throw new SessionEnded();
      if (id === 'login' || id === 'logout' || id === 'me') throw new Error('请使用账户菜单操作');
      // 旧数据一行不合约时仍要显示其余模型，同时单列告警。
      const contract: EndpointDef =
        id === 'modelPage' || id === 'listModels'
          ? {
              ...endpoints[id],
              response: z
                .object({
                  items: z.array(z.unknown()),
                  total:
                    id === 'modelPage' ? z.number().int().nonnegative() : z.number().optional(),
                })
                .transform((raw) => {
                  const rows = [],
                    issues = [];
                  for (const item of raw.items) {
                    const checked = (id === 'modelPage' ? AdminModelPreview : AdminModel).safeParse(
                      item,
                    );
                    if (checked.success) rows.push(checked.data);
                    else
                      issues.push({
                        modelKey: textOf(entity(item).modelKey) || '未标记',
                        field: checked.error.issues[0]?.path.map(String).join('.') || '记录',
                      });
                  }
                  return { ...raw, items: rows, issues };
                }),
            }
          : endpoints[id];
      const signal = AbortSignal.any([controller.signal, ...(input.signal ? [input.signal] : [])]);
      const result: unknown = await api
        .call(contract, { ...input, signal, networkOnly: true })
        .catch((e) => checkFailure(e, current));
      if (epoch !== current || signal.aborted) throw new SessionEnded();
      await checkOwner();
      if (epoch !== current || signal.aborted) throw new SessionEnded();
      verifyTarget(id, input, result);
      return result;
    },
  };
}
