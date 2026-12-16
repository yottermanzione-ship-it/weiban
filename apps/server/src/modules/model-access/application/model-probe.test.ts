import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAiTextAdapter } from '../infra/text-adapter.js';
import { ModelTestService } from './model-test.js';

afterEach(() => vi.restoreAllMocks());

const messages = [{ role: 'user' as const, content: '你好' }];
const modelKey = 'test/chat';

function route(upstreamId: string, outputParameter?: 'max_tokens' | 'max_completion_tokens') {
  return {
    upstreamId,
    upstreamModelId: 'chat-' + upstreamId,
    enabled: true,
    billingBounds: outputParameter ? { text: { outputParameter } } : null,
  };
}

async function probe(routes: ReturnType<typeof route>[], legacy = route('legacy')) {
  const targets = routes.length ? routes : [legacy];
  const service = new ModelTestService(
    { list: async () => [{ ...legacy, modelKey, rates: {}, routes }] } as never,
    {
      list: async () =>
        targets.map(({ upstreamId }) => ({
          upstreamId,
          baseUrl: 'https://' + upstreamId + '.invalid/v1',
          kind: upstreamId === 'anthropic' ? 'anthropic' : 'openai_compatible',
        })),
      withApiKey: (_id: string, call: (key: string) => Promise<unknown>) => call('fake'),
    } as never,
    { transaction: (run: () => Promise<void>) => run() } as never,
    { record: vi.fn().mockResolvedValue(undefined) } as never,
    { nowMs: () => 0 } as never,
  );
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({
      choices: [{ message: { content: '好' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 1 },
    }),
  );
  const result = await service.test('admin', modelKey);
  expect(result.skipped).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(result.routes.length);
  for (const r of result.routes)
    expect(r).toMatchObject({ ok: true, inputTokens: 5, outputTokens: 1 });
  return fetch.mock.calls;
}

describe('后台模型探测的输出上限', () => {
  it.each(['max_tokens', 'max_completion_tokens'] as const)(
    '单路与正式聊天适配器都只发 %s，探测固定 8 token',
    async (field) => {
      const target = route('one', field);
      const calls = await probe([target]);
      const model = target.upstreamModelId;
      await new OpenAiTextAdapter().generate({
        model,
        messages,
        baseUrl: 'https://one.invalid/v1',
        apiKey: 'fake',
        idempotencyKey: 'offline',
        timeoutMs: 1000,
        maxOutputTokens: 400,
        outputParameter: target.billingBounds!.text.outputParameter,
      });
      expect(calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
        { model, messages, stream: false, [field]: 8 },
        { model, messages, stream: true, [field]: 400 },
      ]);
    },
  );

  it('同模型各路单独取值，缺配置的线路不借用主路，停用的跳过', async () => {
    const primary = route('one', 'max_completion_tokens');
    const calls = await probe(
      [primary, { ...route('off'), enabled: false }, route('two', 'max_tokens'), route('three')],
      primary,
    );
    expect(calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { model: 'chat-one', messages, stream: false, max_completion_tokens: 8 },
      { model: 'chat-two', messages, stream: false, max_tokens: 8 },
      { model: 'chat-three', messages, stream: false, max_tokens: 8 },
    ]);
  });

  it.each(['max_completion_tokens', undefined] as const)(
    '没有路由行时读取目录条目的 %s，缺失时沿用 max_tokens',
    async (field) => {
      const calls = await probe([], route('legacy', field));
      expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({
        model: 'chat-legacy',
        messages,
        stream: false,
        [field ?? 'max_tokens']: 8,
      });
    },
  );

  it('Anthropic 保持 Messages 协议', async () => {
    const calls = await probe([route('anthropic', 'max_completion_tokens')]);
    expect(calls[0]?.[0]).toBe('https://anthropic.invalid/v1/messages');
    expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({
      model: 'chat-anthropic',
      messages,
      max_tokens: 8,
    });
  });
});
