import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouteBillingBounds } from '@weiban/contracts';
import { OpenAiCompatibleMediaAdapter, withMimoChatAudio } from '../infra/media-adapter.js';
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

function setup(baseUrl: string) {
  const gateway = Object.create(ModelGatewayMedia.prototype) as ModelGatewayMedia;
  const billingBounds = RouteBillingBounds.parse({
    format: 'billing-bounds-v1',
    image: { sizes: [image.size], quality: 'standard', count: 1 },
  });
  const model = { upstreamModelId: official.model, billingBounds };
  const putObject = vi.fn().mockResolvedValue({ mediaId: 'media' });
  const reserve = vi.fn().mockResolvedValue({ ok: true, value: {} });
  const succeed = vi.fn().mockResolvedValue({ ok: true, value: {} });
  const fail = vi.fn().mockResolvedValue(undefined);
  Object.assign(gateway, {
    activeGenerations: new WeakMap(),
    cached: (_kind: string, _base: unknown, task: () => Promise<unknown>) => task(),
    resolve: async () => ({ ok: true, value: model }),
    media: { putObject },
    reserve,
    succeed,
    fail,
    beginCharge: async () => true,
    adapter,
    upstreams: {
      get: async () => ({ kind: official.kind, baseUrl }),
      withApiKey: (_id: string, call: (key: string) => Promise<unknown>) => call(official.apiKey),
    },
  });
  return { gateway, reserve, succeed, fail, putObject };
}

describe('现有图片计费约定', () => {
  it('官方 standard 没有等价档位，不发请求、不存图，失败按零张释放', async () => {
    const fetch = mockImage();
    const { gateway, putObject, succeed, fail } = setup(official.baseUrl);
    expect(await gateway.generateImage(input)).toEqual({ ok: false, error: 'bad_request' });
    expect(fetch).not.toHaveBeenCalled();
    expect(putObject).not.toHaveBeenCalled();
    expect(succeed).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith({}, 'bad_request', { images: 0 }, true);
  });

  it('兼容站按原尺寸白名单，成功只保存一张并按一张结算', async () => {
    const fetch = mockImage();
    const { gateway, putObject, reserve, succeed } = setup('https://relay.invalid/v1');
    expect(await gateway.generateImage({ ...input, size: '1024x1024' })).toEqual({
      ok: false,
      error: 'model_unavailable',
    });
    expect(reserve).not.toHaveBeenCalled();
    expect((await gateway.generateImage(input)).ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(reserve).toHaveBeenCalledWith(input, expect.anything(), { images: 1 }, 0);
    expect(putObject).toHaveBeenCalledTimes(1);
    expect(putObject).toHaveBeenCalledWith({
      ...value,
      purpose: 'generated_image',
      ownerUserId: 'user',
    });
    expect(succeed).toHaveBeenCalledWith({}, { images: 1 }, true);
  });
});
