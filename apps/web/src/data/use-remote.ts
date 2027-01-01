import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import type { EndpointDef } from '@weiban/contracts';
import { ApiFailure, type RequestOptions } from '@weiban/client-core';
import { api } from './client.js';
export function friendlyError(error: unknown): string {
  if (error instanceof ApiFailure) return error.message;
  if (error instanceof z.ZodError) return '请检查填写的内容';
  return '操作未完成，请稍后再试';
}
export function requestErrorCode(error: unknown): string {
  if (error instanceof ApiFailure) return error.code;
  return error instanceof z.ZodError ? 'invalid_input' : 'request_failed';
}
/**
 * errorCode：接口或客户端错误分类，成功或未请求时为空串。
 * 页面据此区分「不存在」（not_found）和「加载失败可重试」。
 */
type Result<T> = { key: string; data?: T; error: string; errorCode: string; loading: boolean };
const STALE_OK = { allowStale: true } as const;
/**
 * enabled = false 时不请求（同一组件里按条件二选一的接口）。
 * 上次的结果先同步画出来（api.peek），再在后台回源更新，所以切回页面不会先清空成占位或空列表；
 * U8：超过 4 分钟的内存结果、启动时从本机库 prime 进来的结果也先画（allowStale），不再先闪一帧骨架屏；
 * 同一个资源的并发请求由 api-client 合并，组件卸载也不会取消别的组件还在等的那次请求。
 */
export function useRemote<E extends EndpointDef>(
  endpoint: E,
  options: RequestOptions<E> = {},
  enabled = true,
  refreshEvent?: string,
  discardOnError = false,
) {
  const requestKey = JSON.stringify(options);
  const owner = api.ownerKey();
  const key = `${owner}|${requestKey}`;
  const [state, setState] = useState<Result<z.output<E['response']>>>(() => seed());
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  // 写入已收到服务端回执时，同一帧更新页面。尚未结束的旧读取不能覆盖回执。
  const committed = useRef(0);
  // 权限或资源已经失效时丢弃现有结果。失效前发起的读取也不能重新解锁页面。
  const invalidate = useCallback(() => {
    if (api.ownerKey() !== owner) return;
    committed.current++;
    setState({ key, error: '', errorCode: '', loading: true });
    refresh();
  }, [key, owner, refresh]);
  const reconcile = useCallback(
    (apply: (value: z.output<E['response']>) => z.output<E['response']>) => {
      if (api.ownerKey() !== owner) return;
      committed.current++;
      setState((old) =>
        old.key === key && old.data !== undefined
          ? { ...old, data: apply(old.data), error: '', errorCode: '' }
          : old,
      );
      refresh();
    },
    [key, owner, refresh],
  );
  function seed(): Result<z.output<E['response']>> {
    if (!enabled) return { key, error: '', errorCode: '', loading: false };
    const hit = api.peek(endpoint, options, STALE_OK);
    return { key, data: hit?.value, error: '', errorCode: '', loading: !hit };
  }
  useEffect(() => {
    if (!enabled) return;
    window.addEventListener('weiban:settings-updated', refresh);
    if (refreshEvent) window.addEventListener(refreshEvent, refresh);
    return () => {
      window.removeEventListener('weiban:settings-updated', refresh);
      if (refreshEvent) window.removeEventListener(refreshEvent, refresh);
    };
  }, [enabled, refresh, refreshEvent]);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    // 换账号后旧请求迟到返回，不能写进新账号的页面。
    const readAt = committed.current;
    const live = () => active && api.ownerKey() === owner && readAt === committed.current;
    const request = JSON.parse(requestKey) as RequestOptions<E>;
    // 设置写入后重新读取时，不能复用写入前仍在途的 GET。
    const controller = refreshEvent || readAt ? new AbortController() : undefined;
    if (controller) request.signal = controller.signal;
    if (readAt) request.networkOnly = true;
    const hit = api.peek(endpoint, request, STALE_OK);
    setState((previous) => {
      const data = hit?.value ?? (previous.key === key ? previous.data : undefined);
      return { key, data, error: '', errorCode: '', loading: data === undefined };
    });
    void (async () => {
      try {
        if (!hit && !request.networkOnly) {
          const cached = await api.cached(endpoint, request).catch(() => undefined);
          if (!live()) return;
          if (cached !== undefined)
            setState({ key, data: cached, error: '', errorCode: '', loading: false });
        }
        if (!live()) return;
        const result = await api.call(endpoint, request);
        if (live()) setState({ key, data: result, error: '', errorCode: '', loading: false });
      } catch (error) {
        if (!live()) return;
        setState((previous) => ({
          key,
          data: !discardOnError && previous.key === key ? previous.data : undefined,
          error: friendlyError(error),
          errorCode: requestErrorCode(error),
          loading: false,
        }));
      }
    })();
    return () => {
      active = false;
      controller?.abort();
    };
  }, [endpoint, key, requestKey, owner, revision, enabled, refreshEvent, discardOnError]);
  const current = state.key === key ? state : seed();
  return {
    data: current.data,
    error: current.error,
    errorCode: current.errorCode,
    loading: current.loading,
    invalidate,
    reconcile,
    refresh,
  };
}
