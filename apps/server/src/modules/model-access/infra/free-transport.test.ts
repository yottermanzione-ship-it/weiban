import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FREE_GATEWAY_BASE,
  FREE_GATEWAY_MODEL,
  FREE_MODEL_KEY,
  FREE_TEXT_BOUNDS,
  validFreeRoute,
} from '../domain/free-route.js';
import { OpenAiTextAdapter, thinkingControlFor, type TextAdapter } from './text-adapter.js';
import { preferredSearch } from './free-search.js';
import * as transport from './free-transport.js';

afterEach(() => vi.restoreAllMocks());
const input: Parameters<TextAdapter['generate']>[0] = {
  baseUrl: FREE_GATEWAY_BASE,
  model: FREE_GATEWAY_MODEL,
  messages: [
    { role: 'system', content: '日常聊天' },
    { role: 'user', content: '照片是什么', images: ['data:image/png;base64,AAAA'] },
    { role: 'assistant', content: '海边' },
    { role: 'user', content: '那里呢' },
  ],
  apiKey: 'fake',
  freeSessionId: 'a'.repeat(64),
  maxOutputTokens: 4096,
  outputParameter: 'max_tokens',
  idempotencyKey: 'request',
  timeoutMs: 2000,
};
describe('封闭聚合线路', () => {
  it.each(['off', 'on', 'default', undefined] as const)(
    '思考开关和图文上下文 %s',
    async (thinking) => {
      const stub = vi.spyOn(transport, 'upstreamRequest').mockResolvedValue(
        Response.json({
          choices: [{ message: { content: '同一轮' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 25, completion_tokens: 4 },
        }),
      );
      const answer = await new OpenAiTextAdapter().generate({ ...input, thinking });
      expect(answer).toMatchObject({ ok: true, text: '同一轮' });
      expect(stub).toHaveBeenCalledTimes(1);
      const [base, path, init] = stub.mock.calls[0]!;
      expect([base, path]).toEqual([FREE_GATEWAY_BASE, '/chat/completions']);
      expect(init.headers['X-Session-Id']).toBe(input.freeSessionId);
      const body = JSON.parse(init.body!);
      expect(body.reasoning_effort).toBe(thinking === 'off' ? 'none' : undefined);
      expect(body.model).toBe(FREE_GATEWAY_MODEL);
      expect(body.max_tokens).toBe(4096);
      expect(body.stream).toBe(true);
      expect(body.messages).toHaveLength(4);
      expect(body.messages[1].content[1]).toEqual({
        type: 'image_url',
        image_url: { url: input.messages[1]!.images![0] },
      });
      expect(body.messages[2]).toEqual(input.messages[2]);
    },
  );
  it('专线准备失败时不产生请求已发送记录，观察器只能在传输层确认后触发', async () => {
    const observe = vi.fn();
    const stub = vi.spyOn(transport, 'upstreamRequest');
    stub.mockRejectedValueOnce(new Error('local setup failed'));
    const adapter = new OpenAiTextAdapter();
    const args = { ...input, onRequestDispatched: observe };
    expect((await adapter.generate(args)).ok).toBe(false);
    expect(observe).not.toHaveBeenCalled();
    stub.mockImplementationOnce(async (_base, _path, _init, dispatched) => {
      expect(observe).not.toHaveBeenCalled();
      dispatched?.();
      return Response.json({}, { status: 502 });
    });
    await adapter.generate(args);
    expect(observe).toHaveBeenCalledExactlyOnceWith({
      protocol: 'openai',
      body: JSON.parse(stub.mock.calls[1]![2].body!),
    });
    expect(JSON.stringify(observe.mock.calls)).not.toContain(input.apiKey);
  });
  it('相似地址、错误模型名、缺少会话标识或试图拼接残片均不出网', async () => {
    const spy = vi.spyOn(transport, 'upstreamRequest').mockRejectedValue(new Error('no'));
    for (const override of [
      { baseUrl: 'https://free.weiban.internal.invalid/v1' },
      { model: 'other' },
      { freeSessionId: undefined },
      { continuingText: true },
    ]) {
      const result = await new OpenAiTextAdapter().generate({ ...input, ...override });
      expect(result.ok).toBe(false);
    }
    expect(spy).not.toHaveBeenCalled();
    expect(thinkingControlFor(FREE_GATEWAY_BASE, 'other')).toBe('none');
    expect(thinkingControlFor('https://api.example.org/v1', FREE_GATEWAY_MODEL)).toBe('none');
    const route = {
      baseUrl: FREE_GATEWAY_BASE,
      kind: 'openai_compatible',
      upstreamModelId: FREE_GATEWAY_MODEL,
    };
    expect(validFreeRoute(FREE_MODEL_KEY, 'single_system', route, FREE_TEXT_BOUNDS)).toBe(true);
    expect(
      validFreeRoute(FREE_MODEL_KEY, 'single_system', route, { ...FREE_TEXT_BOUNDS, maxImages: 5 }),
    ).toBe(false);
    expect(validFreeRoute('vendor/other', 'single_system', route, FREE_TEXT_BOUNDS)).toBe(false);
  });
});

const query = { query: '上海电影节', maxResults: 3 };
const engineResult = {
  title: '上海电影节',
  url: 'https://www.example.org/film',
  content: '开幕信息',
};
const yes = async () => true;
describe('搜索只发公开检索词', () => {
  it('首选有结果时不调用第二家，过滤内网网址和重复结果', async () => {
    const send = vi.fn<typeof transport.upstreamRequest>().mockResolvedValue(
      Response.json({
        engine: 'parallel-search',
        results: [{ ...engineResult, url: 'https://127.0.0.1/a' }, engineResult, engineResult],
      }),
    );
    const answer = await preferredSearch(query, 'fake', yes, () => true, send);
    expect(answer?.engine).toBe('parallel-search');
    expect(answer?.hits).toHaveLength(1);
    expect(answer?.hits[0]?.snippet).toBe('开幕信息');
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0]![2].body!)).toEqual({
      query: query.query,
      engine: 'parallel-search',
      max_results: 3,
      topic: 'general',
      include_answer: false,
    });
  });
  it('限流、无合格内容或回执不合规时按顺序切换，原始问题不外发', async () => {
    for (const first of [
      new Response(null, { status: 429 }),
      Response.json({ engine: 'other', results: [engineResult] }),
      Response.json({ engine: 'parallel-search', results: [] }),
    ]) {
      const send = vi
        .fn<typeof transport.upstreamRequest>()
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(
          Response.json({ engine: 'keenable-search', results: [engineResult] }),
        );
      const found = await preferredSearch(
        { ...query, needContent: true, news: true },
        'fake',
        yes,
        () => true,
        send,
      );
      expect(found?.engine).toBe('keenable-search');
      expect(found?.hits[0]?.content).toBe('开幕信息');
      expect(send.mock.calls.map((c) => JSON.parse(c[2].body!).engine)).toEqual([
        'parallel-search',
        'keenable-search',
      ]);
    }
  });
  it('两家失败交回原有线路，拒绝隐私、过期和许可不足的尝试', async () => {
    const send = vi.fn<typeof transport.upstreamRequest>().mockRejectedValue(new Error('failed'));
    expect(await preferredSearch(query, 'fake', yes, () => true, send)).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
    send.mockClear();
    expect(
      await preferredSearch(
        { ...query, deadlineAt: '2000-01-01T00:00:00Z' },
        'fake',
        yes,
        () => true,
        send,
      ),
    ).toBeNull();
    expect(
      await preferredSearch(
        { ...query, query: 'someone@example.com' },
        'fake',
        yes,
        () => true,
        send,
      ),
    ).toBeNull();
    expect(
      await preferredSearch(
        query,
        'fake',
        async () => false,
        () => true,
        send,
      ),
    ).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
});
