import type { ApiError } from '@weiban/contracts';

export class ApiFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details?: ApiError['error']['details'],
    /** 已交给浏览器发送，但没有可确认的操作结果。 */
    readonly outcomeUnknown = false,
  ) {
    super(message);
  }
}

export function cancelledFailure(outcomeUnknown: boolean, status = 0): ApiFailure {
  return new ApiFailure('request_cancelled', '请求已取消', status, undefined, outcomeUnknown);
}

export function responseFailure(status: number, outcomeUnknown: boolean): ApiFailure {
  return new ApiFailure(
    'invalid_response',
    '服务器响应无法识别',
    status,
    undefined,
    outcomeUnknown,
  );
}

export function transportFailure(
  error: unknown,
  options: { timedOut?: boolean; sent?: boolean; outcomeUnknown?: boolean; status?: number } = {},
): ApiFailure {
  const { timedOut = false, sent = true, status = 0 } = options;
  const outcomeUnknown = options.outcomeUnknown ?? sent;
  // 某些 WebView 把超时拒绝成 AbortError，Safari 也可能只给 TypeError。
  // 优先看本机计时器，然后按名称识别跨运行环境的异常，不读取异常原文。
  const name = error && typeof error === 'object' && 'name' in error ? error.name : undefined;
  if (timedOut || name === 'TimeoutError')
    return new ApiFailure('timeout', '请求超时', status, undefined, outcomeUnknown);
  if (name === 'AbortError') return cancelledFailure(outcomeUnknown, status);
  if (status) return responseFailure(status, outcomeUnknown);
  if (!sent) return new ApiFailure('request_failed', '请求未发出', 0);
  if (name === 'TypeError' || name === 'NetworkError') {
    if (globalThis.navigator?.onLine === false)
      return new ApiFailure('network_error', '当前设备离线', 0, undefined, outcomeUnknown);
    return new ApiFailure('no_response', '未收到服务器响应', 0, undefined, outcomeUnknown);
  }
  return new ApiFailure('request_failed', '请求未完成', 0, undefined, outcomeUnknown);
}
