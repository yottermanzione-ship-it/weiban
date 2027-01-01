import { describe, expect, it } from 'vitest';
import { PriceUnit, ScanPaymentEndpoints } from '@weiban/contracts';
import { localDraft, draftScope, clearExpired } from './drafts';
import { areas, aliases, pages, pageById } from './sections';
import { endpoints, names, isOp, type Op, type Row } from './ops';
import {
  canDo,
  clean,
  defaultValue,
  differences,
  editSeed,
  getParams,
  shape,
  validate,
  writing,
} from './schema';
import { modelWrite, noPrice, margin, quoteHistory } from './pricing';
import { parseOffers, quoteImport, importData, discardSuggestion } from './imports';
import { bulk, eligible, requestFor, selectable } from './bulk';
import { dayInChina, localIso, range, dateField } from './time';
import { secret, format, label } from './presentation';
import { availableOptions, modelForm, obsoleteChoice } from './model-scenarios';

describe('管理范围', () => {
  it('固定功能清单和权限，不自动开放服务端新增的接口', () => {
    expect(label('unmatched')).toBe('未匹配');
    expect(format('lastOutcome', 'updated')).toBe('已更新');
    const keys = Object.keys(endpoints) as Op[];
    expect(keys).toHaveLength(224);
    for (const op of [
      'getFreeChatPool',
      'setFreeChatPool',
      'freeChatReviews',
      'decideFreeChatReview',
      'provisionFreeChat',
      'activatePreparedFreeChat',
      'prepareFreeChat',
    ] as const) {
      expect(endpoints[op].auth).toBe('admin');
      expect(endpoints[op].path).toMatch(/^\/api\/v1\/admin\/model\/free-chat(?:$|\/)/u);
    }
    expect(new Set(keys.map((k) => endpoints[k].method + ' ' + endpoints[k].path)).size).toBe(224);
    expect(endpoints.scanStatus).toBe(ScanPaymentEndpoints.options);
    expect(endpoints.scanStatus).toMatchObject({
      method: 'GET',
      path: '/api/v1/billing/scan/options',
    });
    expect(pageById('scanStatus')).toBeUndefined();
    expect(Object.keys(names).sort()).toEqual([...keys].sort());
    for (const k of keys) {
      expect(endpoints[k].auth, k).toBe(
        k === 'login' ? 'none' : ['logout', 'me', 'scanStatus'].includes(k) ? 'user' : 'admin',
      );
      expect(names[k].trim(), k).toBeTruthy();
      for (const t of ['body', 'query', 'params'] as const)
        expect(() => defaultValue(shape(k, t)), k).not.toThrow();
    }
    for (const key of [
      'refreshLeaderboard',
      'updateLeaderboardSource',
      'importLeaderboard',
      '__proto__',
      'constructor',
    ])
      expect(isOp(key)).toBe(false);
  });
  it('每个列表、配置、详情和批量入口都指向已注册的方法', () => {
    expect(pages).toHaveLength(59);
    expect(new Set(pages.map((x) => x.id)).size).toBe(pages.length);
    for (const area of areas.slice(1)) expect(pages.some((x) => x.area === area.key)).toBe(true);
    for (const page of pages) {
      expect(writing(page.id), page.id).toBe(false);
      if (page.mode === 'config') expect(page.edit && writing(page.edit), page.id).toBe(true);
      for (const id of [
        ...page.actions,
        ...page.commands,
        page.detail,
        page.edit,
        ...(bulk[page.id] || []).map((c) => c.op),
      ])
        if (id) expect(isOp(id), id).toBe(true);
    }
    for (const id of Object.values(aliases)) expect(pageById(id), id).toBeDefined();
  });
  it('查询即使采用 POST 也不会触发保存流程', () => {
    for (const k of [
      'usageSummary',
      'listUsageRecords',
      'lookupModelsDev',
      'previewDeleteModels',
      'exportUsageRecords',
    ] as const)
      expect(writing(k)).toBe(false);
    for (const k of [
      'savePlans',
      'rotateUpstreamKey',
      'deleteUser',
      'adjustBalance',
      'activatePriceVersion',
    ] as const)
      expect(writing(k)).toBe(true);
  });
});
describe('写入保护', () => {
  it.each(['banUser', 'deleteUser', 'resetPassword'] as const)(
    '拒绝对管理员、本人和注销中账号执行 %s',
    (op) => {
      expect(canDo(op, { user: { role: 'admin' } })).toBe(false);
      expect(canDo(op, { user: { role: 'user', username: 'me' } }, 'me')).toBe(false);
      expect(canDo(op, { user: { status: 'deleting' } })).toBe(false);
      expect(
        selectable('userPage', { userId: 'u', user: { role: 'admin', status: 'active' } }),
      ).toBe(false);
    },
  );
  it('批量操作仅选择符合状态的记录并逐一生成确认内容', () => {
    const opt = { op: 'deleteUser', label: '注销用户' } as const;
    const account = {
      userId: 'test-id',
      user: { role: 'user', status: 'active', username: 'local' },
    };
    expect(eligible('userPage', opt, account)).toBe(true);
    expect(requestFor(opt, account, '测试', null)).toEqual({
      params: { userId: 'test-id' },
      body: { confirmUsername: 'local', reason: '测试' },
    });
    expect(
      eligible(
        'questions',
        { op: 'editQuestion', on: true, label: '上架' },
        { questionId: 'a', listed: true },
      ),
    ).toBe(false);
    expect(canDo('matchReceipt', { status: 'paid' })).toBe(false);
    expect(canDo('deleteAnnouncement', { status: 'published' })).toBe(false);
    expect(canDo('deleteComment', { target: { kind: 'work', workId: 'w' } })).toBe(false);
    expect(canDo('removeWork', { target: { kind: 'work', workId: 'w' } })).toBe(true);
    expect(canDo('deleteScenarioMode', { isBuiltin: true })).toBe(false);
    expect(canDo('activatePriceVersion', { status: 'active' })).toBe(false);
    expect(canDo('activatePriceVersion', { status: 'draft' })).toBe(true);
  });
  it('线路采购价以元核对，区分零、微元和恢复沿用，不换算模型的元价或普通计数', () => {
    const route = (costRates: unknown) => ({ routes: [{ costRates }] });
    for (const unit of PriceUnit.options) {
      const before = route({ [unit]: 1330000 });
      expect(differences(before, route({ [unit]: 1625000 }))).toEqual([
        { field: '可用线路 / 1 / 采购价 / ' + label(unit), from: '¥ 1.33', to: '¥ 1.625' },
      ]);
      expect(differences(route(null), route({ [unit]: 1 }))[0]).toMatchObject({
        from: '沿用价目表',
        to: '¥ 0.000001',
      });
      for (const cleared of [{}, null])
        expect(differences(route({ [unit]: 0 }), route(cleared))[0]).toMatchObject({
          from: '¥ 0.00',
          to: '沿用价目表',
        });
    }
    const before = route({ image: 500000, search_call: 15000 });
    expect(differences(before, route({ image: 500000 }))).toEqual([
      {
        field: '可用线路 / 1 / 采购价 / ' + label('search_call'),
        from: '¥ 0.015',
        to: '沿用价目表',
      },
    ]);
    expect(differences(before, { routes: [{}] })).toEqual([]);
    expect(
      differences({ costRates: { input: 1.33 } }, { costRates: { input: 1.625 } })[0],
    ).toMatchObject({
      from: '1.33',
      to: '1.625',
    });
    expect(differences({ image: 0 }, { image: 1600000 })[0]?.to).toBe('1,600,000');
  });
  it('敏感信息不进入差异预览，隐藏自动生成的流水号', () => {
    const rows = differences(
      {},
      {
        user: {
          password: 'example-private',
          apiKey: 'example-value',
          accessToken: 'example-token',
        },
        clientOrderId: 'once',
        expectedRevision: 'ver',
        idempotencyKey: 'unique',
      },
    );
    expect(rows).toHaveLength(3);
    expect(rows.every((x) => x.to === '已隐藏')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('example-');
    expect(secret('authorization')).toBe(true);
    expect(clean(JSON.parse('{"a":{"constructor":"x","__proto__":"y","b":false},"z":0}'))).toEqual({
      a: { b: false },
      z: 0,
    });
  });
  it('调整与订单不沿用旧流水，留空时不能通过契约检查', () => {
    const row = { userId: '2608ce36-d851-4323-9654-24c81308e42c' };
    const x = editSeed('adjustBalance', row),
      y = editSeed('adjustBalance', row);
    expect(x.idempotencyKey).toBeTruthy();
    expect(x.idempotencyKey).not.toBe(y.idempotencyKey);
    expect(editSeed('createOrder', row).clientOrderId).not.toBe(
      editSeed('createOrder', row).clientOrderId,
    );
    expect(
      Object.keys(validate('adjustBalance', { params: row, body: {} })).length,
    ).toBeGreaterThan(0);
    expect(
      validate('adjustBalance', {
        params: row,
        body: {
          points: 0.1234,
          reason: '隔离测试',
          direction: 'grant',
          idempotencyKey: x.idempotencyKey,
        },
      }),
    ).toEqual({});
    expect(getParams('adjustBalance', { user: row })).toEqual(row);
  });
  it('投影配置时保留空值、关闭和 0，忽略响应中的只读字段', () => {
    const p = editSeed('updateGatewayLimits', {
      perUserConcurrency: null,
      perUserRpm: null,
      failureThreshold: 3,
      cooldownSeconds: 60,
      searchCandidatesPerUserDay: 0,
      updatedAt: 'x',
    });
    expect(p).toEqual({
      perUserConcurrency: null,
      perUserRpm: null,
      failureThreshold: 3,
      cooldownSeconds: 60,
      searchCandidatesPerUserDay: 0,
    });
    expect(editSeed('saveCollection', { enabled: true, cutoverConfirmed: true })).toMatchObject({
      cutoverConfirmed: true,
    });
    expect(editSeed('saveCollection', { enabled: false })).toMatchObject({
      cutoverConfirmed: false,
    });
    expect(editSeed('updateAnnouncement', { resetReads: true })).toMatchObject({
      resetReads: false,
    });
    expect(editSeed('deleteUser', { user: { username: 'someone' } })).toEqual({
      confirmUsername: '',
      reason: '',
    });
  });
});
describe('模型与价格', () => {
  const base = {
    modelKey: 'example/A',
    expectedRevision: 'v4',
    displayName: 'A',
    rates: { input: 1, output: 2 },
    costRates: { input: 0.9 },
    serviceRates: [
      { unit: 'sample', amount: 1 },
      { unit: 'other', amount: 2 },
    ],
  };
  it('仅改名不会重置分时价格与服务费，空数组不作为计价配置提交', () => {
    const write = modelWrite({ ...base, displayName: 'B' }, base, false);
    expect(write.rates).toBeNull();
    expect(write.costRates).toBeUndefined();
    expect(write.serviceRates).toBeUndefined();
    expect(write.expectedRevision).toBe('v4');
    const seed = editSeed('upsertModel', {
      ...base,
      catalogRevision: 'current',
      serviceRates: [],
      routes: [],
    });
    expect(seed.expectedRevision).toBe('current');
    expect(seed.serviceRates).toBeUndefined();
    expect(seed.routes).toBeUndefined();
  });
  it('推荐与模型能力分别处理，停用的推荐不被当成有效配置', () => {
    const choices = ['chat', 'vision', 'image_generation', 'voice_call', 'private'];
    for (const [op, k] of [
      ['modelPage', 'scenario'],
      ['upsertModel', 'scenarios'],
    ] as const)
      expect(availableOptions(op, k, choices)).toEqual(['chat', 'voice_call', 'private']);
    expect(availableOptions('upsertModel', 'capabilities', choices)).toEqual(choices);
    const previous = {
      recommended: {
        chat: 'a/chat',
        vision: 'b/vision',
        image_generation: null,
        private: 'c/private',
      },
      internal: { planner: 'a/chat', adult_check: 'a/chat', safety: 'd/safety', web_search: null },
      fixed: { private: null },
    };
    const supported = modelForm('updateScenarioSettings', previous);
    expect(supported).toEqual({
      recommended: { chat: 'a/chat', private: 'c/private' },
      internal: { safety: 'd/safety', web_search: null },
      fixed: { private: null },
    });
    expect(obsoleteChoice('updateScenarioSettings', previous, {})).toContain('已停用');
    expect(obsoleteChoice('updateScenarioSettings', supported, {})).toBe('');
    expect(previous.internal.planner).toBe('a/chat');
  });
  it('兼容字段维持旧草稿基线但不能编辑，保留旧数据与实际识图能力', () => {
    expect(modelForm('upsertModel', editSeed('upsertModel', {}))).not.toHaveProperty('defaultFor');
    const old = {
      ...base,
      capabilities: ['vision'],
      scenarios: ['chat', 'image_generation'],
      defaultFor: [],
    };
    const seed = editSeed('upsertModel', { ...old, catalogRevision: 'v4' });
    expect(seed.defaultFor).toEqual([]);
    expect(modelForm('upsertModel', seed)).not.toHaveProperty('defaultFor');
    expect(modelWrite({ ...seed, displayName: 'New' }, seed, false)).toMatchObject({
      scenarios: old.scenarios,
      capabilities: ['vision'],
      defaultFor: [],
    });
    expect(() => modelWrite({ ...base, defaultFor: ['chat'] }, base, false)).toThrow('默认场景');
    expect(() => modelWrite({ ...base, scenarios: ['vision'] }, base, false)).toThrow('图片理解');
    expect(() => modelWrite({ ...base, scenarios: ['image_generation'] }, base, false)).toThrow(
      '图片生成',
    );
  });
  it('只发送被改动的服务计费项，阻止丢失版本与静默删价', () => {
    expect(
      modelWrite(
        { ...base, serviceRates: [{ unit: 'sample', amount: 3 }, base.serviceRates[1]] },
        base,
        false,
      ).serviceRates,
    ).toEqual([{ unit: 'sample', amount: 3 }]);
    expect(() => modelWrite(base, {}, false)).toThrow();
    expect(() => modelWrite(base, { ...base, expectedRevision: null }, false)).toThrow(/目录版本/);
    expect(() => modelWrite({ ...base, serviceRates: [] }, base, false)).toThrow(/计价单位/);
    expect(() => modelWrite({ ...base, modelKey: 'B' }, base, false)).toThrow(/模型键/);
    expect(modelWrite(base, {}, true).expectedRevision).toBeNull();
  });
  it('线路冲突不可提交，按优先级选取主线路', () => {
    const route = { upstreamId: 'up1', upstreamModelId: 'first', priority: 2, weight: 1 };
    const primary = { upstreamId: 'up2', upstreamModelId: 'second', priority: 1, weight: 1 };
    const input = { ...base, routes: [route, primary] };
    expect(modelWrite(input, input, false)).toMatchObject({
      upstreamId: 'up2',
      upstreamModelId: 'second',
    });
    expect(() => modelWrite({ ...input, routes: [route, route] }, input, false)).toThrow(
      /同一个上游账号/,
    );
    expect(() => modelWrite({ ...input, routes: [] }, input, false)).toThrow(/保留/);
  });
  it('导入使用明确报价，参考价不能覆盖已有成本，默认不启用', () => {
    const offer = parseOffers(
      JSON.stringify({
        models: [
          {
            model: 'New',
            vendor: 'EXAMPLE',
            retail_prices_cny_per_mtok: { input: 10, output: 20, cache: 2 },
            supplier_lowest_prices_cny_per_mtok: { input: 4, output: 10 },
          },
        ],
      }),
    )[0]!;
    quoteImport(offer, {
      providerName: 'EXAMPLE',
      modelId: 'test',
      priceCny: { input: 5, cacheRead: 0.5, cacheWrite: 2 },
    });
    expect(offer.retail.cache).toBe(2);
    expect(offer.cost?.cache).toBe(0.4);
    expect(importData(offer, 'up1')).toMatchObject({
      enabled: false,
      upstreamId: 'up1',
      expectedRevision: null,
    });
    expect(() => parseOffers('{"models":[{}]}')).toThrow();
    if (offer.cost) offer.cost.cacheWrite5m = 12;
    discardSuggestion(offer);
    expect(offer.cost?.cacheWrite5m).toBe(12);
    expect(offer.cost?.cache).toBeNull();
    expect(offer.retail.cache).toBe(2);
    expect(offer.retail.cacheWrite5m).toBeNull();
    expect(offer.match).toBeNull();
  });
  it('替换厂商时撤回参考值，保留手工修改与原本的未设置状态', () => {
    const history = quoteHistory();
    const draft = { rates: { input: 1, output: 2 }, costRates: null };
    history.apply(draft, 'rates', { input: 6, output: 7, cache: 2 });
    history.apply(draft, 'costRates', { input: 2, output: 3 });
    draft.rates.output = 8;
    history.clear(draft);
    expect(draft).toEqual({ rates: { input: 1, output: 8 }, costRates: null });
  });
  it('列出新价目表中缺失的在用模型，区分零成本与未填写', () => {
    const rows: Row[] = [
      { enabled: true, modelKey: 'a' },
      { enabled: false, modelKey: 'b' },
      { enabled: true, modelKey: 'c', displayName: 'C' },
      { enabled: true, modelKey: 'd', deletedAt: 'now' },
    ];
    expect(noPrice(rows, [{ modelKey: 'a' }])).toEqual(['C']);
    expect(margin(20, 0).ratio).toBe('零成本');
    expect(margin(20, null).difference).toBe('未填写');
    expect(margin(10, 20).tone).toBe('bad');
  });
});
it('按北京时间跨日，用户在不同时区看到相同的查询区间', () => {
  const t = Date.parse('2026-12-31T16:00:12Z');
  expect(dayInChina(0, t)).toBe('2027-01-01');
  expect(range(7, t)).toEqual({ from: '2026-12-25T16:00:00.000Z', to: '2026-12-31T16:00:12.000Z' });
  expect(localIso(dateField(new Date(t).toISOString(), true))).toBe(new Date(t).toISOString());
});
describe('本机暂存', () => {
  function memory() {
    const entries = new Map<string, string>();
    return {
      entries,
      getItem: (k: string) => entries.get(k) ?? null,
      setItem: (k: string, v: string) => {
        entries.set(k, v);
      },
      removeItem: (k: string) => {
        entries.delete(k);
      },
      get length() {
        return entries.size;
      },
      key: (n: number) => [...entries.keys()][n] ?? null,
    };
  }
  it('不同管理员和记录不能相互恢复草稿，服务端记录变化后只能对照', async () => {
    const store = memory();
    const scope = (a: string, b: string) =>
      draftScope('updateAnnouncement', a, {}, { announcementId: b }, false);
    const d = await localDraft(scope('a', '1'), { title: 'test' }, store);
    const v = d.storeDraft({ title: 'updated' });
    expect((await localDraft(scope('b', '1'), { title: 'test' }, store)).load()).toBeNull();
    expect((await localDraft(scope('a', '2'), { title: 'test' }, store)).load()).toBeNull();
    const current = await localDraft(scope('a', '1'), { title: 'changed' }, store);
    expect(current.sameBase(v)).toBe(false);
    expect(() => current.apply(v, {})).toThrow(/配置已变动/);
    expect(d.apply(v, { title: 'test' })).toEqual({ title: 'updated' });
    d.remove(v.saved);
    expect(d.load()).toBeNull();
  });
  it('本地只存改动，排除密钥、收款码和流水号，过期只清理自己的记录', async () => {
    const store = memory();
    const d = await localDraft('example', { name: 'base', enabled: false }, store);
    d.storeDraft({
      name: 'next',
      enabled: false,
      nested: { apiKey: 'private', password: 'private' },
      wechatQr: 'private',
      idempotencyKey: 'private',
      clientOrderId: 'private',
      extra: 'data:private',
      url: 'https://example.org/?token=private',
    });
    const [key, value] = [...store.entries.entries()][0]!;
    expect(value).not.toContain('private');
    expect(value).not.toContain('enabled');
    store.setItem(key, JSON.stringify({ ...JSON.parse(value), saved: Date.now() - 31 * 86400000 }));
    store.setItem('other', 'opaque');
    clearExpired(store);
    expect(store.getItem(key)).toBeNull();
    expect(store.getItem('other')).toBe('opaque');
    for (const op of [
      'rotateUpstreamKey',
      'deleteUser',
      'resetPassword',
      'saveCollection',
      'matchReceipt',
      'addSticker',
      'pairCode',
    ] as const)
      expect(draftScope(op, 'a', {}, {}, false)).toBe('');
  });
  it('贴纸肖像确认与永久限制都不能预先勾选', () => {
    expect(editSeed('addSticker', {}).confirmNoRealPersonPortrait).toBe(false);
    expect(editSeed('banAuthor', {}).until).toBeUndefined();
    expect(
      validate('banAuthor', {
        params: { userId: '2608ce36-d851-4323-9654-24c81308e42c' },
        body: { until: 'permanent', reason: '隔离示例' },
      }),
    ).toEqual({});
  });
});
it('有最少选项要求的多选框从空列表开始，不生成幽灵项', () => {
  const draft = editSeed('createTemplate', {}, true);
  expect(draft.kinds).toEqual([]);
  const input = {
    ...draft,
    kinds: ['anniversary'],
    name: '示例',
    mediaId: '2608ce36-d851-4323-9654-24c81308e42c',
    portraitFree: true,
    enabled: false,
  };
  expect(validate('createTemplate', { body: input })).toEqual({});
  expect(editSeed('updateFamiliarityStages', {}, true).thresholds as unknown[]).toHaveLength(6);
});
