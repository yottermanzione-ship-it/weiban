import { describe, expect, it, vi } from 'vitest';
import type { GenerateTextInput } from '@weiban/contracts';
import { contextBudget, contextTokens, compactablePrefix } from './context-budget.js';
import { ModelGateway } from '../application/gateway.js';
import type { VerifiedRoute } from '../application/billing-bounds.js';

describe('模型容量与切换保护', () => {
  it('实时电话按实时线路容量和输出预留计算，不能误用同模型的文字额度', async () => {
    const service = Object.create(ModelGateway.prototype) as ModelGateway;
    const entry = {
      modelKey: 'realtime',
      upstreamId: 'account',
      upstreamModelId: 'sku',
      tags: ['pipeline:rt'],
      scenarios: ['voice_call'],
      capabilities: ['voice_input', 'voice_output'],
    };
    Object.assign(service, {
      resolver: { pick: vi.fn(async () => ({ facts: { modelKey: 'realtime', entry } })) },
      scheduler: { plan: vi.fn(async () => [{ upstreamId: 'account', upstreamModelId: 'sku' }]) },
      bounds: {
        get: vi.fn(async () => ({ text: { contextTokens: 128000, maxOutputTokens: 200 } })),
        profiles: vi.fn(async () => [
          {
            text: { contextTokens: 128000, maxOutputTokens: 200 },
            realtime: { contextTokens: 32000, maxResponseOutputTokens: 4000 },
          },
        ]),
      },
    });
    const input = {
      userId: 'user',
      modelRole: 'chat' as const,
      purpose: 'chat_reply' as const,
      scenario: 'voice_call' as const,
      maxOutputTokens: 200,
    };
    expect(await service.getContextBudget(input)).toEqual(
      contextBudget('realtime', [{ contextTokens: 32000, maxOutputTokens: 4000 }]),
    );
    entry.tags = [];
    expect(await service.getContextBudget(input)).toEqual(
      contextBudget('realtime', [{ contextTokens: 128000, maxOutputTokens: 200 }], 200),
    );
  });
  it('普通文字准备历史时只取调度可用线路，暂停的小线路不缩减窗口', async () => {
    const service = Object.create(ModelGateway.prototype) as ModelGateway;
    const profile = { text: { contextTokens: 1000000, maxOutputTokens: 32000 } };
    const entry = { modelKey: 'configured', upstreamId: 'enabled', upstreamModelId: 'sku' };
    const get = vi.fn(async () => profile);
    Object.assign(service, {
      resolver: { pick: async () => ({ facts: { modelKey: entry.modelKey, entry } }) },
      scheduler: { plan: async () => [{ upstreamId: 'enabled', upstreamModelId: 'sku' }] },
      bounds: {
        get,
        profiles: () => {
          throw new Error('must not include inactive routes');
        },
      },
    });
    expect(
      await service.getContextBudget({ userId: 'u', modelRole: 'chat', purpose: 'chat_reply' }),
    ).toEqual(contextBudget('configured', [profile.text]));
    expect(get).toHaveBeenCalledExactlyOnceWith('configured', 'enabled', 'sku');
  });
  it('容量按模型缩放，取线路下界并扣掉输出和安全余量', () => {
    const small = contextBudget('small', [{ contextTokens: 32000, maxOutputTokens: 4000 }])!;
    const large = contextBudget('large', [{ contextTokens: 128000, maxOutputTokens: 4000 }])!;
    expect(small.triggerTokens).toBeLessThan(large.triggerTokens);
    expect(small.inputTokens).toBeLessThan(28000);
    expect(
      contextBudget('routes', [
        { contextTokens: 32000, maxOutputTokens: 4000 },
        { contextTokens: 16000, maxOutputTokens: 4000 },
      ])?.contextTokens,
    ).toBe(16000);
    expect(contextBudget('missing', [])).toBeNull();
    expect(contextBudget('bad', [{ contextTokens: 1000, maxOutputTokens: 1000 }])).toBeNull();
  });
  it('不同容量线路分别扣出自己的保留额度，混合线路不会被虚构为零输入', () => {
    const mixed = contextBudget('mixed', [
      { contextTokens: 32000, maxOutputTokens: 2048 },
      { contextTokens: 1000000, maxOutputTokens: 32000 },
    ]);
    expect(mixed).toMatchObject({
      contextTokens: 32000,
      reservedOutputTokens: 2048,
      inputTokens: 28992,
    });
  });

  it('中文、图片、消息结构都占预算，不把字数当作精确容量', () => {
    expect(contextTokens([{ content: '中'.repeat(100) }])).toBeGreaterThan(100);
    expect(
      contextTokens([{ content: '', images: [{ mediaId: 'image', ownerUserId: 'owner' }] }]),
    ).toBeGreaterThan(8000);
  });
  it('不压系统头、末尾指令或最后用户段，也不悄悄丢掉旧图片', () => {
    const messages: GenerateTextInput['messages'] = [
      { role: 'system', content: '固定人设' },
      { role: 'user', content: '旧用户'.repeat(100) },
      { role: 'assistant', content: '旧回答'.repeat(100) },
      { role: 'user', content: '当前问题' },
      { role: 'system', content: '本轮指令' },
    ];
    expect(compactablePrefix(messages, 30)).toEqual({ start: 1, end: 3 });
    expect(
      compactablePrefix([{ role: 'system', content: '第二项固定信息' }, ...messages], 30),
    ).toEqual({ start: 2, end: 4 });
    messages[1]!.images = [{ mediaId: 'image', ownerUserId: 'owner' }];
    expect(compactablePrefix(messages, 30)).toBeNull();
  });
  it.each(['chat', 'adult'] as const)(
    '缩到目标容量后才返回，%s 压缩始终保持正确范围',
    async (modelRole) => {
      const generate = vi.fn(async () => ({
        ok: true,
        value: { text: '用户与角色约好周六见面。' },
      }));
      const service = Object.create(ModelGateway.prototype) as unknown as {
        generateOnce: typeof generate;
        fitContext(
          input: GenerateTextInput,
          model: string,
          routes: VerifiedRoute[],
        ): Promise<GenerateTextInput | null>;
      };
      service.generateOnce = generate;
      const messages: GenerateTextInput['messages'] = [{ role: 'system', content: '固定人设不改' }];
      for (let i = 0; i < 6; i++)
        messages.push(
          { role: 'user', content: '用户旧话'.repeat(750) },
          { role: 'assistant', content: '角色旧话'.repeat(750) },
        );
      messages.push(
        { role: 'user', content: '最后这个问题必须保留' },
        { role: 'system', content: '尾部指令不改' },
      );
      const input = {
        userId: 'owner',
        characterId: 'character',
        conversationId: 'conversation',
        purpose: 'chat_reply',
        billingOwner: 'user',
        modelRole,
        maxOutputTokens: 4000,
        idempotencyKey: 'same-logical-request',
        messages,
        meta: { scenarioMode: modelRole === 'adult' ? 'adult' : 'normal' },
      } satisfies GenerateTextInput;
      const routes = [
        { billingBounds: { text: { contextTokens: 32000, maxOutputTokens: 4000 } } },
      ] as unknown as VerifiedRoute[];
      const mixed = await service.fitContext(
        { ...input, freeHistory: true, meta: { ...input.meta, stablePrefixChars: 5000 } },
        'target',
        routes,
      );
      expect(mixed?.messages[0]).toEqual(messages[0]);
      expect(mixed?.meta?.stablePrefixChars).toBe(messages[0]!.content.length);
      expect(mixed?.messages.slice(-2)).toEqual(messages.slice(-2));
      expect(mixed!.messages.length).toBeLessThan(messages.length);
      expect(generate).not.toHaveBeenCalled();
      const fitted = await service.fitContext(input, 'target', routes);
      expect(fitted).not.toBeNull();
      expect(contextTokens(fitted!.messages)).toBeLessThanOrEqual(
        contextBudget('target', [{ contextTokens: 32000, maxOutputTokens: 4000 }], 4000)!
          .inputTokens,
      );
      expect(fitted!.messages[0]).toEqual(messages[0]);
      expect(fitted!.messages.at(-1)).toEqual(messages.at(-1));
      expect(JSON.stringify(fitted!.messages)).toContain('最后这个问题必须保留');
      expect(generate).toHaveBeenCalled();
      for (const [request, internal] of generate.mock.calls as unknown as [
        GenerateTextInput,
        unknown,
      ][]) {
        expect(request.purpose).toBe('memory');
        expect(request.modelRole).toBe(modelRole === 'adult' ? 'adult' : 'background');
        if (modelRole === 'adult') expect(internal).toBeUndefined();
      }
    },
  );
  it('不满足输入容量时不宣称成功，压缩失败不转用别的摘要模型', async () => {
    const generate = vi.fn(async () => ({ ok: false, error: 'provider_unavailable' }));
    const service = Object.create(ModelGateway.prototype) as unknown as {
      generateOnce: typeof generate;
      fitContext(
        input: GenerateTextInput,
        model: string,
        routes: VerifiedRoute[],
      ): Promise<GenerateTextInput | null>;
    };
    service.generateOnce = generate;
    const input = {
      userId: 'u',
      purpose: 'chat_reply',
      billingOwner: 'user',
      modelRole: 'adult',
      idempotencyKey: 'failed',
      maxOutputTokens: 4000,
      messages: [
        { role: 'system', content: '固定设定'.repeat(30000) },
        { role: 'user', content: '只有当前问题' },
      ],
    } satisfies GenerateTextInput;
    expect(
      await service.fitContext(input, 'target', [
        { billingBounds: { text: { contextTokens: 32000, maxOutputTokens: 4000 } } },
      ] as unknown as VerifiedRoute[]),
    ).toBeNull();
    expect(generate).not.toHaveBeenCalled();
  });
});
