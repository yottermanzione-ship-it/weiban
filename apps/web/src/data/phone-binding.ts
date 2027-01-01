import type { StoreOwner } from '@weiban/client-core';

// 仅保留这次会话的“待绑号”状态。验证必须重新向服务器请求，不能靠写本机状态取得权限。
const key = 'weiban:binding-required:v1';
let active: string | null = null;
let generation = 0;
const listeners = new Set<() => void>();
try {
  active = sessionStorage.getItem(key);
} catch {
  // 隐私模式下仍可在本页面内保持。
}
function publish(session: string | null) {
  active = session;
  generation++;
  try {
    if (session) sessionStorage.setItem(key, session);
    else sessionStorage.removeItem(key);
  } catch {
    // 缓存写失败不应退出用户。
  }
  for (const next of listeners) next();
}
export function requirePhoneBinding(owner: StoreOwner) {
  publish(owner.userId + ':' + owner.sessionId);
}
export function watchPhoneBinding(next: () => void) {
  listeners.add(next);
  return () => {
    listeners.delete(next);
  };
}
export function bindingRestriction(owner: string) {
  return active === owner ? generation + 1 : 0;
}
export function clearBindingRestriction(owner: string, expected: number) {
  if (expected && bindingRestriction(owner) === expected) publish(null);
}
