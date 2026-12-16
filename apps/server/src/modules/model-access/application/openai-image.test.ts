import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouteBillingBounds } from '@weiban/contracts';
import { CatalogService } from './catalog.js';
import {
  FakeMediaAdapter,
  OpenAiCompatibleMediaAdapter,
  withMimoChatAudio,
} from '../infra/media-adapter.js';
import { ModelGatewayMedia } from './media-gateway.js';

const adapter = withMimoChatAudio(new OpenAiCompatibleMediaAdapter());
const official = {
  kind: 'openai_compatible',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'offline',
  model: 'gpt-image-2',
};
const image = { prompt: '测试', size: '768x1024' as const };
const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0, 0xff);
const value = { bytes, mimeType: 'image/png' };

function mockImage() {
  return vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () =>
      Response.json({ data: [{ b64_json: Buffer.from(bytes).toString('base64') }] }),
    );
}

afterEach(() => vi.restoreAllMocks());

describe('图片生成协议', () => {
  // 只验证适配器的协议，不代表计费契约已经核准 low。
  it.each([
    ['gpt-image-2', '1024x1024'],
    ['gpt-image-2-2026-04-21', '768x1024'],
    ['gpt-image-2.5-sunburst-2026-09-08', '1024x768'],
    ['gpt-image-2.5-flare', '1024x1024'],
    ['gpt-image-2.6-flare', '768x1024'],
    ['gpt-image-2.6-sunburst', '1024x768'],
  ])('官方 %s 显式固定画质，不改尺寸 %s，按默认 Base64 解码', async (model, size) => {
    const fetch = mockImage();
    const request = { prompt: image.prompt, size, quality: 'low' as const };
    expect(await adapter.generateImage({ ...official, model }, request)).toEqual({
      ok: true,
      value,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/images/generations');
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ model, ...request, n: 1 });
  });

  it.each([
    { baseUrl: 'https://api.openai.com.example.invalid/v1' },
    { baseUrl: 'https://relay.invalid/v1' },
    { model: 'gpt-image-2-custom' },
    { model: 'gpt-image-1' },
    { model: 'dall-e-3' },
  ])('兼容站或非目标模型沿用原字段与解码 %j', async (patch) => {
    const fetch = mockImage();
    const target = { ...official, ...patch };
    expect(await adapter.generateImage(target, image)).toEqual({ ok: true, value });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: target.model,
      ...image,
      n: 1,
      quality: 'standard',
      response_format: 'b64_json',
    });
  });

  it('官方返回缺少 Base64 的结果时仍按上游失败处理', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [{}] }));
    expect(await adapter.generateImage(official, { ...image, quality: 'medium' })).toEqual({
      ok: false,
      category: 'provider_error',
    });
  });

  it('即使跳过网关，适配器也拒绝官方 standard，不发请求', async () => {
    const fetch = mockImage();
    expect(await adapter.generateImage(official, { ...image, quality: 'standard' })).toEqual({
      ok: false,
      category: 'bad_request',
      zeroCost: true,
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

const input = {
  ...image,
  userId: 'user',
  ownerUserId: 'user',
  idempotencyKey: 'offline-image',
  purpose: 'image_generation' as const,
  billingOwner: 'user' as const,
  style: 'unspecified' as const,
};

function setup(baseUrl: string, upstreamModelId = official.model, kind = official.kind) {
  const gateway = Object.create(ModelGatewayMedia.prototype) as ModelGatewayMedia;
  const billingBounds = RouteBillingBounds.parse({
    format: 'billing-bounds-v1',
    image: { sizes: [image.size], quality: 'standard', count: 1 },
  });
  const entry = { modelKey: 'test/image', upstreamId: 'upstream', upstreamModelId, enabled: true };
  // 只替换查询结果，保留目录事实、网关解析与 beginCharge 的真实代码。
  const catalog = Object.create(CatalogService.prototype) as CatalogService;
  const query = {
    from: () => query,
    leftJoin: () => query,
    where: async () => [
      { entry, upstreamStatus: 'active', upstreamBaseUrl: baseUrl, upstreamKind: kind },
    ],
  };
  Object.assign(catalog, {
    database: { db: { select: () => query } },
    routeStatus: async () => new Map(),
  });
  const putObject = vi.fn().mockResolvedValue({ mediaId: 'media' });
  const reserve = vi.fn(async (_base: unknown, model: unknown) => ({
    ok: true,
    value: { model, attemptId: 'attempt', holdId: 'hold', usageRecordId: 'usage', sent: false },
  }));
  const beginCall = vi.fn().mockResolvedValue(true);
  const markAttemptSent = vi.fn().mockResolvedValue(undefined);
  const get = vi.fn().mockResolvedValue({ kind, baseUrl });
  const withApiKey = vi.fn((_id: string, call: (key: string) => Promise<unknown>) =>
    call(official.apiKey),
  );
  const succeed = vi.fn().mockResolvedValue({ ok: true, value: {} });
  const fail = vi.fn().mockResolvedValue(undefined);
  Object.assign(gateway, {
    activeGenerations: new WeakMap(),
    cached: (_kind: string, _base: unknown, task: () => Promise<unknown>) => task(),
    scenarios: { pick: async () => ({ facts: await catalog.fact(entry.modelKey) }) },
    config: { nodeEnv: 'test' },
    bounds: { get: async () => billingBounds },
    billing: { beginCall },
    recorder: { markAttemptSent },
    media: { putObject },
    reserve,
    succeed,
    fail,
    fakeAdapter: new FakeMediaAdapter(),
    adapter,
    upstreams: { get, withApiKey },
  });
  const beginCharge = vi.spyOn(gateway, 'beginCharge');
  return {
    gateway,
    reserve,
    beginCharge,
    beginCall,
    markAttemptSent,
    get,
    withApiKey,
    succeed,
    fail,
    putObject,
  };
}

describe('现有图片计费约定', () => {
  it('官方 standard 在冻结和取密钥前拒绝，无已发送标记、出网、存图或结算', async () => {
    const fetch = mockImage();
    const state = setup(official.baseUrl + '/');
    expect(await state.gateway.generateImage(input)).toEqual({ ok: false, error: 'bad_request' });
    expect(state.reserve).not.toHaveBeenCalled();
    expect(state.beginCharge).not.toHaveBeenCalled();
    expect(state.beginCall).not.toHaveBeenCalled();
    expect(state.markAttemptSent).not.toHaveBeenCalled();
    expect(state.get).not.toHaveBeenCalled();
    expect(state.withApiKey).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(state.putObject).not.toHaveBeenCalled();
    expect(state.succeed).not.toHaveBeenCalled();
    expect(state.fail).not.toHaveBeenCalled();
  });

  it.each([
    [official.model, 'dashscope'],
    ['gpt-image-2-custom', official.kind],
  ])('协议或模型不匹配时不拦截 %s / %s', async (model, kind) => {
    const fetch = mockImage();
    const { gateway, succeed } = setup(official.baseUrl, model, kind);
    expect((await gateway.generateImage(input)).ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(succeed).toHaveBeenCalledWith(expect.anything(), { images: 1 }, true);
  });

  it('兼容站按原尺寸白名单，成功只保存一张并按一张结算', async () => {
    const fetch = mockImage();
    const { gateway, putObject, reserve, succeed, beginCall, markAttemptSent, withApiKey } = setup(
      'https://relay.invalid/v1',
    );
    expect(await gateway.generateImage({ ...input, size: '1024x1024' })).toEqual({
      ok: false,
      error: 'model_unavailable',
    });
    expect(reserve).not.toHaveBeenCalled();
    expect((await gateway.generateImage(input)).ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(reserve).toHaveBeenCalledWith(input, expect.anything(), { images: 1 }, 0);
    expect(beginCall).toHaveBeenCalledTimes(1);
    expect(markAttemptSent).toHaveBeenCalledWith('attempt');
    expect(withApiKey).toHaveBeenCalledTimes(1);
    expect(putObject).toHaveBeenCalledTimes(1);
    expect(putObject).toHaveBeenCalledWith({
      ...value,
      purpose: 'generated_image',
      ownerUserId: 'user',
    });
    expect(succeed).toHaveBeenCalledWith(
      expect.objectContaining({ sent: true }),
      { images: 1 },
      true,
    );
  });

  it('兼容站返回 500 仍走原失败释放，保留用量未知与上游错误', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({}, { status: 500 }));
    const { gateway, reserve, fail, succeed, putObject } = setup('https://relay.invalid/v1');
    expect(await gateway.generateImage(input)).toEqual({
      ok: false,
      error: 'provider_unavailable',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(fail).toHaveBeenCalledWith(
      expect.objectContaining({ sent: true }),
      'provider_error',
      undefined,
      true,
    );
    expect(succeed).not.toHaveBeenCalled();
    expect(putObject).not.toHaveBeenCalled();
  });

  it('假上游继续模拟成功并按一张结算，不读取账号或密钥', async () => {
    const fetch = mockImage();
    const { gateway, reserve, get, withApiKey, succeed } = setup(official.baseUrl, 'fake-image');
    expect((await gateway.generateImage(input)).ok).toBe(true);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(withApiKey).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(succeed).toHaveBeenCalledWith(expect.anything(), { images: 1 }, true);
  });
});
