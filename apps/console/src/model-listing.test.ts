import { describe, expect, it } from 'vitest';
import {
  listingWrite,
  unchangedListing,
  checkListingResult,
  checkListingPage,
  conflictSummary,
  listingImpact,
  listingFeedback,
} from './model-listing';

const upstreamId = '01234567-89ab-4012-9123-0123456789ab';
const modelKey = 'studio/fixture';
const preview = {
  modelKey,
  upstreamId,
  upstreamModelId: 'local-only',
  displayName: 'Fixture',
  vendorName: 'Studio',
  enabled: true,
};
const detail = {
  ...preview,
  capabilities: ['vision'],
  sortOrder: 7,
  tags: ['A'],
  leaderboardRank: 3,
  defaultFor: [],
  catalogRevision: '812',
  rates: { input: 4, output: 8, cache: 1 },
  costRates: { input: 2, output: 4, cache: 1 },
  hasTimeBands: true,
  serviceRates: [{ unit: 'unsupported', price: 6, cost: 2 }],
  discount: { rate: 0.9 },
  displayMultiplierManual: 1.1,
  scenarios: ['chat'],
  billingBounds: { format: 'billing-bounds-v1' },
  routes: [
    {
      upstreamId,
      upstreamModelId: 'local-only',
      enabled: false,
      priority: 2,
      weight: 22,
      costRates: { input_tokens_per_million: 654321 },
    },
  ],
};
describe('模型目录单独上下架', () => {
  it('只写必需目录字段和目标状态，保留每个价格及线路配置', () => {
    expect(listingWrite(preview, detail)).toEqual({
      ...preview,
      enabled: false,
      capabilities: ['vision'],
      sortOrder: 7,
      tags: ['A'],
      leaderboardRank: 3,
      expectedRevision: '812',
      defaultFor: [],
      rates: null,
    });
    const off = { ...detail, enabled: false, catalogRevision: '813' };
    expect(listingWrite(off, off)).toMatchObject({
      enabled: true,
      expectedRevision: '813',
      rates: null,
    });
    expect(detail.routes[0]?.enabled).toBe(false);
  });
  it('拒绝用列表摘要、其他模型或不一致的主线路直接写入', () => {
    for (const invalid of [
      preview,
      { ...detail, catalogRevision: '' },
      { ...detail, modelKey: 'studio/other' },
      { ...detail, enabled: false },
      { ...detail, deletedAt: 'now' },
      { ...detail, routes: [] },
      { ...detail, routes: [{ upstreamId, upstreamModelId: 'other' }] },
    ])
      expect(() => listingWrite(preview, invalid)).toThrow();
  });
  it('不为旧目录强行改名或重新创建同键的模型', () => {
    for (const old of [
      { ...detail, modelKey: 'archived' },
      { ...detail, displayName: '旧模型' },
      { ...detail, displayName: ' Fixture' },
    ])
      expect(() => listingWrite(old, old)).toThrow();
    expect(() => listingWrite(detail, { ...detail, catalogRevision: '814' })).toThrow();
  });
  it('确认期间检测价格改变，即使目录版本没变也要重新核对', () => {
    expect(() => unchangedListing(detail, structuredClone(detail))).not.toThrow();
    for (const change of [
      { rates: null },
      { costRates: null },
      { discount: null },
      { serviceRates: [] },
      { routes: [] },
      { scenarios: [] },
    ])
      expect(() => unchangedListing(detail, { ...detail, ...change })).toThrow();
  });
  it('回执和重读都要属于同一模型，线路不可用不能报为可用', () => {
    const off = { ...detail, enabled: false, catalogRevision: '813' };
    expect(() => checkListingResult(detail, off)).not.toThrow();
    expect(() => checkListingResult(detail, off, off)).not.toThrow();
    expect(() => checkListingResult(detail, { ...off, catalogRevision: '814' }, off)).toThrow();
    for (const actual of [
      detail,
      { ...off, modelKey: 'studio/other' },
      { ...off, deletedAt: 'now' },
      { ...off, upstreamId: 'other' },
      { ...off, upstreamModelId: 'other' },
      { ...off, displayName: 'Recreated' },
      { ...off, vendorName: 'Other' },
      { ...off, catalogRevision: detail.catalogRevision },
      { ...off, catalogRevision: undefined },
      { ...off, catalogRevision: ' ' },
      { ...off, routes: [] },
    ])
      expect(() => checkListingResult(detail, actual)).toThrow();
    expect(listingFeedback({ ...detail, availability: { available: false } })).toBe(
      '已上架，当前仍不可用',
    );
    expect(listingFeedback(detail)).toContain('待核实');
  });
  it('冲突只显示重读的状态，不给首次请求归因', () => {
    const current = { ...detail, catalogRevision: '999', enabled: false };
    expect(conflictSummary(detail, current)).toContain('当前显示「已下架」');
    expect(conflictSummary(detail, current)).toContain('无法确认');
    expect(conflictSummary(detail, detail)).toContain('当前显示「已上架」');
    for (const stale of [
      {},
      { ...current, displayName: 'different' },
      { ...current, catalogRevision: '' },
      { ...current, upstreamId: 'other' },
    ])
      expect(conflictSummary(detail, stale)).not.toMatch(/已下架|已上架/);
  });
  it('统计失败或错位时不能把受影响人数显示为零', () => {
    expect(
      listingImpact(detail, {
        models: [{ ...preview, displayName: 'Another' }],
        users: 1,
        characters: 3,
      }),
    ).toBe('');
    expect(listingImpact(detail, {})).toBe('');
    expect(
      listingImpact(detail, {
        models: [{ ...preview, modelKey: 'studio/other' }],
        users: 0,
        characters: 0,
      }),
    ).toBe('');
    expect(
      listingImpact(detail, { models: [preview], users: 11, characters: 4, internal: ['safety'] }),
    ).toMatch(/11 位用户、4 个角色.*平台内部/);
  });
  it('切换后允许项目退出筛选，但不允许把旧状态交还用户操作', () => {
    const off = { ...detail, enabled: false };
    expect(() => checkListingPage(off, { items: [] })).not.toThrow();
    expect(() => checkListingPage(off, { items: [{ ...preview, enabled: false }] })).not.toThrow();
    expect(() => checkListingPage(off, { items: [preview] })).toThrow();
    expect(() => checkListingPage(off, { items: [{ ...off, upstreamId: 'else' }] })).toThrow();
    expect(() => checkListingPage(off, { items: [], issues: [{ modelKey }] })).toThrow();
  });
});
