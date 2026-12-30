import { eligibleStickerReader } from '../../../../test/support/sticker-reader.js';
/**
 * T-20261103g：群聊发言复用私聊 #47 的表情包做法。用真实的 MediaAiService（表情规则）+ 桩依赖跑一次群聊发言：
 * - 能配时提示里有群聊说法；模型写的「[表情:…]」在发出前剥掉，表情包跟在文字后面；
 * - 同一轮已有别的角色带过表情：提示里不给，模型照写也只剥不发；
 * - 带表情时文字最多 2 条（群聊一次发言含表情最多 3 条）；照片标记在群里只剥不发。
 */
import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import type { GenerateTextInput, Message, MessageContent } from '@weiban/contracts';
import { contextTokens } from '../../model-access/index.js';
import { GroupChatService } from './group-chat.js';
import { MediaAiService } from './media-ai.js';

const happy = { stickerId: 'happy', mediaId: 'happy-media', description: '开心哈哈大笑' };

let seq = 0;
function msg(sender: 'user' | 'character', content: MessageContent, participant: string): Message {
  seq++;
  return {
    messageId: `m${seq}`,
    conversationId: 'group-1',
    seq,
    senderParticipantId: participant,
    senderKind: sender,
    content,
    status: 'normal',
    scope: 'normal',
    quote: null,
    clientMsgId: null,
    createdAt: new Date(seq * 1000).toISOString(),
    recalledAt: null,
  };
}
const text = (t: string): MessageContent => ({ type: 'text', text: t });
const sticker = (stickerId: string): MessageContent => ({
  type: 'sticker',
  source: 'library',
  stickerId,
  mediaId: `${stickerId}-media`,
  description: null,
});

const speaker = {
  participantId: 'char-a',
  characterId: 'character-a',
  name: '林晚',
  aliases: [],
  talkativeness: 50,
  hobbies: [],
  familiarity: 2,
};
const other = { ...speaker, participantId: 'char-b', characterId: 'character-b', name: '周舟' };

function mediaAi() {
  return new MediaAiService(
    ...([
      eligibleStickerReader,
      {},
      {},
      { listStickersForCharacter: async () => [happy] },
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      { nowMs: () => 1000 },
      {},
      {},
    ] as unknown as ConstructorParameters<typeof MediaAiService>),
  );
}

function harness(history: Message[], reply: string, inputTokens = 100_000) {
  const posted: Array<{ content: MessageContent; idempotencyKey: string }> = [];
  const warn = vi.fn();
  const checkpoint = vi.fn(
    async (row: { retryEpoch: number }, _patch: { result?: unknown }) => row,
  );
  const generate = vi.fn(async (_req: GenerateTextInput) => ({
    ok: true as const,
    value: { text: reply, usageRecordId: 'usage', chargedMicros: 10, modelKey: 'm' },
  }));
  const service = Object.create(GroupChatService.prototype) as GroupChatService;
  Object.assign(service, {
    stillActive: async () => true,
    history: async () => history,
    typingIfPresent: async () => undefined,
    newerUserMessage: async () => false,
    characters: {
      getForRuntime: async () => ({
        profile: { name: '林晚', aliases: [] },
        card: null,
        legacyCard: null,
      }),
    },
    policy: {
      getCharacterPolicy: async () => ({
        isRealPerson: false,
        isMinor: false,
        romanceAllowed: true,
      }),
    },
    identity: { getProfile: async () => ({ nickname: '小明' }) },
    relations: { getRelation: async () => null },
    brain: {
      build: async () => ({
        scope: 'normal',
        prefix: '人设、关系和常驻记忆',
        recall: `【本轮回想】${history.at(-1)?.seq}`,
        daily: `【今日近况】${history.length}`,
      }),
    },
    captions: { forMessages: async () => new Map() },
    gateway: { getContextBudget: async () => ({ inputTokens }) },
    adultBoundary: { generate },
    logger: { warn },
    replies: { open: async () => null, checkpoint },
    writer: {
      postMessage: async (input: { content: MessageContent; idempotencyKey: string }) => {
        posted.push(input);
        return { ok: true, value: { messageId: `posted-${posted.length}` } };
      },
    },
    mediaAi: mediaAi(),
  });
  const speak = (triggerSeq: number, overrides: Record<string, unknown> = {}) =>
    (
      service as unknown as {
        speak(input: Record<string, unknown>): Promise<{ text: string } | 'skipped' | null>;
      }
    ).speak({
      userId: 'user',
      conversation: { conversationId: 'group-1', contentScope: 'normal', participants: [] },
      members: [speaker, other],
      speaker,
      reason: 'picked',
      instant: true,
      scenarioMode: 'daily',
      idempotencyKey: 'group-turn:1:char-a',
      purpose: 'chat_reply',
      topic: null,
      labels: [],
      triggerSeq,
      ...overrides,
    });
  const prompt = () => generate.mock.calls[0]?.[0].messages.at(-1)?.content ?? '';
  const requests = () => generate.mock.calls.map(([request]) => request);
  return { service, speak, posted, prompt, requests, generate, checkpoint, warn };
}

describe('群聊中的公开人设按实际使用的资料校验', () => {
  const refs = { day: '2026-12-30', ids: ['work-1'] };
  it('同一次发言生成中发生撤回，落消息事务中丢弃旧稿', async () => {
    const trigger = msg('user', text('恭喜呀'), 'user-p');
    const h = harness([trigger], '谢谢你！');
    const transaction = { session: 'simulated-write' };
    const current = vi.fn(
      async (_id: string, _sources: typeof refs, tx?: unknown) => tx !== transaction,
    );
    const build = vi.fn(async () => ({
      scope: 'normal',
      prefix: '人设补充·我的作品和近况',
      recall: '',
      activitySources: refs,
    }));
    Object.assign(h.service, {
      brain: { build, activityCurrent: current },
      db: { transaction: async (f: (tx: unknown) => Promise<unknown>) => f(transaction) },
    });
    const answer = await h.speak(trigger.seq, { reason: 'mentioned' });
    expect(build).toHaveBeenCalledWith(
      'user',
      speaker.characterId,
      'normal',
      expect.any(String),
      expect.objectContaining({ publicTopic: '恭喜呀' }),
    );
    expect(h.generate).toHaveBeenCalledOnce();
    expect(current).toHaveBeenCalledWith(speaker.characterId, refs, transaction);
    expect(h.posted).toHaveLength(0);
    expect(answer).toBeNull();
    expect(h.requests()[0]).not.toHaveProperty('activitySources');
  });
  it('重试使用原始事件编号，新版不能为旧内容放行', async () => {
    const h = harness([], '旧版内容');
    const current = vi.fn(async (_id: string, sources: typeof refs) => sources.ids.includes('new'));
    Object.assign(h.service, {
      brain: {
        build: async () => ({
          scope: 'normal',
          prefix: '新版',
          recall: '',
          activitySources: { ...refs, ids: ['new'] },
        }),
        activityCurrent: current,
      },
      replies: {
        checkpoint: h.checkpoint,
        open: async (_row: unknown, part: string) =>
          part === 'input'
            ? {
                modelRole: 'chat',
                idempotencyKey: 'original',
                messages: [{ role: 'system', content: '旧稿' }],
                activitySources: refs,
              }
            : null,
      },
    });
    await h.speak(1, { durable: { retryEpoch: 1 } });
    expect(current).toHaveBeenCalledWith(speaker.characterId, refs);
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.posted).toHaveLength(0);
  });
  it('同一次发言生成中微博被撤回，落消息事务中丢弃旧稿且不把微博来源传给模型网关', async () => {
    const trigger = msg('user', text('你最近微博发了什么'), 'user-p');
    const h = harness([trigger], '我刚发了一条排练日常。');
    const transaction = { session: 'simulated-weibo-write' };
    const weiboCurrent = vi.fn(
      async (_userId: string, _characterId: string, _sources: typeof refs, tx?: unknown) =>
        tx !== transaction,
    );
    const build = vi.fn(async () => ({
      scope: 'normal',
      prefix: '人设补充·我最近同步到朋友圈的微博',
      recall: '',
      weiboSources: refs,
    }));
    Object.assign(h.service, {
      brain: { build, weiboCurrent },
      db: { transaction: async (f: (tx: unknown) => Promise<unknown>) => f(transaction) },
    });
    const answer = await h.speak(trigger.seq, { reason: 'mentioned' });
    expect(h.generate).toHaveBeenCalledOnce();
    expect(weiboCurrent).toHaveBeenCalledWith('user', speaker.characterId, refs, transaction);
    expect(h.posted).toHaveLength(0);
    expect(answer).toBeNull();
    expect(h.requests()[0]).not.toHaveProperty('weiboSources');
  });
  it('群聊重试按冻结的原始微博来源复核，新版微博不能为旧稿放行', async () => {
    const h = harness([], '旧微博内容');
    const weiboCurrent = vi.fn(
      async (_userId: string, _characterId: string, sources: typeof refs) =>
        sources.ids.includes('new-weibo'),
    );
    Object.assign(h.service, {
      brain: {
        build: async () => ({
          scope: 'normal',
          prefix: '新版微博',
          recall: '',
          weiboSources: { ...refs, ids: ['new-weibo'] },
        }),
        weiboCurrent,
      },
      replies: {
        checkpoint: h.checkpoint,
        open: async (_row: unknown, part: string) =>
          part === 'input'
            ? {
                modelRole: 'chat',
                idempotencyKey: 'original-weibo',
                messages: [{ role: 'system', content: '旧微博稿' }],
                weiboSources: refs,
              }
            : null,
      },
    });
    await h.speak(1, { durable: { retryEpoch: 1 } });
    expect(weiboCurrent).toHaveBeenCalledWith('user', speaker.characterId, refs);
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.posted).toHaveLength(0);
  });
});

const META_SAMPLES = [
  '我们需要回答群聊。需要判断角色。没有指定是谁。',
  '用户给我发了今天日常的事实底稿，还有个系统提示要我自己主动发起聊天。',
  'user and assistant chatting in Chinese. Assistant is a persona? Need send...',
];

describe('群聊绑定说话人并拦截思考', () => {
  it.each(META_SAMPLES.map((reply, index) => ({ reply, index: index + 1 })))(
    '合成样例 $index 重试一次仍拦截，没有待发结果或消息',
    async ({ reply }) => {
      const trigger = msg('user', text('@林晚 你来聊聊'), 'user-p');
      const h = harness([trigger], reply);
      expect(await h.speak(trigger.seq, { reason: 'mentioned', durable: { retryEpoch: 0 } })).toBe(
        'skipped',
      );
      expect(h.posted).toEqual([]);
      expect(h.checkpoint.mock.calls.some(([, patch]) => patch.result != null)).toBe(false);
      expect(h.requests()).toHaveLength(2);
      const [first, retry] = h.requests() as [GenerateTextInput, GenerateTextInput];
      expect(retry.messages.slice(0, -1)).toEqual(first.messages);
      expect(retry.messages.at(-1)).toMatchObject({
        role: 'system',
        content: expect.stringContaining('不写分析'),
      });
      expect(retry.idempotencyKey).not.toBe(first.idempotencyKey);
      expect(h.warn.mock.calls).toEqual([
        [
          {
            code: 'ai_meta_reasoning_blocked',
            conversationKind: 'group',
            characterId: 'character-a',
          },
        ],
      ]);
    },
  );

  it('被点名时写明角色身份与任务，普通台词原样发送', async () => {
    const trigger = msg('user', text('@林晚 你来聊聊'), 'user-p');
    const reply = '行，那我先睡了，明天聊。';
    const h = harness([trigger], reply);
    await h.speak(trigger.seq, { reason: 'mentioned' });
    const system = h.requests()[0]!.messages.filter((m) => m.role === 'system');
    expect(system.map((m) => m.content).join('\n')).toContain('你现在是「林晚」');
    expect(system.map((m) => m.content).join('\n')).toContain('不写分析');
    expect(h.prompt()).toContain('有人在群里叫到「林晚」了，用「林晚」的身份直接回一句。');
    expect(h.posted.map((p) => p.content)).toEqual([text(reply)]);
    expect(h.generate).toHaveBeenCalledOnce();
    expect(h.warn).not.toHaveBeenCalled();
  });

  it('补写成功时只发送补写出的台词', async () => {
    const reply = '行，那我先睡了，明天聊。';
    const h = harness([], reply);
    h.generate.mockResolvedValueOnce({
      ok: true,
      value: { text: META_SAMPLES[0]!, usageRecordId: 'first', chargedMicros: 10, modelKey: 'm' },
    });
    await h.speak(0);
    expect(h.generate).toHaveBeenCalledTimes(2);
    expect(h.posted.map((p) => p.content)).toEqual([text(reply)]);
  });
});

describe('群聊发言配表情包', () => {
  it('能配时提示里给群聊说法；标记剥掉，表情包跟在文字后面', async () => {
    const trigger = msg('user', text('今天好开心'), 'user-p');
    const h = harness([msg('character', text('早'), 'char-a'), trigger], '哈哈太好了\n[表情:开心]');
    await h.speak(trigger.seq);
    expect(h.prompt()).toContain('这条群消息可以配一个表情包');
    expect(h.posted.map((p) => p.content)).toEqual([
      text('哈哈太好了'),
      {
        type: 'sticker',
        source: 'library',
        stickerId: 'happy',
        mediaId: 'happy-media',
        description: '开心哈哈大笑',
      },
    ]);
    expect(h.posted[1]!.idempotencyKey).toBe('group-turn:1:char-a:sticker');
    expect(JSON.stringify(h.posted)).not.toContain('[表情');
  }, 10_000);

  it('同一轮别的角色已带过表情：提示里不给，模型照写也只剥不发', async () => {
    const trigger = msg('user', text('今天好开心'), 'user-p');
    const history = [trigger, msg('character', sticker('x'), 'char-b')];
    const h = harness(history, '哈哈太好了\n[表情:开心]');
    await h.speak(trigger.seq);
    expect(h.prompt()).not.toContain('这条群消息可以配一个表情包');
    expect(h.posted.map((p) => p.content)).toEqual([text('哈哈太好了')]);
  }, 10_000);

  it('不连发：这个角色上一条就是表情，这轮不配', async () => {
    const mine = msg('character', sticker('y'), 'char-a');
    const trigger = msg('user', text('今天好开心'), 'user-p');
    const h = harness([mine, trigger], '哈哈太好了\n[表情:开心]');
    await h.speak(trigger.seq);
    expect(h.posted.map((p) => p.content.type)).toEqual(['text']);
  }, 10_000);

  it('带表情时文字最多 2 条（含表情共 3 条）；照片标记在群里只剥不发', async () => {
    const trigger = msg('user', text('今天好开心'), 'user-p');
    const h = harness([trigger], '一\n二\n三\n[照片]\n[表情:开心]');
    await h.speak(trigger.seq);
    expect(h.posted.map((p) => p.content)).toEqual([
      text('一'),
      text('二\n三'),
      expect.objectContaining({ type: 'sticker', stickerId: 'happy' }),
    ]);
    expect(JSON.stringify(h.posted)).not.toContain('[照片]');
  }, 10_000);
});

function groupHistory(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    ...msg('character', text(`虚构群消息第${i + 1}条。`), 'char-b'),
    seq: i + 1,
  }));
}

function groupTranscript(request: GenerateTextInput) {
  return request.messages
    .map(({ content }) => content)
    .join('\n')
    .match(/虚构群消息第\d+条。/g);
}

describe('群聊历史缓存', () => {
  it('同角色连续发言时保留同一段前缀，新的群消息和回想放在后面', async () => {
    const history = groupHistory(34);
    const h = harness(history, '接着聊。');
    await h.speak(34);
    history.push({ ...msg('user', text('虚构群消息第35条。'), 'user-p'), seq: 35 });
    await h.speak(35);

    const [before, after] = h.requests() as [GenerateTextInput, GenerateTextInput];
    const historyIndex = before.messages.findIndex(({ content }) =>
      content.startsWith('群聊记录：'),
    );
    const prefix = before.messages.slice(0, historyIndex + 1);
    expect(prefix.at(-1)?.content).toContain('虚构群消息第32条。');
    expect(after.messages.slice(0, prefix.length)).toEqual(prefix);
    expect(after.meta?.stablePrefixChars).toBe(prefix.reduce((n, m) => n + m.content.length, 0));
    expect(before.messages[prefix.length]?.content).toBe('【本轮回想】34');
    expect(after.messages[prefix.length]?.content).toBe('【本轮回想】35');
    expect(after.messages.at(-1)?.content).toContain('虚构群消息第35条。');
    expect(groupTranscript(after)).toEqual(
      Array.from({ length: 33 }, (_, i) => `虚构群消息第${i + 3}条。`),
    );
  }, 10_000);

  it('容量紧时不多带更早的内容，原来会给模型的30条仍按序保留', async () => {
    const history = groupHistory(35);
    const baseline = harness(history, '接着聊。', 0);
    await baseline.speak(35);
    const h = harness(history, '接着聊。', contextTokens(baseline.requests()[0]!.messages));
    await h.speak(35);

    expect(groupTranscript(h.requests()[0]!)).toEqual(
      Array.from({ length: 30 }, (_, i) => `虚构群消息第${i + 6}条。`),
    );
  }, 10_000);

  it('群聊已撤回和私密范围消息不进入记录，新图留在当轮提示', async () => {
    const history = groupHistory(29);
    history[26] = { ...history[26]!, status: 'recalled' };
    history[27] = { ...history[27]!, scope: 'adult' };
    history.push(
      {
        ...msg(
          'user',
          { type: 'image', mediaId: 'new-image', width: null, height: null },
          'user-p',
        ),
        seq: 30,
      },
      { ...msg('user', text('虚构群消息第31条。'), 'user-p'), seq: 31 },
      { ...msg('user', text('虚构群消息第32条。'), 'user-p'), seq: 32 },
    );
    const h = harness(history, '看到啦。');
    await h.speak(32);

    const [request] = h.requests();
    const stable = request!.messages.find(({ content }) => content.startsWith('群聊记录：'));
    const live = request!.messages.at(-1);
    expect(groupTranscript(request!)).not.toContain('虚构群消息第27条。');
    expect(groupTranscript(request!)).not.toContain('虚构群消息第28条。');
    expect(stable?.content).toContain('虚构群消息第29条。');
    expect(stable?.content).not.toContain('〔图1〕');
    expect(live?.content).toContain('[图片〔图1〕]');
    expect(live?.images).toEqual([{ mediaId: 'new-image', ownerUserId: 'user' }]);
  }, 10_000);
});
