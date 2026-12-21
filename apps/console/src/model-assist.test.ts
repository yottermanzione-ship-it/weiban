import { describe, expect, it } from 'vitest';
import { modelBrand, inferModel } from './brands';
import { modelAssist, vendorOptions } from './model-assist';
import { parseOffers } from './imports';
import { upstreamFromPage, upstreamMatches } from './upstream-switch';
import type { Row } from './ops';

describe('后台模型厂商', () => {
  it('识别已有厂商别名，不把相似字样当成官网地址', () => {
    const names: Record<string, string> = {
      OpenAI: 'openai',
      Anthropic: 'anthropic',
      Google: 'google',
      'Alibaba Cloud': 'alibaba',
      Alibaba: 'alibaba',
      Qwen: 'qwen',
      Xiaomi: 'xiaomi',
      xiaomi: 'xiaomi',
      xAI: 'xai',
      MiniMax: 'minimax',
      Abliteration: 'abliteration',
      DeepSeek: 'deepseek',
      Moonshot: 'moonshot',
      'Moonshot AI': 'moonshot',
      Weiban: 'weiban',
      'Zhipu AI': 'zhipu',
      SiliconFlow: 'siliconflow',
      Jev: 'typesafe',
    };
    for (const [vendorName, id] of Object.entries(names)) {
      const item = modelBrand({ vendorName });
      expect(item?.id).toBe(id);
      expect(item?.src).not.toMatch(/^https?:/);
    }
    expect(modelBrand({ modelKey: 'xiaomi/abliterated-model', vendorName: 'Xiaomi' })?.id).toBe(
      'abliteration',
    );
    expect(
      modelBrand({ modelKey: 'vendor/run', upstreamModelId: 'abliterated-model-large-flash' })?.id,
    ).toBe('abliteration');
    expect(modelBrand({ vendorName: '__proto__', modelKey: 'google/gemini-3.8' })).toBeNull();
    expect(modelBrand({ vendorName: 'https://evil.invalid/Google' })).toBeNull();
    expect(modelBrand({ modelKey: 'claudette-99' })).toBeNull();
    expect(modelBrand({ modelKey: 'other/unrelated-gpt-6' })).toBeNull();
    expect(
      vendorOptions([
        { vendorName: '自定义厂商' },
        { vendorName: 'xiaomi' },
        { vendorName: 'Xiaomi' },
      ]).filter((n) => ['自定义厂商', 'xiaomi', 'Xiaomi'].includes(n)),
    ).toEqual(['自定义厂商', 'xiaomi']);
  });
  it('新增只替换自己补齐的值，手填项不覆盖，重名键不复用', () => {
    const guess = modelAssist(),
      draft: Row = {};
    const change = (key: string, value: string) => {
      draft[key] = value;
      Object.assign(
        draft,
        guess(draft, key, [{ vendorName: 'Google', modelKey: 'google/gemini-existing' }]),
      );
    };
    change('upstreamModelId', 'relay/gemini-3.8-flash-max');
    expect(draft).toMatchObject({
      vendorName: 'Google',
      modelKey: 'google/gemini-3.8-flash-max',
      displayName: 'gemini-3.8-flash-max',
      upstreamModelId: 'relay/gemini-3.8-flash-max',
    });
    change('upstreamModelId', 'gemini-existing');
    expect(draft.modelKey).toBeUndefined();
    change('upstreamModelId', 'gpt-6.3-astra-low');
    expect(draft).toMatchObject({ vendorName: 'OpenAI', modelKey: 'openai/gpt-6.3-astra-low' });
    change('displayName', '常用');
    change('modelKey', 'my/primary');
    change('vendorName', '自选厂商');
    change('upstreamModelId', 'deepseek-v4.1-flash');
    expect(draft).toMatchObject({
      vendorName: '自选厂商',
      modelKey: 'my/primary',
      displayName: '常用',
    });
    expect(inferModel('unknown/custom-999').modelKey).toBe('');
    expect(inferModel('Abliteration-AI/abliterated-model').vendorName).toBe('Abliteration');
  });
  it('批量导入可省略已识别厂商，保留原始上游名和报价', () => {
    const [o] = parseOffers(
      JSON.stringify({
        models: [
          {
            model: 'gemini-3.8-flash-max',
            retail_prices_cny_per_mtok: { input: 3, cache: 1, output: 6 },
          },
        ],
      }),
    );
    expect(o).toMatchObject({
      vendor: 'Google',
      key: 'google/gemini-3.8-flash-max',
      upstreamName: 'gemini-3.8-flash-max',
      retail: { input: 3, cache: 1, output: 6 },
    });
  });
});
describe('上游行内启停', () => {
  const original = {
    upstreamId: 'demo',
    name: '测试',
    provider: '本地',
    maskedKey: '••••',
    enabled: true,
  };
  it('账号、密钥掩码、地址或状态发生变化时不确认成功', () => {
    const saved = { ...original, enabled: false };
    expect(upstreamFromPage(original, { items: [saved] }, false)).toBe(saved);
    expect(upstreamMatches(original, { ...saved, status: 'rate_limited' }, false)).toBe(true);
    for (const change of [
      { name: '其他' },
      { upstreamId: 'bad' },
      { maskedKey: 'X' },
      { baseUrl: 'https://example.invalid' },
      { enabled: true },
      { deletedAt: '2026-12-21' },
    ])
      expect(upstreamMatches(original, { ...saved, ...change }, false)).toBe(false);
    expect(() => upstreamFromPage(original, { items: [saved, saved] }, false)).toThrow();
  });
});
