import { inject, type InjectionKey } from 'vue';
import type { Op, Row, RequestData } from './ops';
export interface Manager {
  userId?: string;
  username: string;
}
export interface Gateway {
  sample: boolean;
  restore(): Promise<Manager | null>;
  signIn(username: string, password: string): Promise<Manager>;
  signOut(): Promise<void>;
  health(signal?: AbortSignal): Promise<string>;
  send(id: Op, input?: RequestData): Promise<unknown>;
  onEnd?(fn: () => void): void;
}
export interface Runtime {
  managerId: () => string;
  backend: Gateway;
  jump: (page: Op | 'desk', filters?: Row, params?: Row) => void;
  flash: (text: string, type?: 'ok' | 'warn') => void;
  reload: () => void;
}
export const runtimeKey: InjectionKey<Runtime> = Symbol('console');
export function useRuntime() {
  const x = inject(runtimeKey);
  if (!x) throw new Error('管理中心尚未启动');
  return x;
}
export class SessionEnded extends Error {
  constructor() {
    super('登录已过期，请重新登录');
  }
}
export function aborting(err: unknown) {
  return err instanceof SessionEnded || (err instanceof DOMException && err.name === 'AbortError');
}
