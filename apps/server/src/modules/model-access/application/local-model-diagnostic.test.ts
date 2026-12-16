import { afterEach, expect, it, vi } from 'vitest';
import { UpstreamService } from './upstreams.js';

afterEach(() => vi.restoreAllMocks());

it('本机 MiMo 失败诊断保留最小请求、超时、状态和截断，屏蔽回显的账号与密钥', async () => {
  const service = Object.create(UpstreamService.prototype) as UpstreamService;
  const upstreamId = 'offline-upstream';
  const key = 'synthetic-key';
  const model = 'mimo-v2.6-flash';
  const withApiKey = vi.fn((_id: string, call: (secret: string) => Promise<string>) => call(key));
  Object.assign(service, {
    get: async () => ({ baseUrl: 'https://mimo.invalid/v1/' }),
    withApiKey,
  });
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(upstreamId + key + 'x'.repeat(900), { status: 429 }));
  const result = await service.diagnoseLocalModel(upstreamId, model);
  expect(withApiKey).toHaveBeenCalledWith(upstreamId, expect.any(Function));
  expect(timeout).toHaveBeenCalledWith(30_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe('https://mimo.invalid/v1/chat/completions');
  expect(init).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer ' + key } });
  expect(JSON.parse(String(init?.body))).toEqual({
    model,
    messages: [{ role: 'user', content: '你好' }],
    max_tokens: 20,
  });
  expect(result).toBe('HTTP 429 [id][key]' + 'x'.repeat(800 - upstreamId.length - '[key]'.length));
});
