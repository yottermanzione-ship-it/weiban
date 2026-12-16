import { describe, expect, it, vi } from 'vitest';
import { MessageSearchHit, type IdentityReadPort, type MessageContent } from '@weiban/contracts';
import type { Database, DbTx } from '../../../platform/db/database.js';
import { conversations, messages } from '../infra/db/schema.js';
import type { ChatGroupDirectory } from '../tokens.js';
import type { ChatStore, ConversationRow, MessageRow } from './store.js';
import { ChatSearchService } from './search.js';

const USER_ID = '0199f0a0-0000-7000-8000-000000000001';
const CONV_A = '0199f0a0-0000-7000-8000-000000000010';
const CONV_B = '0199f0a0-0000-7000-8000-000000000011';
const GROUP_CONV = '0199f0a0-0000-7000-8000-000000000012';
const CHAR_A = '0199f0a0-0000-7000-8000-000000000020';
const CHAR_B = '0199f0a0-0000-7000-8000-000000000021';
const USER_PID = '0199f0a0-0000-7000-8000-000000000030';
const CHAR_PID = '0199f0a0-0000-7000-8000-000000000031';

function makeConv(overrides: Partial<ConversationRow>): ConversationRow {
  const now = new Date('2026-12-16T08:00:00.000Z');
  return {
    id: CONV_A,
    type: 'direct',
    ownerUserId: USER_ID,
    characterId: CHAR_A,
    systemParticipantId: '0199f0a0-0000-7000-8000-000000000099',
    title: null,
    contentScope: 'normal',
    lastSeq: 500,
    archivedAt: null,
    trialExpiresAt: null,
    officialIdentityKey: null,
    createdByCharacterId: null,
    titleCustomized: false,
    groupAvatarMediaId: null,
    replyBatchKey: null,
    replyQuietUntil: null,
    aiStickerFrequency: null,
    previousAiStickerFrequency: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as unknown as ConversationRow;
}

function makeMessageRow(convId: string, seq: number, senderKind: 'user' | 'character' = 'user') {
  const id = `0199f0a0-0000-7000-8000-${String(seq).padStart(12, '0')}`;
  return {
    id,
    conversationId: convId,
    seq,
    senderParticipantId: senderKind === 'user' ? USER_PID : CHAR_PID,
    senderKind,
    clientMsgId: id,
    contentCiphertext: Buffer.from(`cipher:${seq}`),
    quoteMessageId: null,
    status: 'normal',
    scope: 'normal',
    labels: null,
    contentType: 'text',
    createdAt: new Date(Date.UTC(2026, 11, 16, 0, 0, seq)),
    recalledAt: null,
    actionId: null,
    actionChosenAt: null,
    chargedMicros: null,
    usageRecordId: null,
    replyBatchFirstSeq: null,
  } as unknown as MessageRow;
}

function makeHarness(opts: {
  convRows: ConversationRow[];
  messagesByConv: Map<string, MessageRow[]>;
  contentsByMsgId: Map<string, MessageContent>;
  hiddenByConv?: Map<string, Set<string>>;
  corruptBatchSeqs?: Set<number>;
  directory?: ChatGroupDirectory;
}) {
  const cursors = new Map<string, number>();
  let currentConvIndex = -1;

  const tx = {
    db: {
      select: vi.fn(() => ({
        from: (table: unknown) => {
          if (table === conversations) {
            return {
              where: async () => opts.convRows,
            };
          }
          if (table === messages) {
            return {
              where: () => ({
                orderBy: () => ({
                  limit: async (limit: number) => {
                    // 按 searchAll 遍历会话的顺序推进分页；每次调用顺序取对应会话的下一批。
                    if (currentConvIndex < 0) currentConvIndex = 0;
                    const conv = opts.convRows[currentConvIndex]!;
                    const all = [...(opts.messagesByConv.get(conv.id) ?? [])].sort(
                      (a, b) => b.seq - a.seq,
                    );
                    const offset = cursors.get(conv.id) ?? 0;
                    const page = all.slice(offset, offset + limit);
                    if (page.length < limit) {
                      cursors.delete(conv.id);
                      currentConvIndex += 1;
                    } else {
                      cursors.set(conv.id, offset + page.length);
                    }
                    return page;
                  },
                }),
              }),
            };
          }
          return { where: async () => [] };
        },
      })),
    },
  } as unknown as DbTx;

  const db = {
    transaction: async <T>(fn: (t: DbTx) => Promise<T>) => {
      cursors.clear();
      currentConvIndex = 0;
      return fn(tx);
    },
  } as unknown as Database;

  const store = {
    requireActive: vi.fn(async () => undefined),
    view: vi.fn(async (_tx: DbTx, row: ConversationRow) => ({
      userId: USER_ID,
      state: {
        pinned: false,
        muted: false,
        hidden: false,
        clearedThroughSeq: 0,
        readSeq: 0,
        markedUnread: false,
        backgroundMediaId: null,
      },
      hidden: opts.hiddenByConv?.get(row.id) ?? new Set<string>(),
      scopes: ['normal', 'adult'],
    })),
    messageContents: vi.fn(async (_tx: DbTx, _userId: string, rows: MessageRow[]) => {
      if (opts.corruptBatchSeqs && rows.some((r) => opts.corruptBatchSeqs!.has(r.seq))) {
        throw new Error('corrupt batch fallback');
      }
      const map = new Map<string, MessageContent>();
      for (const r of rows) {
        const c = opts.contentsByMsgId.get(r.id);
        if (c) map.set(r.id, c);
      }
      return map;
    }),
    content: vi.fn(async (_tx: DbTx, _row: ConversationRow, message: MessageRow) => {
      if (opts.corruptBatchSeqs?.has(message.seq)) throw new Error('corrupt row');
      return opts.contentsByMsgId.get(message.id) ?? null;
    }),
  } as unknown as ChatStore;

  const service = new ChatSearchService(db, store, {} as IdentityReadPort, opts.directory);
  return { service, store };
}

describe('S12 + M7：ChatSearchService 流式精确计数与多名称匹配', () => {
  it('高频词跨多批命中时流式统计精确总数，仅对最新一条命中构造 MessageSearchHit（不留全量片段数组）', async () => {
    const convA = makeConv({ id: CONV_A, characterId: CHAR_A });
    const rows: MessageRow[] = [];
    const contents = new Map<string, MessageContent>();
    const hidden = new Set<string>();

    // 共 450 条候选消息（跨越 3 个 200 条批次）：
    // - 350 条命中高频词「晚安」
    // - 其中 5 条被用户隐藏（不应计入）
    // - 第 210 条损坏（触发批内逐条降级，不影响其余 344 条命中）
    let expectedMatches = 0;
    let expectedLatestSeq = -1;
    for (let seq = 1; seq <= 450; seq += 1) {
      const row = makeMessageRow(CONV_A, seq);
      rows.push(row);
      const isHit = seq <= 350;
      contents.set(row.id, {
        type: 'text',
        text: isHit ? `第 ${seq} 条消息：今天也要说晚安呀` : `第 ${seq} 条普通聊天`,
      });
      if (seq === 348 || seq === 349 || seq === 350 || seq === 100 || seq === 50) {
        hidden.add(row.id);
      } else if (isHit && seq !== 210) {
        expectedMatches += 1;
        expectedLatestSeq = Math.max(expectedLatestSeq, seq);
      }
    }

    const parseSpy = vi.spyOn(MessageSearchHit, 'parse');
    try {
      const { service } = makeHarness({
        convRows: [convA],
        messagesByConv: new Map([[CONV_A, rows]]),
        contentsByMsgId: contents,
        hiddenByConv: new Map([[CONV_A, hidden]]),
        corruptBatchSeqs: new Set([210]),
      });

      const res = await service.searchAll(USER_ID, '晚安');
      expect(res.messages).toHaveLength(1);
      expect(res.messages[0]?.conversationId).toBe(CONV_A);
      expect(res.messages[0]?.matchCount).toBe(expectedMatches);
      expect(res.messages[0]?.latestHit.seq).toBe(expectedLatestSeq);
      expect(res.messages[0]?.latestHit.snippet).toContain('晚安');
      // 344 条精确命中，但只为最新 1 条构造 MessageSearchHit（流式计数，零全量命中数组驻留）
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('M7：全局搜索同时匹配本人备注、角色本名与生效微博昵称，并保持群名与回退 displayName 兼容', async () => {
    const convA = makeConv({ id: CONV_A, characterId: CHAR_A });
    const convB = makeConv({ id: CONV_B, characterId: CHAR_B });
    const groupConv = makeConv({
      id: GROUP_CONV,
      type: 'group',
      characterId: null,
      title: '海边写歌小分队',
    });

    const directory: ChatGroupDirectory = {
      isActiveContact: vi.fn(async () => true),
      displayName: vi.fn(async (_u, charId) => (charId === CHAR_A ? '我家小澈' : '旧名回退')),
      searchableNames: vi.fn(async (_u, charId) =>
        charId === CHAR_A ? ['我家小澈', '程澈', '海岸官方工作室'] : ['阿宁', '林宁'],
      ),
    };

    const harness = makeHarness({
      convRows: [convA, convB, groupConv],
      messagesByConv: new Map([
        [CONV_A, []],
        [CONV_B, []],
        [GROUP_CONV, []],
      ]),
      contentsByMsgId: new Map(),
      directory,
    });

    // 1. 按本人备注命中
    expect((await harness.service.searchAll(USER_ID, '小澈')).characterIds).toEqual([CHAR_A]);
    // 2. 设了备注仍可按角色本名命中
    expect((await harness.service.searchAll(USER_ID, '程澈')).characterIds).toEqual([CHAR_A]);
    // 3. 设了备注仍可按生效微博昵称命中
    expect((await harness.service.searchAll(USER_ID, '工作室')).characterIds).toEqual([CHAR_A]);
    // 4. 另一角色匹配不影响且群名照常匹配
    expect((await harness.service.searchAll(USER_ID, '林宁')).characterIds).toEqual([CHAR_B]);
    expect((await harness.service.searchAll(USER_ID, '写歌')).groupConversationIds).toEqual([
      GROUP_CONV,
    ]);

    // 5. 未实现 searchableNames 的旧目录桩自动回退 displayName
    const fallbackHarness = makeHarness({
      convRows: [convA],
      messagesByConv: new Map([[CONV_A, []]]),
      contentsByMsgId: new Map(),
      directory: {
        isActiveContact: vi.fn(async () => true),
        displayName: vi.fn(async () => '单名回退'),
      },
    });
    expect((await fallbackHarness.service.searchAll(USER_ID, '回退')).characterIds).toEqual([
      CHAR_A,
    ]);
  });
});
