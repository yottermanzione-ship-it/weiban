import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../platform/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../platform/index.js')>()),
  asDbTx: (tx: unknown) => tx,
}));
import type {
  IdentityAccountStatusPort,
  IdentityMembershipReadPort,
  IdentityReadPort,
  MediaSystemPort,
  PolicyPort,
  SendMessageRequest,
} from '@weiban/contracts';
import { TestClock } from '../../../platform/clock/clock.js';
import type { Database, DbTx } from '../../../platform/db/database.js';
import type { EnvelopeCrypto } from '../../../platform/crypto/envelope.js';
import type { Outbox } from '../../../platform/events/outbox.js';
import type { MediaReadPort } from '@weiban/contracts';
import type { MediaStickerCheck } from '../../media/index.js';
import { UpdateLogService } from '../../realtime/testing.js';
import {
  conversations,
  hiddenMessages,
  messages,
  participants,
  userConversationStates,
} from '../infra/db/schema.js';
import type { ChatPetVisitRead } from '../tokens.js';
import { ChatStore, type ConversationRow, type MessageRow, type ParticipantRow } from './store.js';
import { ChatUserService } from './user.js';
import { ChatWriteService } from './write.js';

const USER_ID = '0199f0a0-0000-7000-8000-000000000001';
const CHAR_ID = '0199f0a0-0000-7000-8000-000000000002';
const CONV_ID = '0199f0a0-0000-7000-8000-000000000003';
const USER_PID = '0199f0a0-0000-7000-8000-000000000004';
const CHAR_PID = '0199f0a0-0000-7000-8000-000000000005';
const SYS_PID = '0199f0a0-0000-7000-8000-000000000006';

function makeBatchHarness(seed?: {
  initialSeq?: number;
  unreadCount?: number;
  existingMessages?: MessageRow[];
  hiddenMessageIds?: string[];
  stateHidden?: boolean;
  inactive?: boolean;
}) {
  const clock = new TestClock('2026-12-16T10:00:00.000Z');
  const now = clock.now();

  const initialConversation: ConversationRow = {
    id: CONV_ID,
    type: 'direct',
    ownerUserId: USER_ID,
    characterId: CHAR_ID,
    systemParticipantId: SYS_PID,
    title: null,
    contentScope: 'normal',
    lastSeq: seed?.initialSeq ?? 0,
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
  } as unknown as ConversationRow;

  const memberRows: ParticipantRow[] = [
    {
      id: USER_PID,
      conversationId: CONV_ID,
      kind: 'user',
      refId: USER_ID,
      readSeq: 0,
      joinedAt: now,
      leftAt: null,
    } as ParticipantRow,
    {
      id: CHAR_PID,
      conversationId: CONV_ID,
      kind: 'character',
      refId: CHAR_ID,
      readSeq: 0,
      joinedAt: now,
      leftAt: null,
    } as ParticipantRow,
  ];

  const dbState = {
    conversation: structuredClone(initialConversation),
    stateRow: {
      conversationId: CONV_ID,
      userId: USER_ID,
      pinned: false,
      muted: false,
      hidden: seed?.stateHidden ?? false,
      clearedThroughSeq: 0,
      readSeq: 0,
      markedUnread: false,
      backgroundMediaId: null,
    },
    messages: structuredClone(seed?.existingMessages ?? []),
    hiddenIds: new Set<string>(seed?.hiddenMessageIds ?? []),
    updateSeq: 0,
    updates: [] as Array<{ seq: number; payload: Record<string, unknown> }>,
    outbox: [] as Array<{ type: string; payload: Record<string, unknown> }>,
    cleanupQueries: [] as string[],
  };

  const metrics = {
    participantsRead: 0,
    stateRead: 0,
    hiddenRead: 0,
    idempotencyRead: 0,
    unreadRead: 0,
    accountStatusRead: 0,
    realtimeLock: 0,
    stateHiddenUpdate: 0,
    cryptoOpen: 0,
    cryptoOpenMany: 0,
    conversationRebuild: 0,
  };

  const createTx = () => {
    const txDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === conversations) {
            return {
              where: () => ({
                for: async () => [structuredClone(dbState.conversation)],
                then: (resolve: (v: unknown) => void) =>
                  resolve([structuredClone(dbState.conversation)]),
              }),
            };
          }
          if (table === participants) {
            metrics.participantsRead += 1;
            return {
              where: () => ({
                orderBy: async () => structuredClone(memberRows),
                then: (resolve: (v: unknown) => void) => resolve(structuredClone(memberRows)),
              }),
            };
          }
          if (table === userConversationStates) {
            metrics.stateRead += 1;
            return {
              where: async () => [structuredClone(dbState.stateRow)],
            };
          }
          if (table === hiddenMessages) {
            metrics.hiddenRead += 1;
            return {
              innerJoin: () => ({
                where: async () => [...dbState.hiddenIds].map((id) => ({ id })),
              }),
            };
          }
          if (table === messages) {
            metrics.idempotencyRead += 1;
            return {
              where: async () => structuredClone(dbState.messages),
            };
          }
          return { where: async () => [] };
        },
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: () => {
            if (table === conversations) {
              return {
                returning: async () => {
                  dbState.conversation = {
                    ...dbState.conversation,
                    lastSeq: dbState.conversation.lastSeq + 1,
                    updatedAt: (values.updatedAt as Date | undefined) ?? clock.now(),
                  };
                  return [structuredClone(dbState.conversation)];
                },
              };
            }
            if (table === userConversationStates) {
              metrics.stateHiddenUpdate += 1;
              dbState.stateRow = {
                ...dbState.stateRow,
                hidden: Boolean(values.hidden),
              };
              return Promise.resolve([]);
            }
            return Promise.resolve([]);
          },
        }),
      }),
      insert: (table: unknown) => ({
        values: (vals: Record<string, unknown>) => ({
          returning: async () => {
            if (table === messages) {
              const row = vals as unknown as MessageRow;
              if (
                dbState.messages.some(
                  (m) =>
                    m.conversationId === row.conversationId &&
                    m.senderParticipantId === row.senderParticipantId &&
                    m.clientMsgId === row.clientMsgId,
                )
              ) {
                throw new Error('duplicate client_msg_id');
              }
              dbState.messages.push(structuredClone(row));
              return [structuredClone(row)];
            }
            return [vals];
          },
        }),
      }),
    };

    const tx = {
      db: txDb,
      query: vi.fn(async (sqlText: string, params?: unknown[]) => {
        if (sqlText.includes('pg_advisory_xact_lock')) {
          metrics.realtimeLock += 1;
          return { rows: [], rowCount: 1 };
        }
        if (sqlText.includes('AS unread')) {
          metrics.unreadRead += 1;
          return { rows: [{ unread: seed?.unreadCount ?? 0 }], rowCount: 1 };
        }
        if (sqlText.includes('INSERT INTO realtime.user_update_cursors')) {
          dbState.updateSeq += 1;
          return { rows: [{ seq: String(dbState.updateSeq) }], rowCount: 1 };
        }
        if (sqlText.includes('INSERT INTO realtime.user_updates')) {
          const seq = Number(params?.[1]);
          const payloadBuf = params?.[2] as Buffer;
          dbState.updates.push({ seq, payload: JSON.parse(payloadBuf.toString('utf8')) });
          return { rows: [], rowCount: 1 };
        }
        if (sqlText.includes('pg_notify')) {
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
      afterCommit: vi.fn(),
    } as unknown as DbTx;
    return tx;
  };

  const database = {
    transaction: async <T>(fn: (tx: DbTx) => Promise<T>): Promise<T> => {
      const snapshot = {
        conversation: structuredClone(dbState.conversation),
        stateRow: structuredClone(dbState.stateRow),
        messages: structuredClone(dbState.messages),
        updateSeq: dbState.updateSeq,
        updates: structuredClone(dbState.updates),
        outbox: structuredClone(dbState.outbox),
      };
      const tx = createTx();
      try {
        return await fn(tx);
      } catch (error) {
        dbState.conversation = snapshot.conversation;
        dbState.stateRow = snapshot.stateRow;
        dbState.messages = snapshot.messages;
        dbState.updateSeq = snapshot.updateSeq;
        dbState.updates = snapshot.updates;
        dbState.outbox = snapshot.outbox;
        throw error;
      }
    },
    query: vi.fn(async (sqlText: string) => {
      dbState.cleanupQueries.push(sqlText);
      return { rows: [], rowCount: 0 };
    }),
  } as unknown as Database;

  const crypto = {
    seal: vi.fn(async (_owner: string, _aad: string, plaintext: string) =>
      Buffer.from(plaintext, 'utf8'),
    ),
    open: vi.fn(async (_owner: string, _aad: string, sealed: Buffer) => {
      metrics.cryptoOpen += 1;
      return Buffer.from(sealed);
    }),
    openMany: vi.fn(async (_owner: string, records: Array<{ sealed: Buffer }>) => {
      metrics.cryptoOpenMany += 1;
      return records.map((r) => Buffer.from(r.sealed));
    }),
  } as unknown as EnvelopeCrypto;

  const accounts: IdentityAccountStatusPort = {
    getAccountStatus: vi.fn(async () => {
      metrics.accountStatusRead += 1;
      return seed?.inactive ? null : ('active' as const);
    }),
  };

  const store = new ChatStore(crypto, accounts);
  const originalConversation = store.conversation.bind(store);
  vi.spyOn(store, 'conversation').mockImplementation(async (...args) => {
    metrics.conversationRebuild += 1;
    return originalConversation(...args);
  });

  const log = new UpdateLogService(database, clock, crypto, accounts);
  const updateLog = {
    appendUpdate: log.appendUpdate.bind(log),
    isViewingConversation: vi.fn(),
    getLastUserActivityAt: vi.fn(),
    sendEphemeral: vi.fn(),
  };
  const outbox = {
    publish: vi.fn(
      async (_tx: unknown, type: string, _producer: string, payload: Record<string, unknown>) => {
        dbState.outbox.push({ type, payload });
      },
    ),
  } as unknown as Outbox;

  const media: MediaSystemPort = {
    canUse: vi.fn(),
    findUsableMany: vi.fn(async () => ({})),
    readBytes: vi.fn(),
    putObject: vi.fn(),
    copyObject: vi.fn(),
    deleteObject: vi.fn(),
  };

  const writer = new ChatWriteService(
    {} as PolicyPort,
    store,
    clock,
    crypto,
    outbox,
    updateLog,
    media,
    { canSendSticker: vi.fn(async () => true) } as MediaStickerCheck,
    { getMedia: vi.fn(), getMediaMetadata: vi.fn() } as MediaReadPort,
    {} as IdentityReadPort,
    {} as ChatPetVisitRead,
  );

  const userService = new ChatUserService(
    database,
    clock,
    store,
    writer,
    updateLog,
    outbox,
    media,
    {} as IdentityMembershipReadPort,
  );

  return { userService, dbState, metrics };
}

function makeTextItems(count: number, prefix: string): SendMessageRequest[] {
  return Array.from({ length: count }, (_, i) => ({
    clientMsgId: `0199f0a0-0000-7000-8000-${prefix}${String(i + 1).padStart(8, '0')}`,
    content: { type: 'text' as const, text: `气泡 ${i + 1}` },
  }));
}

describe('S08：persistMessages 同事务合批重复查询去重与行为一致性', () => {
  it('同一发送者 1 / 5 / 20 / 35 / 100 条合批：可合并读取分类次数保持 O(1) 常量，seq/ACK/同步更新/发件箱零偏差', async () => {
    for (const n of [1, 5, 20, 35, 100] as const) {
      const h = makeBatchHarness({ unreadCount: 3 });
      const items = makeTextItems(n, String(n).padStart(4, '0'));
      const res = await h.userService.persistMessages(USER_ID, CONV_ID, items);

      // 1. 严格保持顺序号分配、ACK 顺序、同步事件与发件箱事件数量
      expect(res.items).toHaveLength(n);
      expect(res.items.map((a) => a.clientMsgId)).toEqual(items.map((i) => i.clientMsgId));
      expect(res.items.map((a) => a.message.seq)).toEqual(
        Array.from({ length: n }, (_, i) => i + 1),
      );
      expect(h.dbState.conversation.lastSeq).toBe(n);
      expect(h.dbState.messages).toHaveLength(n);
      expect(h.dbState.outbox).toHaveLength(n);
      expect(h.dbState.updates).toHaveLength(2 * n);
      // 验证最后一条 conversation.updated 摘要、序号与未读数完全一致
      const lastConvUpdate = h.dbState.updates.at(-1)?.payload as {
        type: string;
        data: {
          conversation: {
            lastSeq: number;
            unreadCount: number;
            lastMessage: { text: string; seq: number };
          };
        };
      };
      expect(lastConvUpdate.type).toBe('conversation.updated');
      expect(lastConvUpdate.data.conversation.lastSeq).toBe(n);
      expect(lastConvUpdate.data.conversation.unreadCount).toBe(3);
      expect(lastConvUpdate.data.conversation.lastMessage).toMatchObject({
        seq: n,
        text: `气泡 ${n}`,
      });

      // 2. 分类读取次数严格不随 N 增长（均为 O(1) 常量！）
      expect(h.metrics.participantsRead).toBe(1);
      expect(h.metrics.stateRead).toBe(1);
      expect(h.metrics.hiddenRead).toBe(1);
      expect(h.metrics.idempotencyRead).toBe(1);
      expect(h.metrics.unreadRead).toBe(1);
      expect(h.metrics.accountStatusRead).toBe(1);
      expect(h.metrics.realtimeLock).toBe(1);
      expect(h.metrics.cryptoOpen).toBe(0);
      expect(h.metrics.cryptoOpenMany).toBe(0);
      expect(h.metrics.conversationRebuild).toBe(0);
      expect(h.metrics.stateHiddenUpdate).toBe(0);
    }
  });

  it('每笔事务重新校验账号，仅首次新增时解除会话隐藏，重放不写状态', async () => {
    const h = makeBatchHarness({ stateHidden: true });
    const items = makeTextItems(5, '0050');
    const result = await h.userService.persistMessages(USER_ID, CONV_ID, items);
    expect(h.dbState.stateRow.hidden).toBe(false);
    expect(h.metrics.stateHiddenUpdate).toBe(1);
    expect(h.dbState.updates[1]?.payload).toMatchObject({
      data: { conversation: { state: { hidden: false } } },
    });
    expect(await h.userService.persistMessages(USER_ID, CONV_ID, items)).toEqual(result);
    expect(h.metrics.accountStatusRead).toBe(2);
    expect(h.metrics.realtimeLock).toBe(1);
    expect(h.metrics.stateHiddenUpdate).toBe(1);
    expect(h.dbState.outbox).toHaveLength(5);
    const inactive = makeBatchHarness({ inactive: true });
    await expect(
      inactive.userService.persistMessages(USER_ID, CONV_ID, items),
    ).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(inactive.dbState.messages).toHaveLength(0);
    expect(inactive.dbState.updates).toHaveLength(0);
  });
  it('新旧幂等键混合 + 批内重复幂等键 + 已隐藏旧消息掩码：一次批查幂等键，无重复插入与越权回显', async () => {
    const oldHiddenId = '0199f0a0-0000-7000-8000-000000000101';
    const oldNormalId = '0199f0a0-0000-7000-8000-000000000102';
    const oldHiddenKey = '0199f0a0-0000-7000-8000-000000001001';
    const oldNormalKey = '0199f0a0-0000-7000-8000-000000001002';
    const newKey1 = '0199f0a0-0000-7000-8000-000000001003';
    const newKey2 = '0199f0a0-0000-7000-8000-000000001004';
    const at = new Date('2026-12-16T09:50:00.000Z');

    const h = makeBatchHarness({
      initialSeq: 2,
      hiddenMessageIds: [oldHiddenId],
      existingMessages: [
        {
          id: oldHiddenId,
          conversationId: CONV_ID,
          seq: 1,
          senderParticipantId: USER_PID,
          senderKind: 'user',
          clientMsgId: oldHiddenKey,
          contentCiphertext: Buffer.from(JSON.stringify({ type: 'text', text: '已隐藏旧消息' })),
          quoteMessageId: null,
          status: 'normal',
          scope: 'normal',
          labels: null,
          contentType: 'text',
          createdAt: at,
          recalledAt: null,
          actionId: null,
          actionChosenAt: null,
          chargedMicros: null,
          usageRecordId: null,
          replyBatchFirstSeq: null,
        } as unknown as MessageRow,
        {
          id: oldNormalId,
          conversationId: CONV_ID,
          seq: 2,
          senderParticipantId: USER_PID,
          senderKind: 'user',
          clientMsgId: oldNormalKey,
          contentCiphertext: Buffer.from(JSON.stringify({ type: 'text', text: '旧消息原文' })),
          quoteMessageId: null,
          status: 'normal',
          scope: 'normal',
          labels: null,
          contentType: 'text',
          createdAt: at,
          recalledAt: null,
          actionId: null,
          actionChosenAt: null,
          chargedMicros: null,
          usageRecordId: null,
          replyBatchFirstSeq: null,
        } as unknown as MessageRow,
      ],
    });

    const res = await h.userService.persistMessages(USER_ID, CONV_ID, [
      { clientMsgId: oldHiddenKey, content: { type: 'text', text: '重放隐藏键' } },
      { clientMsgId: oldNormalKey, content: { type: 'text', text: '重放正常键' } },
      { clientMsgId: newKey1, content: { type: 'text', text: '新气泡一' } },
      { clientMsgId: newKey1, content: { type: 'text', text: '同批重复键一' } },
      { clientMsgId: newKey2, content: { type: 'text', text: '新气泡二' } },
    ]);

    expect(res.items).toHaveLength(5);
    // 已隐藏旧消息保持 content=null（不借旧键取回正文）
    expect(res.items[0]?.message.seq).toBe(1);
    expect(res.items[0]?.message.content).toBeNull();
    // 正常旧消息返回原消息
    expect(res.items[1]?.message.seq).toBe(2);
    expect(res.items[1]?.message.content).toEqual({ type: 'text', text: '旧消息原文' });
    // 新键一与批内重复键一返回同一条 seq=3 消息
    expect(res.items[2]?.message.seq).toBe(3);
    expect(res.items[3]?.message.seq).toBe(3);
    expect(res.items[3]?.message.messageId).toBe(res.items[2]?.message.messageId);
    // 新键二分配 seq=4
    expect(res.items[4]?.message.seq).toBe(4);
    expect(h.dbState.conversation.lastSeq).toBe(4);
    // 仅实际新增 2 条消息、2 条 outbox、4 条 sync 更新
    expect(h.dbState.messages).toHaveLength(4);
    expect(h.dbState.outbox).toHaveLength(2);
    expect(h.dbState.updates).toHaveLength(4);
    // 整个 5 条合批只查了 1 次幂等键表
    expect(h.metrics.idempotencyRead).toBe(1);
    expect(h.metrics.participantsRead).toBe(1);
    expect(h.metrics.stateRead).toBe(1);
    expect(h.metrics.hiddenRead).toBe(1);
  });

  it('批中某气泡校验失败时整体事务回滚：不留半截消息、不推进 lastSeq、不发同步与发件箱，并触发 reply_batch_parts 清理', async () => {
    const h = makeBatchHarness({ initialSeq: 5 });

    await expect(
      h.userService.persistMessages(USER_ID, CONV_ID, [
        {
          clientMsgId: '0199f0a0-0000-7000-8000-000000002001',
          content: { type: 'text', text: '第一条正常气泡' },
        },
        {
          clientMsgId: '0199f0a0-0000-7000-8000-000000002002',
          content: { type: 'text', text: '第二条正常气泡' },
        },
        {
          clientMsgId: '0199f0a0-0000-7000-8000-000000002003',
          content: {
            type: 'image',
            mediaId: '0199f0a0-0000-7000-8000-00000000bad0',
            width: 100,
            height: 100,
          },
        },
      ]),
    ).rejects.toMatchObject({ code: 'bad_request' });

    // 整批完全回滚
    expect(h.dbState.conversation.lastSeq).toBe(5);
    expect(h.dbState.messages).toHaveLength(0);
    expect(h.dbState.updates).toHaveLength(0);
    expect(h.dbState.outbox).toHaveLength(0);
    // 坏块释放逻辑照常触发
    expect(
      h.dbState.cleanupQueries.some((q) => q.includes('DELETE FROM chat.reply_batch_parts')),
    ).toBe(true);
  });
});
