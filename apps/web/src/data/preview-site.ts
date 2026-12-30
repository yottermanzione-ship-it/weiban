/** 测试服不安装离线壳，过期的访问口令必须重新经过入口验证。权限始终由服务端判定。 */
export const isPreviewSite =
  typeof location !== 'undefined' && location.origin === 'https://test.weiban.online';
