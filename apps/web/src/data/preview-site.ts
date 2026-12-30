/** 测试服不安装离线壳，过期的访问口令必须重新经过入口验证。权限始终由服务端判定。 */
export const isPreviewSite =
  typeof location !== 'undefined' && location.origin === 'https://test.weiban.online';

/** 正式站及跨域媒体继续省略 Cookie。仅测试站同源请求需要前置口令凭证，入口会在转发前移除。 */
export function previewCredentials(input: RequestInfo | URL): RequestCredentials {
  if (!isPreviewSite) return 'omit';
  const target = new URL(
    typeof input === 'string' ? input : 'url' in input ? input.url : input.href,
    location.href,
  );
  return target.origin === location.origin ? 'same-origin' : 'omit';
}
export const previewFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, credentials: previewCredentials(input) });
