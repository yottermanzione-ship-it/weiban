/** Node 脚本也用于服务端的本机 HTTP 回归。返回值仍由调用方按业务契约验证。 */
export function createClient(
  key: string,
  transport?: (url: string, request: RequestInit) => Promise<Response>,
  pause?: (ms: number) => Promise<void>,
): {
  roster(): Promise<{ characterId: string; characterName: string; lastCheckedAt: string | null }[]>;
  entries(characterId: string): Promise<unknown[]>;
  deliver(change: unknown): Promise<unknown>;
  sync(change: unknown): Promise<unknown>;
};
