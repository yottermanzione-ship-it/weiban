/**
 * 年度来信 AI 写作器测试（AnnualLetterAiService）：
 * - prepareInvitation 零模型调用、透传删除屏障 barrierSeq、明示年度来信费用由平台承担（0 积分）；
 * - writeAnnualLetter 经可信平台通道（billingOwner: 'platform', purpose: 'annual_letter'）单次调用，
 *   绝不扣用户积分、绝不暗中二次调用放大成本；
 * - 证据严格隔离：拒绝跨年旧记忆、拒绝引用已拦截/已撤回/不可见消息的记忆、拒绝缺失 withCharacterIds 或空来源的归档经历；
 * - 查询异常保守阻断：model_blocked_messages 查询失败时直接失败且零上游模型调用；
 * - 确定性事实依据核验：仅咖啡证据下拒绝编造南极破冰船等未发生过的同行回忆；
 * - verifyEvidence 实时核验：消息撤回/隐藏/屏蔽、记忆删除、共同经历删除、epoch 变化返回 revoked，查询异常返回 error。
 */
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import type {
  CharacterNameReadPort,
  CharacterReadPort,
  ChatAnnualLetterEvidence,
  ChatAnnualLetterEvidenceInput,
  ChatAnnualLetterVerifyInput,
  ChatRecapReadPort,
  ContactsReadPort,
  GenerateTextInput,
  IdentityReadPort,
  ModelGatewayPlatformPort,
  ModelGatewayPort,
  PolicyPort,
} from '@weiban/contracts';
import { AnnualLetterAiService, refineAnnualLetterPromptMessages } from './annual-letter-ai.js';

const USER = '11111111-1111-4111-8111-111111111111';
const CHAR = '22222222-2222-4222-8222-222222222222';
const OTHER_CHAR = '33333333-3333-4333-8333-333333333333';
const CONV = '44444444-4444-4444-8444-444444444444';
const EPOCH = '55555555-5555-4555-8555-555555555555';
const USAGE = '66666666-6666-4666-8666-666666666666';
const MSG_1 = '77777777-7777-4777-8777-777777777771';
const MSG_2 = '77777777-7777-4777-8777-777777777772';
const MSG_3 = '77777777-7777-4777-8777-777777777773';
const MSG_4 = '77777777-7777-4777-8777-777777777774';

function createAiHarness(options?: {
  platformReady?: boolean;
  barrierSeq?: number;
  blockedSeqs?: number[];
  responses?: string[];
  evidence?: Partial<ChatAnnualLetterEvidence>;
  recalledMessageIds?: Set<string>;
}) {
  const gatewayCalls: GenerateTextInput[] = [];
  const userGatewayCalls: GenerateTextInput[] = [];
  const evidenceInputs: ChatAnnualLetterEvidenceInput[] = [];
  const replies = [...(options?.responses ?? [])];
  const recalled = options?.recalledMessageIds ?? new Set<string>();

  const defaultFragments = [
    {
      messageId: MSG_1,
      seq: 11,
      senderKind: 'user' as const,
      localDate: '2026-02-14',
      localMonth: '2026-02',
      text: '二月开始学做手冲咖啡，每次水流都控制不好。',
    },
    {
      messageId: MSG_2,
      seq: 12,
      senderKind: 'user' as const,
      localDate: '2026-06-10',
      localMonth: '2026-06',
      text: '这段话被上游拦过，不应该出现',
    },
    {
      messageId: MSG_3,
      seq: 13,
      senderKind: 'user' as const,
      localDate: '2026-07-02',
      localMonth: '2026-07',
      text: '最近网贷逾期还款心里很乱，别再提这件事了。',
    },
    {
      messageId: MSG_4,
      seq: 20,
      senderKind: 'user' as const,
      localDate: '2026-12-20',
      localMonth: '2026-12',
      text: '今天终于冲出一杯甜感很干净的耶加雪菲！',
    },
  ];

  const db = {
    db: {
      select: () => ({
        from: () => ({
          where: () => {
            const chain = Object.assign(Promise.resolve([] as unknown[]), {
              orderBy: () => ({ limit: async () => [] }),
              limit: async () =>
                options?.barrierSeq !== undefined ? [{ barrierSeq: options.barrierSeq }] : [],
            });
            return chain;
          },
        }),
      }),
    },
    query: async (sql: string) => {
      if (sql.includes('model_blocked_messages')) {
        return {
          rows: (options?.blockedSeqs ?? []).map((seq) => ({ seq, message_id: null })),
          rowCount: options?.blockedSeqs?.length ?? 0,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const chatRecap: ChatRecapReadPort = {
    recapCandidates: async () => ({ userIds: [] }),
    recapAggregates: async () => {
      throw new Error('unused');
    },
    annualLetterEvidence: async (_userId, _characterId, input) => {
      evidenceInputs.push(input);
      const frags = (options?.evidence?.fragments ?? defaultFragments).filter(
        (f) => !recalled.has(f.messageId) && f.seq > (input.minSeqExclusive ?? 0),
      );
      return {
        conversationId: CONV,
        totalMessages: 42,
        userMessages: 22,
        activeDays: 28,
        firstDate: '2026-02-14',
        lastDate: '2026-12-26',
        activeMonths: ['2026-02', '2026-06', '2026-10', '2026-12'],
        ...options?.evidence,
        fragments: input.summaryOnly ? [] : frags,
      };
    },
    verifyAnnualLetterMessages: async (
      _userId,
      _characterId,
      input: ChatAnnualLetterVerifyInput,
    ) => {
      const frags = options?.evidence?.fragments ?? defaultFragments;
      const visible = frags
        .filter(
          (f) =>
            input.messageIds.includes(f.messageId) &&
            !recalled.has(f.messageId) &&
            f.seq > (input.minSeqExclusive ?? 0),
        )
        .map((f) => ({ messageId: f.messageId, seq: f.seq }));
      return { conversationId: input.conversationId, visible };
    },
  };

  const defaultReply = JSON.stringify({
    usedEvidenceIds: ['E1', 'E2'],
    body: '阿澈：\n\n从二月里你对着手冲壶琢磨水流，到十二月终于冲出那杯甜感干净的耶加雪菲，我记得你每次遇到卡点时的认真。你并不是急着要一个结果，而是很享受把一件事一点点摸清楚的过程。新的一年，祝你继续保有这份不紧不慢的兴致，也别对自己太苛刻。\n\n——林知远',
  });

  const gateway: ModelGatewayPort = {
    generateText: async (input) => {
      userGatewayCalls.push(input);
      gatewayCalls.push(input);
      return {
        ok: true,
        value: {
          text: replies.shift() ?? defaultReply,
          modelKey: 'demo/chat',
          usage: { inputTokens: 1200, cachedInputTokens: 0, outputTokens: 260, estimated: false },
          chargedMicros: 14_500,
          latencyMs: 320,
          usageRecordId: USAGE,
        },
      };
    },
    getSelectedModelKey: async () => 'demo/chat',
    getModelStatus: async () => ({ available: true, reason: null }),
  };

  const platformGateway: ModelGatewayPlatformPort = {
    canWriteAnnualLetter: async () => options?.platformReady ?? true,
    generatePlatformText: async (input) => {
      gatewayCalls.push({ ...input, billingOwner: 'platform', safetyPriority: false });
      return {
        ok: true,
        value: {
          text: replies.shift() ?? defaultReply,
          modelKey: 'platform/content',
          usage: { inputTokens: 1200, cachedInputTokens: 0, outputTokens: 260, estimated: false },
          chargedMicros: 0,
          latencyMs: 280,
          usageRecordId: USAGE,
        },
      };
    },
  };

  const contacts = {
    getActiveContact: async () => ({
      characterId: CHAR,
      status: 'active',
      conversationId: CONV,
      remark: null,
      addressAs: '阿澈',
    }),
    getActiveContactEpoch: async () => ({
      version: EPOCH,
      acceptAfter: '2026-01-01T00:00:00.000Z',
    }),
    listActiveContacts: async () => [
      { characterId: CHAR, status: 'active', conversationId: CONV, remark: null },
      { characterId: OTHER_CHAR, status: 'active', conversationId: null, remark: '陆沉舟' },
    ],
  } as unknown as ContactsReadPort;

  const identity = {
    getProfile: async () => ({ userId: USER, nickname: '阿澈', timeZone: 'Asia/Shanghai' }),
  } as unknown as IdentityReadPort;

  const characters = {
    getForRuntime: async () => ({
      characterId: CHAR,
      personaVersion: 3,
      profile: { name: '林知远', kind: 'preset' },
      card: {
        cardSchemaVersion: 1,
        data: {
          persona: { summary: '沉稳温和的独立书店老板', personaTags: ['温柔', '安静'] },
          speech: { tone: '温和克制', languageNotes: '句子偏舒缓' },
          examples: [],
          knowledge: { entries: [] },
          social: { moments: { tone: '自然' }, talkativeness: 50 },
          simulation: { hobbies: ['咖啡', '摄影'] },
          safetyStyle: {},
          modes: { adminAllowlist: [] },
          profileExtra: {},
        },
      },
      legacyCard: null,
      userSupplement: null,
    }),
  } as unknown as CharacterReadPort;

  const policy = {
    getCharacterPolicy: async () => ({
      isMinor: false,
      isRealPerson: false,
      romanceAllowed: false,
      adultModeEligible: false,
      portraitPolicy: 'allowed',
      publicStatementGuard: false,
    }),
  } as unknown as PolicyPort;

  const settings = { get: async () => ({ scenarioMode: 'daily' }) };
  const tiers = { resolve: async () => ({ limits: { libraryLimit: 50 } }) };
  const names: CharacterNameReadPort = {
    getDisplayName: async (_u, cid) => (cid === OTHER_CHAR ? '陆沉舟' : '林知远'),
  };

  const service = new AnnualLetterAiService(
    db as never,
    { open: async () => Buffer.from('{}') } as never,
    gateway,
    chatRecap,
    contacts,
    identity,
    characters,
    policy,
    settings as never,
    tiers as never,
    undefined,
    undefined,
    undefined,
    names,
    platformGateway,
  );

  return {
    service,
    gatewayCalls,
    userGatewayCalls,
    evidenceInputs,
    recalled,
    db,
    platformGateway,
    defaultReply,
  };
}

const BASE_WRITE_INPUT = {
  userId: USER,
  characterId: CHAR,
  year: 2026,
  timeZone: 'Asia/Shanghai',
  windowStartIso: '2025-12-31T16:00:00.000Z',
  windowEndIso: '2026-12-27T02:00:00.000Z',
  contactEpoch: EPOCH,
  idempotencyKey: 'annual-letter:u:c:2026:v1',
  cutoffNote: '记忆范围：2026-01-01 00:00 至 2026-12-27 10:00（Asia/Shanghai）。',
};

describe('年度来信 AI 写作器（AnnualLetterAiService）', () => {
  it('只注入网关但未配平台写作线路时不宣称可写、不调用模型', async () => {
    const h = createAiHarness({ platformReady: false });
    const prepared = await h.service.prepareInvitation(BASE_WRITE_INPUT);
    expect(prepared?.modelConfigured).toBe(false);
    expect(h.gatewayCalls).toHaveLength(0);
    expect(h.userGatewayCalls).toHaveLength(0);
  });

  it('prepareInvitation 绝不调模型，透传删除屏障 barrierSeq 并如实明示平台承担（0 积分）', async () => {
    const h = createAiHarness({ barrierSeq: 9 });
    const prepared = await h.service.prepareInvitation({
      userId: USER,
      characterId: CHAR,
      year: 2026,
      timeZone: 'Asia/Shanghai',
      windowStartIso: '2025-12-31T16:00:00.000Z',
      windowEndIso: '2026-12-27T02:00:00.000Z',
    });
    expect(h.gatewayCalls).toHaveLength(0);
    expect(h.evidenceInputs[0]?.summaryOnly).toBe(true);
    expect(h.evidenceInputs[0]?.minSeqExclusive).toBe(9);
    expect(prepared?.hasGroundedHistory).toBe(true);
    expect(prepared?.cost.estimatedPoints).toBe(0);
    expect(prepared?.cost.disclosure).toContain('注册超过一个月');
    expect(prepared?.cost.disclosure).toContain('平台承担');
    expect(prepared?.cost.disclosure).not.toContain('PRO+');
    expect(prepared?.cost.billedOnlyAfterConfirm).toBe(true);
    expect(prepared?.invitation?.dismissLabel).toBe('不收 2026 年来信');
    expect(prepared?.invitation?.greeting).not.toMatch(/年度总结|记忆库|提示词/u);
  });

  it('writeAnnualLetter 经平台通道单次调用、绝不触碰用户计费网关/BYOK、剔除拦截/敏感片段且用户实扣 0', async () => {
    const h = createAiHarness({ barrierSeq: 5, blockedSeqs: [12] });
    const res = await h.service.writeAnnualLetter(BASE_WRITE_INPUT);
    expect(res.ok).toBe(true);
    expect(h.userGatewayCalls).toHaveLength(0);
    expect(h.gatewayCalls).toHaveLength(1);
    const call = h.gatewayCalls[0]!;
    expect(call.purpose).toBe('annual_letter');
    expect(call.billingOwner).toBe('platform');
    expect(call.countAsBackground).toBe(false);
    expect(call.idempotencyKey).toBe('annual-letter:u:c:2026:v1');

    const systemPrompt = call.messages[0]?.content ?? '';
    expect(systemPrompt).toContain('阿澈：');
    expect(systemPrompt).toContain('——林知远');
    expect(systemPrompt).toContain('不要写成聊天记录摘录或按月流水账');
    expect(systemPrompt).toContain('[E1]..[En]');

    const userPrompt = call.messages[1]?.content ?? '';
    expect(userPrompt).toContain('[E1]');
    expect(userPrompt).toContain('手冲咖啡');
    expect(userPrompt).toContain('耶加雪菲');
    expect(userPrompt).not.toContain('被上游拦过');
    expect(userPrompt).not.toContain('网贷逾期');

    if (res.ok) {
      expect(res.value.chargedMicros).toBe(0);
      expect(res.value.evidenceProvenance.conversationId).toBe(CONV);
      expect(res.value.evidenceProvenance.messageIds).toEqual(
        expect.arrayContaining([MSG_1, MSG_4]),
      );
      expect(res.value.evidenceProvenance.messageIds).not.toContain(MSG_2);
      expect(res.value.evidenceProvenance.messageIds).not.toContain(MSG_3);
    }
  });

  it('护栏拒绝时单次点击绝不暗中二次调用模型，且不产生用户扣费', async () => {
    const h = createAiHarness({ responses: ['短', '短'] });
    const res = await h.service.writeAnnualLetter(BASE_WRITE_INPUT);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe('output_guard_rejected');
    expect(h.gatewayCalls).toHaveLength(1);
    expect(h.gatewayCalls[0]?.billingOwner).toBe('platform');
  });

  it('P0 证据隔离：跨年旧记忆（2023）或指向拦截/不可见消息的记忆绝不进入提示词', async () => {
    const h = createAiHarness({ barrierSeq: 8, blockedSeqs: [12] });
    const target = h.service as unknown as {
      db: { db: { select: unknown } };
      crypto: { open: (userId: string, aad: string) => Promise<Buffer> };
    };
    const MEM_OLD = '88888888-8888-4888-8888-888888888801';
    const MEM_BLOCKED_2026 = '88888888-8888-4888-8888-888888888802';
    const MEM_VALID_2026 = '88888888-8888-4888-8888-888888888803';
    target.db.db.select = () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: async () => [
              {
                id: MEM_OLD,
                createdAt: new Date('2023-01-01T00:00:00Z'),
                ciphertext: Buffer.from('1'),
              },
              {
                id: MEM_BLOCKED_2026,
                createdAt: new Date('2026-06-11T00:00:00Z'),
                ciphertext: Buffer.from('2'),
              },
              {
                id: MEM_VALID_2026,
                createdAt: new Date('2026-02-15T00:00:00Z'),
                ciphertext: Buffer.from('3'),
              },
            ],
          }),
          limit: async () => [{ barrierSeq: 8 }],
        }),
      }),
    });
    const payloadByAad: Record<string, unknown> = {
      [`ai:memory:${MEM_OLD}`]: {
        category: 'preference',
        content: 'OLD_CANARY',
        status: 'current',
        importance: 4,
        dueAt: null,
        visibility: 'default',
        sharingClass: 'never',
        sourceMessageIds: [MSG_2],
        createdBy: 'extracted',
      },
      [`ai:memory:${MEM_BLOCKED_2026}`]: {
        category: 'preference',
        content: 'BLOCKED_2026_CANARY',
        status: 'current',
        importance: 4,
        dueAt: null,
        visibility: 'default',
        sharingClass: 'never',
        sourceMessageIds: [MSG_2],
        createdBy: 'extracted',
      },
      [`ai:memory:${MEM_VALID_2026}`]: {
        category: 'preference',
        content: '喜欢练习手冲咖啡控水',
        status: 'current',
        importance: 4,
        dueAt: null,
        visibility: 'default',
        sharingClass: 'never',
        sourceMessageIds: [MSG_1],
        createdBy: 'extracted',
      },
    };
    target.crypto.open = async (_userId, aad) =>
      Buffer.from(JSON.stringify(payloadByAad[aad] ?? {}));

    const res = await h.service.writeAnnualLetter(BASE_WRITE_INPUT);
    expect(res.ok).toBe(true);
    const promptText = JSON.stringify(h.gatewayCalls[0]?.messages ?? []);
    expect(promptText).not.toContain('OLD_CANARY');
    expect(promptText).not.toContain('BLOCKED_2026_CANARY');
    expect(promptText).toContain('喜欢练习手冲咖啡控水');
  });

  it('全年三段分层抽样：超过 24 条有效记忆时同时保留早、中、晚三个阶段代表而非仅取末尾', async () => {
    const h = createAiHarness({ barrierSeq: 5 });
    const target = h.service as unknown as {
      db: { db: { select: unknown } };
      crypto: { open: (userId: string, aad: string) => Promise<Buffer> };
    };
    const rows: Array<{ id: string; createdAt: Date; ciphertext: Buffer }> = [];
    const payloadByAad: Record<string, unknown> = {};
    // 构造 36 条覆盖 1 月（早）、6 月（中）、12 月（晚）的有效记忆
    for (let i = 0; i < 36; i += 1) {
      const id = `88888888-8888-4888-8888-${String(i + 1).padStart(12, '0')}`;
      const month = i < 12 ? '02' : i < 24 ? '07' : '12';
      const day = String((i % 12) + 1).padStart(2, '0');
      const tag = i < 12 ? `EARLY_MEM_${i}` : i < 24 ? `MID_MEM_${i}` : `LATE_MEM_${i}`;
      rows.push({
        id,
        createdAt: new Date(`2026-${month}-${day}T08:00:00.000Z`),
        ciphertext: Buffer.from(String(i)),
      });
      payloadByAad[`ai:memory:${id}`] = {
        category: 'preference',
        content: `关于手冲咖啡的记录 ${tag}`,
        status: 'current',
        importance: 4,
        dueAt: null,
        visibility: 'default',
        sharingClass: 'never',
        sourceMessageIds: [MSG_1],
        createdBy: 'extracted',
      };
    }
    target.db.db.select = () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({ limit: async () => rows }),
          limit: async () => [{ barrierSeq: 5 }],
        }),
      }),
    });
    target.crypto.open = async (_userId, aad) =>
      Buffer.from(JSON.stringify(payloadByAad[aad] ?? {}));

    const res = await h.service.writeAnnualLetter(BASE_WRITE_INPUT);
    expect(res.ok).toBe(true);
    const userPrompt = h.gatewayCalls[0]?.messages[1]?.content ?? '';
    expect(userPrompt).toContain('EARLY_MEM_');
    expect(userPrompt).toContain('MID_MEM_');
    expect(userPrompt).toContain('LATE_MEM_');
  });

  it('P0 查询失败保守阻断：model_blocked_messages 查询异常时直接失败且零上游调用', async () => {
    const h = createAiHarness();
    const target = h.service as unknown as {
      db: { query: (sql: string) => Promise<{ rows: unknown[] }> };
    };
    target.db.query = async (sql: string) => {
      if (sql.includes('model_blocked_messages')) throw new Error('mock fail');
      return { rows: [] };
    };

    const res = await h.service.writeAnnualLetter(BASE_WRITE_INPUT);
    expect(res.ok).toBe(false);
    expect(h.gatewayCalls).toHaveLength(0);
  });

  it('P0 归档共同经历隔离：缺 withCharacterIds 或空来源或涉他角的归档一律拒收，有明确单角色与可见来源才放行', async () => {
    const h = createAiHarness();
    const target = h.service as unknown as {
      db: { query: (sql: string) => Promise<{ rows: unknown[] }> };
      crypto: { open: () => Promise<Buffer> };
    };
    target.db.query = async (sql: string) => ({
      rows: sql.includes('shared_episode_months')
        ? [{ id: USAGE, ciphertext: Buffer.from('mock') }]
        : [],
    });
    target.crypto.open = async () =>
      Buffer.from(
        JSON.stringify([
          {
            id: '99999999-9999-4999-8999-999999999901',
            at: '2026-02-11T03:00:00Z',
            text: 'ARCHIVE_CANARY_NO_FIELD',
            sourceIds: [],
          },
          {
            id: '99999999-9999-4999-8999-999999999902',
            at: '2026-02-12T03:00:00Z',
            text: 'ARCHIVE_CANARY_MULTI_CHAR',
            withCharacterIds: [OTHER_CHAR],
            sourceIds: [MSG_1],
          },
          {
            id: '99999999-9999-4999-8999-999999999903',
            at: '2026-02-15T03:00:00Z',
            text: '一起讨论了手冲咖啡的水温控制',
            withCharacterIds: [],
            sourceIds: [MSG_1],
          },
        ]),
      );

    const res = await h.service.writeAnnualLetter(BASE_WRITE_INPUT);
    expect(res.ok).toBe(true);
    const promptText = JSON.stringify(h.gatewayCalls[0]?.messages ?? []);
    expect(promptText).not.toContain('ARCHIVE_CANARY_NO_FIELD');
    expect(promptText).not.toContain('ARCHIVE_CANARY_MULTI_CHAR');
    expect(promptText).toContain('一起讨论了手冲咖啡的水温控制');
  });

  it('P1 真实性：仅有咖啡证据时，模型返回未发生过的南极破冰船旅行回忆必须被守卫拒收', async () => {
    const h = createAiHarness({
      responses: [
        '我还记得你带我去南极坐破冰船看企鹅的那个下午。你买了红色围巾，把它系在相机带上，我们一起在甲板上等第一只企鹅露面。你说去南极是从小的愿望，终于在这一年实现。那天回来，你还教我把相机放进防水袋子，告诉我下一次要带上画笔，把海面上漂浮的冰山画下来。我想看你画的那片海。',
      ],
    });
    const answer = await h.service.writeAnnualLetter(BASE_WRITE_INPUT);
    expect(answer.ok).toBe(false);
    if (!answer.ok) expect(answer.error).toBe('output_guard_rejected');
    expect(h.gatewayCalls).toHaveLength(1);
  });

  it('P0 verifyEvidence：消息撤回、进入拦截表或查询异常均保守阻断', async () => {
    const h = createAiHarness({ barrierSeq: 5 });
    const baseCheck = {
      userId: USER,
      characterId: CHAR,
      contactEpoch: EPOCH,
      conversationId: CONV,
      windowStartIso: BASE_WRITE_INPUT.windowStartIso,
      windowEndIso: BASE_WRITE_INPUT.windowEndIso,
      messageIds: [MSG_1, MSG_4],
      memoryIds: [],
      episodeIds: [],
    };
    expect(await h.service.verifyEvidence(baseCheck)).toEqual({ status: 'valid' });

    // 撤回 MSG_1 -> revoked
    h.recalled.add(MSG_1);
    const afterRecall = await h.service.verifyEvidence(baseCheck);
    expect(afterRecall.status).toBe('revoked');

    // 恢复 MSG_1，但查询拦截表报错 -> error（保守阻断）
    h.recalled.delete(MSG_1);
    h.db.query = async (sql: string) => {
      if (sql.includes('model_blocked_messages')) throw new Error('db down');
      return { rows: [], rowCount: 0 };
    };
    const onError = await h.service.verifyEvidence(baseCheck);
    expect(onError.status).toBe('error');
  });

  it('refineAnnualLetterPromptMessages 强化纸信称呼落款与克制笔法，且短关系保持诚实边界', () => {
    const base = [
      { role: 'system' as const, content: '基础系统约束 [E1]..[En]' },
      { role: 'user' as const, content: '[E1] 昨晚烤了肉桂卷' },
    ];
    const shortMsgs = refineAnnualLetterPromptMessages(base, {
      address: '阿澈',
      characterName: '苏小满',
      relationshipSpan: 'short',
      year: 2026,
    });
    expect(shortMsgs).toHaveLength(2);
    expect(shortMsgs[0]?.content).toContain('基础系统约束 [E1]..[En]');
    expect(shortMsgs[0]?.content).toContain('相识不久');
    expect(shortMsgs[0]?.content).toContain('阿澈：');
    expect(shortMsgs[0]?.content).toContain('——苏小满');
    expect(shortMsgs[0]?.content).toContain('绝不补写证据外的时间、地点、物件、天气或线下同行');
    expect(shortMsgs[1]).toEqual(base[1]);
  });
});

describe('年度来信平台免费优先与平台补写', () => {
  it('免费直达时不调用 DeepSeek，不设置额外输出限制', async () => {
    const h = createAiHarness();
    let calls = 0;
    h.platformGateway.tryFreeAnnualLetter = async (input) => {
      calls++;
      expect(input.maxOutputTokens).toBeUndefined();
      expect(input.purpose).toBe('annual_letter');
      return {
        ok: true,
        value: {
          modelKey: 'weiban/v1-free',
          text: h.defaultReply,
          usage: { inputTokens: 127, cachedInputTokens: 0, outputTokens: 219, estimated: false },
          chargedMicros: 0,
          latencyMs: 300,
          usageRecordId: USAGE,
        },
      };
    };
    expect(await h.service.writeAnnualLetter(BASE_WRITE_INPUT)).toMatchObject({
      ok: true,
      value: { modelKey: 'weiban/v1-free', chargedMicros: 0 },
    });
    expect(calls).toBe(1);
    expect(h.gatewayCalls).toHaveLength(0);
    expect(h.userGatewayCalls).toHaveLength(0);
  });
  it('免费技术故障后重新取材补写，不把半成品交给后备线路', async () => {
    const h = createAiHarness();
    let calls = 0;
    h.platformGateway.tryFreeAnnualLetter = async () => {
      calls++;
      return { ok: false, error: 'provider_unavailable', message: '故障中的半截信' };
    };
    expect(await h.service.writeAnnualLetter(BASE_WRITE_INPUT)).toMatchObject({
      ok: true,
      value: { chargedMicros: 0 },
    });
    expect(calls).toBe(1);
    expect(h.gatewayCalls).toHaveLength(1);
    expect(h.gatewayCalls[0]?.maxOutputTokens).toBeUndefined();
    expect(h.gatewayCalls[0]?.billingOwner).toBe('platform');
    expect(h.evidenceInputs).toHaveLength(2);
    expect(JSON.stringify(h.gatewayCalls[0]?.messages)).not.toContain('故障中的半截信');
    expect(h.userGatewayCalls).toHaveLength(0);
  });
  it('明确的安全拒绝不得切换供应商重试', async () => {
    const h = createAiHarness();
    h.platformGateway.tryFreeAnnualLetter = async () => ({ ok: false, error: 'content_rejected' });
    expect(await h.service.writeAnnualLetter(BASE_WRITE_INPUT)).toMatchObject({
      ok: false,
      error: 'content_rejected',
    });
    expect(h.gatewayCalls).toHaveLength(0);
    expect(h.userGatewayCalls).toHaveLength(0);
  });
});
