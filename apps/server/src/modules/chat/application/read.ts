import { Inject, Injectable } from '@nestjs/common';
import { FreeChatPool } from '../../billing/index.js';
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  notExists,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import {
  ContentScope,
  Id,
  ListMessagesQuery,
  MessagePage,
  Participant,
  type ChatReadPort,
  type ChatReplyTriggerReadPort,
  type ChatHistoryMessage,
  type Conversation,
  type Message,
  type ReadMessagesInput,
  type Tx,
} from '@weiban/contracts';
import {
  AppError,
  DATABASE,
  parseContract,
  asDbTx,
  type Database,
  type DbTx,
} from '../../../platform/index.js';
import {
  conversations,
  hiddenMessages,
  messages,
  participants,
  userConversationStates,
} from '../infra/db/schema.js';
import {
  ChatStore,
  PRIVATE_MESSAGE_PREVIEW,
  type ConversationRow,
  type MessageView,
} from './store.js';

/**
 * 契约 ChatReadPort 的实现。每个读方法都有可选 tx：调用方拿着事务时必须传（docs/backend/kernel.md「事务与端口」）；
 * 不传就另开连接锁会话行，调用方事务若已改过这行即应用层死锁（T-20261104c）。
 */
@Injectable()
export class ChatReadService implements ChatReadPort, ChatReplyTriggerReadPort {
  private batches?: Parameters<NonNullable<ChatReadPort['bindReplyBatchReader']>>[0];
  bindReplyBatchReader(read: Parameters<NonNullable<ChatReadPort['bindReplyBatchReader']>>[0]) {
    this.batches = read;
  }
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(ChatStore) private readonly store: ChatStore,
    @Inject(FreeChatPool) private readonly freeChat: FreeChatPool,
  ) {}
  async replyWindow(
    userId: string,
    conversationId: string,
    transaction: Tx,
    contentTypes?: readonly string[],
  ) {
    const tx = asDbTx(transaction);
    const { rows: owned } = await tx.query<{
      reply_quiet_until: Date | null;
      cleared_through_seq: string | null;
    }>(
      `SELECT c.reply_quiet_until,s.cleared_through_seq FROM chat.conversations c
       LEFT JOIN chat.user_conversation_states s ON s.user_id=c.owner_user_id AND s.conversation_id=c.id
       WHERE c.id=$1 AND c.owner_user_id=$2 FOR UPDATE OF c`,
      [conversationId, userId],
    );
    if (!owned.length) return null;
    const { rows } = await tx.query<{
      messageId: string;
      seq: string;
      contentType: string;
      first: string | null;
      partial: boolean;
    }>(
      `SELECT m.id AS "messageId", m.seq, m.content_type AS "contentType", m.reply_batch_first_seq AS first, EXISTS(SELECT 1 FROM chat.reply_batch_parts part WHERE part.conversation_id=m.conversation_id AND m.seq BETWEEN part.first_seq AND part.last_seq) AS partial FROM chat.messages m
       JOIN chat.user_conversation_states s ON s.conversation_id=m.conversation_id AND s.user_id=$2
       WHERE m.conversation_id=$1 AND m.seq>s.cleared_through_seq AND m.sender_kind='user'
       AND m.status='normal' AND m.content_type IS DISTINCT FROM 'call_record'
       AND ($3::text[] IS NULL OR m.content_type=ANY($3))
       AND NOT EXISTS(SELECT 1 FROM chat.hidden_messages h WHERE h.user_id=$2 AND h.message_id=m.id)
       ORDER BY m.seq DESC LIMIT 1`,
      [conversationId, userId, contentTypes ?? null],
    );
    const latest = rows[0];
    return {
      quietUntil: owned[0]!.reply_quiet_until,
      clearedThroughSeq: Number(owned[0]!.cleared_through_seq ?? 0),
      partial: latest?.partial === true,
      latest: latest
        ? {
            messageId: latest.messageId,
            contentType: latest.contentType,
            seq: Number(latest.seq),
            firstSeq: Number(latest.first ?? latest.seq),
          }
        : null,
    };
  }
  async visibleReplyTriggers(
    userId: string,
    conversationId: string,
    messageIds: readonly string[],
    transaction: Tx,
  ): Promise<string[]> {
    if (!messageIds.length) return [];
    const tx = asDbTx(transaction);
    const { rows } = await tx.query<{ id: string }>(
      `SELECT m.id FROM chat.conversations c
       JOIN chat.user_conversation_states s ON s.conversation_id=c.id AND s.user_id=c.owner_user_id
       JOIN chat.messages m ON m.conversation_id=c.id
       JOIN chat.participants p ON p.id=m.sender_participant_id AND p.conversation_id=c.id
       WHERE c.owner_user_id=$1 AND c.id=$2 AND c.type='direct' AND c.character_id IS NOT NULL
         AND c.content_scope='normal' AND c.archived_at IS NULL AND c.trial_expires_at IS NULL
         AND NOT s.hidden AND m.id=ANY($3::uuid[]) AND m.seq>s.cleared_through_seq
         AND m.scope='normal' AND m.status='normal' AND m.sender_kind='user'
         AND p.kind='user' AND p.ref_id=$1 AND NOT EXISTS (
           SELECT 1 FROM chat.hidden_messages h WHERE h.user_id=$1 AND h.message_id=m.id)`,
      [userId, conversationId, messageIds],
    );
    return rows.map((r) => r.id);
  }
  async getNotificationContext(userId: string, messageId: string, input?: Tx) {
    parseContract(Id, userId);
    parseContract(Id, messageId);
    const read = async (tx: DbTx) => {
      const [first] = await tx.db.select().from(messages).where(eq(messages.id, messageId));
      if (!first) return null;
      let row: ConversationRow;
      try {
        row = await this.store.load(tx, first.conversationId, userId);
      } catch (error) {
        if (
          error instanceof AppError &&
          ['not_found', 'not_conversation_member', 'unauthenticated'].includes(error.code)
        )
          return null;
        throw error;
      }
      if (row.archivedAt) return null;
      const [message] = await tx.db.select().from(messages).where(eq(messages.id, messageId));
      const view = await this.store.view(tx, row, userId, ['normal']);
      if (
        !message ||
        message.status !== 'normal' ||
        view.state.hidden ||
        message.seq <= Math.max(view.state.readSeq, view.state.clearedThroughSeq) ||
        view.hidden.has(message.id)
      )
        return null;
      const [sender] = await tx.db
        .select()
        .from(participants)
        .where(eq(participants.id, message.senderParticipantId));
      if (!sender || (sender.kind === 'user' && sender.refId === userId)) return null;
      const [recipient] = await tx.db
        .select({ id: participants.id })
        .from(participants)
        .where(
          and(
            eq(participants.conversationId, row.id),
            eq(participants.kind, 'user'),
            eq(participants.refId, userId),
          ),
        );
      if (!recipient) return null;
      return {
        conversationId: row.id,
        conversationType: row.type as 'direct' | 'group',
        seq: message.seq,
        scope: message.scope as 'normal' | 'adult',
        senderKind: message.senderKind as 'user' | 'character' | 'official' | 'system',
        senderRefId: sender.refId,
        recipientParticipantId: recipient.id,
        muted: view.state.muted,
        // 带 health 标签的消息不向推送提供正文（health-data.md 第 5 节、CHAT-10 第 7 条）。
        content:
          message.scope === 'normal' && !message.labels?.includes('health')
            ? await this.store.content(tx, row, message)
            : null,
        ...(message.labels?.length ? { labels: [...message.labels] } : {}),
      };
    };
    return input ? read(asDbTx(input)) : this.db.transaction(read);
  }
  private async internalConversation(tx: DbTx, row: ConversationRow): Promise<Conversation> {
    const result = await this.store.conversation(tx, row);
    if (result.lastMessage) {
      const [source] = await tx.db
        .select({ scope: messages.scope })
        .from(messages)
        .where(eq(messages.id, result.lastMessage.messageId));
      if (source?.scope === 'adult')
        result.lastMessage = { ...result.lastMessage, text: PRIVATE_MESSAGE_PREVIEW };
    }
    return result;
  }
  async getConversation(conversationId: string, input?: Tx): Promise<Conversation | null> {
    const read = async (tx: DbTx) => {
      try {
        return await this.internalConversation(tx, await this.store.load(tx, conversationId));
      } catch (error) {
        if (error instanceof AppError && error.code === 'not_found') return null;
        throw error;
      }
    };
    return input ? read(asDbTx(input)) : this.db.transaction(read);
  }
  /**
   * 不传 tx：同 getConversation（独立事务）。
   * 传 tx（5.7）：在调用方事务里读，**不锁会话行**——订阅者多半只想知道「对面是谁」，随后才拿本模块的咨询锁；
   * 先锁会话行再拿咨询锁，和回复引擎「先咨询锁、后写会话」的顺序相反，两边会互相等待（kernel.md「事务与端口」）。
   * 其余口径与 getConversation 一致：会话不存在为 []，会话主人账号失效抛 unauthenticated，只返回未退出的参与者。
   */
  async getParticipants(conversationId: string, input?: Tx): Promise<Participant[]> {
    if (!input) return (await this.getConversation(conversationId))?.participants ?? [];
    parseContract(Id, conversationId);
    const tx = asDbTx(input);
    const [row] = await tx.db
      .select({ ownerUserId: conversations.ownerUserId })
      .from(conversations)
      .where(eq(conversations.id, conversationId));
    if (!row) return [];
    await this.store.requireActive(tx, row.ownerUserId);
    const members = await tx.db
      .select()
      .from(participants)
      .where(and(eq(participants.conversationId, conversationId), isNull(participants.leftAt)))
      .orderBy(participants.joinedAt, participants.id);
    return Participant.array().parse(
      members.map((p) => ({
        participantId: p.id,
        kind: p.kind,
        refId: p.refId,
        joinedAt: p.joinedAt.toISOString(),
      })),
    );
  }
  /**
   * 调用方拿着事务时必须传 input：不传就另开连接锁会话行，调用方事务若已改过这行即应用层死锁（T-20261104c）。
   * 传事务时用 FOR UPDATE：调用方随后要写这个会话（发消息 / 系统提示），先拿共享锁再升级成排他锁，
   * 两个并发写入方会互相等待（数据库死锁）；直接拿排他锁只是排队。
   */
  async findDirectConversation(
    userId: string,
    characterId: string,
    input?: Tx,
  ): Promise<Conversation | null> {
    parseContract(Id, userId);
    parseContract(Id, characterId);
    const read = async (tx: DbTx) => {
      await this.store.requireActive(tx, userId);
      const [row] = await tx.db
        .select()
        .from(conversations)
        .where(
          and(
            eq(conversations.ownerUserId, userId),
            eq(conversations.characterId, characterId),
            eq(conversations.type, 'direct'),
          ),
        )
        .for(input ? 'update' : 'share');
      return row ? this.internalConversation(tx, row) : null;
    };
    return input ? read(asDbTx(input)) : this.db.transaction(read);
  }
  /** 旧版本只保存了用户消息的免费区间。按角色所有气泡的持久回复键查原消息，
   * 不以页内相邻关系猜测，且始终限定本会话和普通范围，不读取原文。 */
  private async legacyFreeSeqs(
    tx: DbTx,
    conversation: ConversationRow,
    rows: Array<{
      seq: number;
      clientMsgId: string;
      senderKind: string;
      scope: string;
      freeChatOnly: boolean | null;
    }>,
  ) {
    const { ownerUserId: userId, id: conversationId, characterId } = conversation;
    const ranges: Array<number | { seq: number; firstSeq: number; lastSeq: number }> = [];
    const triggerBySeq = new Map<number, string>();
    for (const m of rows) {
      if (m.freeChatOnly !== null || m.scope !== 'normal') continue;
      if (m.senderKind === 'user') ranges.push(m.seq);
      if (m.senderKind === 'character') {
        const id = /^reply:([0-9a-f-]{36}):\d+$/i.exec(m.clientMsgId)?.[1];
        if (id && Id.safeParse(id).success) triggerBySeq.set(m.seq, id.toLowerCase());
      }
    }
    if (triggerBySeq.size && characterId) {
      const ids = [...new Set(triggerBySeq.values())];
      const triggers = await tx.db
        .select({ id: messages.id, seq: messages.seq })
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, conversationId),
            eq(messages.scope, 'normal'),
            eq(messages.senderKind, 'user'),
            inArray(messages.id, ids),
          ),
        );
      const seqs = new Map(triggers.map((t) => [t.id, t.seq]));
      const batches = await this.batches?.(tx, userId, characterId, conversationId, ids);
      for (const [seq, id] of triggerBySeq) {
        const trigger = seqs.get(id);
        const plan = batches?.get(id);
        // 一次连发只保留末条触发 ID，免费来源却可能在批次开头。旧计划丢失时
        // 以本对话历史为上界保守核对，不能把待确认的旧气泡送去收费整理。
        const lastSeq = trigger !== undefined && trigger < seq ? trigger : seq - 1;
        const firstSeq =
          plan &&
          plan.lastSeq === lastSeq &&
          plan.firstSeq !== null &&
          plan.firstSeq > 0 &&
          plan.firstSeq <= lastSeq
            ? plan.firstSeq
            : 1;
        ranges.push({ seq, firstSeq, lastSeq });
      }
    }
    return this.freeChat.freeSourceSeqs(userId, conversationId, ranges, tx);
  }

  /** transaction：调用方拿着事务时必须传，否则另开连接锁会话行。 */
  async readMessages(input: ReadMessagesInput, transaction?: Tx): Promise<ChatHistoryMessage[]> {
    const query = parseContract(ListMessagesQuery, input);
    const scopes = parseContract(ContentScope.array(), input.scopes);
    const read = async (tx: DbTx) => {
      const row = await this.store.load(tx, input.conversationId);
      if (!scopes.length) return [];
      const view = await this.store.view(tx, row, null, scopes);
      const excludeLabels = (input.excludeLabels ?? []).filter((l) => typeof l === 'string');
      const excludeIds = (input.excludeMessageIds ?? []).filter((m) => Id.safeParse(m).success);
      const types = input.contentTypes?.filter((t) => typeof t === 'string');
      const memorySources =
        input.memorySourcesForUserId === row.ownerUserId &&
        row.type === 'direct' &&
        scopes.includes('normal');
      const replyStarts =
        input.replyStartsForUserId === row.ownerUserId &&
        row.type === 'direct' &&
        row.characterId &&
        scopes.length === 1 &&
        scopes[0] === 'normal';
      // Qualify outer references: the scalar lookup also reads chat.messages.
      // Only possible first bubbles need a primary-key lookup for the user trigger.
      const replyTriggerSeq = replyStarts
        ? sql<number | null>`CASE WHEN messages.sender_kind='character'
            AND messages.status='normal' AND messages.client_msg_id LIKE 'reply:%:0'
            AND NOT ('quirk_draft'=ANY(coalesce(messages.labels,'{}'::text[])))
          THEN (SELECT source.seq FROM chat.messages source
              JOIN chat.user_conversation_states s ON s.conversation_id=source.conversation_id
                AND s.user_id=${row.ownerUserId}
              WHERE source.id=substring(messages.client_msg_id FROM
                '^reply:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}):0$')::uuid
                AND source.conversation_id=${row.id} AND source.sender_kind='user'
                AND source.scope='normal' AND source.status='normal' AND source.seq>s.cleared_through_seq
                AND source.seq<messages.seq AND NOT EXISTS (SELECT 1 FROM chat.hidden_messages h
                  WHERE h.user_id=s.user_id AND h.message_id IN (source.id,messages.id)))
          END`.mapWith(Number)
        : sql<null>`NULL`;
      const rows = await tx.db
        .select({ ...getTableColumns(messages), replyTriggerSeq })
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, row.id),
            inArray(messages.scope, scopes),
            memorySources && input.skipKnownFree
              ? sql`${messages.freeChatOnly} IS NOT TRUE`
              : undefined,
            query.afterSeq === undefined ? undefined : gt(messages.seq, query.afterSeq),
            query.beforeSeq === undefined ? undefined : lt(messages.seq, query.beforeSeq),
            excludeLabels.length
              ? // drizzle 会把 JS 数组展开成 ($1, $2) 元组，直接 ::text[] 会报「cannot cast type record to text[]」；
                // 逐个绑定参数再拼成 ARRAY[...]。
                sql`NOT coalesce(${messages.labels} && ARRAY[${sql.join(
                  excludeLabels.map((label) => sql`${label}`),
                  sql`, `,
                )}]::text[], false)`
              : undefined,
            excludeIds.length ? notInArray(messages.id, excludeIds) : undefined,
            types?.length
              ? or(inArray(messages.contentType, types), isNull(messages.contentType))
              : undefined,
          ),
        )
        .orderBy(query.afterSeq === undefined ? desc(messages.seq) : asc(messages.seq))
        .limit(query.limit);
      rows.sort((a, b) => a.seq - b.seq);
      const legacyFree = memorySources ? await this.legacyFreeSeqs(tx, row, rows) : null;
      const result: ChatHistoryMessage[] = [];
      const contents = await this.store.messageContents(tx, row.ownerUserId, rows);
      for (const message of rows) {
        const value = await this.store.message(
          tx,
          row,
          message,
          view,
          contents.get(message.id) ?? null,
        );
        // 0030 之前的旧消息没有 content_type，解密后再按类型过滤；撤回的旧消息无法判断类型，跳过。
        if (
          types?.length &&
          !message.contentType &&
          (!value.content || !types.includes(value.content.type))
        )
          continue;
        result.push({
          ...value,
          ...(memorySources &&
          message.scope === 'normal' &&
          (message.freeChatOnly || legacyFree?.has(message.seq))
            ? { freeChatOnly: true as const }
            : {}),
          ...(message.replyTriggerSeq == null ? {} : { replyTriggerSeq: message.replyTriggerSeq }),
        });
      }
      return result;
    };
    return transaction ? read(asDbTx(transaction)) : this.db.transaction(read);
  }

  async lastNormalUserMessageAt(conversationId: string): Promise<string | null> {
    parseContract(Id, conversationId);
    const [last] = await this.db.db
      .select({ at: messages.createdAt })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.scope, 'normal'),
          eq(messages.senderKind, 'user'),
          eq(messages.status, 'normal'),
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(1);
    return last?.at.toISOString() ?? null;
  }

  /** 免费档窗口边界：只查日期和序号，不解密正文。 */
  async firstSeqAtOrAfter(
    conversationId: string,
    at: string,
    scopes: ContentScope[],
  ): Promise<number | null> {
    const [row] = await this.db.db
      .select({ seq: sql<string>`min(${messages.seq})` })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          inArray(messages.scope, scopes),
          gte(messages.createdAt, new Date(at)),
        ),
      );
    const seq = Number(row?.seq);
    return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
  }

  async getMessage(
    messageId: string,
    scopesInput: ContentScope[],
    input?: Tx,
    memorySourcesForUserId?: string,
  ): Promise<ChatHistoryMessage | null> {
    parseContract(Id, messageId);
    const scopes = parseContract(ContentScope.array(), scopesInput);
    const read = async (tx: DbTx) => {
      const [stored] = await tx.db.select().from(messages).where(eq(messages.id, messageId));
      if (!stored || !scopes.includes(stored.scope as ContentScope)) return null;
      const row = await this.store.load(tx, stored.conversationId);
      // 锁定会话后重新读，避免等待期间消息被撤回而把旧正文返回。
      const [current] = await tx.db.select().from(messages).where(eq(messages.id, messageId));
      if (!current) return null;
      const message = await this.store.message(
        tx,
        row,
        current,
        await this.store.view(tx, row, null, scopes),
      );
      if (
        row.type === 'direct' &&
        memorySourcesForUserId === row.ownerUserId &&
        current.scope === 'normal' &&
        (current.freeChatOnly ?? (await this.legacyFreeSeqs(tx, row, [current])).has(current.seq))
      )
        return { ...message, freeChatOnly: true as const };
      return message;
    };
    return input ? read(asDbTx(input)) : this.db.transaction(read);
  }
  async listForUser(userId: string): Promise<{ items: Conversation[] }> {
    return this.db.transaction(async (tx) => {
      await this.store.requireActive(tx, userId);
      const rows = await tx.db
        .select()
        .from(conversations)
        .where(
          and(
            eq(conversations.ownerUserId, userId),
            isNull(conversations.archivedAt),
            isNull(conversations.trialExpiresAt),
          ),
        )
        .orderBy(conversations.id)
        .for('share');
      // 保留手动隐藏的会话，客户端按 state.hidden 决定是否显示。
      const items: Conversation[] = [];
      for (let offset = 0; offset < rows.length; offset += 128) {
        items.push(
          ...(await this.store.conversationBatch(tx, userId, rows.slice(offset, offset + 128))),
        );
      }
      items.sort(
        (a, b) =>
          Number(b.state.pinned) - Number(a.state.pinned) ||
          (b.lastMessage?.createdAt ?? b.updatedAt).localeCompare(
            a.lastMessage?.createdAt ?? a.updatedAt,
          ) ||
          a.conversationId.localeCompare(b.conversationId),
      );
      return { items };
    });
  }
  async forUser(userId: string, conversationId: string): Promise<Conversation> {
    return this.db.transaction(async (tx) =>
      this.store.conversation(tx, await this.store.load(tx, conversationId, userId)),
    );
  }
  async pageForUser(userId: string, conversationId: string, input: unknown): Promise<MessagePage> {
    const query = parseContract(ListMessagesQuery, input);
    return this.db.transaction(async (tx) => {
      const row = await this.store.load(tx, conversationId, userId);
      const view = await this.store.view(tx, row, userId);
      if (query.beforeSeq !== undefined)
        return this.visibleHistory(tx, row, view, userId, query.beforeSeq, query.limit);
      const after = query.afterSeq;
      const before = query.beforeSeq;
      if (
        (after !== undefined && !Number.isSafeInteger(after)) ||
        (before !== undefined && !Number.isSafeInteger(before))
      )
        throw new AppError('bad_request', '消息游标不正确');
      const forward = after !== undefined;
      const from = forward
        ? after + 1
        : Math.max(1, Math.min(row.lastSeq, (before ?? row.lastSeq + 1) - 1) - query.limit + 1);
      const through = forward
        ? Math.min(row.lastSeq, after + query.limit)
        : Math.min(row.lastSeq, (before ?? row.lastSeq + 1) - 1);
      if (from > through)
        return MessagePage.parse({
          items: [],
          hasMore: false,
          coverage: { fromSeq: 0, throughSeq: 0, excludedRanges: [] },
        });
      const rows = await tx.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, row.id),
            gt(messages.seq, from - 1),
            lt(messages.seq, through + 1),
          ),
        )
        .orderBy(asc(messages.seq));
      if (rows.length !== through - from + 1)
        throw new AppError('internal_error', '消息记录不完整');
      const excludedRanges: NonNullable<MessagePage['coverage']>['excludedRanges'] = [];
      const items: Message[] = [];
      for (const message of rows) {
        const reason =
          message.seq <= view.state.clearedThroughSeq
            ? 'cleared'
            : view.hidden.has(message.id)
              ? 'hidden'
              : null;
        if (reason) {
          const previous = excludedRanges.at(-1);
          if (previous?.reason === reason && previous.throughSeq + 1 === message.seq)
            previous.throughSeq = message.seq;
          else excludedRanges.push({ fromSeq: message.seq, throughSeq: message.seq, reason });
        } else items.push(await this.store.message(tx, row, message, view));
      }
      return MessagePage.parse({
        items,
        hasMore: forward ? through < row.lastSeq : from > 1,
        coverage: { fromSeq: from, throughSeq: through, excludedRanges },
      });
    });
  }
  /** 手动历史按可见消息取一批；隐藏区间只扫描序号，不解密或恢复隐藏正文。 */
  private async visibleHistory(
    tx: DbTx,
    row: ConversationRow,
    view: MessageView,
    userId: string,
    before: number,
    limit: number,
  ): Promise<MessagePage> {
    const floor = view.state.clearedThroughSeq;
    const through = Math.min(row.lastSeq, before - 1);
    if (through <= floor)
      return MessagePage.parse({
        items: [],
        hasMore: false,
        coverage: { fromSeq: 0, throughSeq: 0, excludedRanges: [] },
      });
    const candidates = await tx.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, row.id),
          gt(messages.seq, floor),
          lt(messages.seq, through + 1),
          notExists(
            tx.db
              .select({ id: hiddenMessages.messageId })
              .from(hiddenMessages)
              .where(
                and(eq(hiddenMessages.userId, userId), eq(hiddenMessages.messageId, messages.id)),
              ),
          ),
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(limit + 1);
    const hasMore = candidates.length > limit;
    const selected = candidates.slice(0, limit).reverse();
    const from = hasMore ? selected[0]!.seq : floor + 1;
    const scanned = await tx.db
      .select({ id: messages.id, seq: messages.seq })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, row.id),
          gt(messages.seq, from - 1),
          lt(messages.seq, through + 1),
        ),
      )
      .orderBy(asc(messages.seq));
    if (scanned.length !== through - from + 1)
      throw new AppError('internal_error', '消息记录不完整');
    const items: Message[] = [];
    for (const message of selected) items.push(await this.store.message(tx, row, message, view));
    // 手动历史用最老可见消息作下一页游标，不推进afterSeq同步边界。
    // 契约允许不带coverage：不能把上千隐藏seq塞进最多200的同步覆盖证明。
    return MessagePage.parse({ items, hasMore });
  }
  async stateForUser(tx: DbTx, userId: string, conversationId: string) {
    const [state] = await tx.db
      .select()
      .from(userConversationStates)
      .where(
        and(
          eq(userConversationStates.conversationId, conversationId),
          eq(userConversationStates.userId, userId),
        ),
      );
    if (!state) throw new AppError('not_conversation_member', '不能访问此会话');
    return state;
  }
}
