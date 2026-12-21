import { describe, expect, it } from 'vitest';
import { AdminCatalogEntryWrite } from '@weiban/contracts';
import { modelBrand, inferModel } from './brands';
import { exactQuote, modelAssist, vendorOptions } from './model-assist';
import { parseOffers } from './imports';
import { upstreamFromPage, upstreamMatches } from './upstream-switch';
import type { Row } from './ops';

describe('后台模型厂商', () => {
  it('同名但厂商不同的报价不能当作精确匹配自动采用', () => {
    const row = { exact: true, alternatives: 0, providerId: 'google', providerName: 'Google AI' };
    expect(exactQuote('Indie', row)).toBe(false);
    expect(exactQuote('Gemini', row)).toBe(true);
    expect(exactQuote('Google', { ...row, alternatives: 1 })).toBe(false);
    expect(exactQuote('Google', { ...row, exact: false })).toBe(false);
  });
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
        { vendorName: 'Custom Vendor' },
        { vendorName: 'xiaomi' },
        { vendorName: 'Xiaomi' },
      ]).filter((n) => ['Custom Vendor', 'xiaomi', 'Xiaomi'].includes(n)),
    ).toEqual(['Custom Vendor', 'xiaomi']);
  });
  it('同一上游名按点选的目录项补齐，即使再次选同名或修改标识也不串厂商', () => {
    const rows = [
      {
        modelKey: 'google/gemini-same',
        upstreamModelId: 'gemini-same',
        vendorName: 'Google',
        displayName: 'Google Standard',
      },
      {
        modelKey: 'partner/chat',
        upstreamModelId: 'gemini-same',
        vendorName: 'Partner',
        displayName: 'Partner Chat',
        upstreamId: 'private',
        rates: { input: 999 },
      },
    ];
    const draft: Row = { upstreamModelId: 'gemini-same' },
      suggest = modelAssist();
    const choose = (key: string, field = 'upstreamModelId') =>
      Object.assign(draft, suggest(draft, field, rows, key));
    choose('partner/chat');
    expect(draft).toMatchObject({ vendorName: 'Partner', displayName: 'Partner Chat' });
    expect(draft.modelKey).not.toBe('partner/chat');
    expect(draft.upstreamId).toBeUndefined();
    expect(draft.rates).toBeUndefined();
    draft.modelKey = 'my/relay';
    choose('partner/chat', 'modelKey');
    expect(draft).toMatchObject({
      vendorName: 'Partner',
      displayName: 'Partner Chat',
      modelKey: 'my/relay',
    });
    choose('google/gemini-same');
    expect(draft).toMatchObject({
      vendorName: 'Google',
      displayName: 'Google Standard',
      modelKey: 'my/relay',
    });
    draft.displayName = 'Manual';
    choose('google/gemini-same', 'displayName');
    choose('partner/chat');
    expect(draft).toMatchObject({
      vendorName: 'Partner',
      displayName: 'Manual',
      modelKey: 'my/relay',
    });
    draft.upstreamModelId = 'claude-5';
    Object.assign(draft, suggest(draft, 'upstreamModelId', rows));
    expect(draft.vendorName).toBe('Anthropic');
  });
  it('输入多厂商同名型号不猜，中文历史名和待保存的英文值区分处理', () => {
    const rows = [
      {
        modelKey: 'google/gemini-same',
        upstreamModelId: 'gemini-same',
        vendorName: 'Google',
        displayName: 'Google Standard',
      },
      {
        modelKey: 'legacy/other',
        upstreamModelId: 'gemini-same',
        vendorName: '独立厂商',
        displayName: '联营同名',
      },
      {
        modelKey: 'old/glm',
        upstreamModelId: 'glm-5.1',
        vendorName: '智谱 AI',
        displayName: '历史中文名',
      },
    ];
    const draft: Row = { upstreamModelId: 'gemini-same' },
      suggest = modelAssist();
    const pick = (key?: string) =>
      Object.assign(draft, suggest(draft, 'upstreamModelId', rows, key));
    pick();
    expect(draft.vendorName).toBeUndefined();
    pick('google/gemini-same');
    expect(draft.vendorName).toBe('Google');
    pick('legacy/other');
    expect(draft.vendorName).toBeUndefined();
    expect(draft.modelKey).toBeUndefined();
    expect(draft.displayName).toBe('gemini-same');
    draft.upstreamModelId = 'glm-5.1';
    pick('old/glm');
    expect(draft.vendorName).toBe('Zhipu AI');
    expect(draft.displayName).toBe('glm-5.1');
  });
  it('每个厂商选项、自动识别和导入结果均符合新增目录的写入约束', () => {
    const options = vendorOptions([
      { vendorName: '自定义厂商' },
      { vendorName: '智谱' },
      { vendorName: '谷歌' },
      { vendorName: 'X'.repeat(41) },
    ]);
    expect(options).toEqual(
      expect.arrayContaining(['Zhipu AI', 'Google', 'Tencent Hunyuan', 'Weiban']),
    );
    expect(options).not.toContain('自定义厂商');
    for (const vendor of options)
      expect(AdminCatalogEntryWrite.shape.vendorName.safeParse(vendor).success).toBe(true);
    for (const [name, vendor] of [
      ['glm-5.1', 'Zhipu AI'],
      ['hunyuan-pro', 'Tencent Hunyuan'],
      ['weiban/chat', 'Weiban'],
    ] as const) {
      expect(inferModel(name).vendorName).toBe(vendor);
      const [offer] = parseOffers(
        JSON.stringify({
          models: [{ model: name, retail_prices_cny_per_mtok: { input: 1, output: 2 } }],
        }),
      );
      expect(offer?.vendor).toBe(vendor);
    }
    const [alias] = parseOffers(
      JSON.stringify({
        models: [
          { model: 'glm-5.1', vendor: '智谱', retail_prices_cny_per_mtok: { input: 1, output: 2 } },
        ],
      }),
    );
    expect(alias?.vendor).toBe('Zhipu AI');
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
