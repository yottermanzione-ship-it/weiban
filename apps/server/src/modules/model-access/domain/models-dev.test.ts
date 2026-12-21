import { describe, expect, it } from 'vitest';
import { buildLookupIndex, compactModelsDev, lookupModel } from './models-dev.js';

const model = (input: number) => ({ cost: { input, output: input * 2 } });
const index = buildLookupIndex(
  compactModelsDev({
    openai: {
      models: {
        'sample-4.1': model(1),
        'sample-4.1-mini': model(2),
        'other-4.1-preview': model(3),
        'named-pdz': model(4),
        named: model(5),
        'sample:Q4': model(6),
        'dated-20261217': model(7),
        'Case-PDZ': model(8),
        'case-pdz': model(9),
      },
    },
    one: { models: { conflict: model(11), same: model(12), 'only-20261217': model(13) } },
    two: { models: { conflict: model(21), same: model(12), 'openai/sample-4.1': model(23) } },
  }),
);
const lookup = (name: string, vendor?: string) => lookupModel(index, name, vendor, 7.2);

describe('models.dev 价格检索', () => {
  it.each([
    ['openai', 'OpenAI', 'gpt-6-sol', 'high'],
    ['google', 'Google', 'gemini-3.1-pro-preview', 'max'],
    ['anthropic', 'Anthropic', 'claude-opus-4-6', 'low'],
  ])('相邻的 %s/other 不该排除厂商与前缀一致的唯一裸名报价', (pid, vendor, sku, suffix) => {
    const entries = {
      [pid]: { models: { [sku]: model(11) } },
      relay: { models: { [pid + '/other']: model(71) } },
    };
    const full = pid + '/' + sku;
    const idx = buildLookupIndex(compactModelsDev(entries));
    expect(lookupModel(idx, full, vendor, 7)).toMatchObject({
      providerId: pid,
      modelId: sku,
      priceUsd: { input: 11 },
      exact: true,
    });
    expect(lookupModel(idx, full + '-' + suffix, vendor, 7)?.modelId).toEqual(sku);
    expect(lookupModel(idx, full, undefined, 7)).toBeNull();
    expect(lookupModel(idx, full, 'MiniMax', 7)).toBeNull();
    const conflict = buildLookupIndex(
      compactModelsDev({ ...entries, relay: { models: { [full]: model(73) } } }),
    );
    expect(lookupModel(conflict, full, vendor, 7)).toBeNull();
    expect(lookupModel(conflict, full, undefined, 7)).toMatchObject({
      modelId: full,
      priceUsd: { input: 73 },
    });
  });
  it('官方同时给出两个不同价格时不借前缀猜价', () => {
    const idx = buildLookupIndex(
      compactModelsDev({
        google: { models: { 'gemini-pro': model(2) } },
        'google-vertex': { models: { 'gemini-pro': model(4) } },
        proxy: { models: { 'gemini/other': model(9) } },
      }),
    );
    expect(lookupModel(idx, 'gemini/gemini-pro', 'Gemini', 7.2)).toBeNull();
  });
  it('按型号族识别中转尾缀。原名和更长的型号优先，不能混用正式规格', () => {
    const data = buildLookupIndex(
      compactModelsDev({
        google: {
          models: {
            'gemini-3.1-pro': model(1),
            'gemini-3.1-pro-preview': model(2),
            'gemini-3.8-flash-max': model(3),
            'gemini-3.8-flash': model(4),
          },
        },
        openai: { models: { 'gpt-6.3-astra': model(5), 'gpt-6-sol': model(6) } },
        anthropic: { models: { 'claude-opus-4-8': model(7) } },
        xai: { models: { 'grok-4.6': model(8) } },
        alibaba: {
          models: { 'qwen3.8': model(9), 'qwen3.8-max': model(10), 'qwen3.9': model(11) },
        },
      }),
    );
    const find = (name: string, vendor?: string) => lookupModel(data, name, vendor, 7.2);
    for (const [n, c] of [
      ['google/gemini-3.1-pro-preview-MAX', 2],
      ['gemini-3.1-pro-max-PDZ', 1],
      ['gpt-6.3-astra-low', 5],
      ['gpt-6.3-astra-d', 5],
      ['gpt-6-sol-high', 6],
      ['claude-opus-4-8-low', 7],
      ['grok-4.6-max', 8],
      ['qwen3.8-max-pdz', 10],
    ] as const) {
      expect(find(n)).toMatchObject({ exact: false, priceUsd: { input: c } });
    }
    expect(find('gemini-3.8-flash-max', 'Google')).toMatchObject({
      exact: true,
      priceUsd: { input: 3 },
    });
    expect(find('qwen3.8-max', 'Alibaba Cloud')).toMatchObject({
      exact: true,
      priceUsd: { input: 10 },
    });
    expect(find('qwen3.9-max')).toBeNull();
    expect(find('google/gemini-3.1-pro-max', 'OpenAI')).toBeNull();
    expect(find('claude-opus-4-8-low', 'Google')).toBeNull();
    expect(find('gpt-6.3-astra-custom')).toBeNull();
    expect(find('gemini-3.1-pro-preview-d')).toBeNull();
  });
  it.each([
    ['openai/sample-4.1-PDZ', 'sample-4.1', 1],
    ['relay/OpenAI/sample-4.1-pDz:free', 'sample-4.1', 1],
    ['sample-4.1-mini-P-D-z', 'sample-4.1-mini', 2],
    ['other-4.1-preview-PDZ', 'other-4.1-preview', 3],
    ['sample:Q4-pdz', 'sample:Q4', 6],
    ['dated-20261217-PDZ', 'dated-20261217', 7],
    ['same-PDZ', 'same', 12],
  ])('匹配 %s，保留原规格', (name, modelId, input) => {
    expect(lookup(name)).toMatchObject({ modelId, exact: false, priceUsd: { input } });
  });

  it.each([
    ['named-PDZ', 'named-pdz', 4],
    ['Case-PDZ', 'Case-PDZ', 8],
    ['openai/sample-4.1', 'openai/sample-4.1', 23],
  ])('目录存在原名 %s 时优先使用原名的不同价格', (name, modelId, input) => {
    expect(lookup(name)).toMatchObject({ modelId, exact: true, priceUsd: { input } });
  });

  it.each([
    'sample-4.1-max-PDZ',
    'sample-4.1-pdz-v2',
    'sample-4.1-pdz:q4',
    'sample-4.1-preview-PDZ',
    'other-4.1-PDZ',
    'dated-20261101-PDZ',
    'sample-4.1-Q8-P-D-Z',
    'sample-4.1-P_D_Z',
    'sample:Q8',
    'conflict-PDZ',
  ])('价格歧义或规格不匹配时留空：%s', (name) => expect(lookup(name)).toBeNull());

  it('支持明确的厂商以及原有的非中转名近似匹配', () => {
    expect(lookup('conflict-PDZ', 'two')).toMatchObject({
      providerId: 'two',
      priceUsd: { input: 21 },
    });
    expect(lookup('only')).toMatchObject({ modelId: 'only-20261217', exact: false });
  });

  it('从完整目录识别厂商名称、别名和命名空间，即使目标型号不在其下', () => {
    const sources = buildLookupIndex(
      compactModelsDev({
        openai: { models: { 'sample-4.1': model(1) } },
        google: { name: 'Google AI Studio', models: { 'gemini-demo': model(42) } },
        first: { name: 'First Provider', models: { 'catalog/sibling': model(9) } },
      }),
    );
    expect(lookupModel(sources, 'gemini-demo-PDZ', 'Google AI Studio', 7.2)?.providerId).toBe(
      'google',
    );
    expect(lookupModel(sources, 'sample-4.1-P-D-Z', 'First Provider', 7.2)).toBeNull();
    expect(lookupModel(sources, 'sample-4.1', 'Anthropic', 7.2)).toBeNull();
    expect(lookupModel(sources, 'catalog/gemini-demo-PDZ', undefined, 7.2)).toBeNull();
    expect(lookupModel(sources, 'custom-relay/gemini-demo-PDZ', 'Relay', 7.2)?.providerId).toBe(
      'google',
    );
  });
});
