import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  Conversation,
  GROUP_MEMBER_LIMIT,
  Id,
  Message,
  MessageContent,
  microsToPoints,
  UserConversationState,
  type ContentScope,
  type IdentityAccountStatusPort,
} from '@weiban/contracts';
import {
  AppError,
  ENVELOPE_CRYPTO,
  parseContract,
  type DbTx,
  type EnvelopeCrypto,
} from '../../../platform/index.js';
import { IDENTITY_ACCOUNT_STATUS_PORT } from '../../identity/index.js';
import { verifyUpdateBatchOwner } from '../../realtime/index.js';
import {
  conversations,
  hiddenMessages,
  messages,
  participants,
  userConversationStates,
} from '../infra/db/schema.js';
export type ConversationRow = typeof conversations.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type ParticipantRow = typeof participants.$inferSelect;
export interface MessageView {
  userId: string | null;
  state: UserConversationState;
  hidden: Set<string>;
  scopes: ContentScope[];
}

export const emptyState: UserConversationState = {
  pinned: false,
  muted: false,
  hidden: false,
  clearedThroughSeq: 0,
  readSeq: 0,
  markedUnread: false,
  backgroundMediaId: null,
};
export const previewText = (text: string): string =>
  text.slice(0, 100).replace(/[\uD800-\uDBFF]$/u, '');
/** 3.25：会话列表里私密模式消息的摘要（契约 MessagePreview）。 */
export const PRIVATE_MESSAGE_PREVIEW = '[私密消息]';

@Injectable()
export class ChatStore {
  constructor(
    @Inject(ENVELOPE_CRYPTO) private readonly crypto: EnvelopeCrypto,
    @Inject(IDENTITY_ACCOUNT_STATUS_PORT) private readonly accounts: IdentityAccountStatusPort,
  ) {}

  async requireActive(tx: DbTx, userId: string): Promise<void> {
    parseContract(Id, userId);
    if ((await this.accounts.getAccountStatus(userId, tx)) !== 'active')
      throw new AppError('unauthenticated', '账号已失效');
  }
  async load(
    tx: DbTx,
    conversationId: string,
    userId?: string,
    mode?: 'user_batch',
  ): Promise<ConversationRow> {
    parseContract(Id, conversationId);
    const [row] = await tx.db
      .select()
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .for('update');
    if (!row) throw new AppError('not_found', '会话不存在');
    if (userId && row.ownerUserId !== userId)
      throw new AppError('not_conversation_member', '不能访问此会话');
    if (mode === 'user_batch') await verifyUpdateBatchOwner(tx, row.ownerUserId, this.accounts);
    else await this.requireActive(tx, row.ownerUserId);
    return row;
  }
  async view(
    tx: DbTx,
    row: ConversationRow,
    userId: string | null,
    scopes: ContentScope[] = ['normal', 'adult'],
  ): Promise<MessageView> {
    let state: UserConversationState = { ...emptyState };
    const hidden = new Set<string>();
    if (userId) {
      const [stored] = await tx.db
        .select()
        .from(userConversationStates)
        .where(
          and(
            eq(userConversationStates.conversationId, row.id),
            eq(userConversationStates.userId, userId),
          ),
        );
      if (!stored) throw new AppError('not_conversation_member', '不能访问此会话');
      state = UserConversationState.parse(stored);
      const rows = await tx.db
        .select({ id: hiddenMessages.messageId })
        .from(hiddenMessages)
        .innerJoin(messages, eq(messages.id, hiddenMessages.messageId))
        .where(and(eq(hiddenMessages.userId, userId), eq(messages.conversationId, row.id)));
      for (const hiddenRow of rows) hidden.add(hiddenRow.id);
    }
    if (row.trialExpiresAt) state.hidden = true;
    return { userId, state, hidden, scopes };
  }
  async content(
    tx: DbTx,
    row: ConversationRow,
    message: MessageRow,
  ): Promise<MessageContent | null> {
    if (message.status === 'recalled' || !message.contentCiphertext) return null;
    const plain = await this.crypto.open(
      row.ownerUserId,
      `chat:message:${message.id}`,
      message.contentCiphertext,
      tx,
    );
    try {
      return MessageContent.parse(JSON.parse(plain.toString('utf8')));
    } finally {
      plain.fill(0);
    }
  }
  /** 同一页共用一次 DEK 读取，每条密文仍使用自己的 AAD；撤回消息不解封。 */
  async messageContents(
    tx: DbTx,
    userId: string,
    rows: Pick<MessageRow, 'id' | 'status' | 'contentCiphertext'>[],
  ): Promise<Map<string, MessageContent>> {
    const ids: string[] = [];
    const encrypted = rows.flatMap((m) => {
      if (m.status === 'recalled' || !m.contentCiphertext) return [];
      ids.push(m.id);
      return [{ aad: `chat:message:${m.id}`, sealed: m.contentCiphertext }];
    });
    if (!encrypted.length) return new Map();
    const plains = await this.crypto.openMany(userId, encrypted, tx);
    try {
      return new Map(
        plains.map((plain, i) => [
          ids[i]!,
          MessageContent.parse(JSON.parse(plain.toString('utf8'))),
        ]),
      );
    } finally {
      plains.forEach((plain) => plain.fill(0));
    }
  }
  async message(
    tx: DbTx,
    row: ConversationRow,
    stored: MessageRow,
    view: MessageView,
    pageContent?: MessageContent | null,
  ): Promise<Message> {
    let quote: Message['quote'] = null;
    if (stored.quoteMessageId && stored.status !== 'recalled') {
      const [source] = await tx.db
        .select()
        .from(messages)
        .where(and(eq(messages.id, stored.quoteMessageId), eq(messages.conversationId, row.id)));
      if (source) {
        let preview: string | null = null;
        if (
          source.status !== 'recalled' &&
          source.seq > view.state.clearedThroughSeq &&
          !view.hidden.has(source.id) &&
          (source.scope === 'normal' || stored.scope === 'adult') &&
          view.scopes.includes(source.scope as ContentScope)
        ) {
          const content = await this.content(tx, row, source);
          if (content?.type === 'text') preview = previewText(content.text);
          else if (content) preview = '[消息]';
        }
        quote = { messageId: source.id, seq: source.seq, preview };
      }
    }
    return Message.parse({
      messageId: stored.id,
      conversationId: row.id,
      seq: stored.seq,
      senderParticipantId: stored.senderParticipantId,
      senderKind: stored.senderKind,
      content: pageContent === undefined ? await this.content(tx, row, stored) : pageContent,
      quote,
      status: stored.status,
      scope: stored.scope,
      ...(stored.labels?.length ? { labels: stored.labels } : {}),
      clientMsgId: view.userId && stored.senderKind === 'user' ? stored.clientMsgId : null,
      createdAt: stored.createdAt.toISOString(),
      recalledAt: stored.recalledAt?.toISOString() ?? null,
      ...(stored.actionId && stored.actionChosenAt
        ? {
            actionChoice: {
              actionId: stored.actionId,
              chosenAt: stored.actionChosenAt.toISOString(),
            },
          }
        : {}),
      ...(stored.chargedMicros !== null && stored.chargedMicros !== undefined
        ? {
            pointsCost: microsToPoints(stored.chargedMicros),
            usageRecordId: stored.usageRecordId,
          }
        : {}),
    });
  }
  async conversation(tx: DbTx, row: ConversationRow): Promise<Conversation> {
    const [conversation] = await this.conversationBatch(tx, row.ownerUserId, [row]);
    return conversation!;
  }

  /** 合批发送前读取一次会话未读数（用户自己发消息不改变未读数，批内各气泡可直接复用）。 */
  async unreadCount(
    tx: DbTx,
    row: ConversationRow,
    userId: string,
    ownerParticipantId: string,
    view: MessageView,
  ): Promise<number> {
    const floorSeq = Math.max(view.state.clearedThroughSeq, view.state.readSeq);
    const result = await tx.query<{ unread: number }>(
      `SELECT count(*)::int AS unread
         FROM chat.messages m
        WHERE m.conversation_id = $1
          AND m.seq > $2
          AND m.sender_participant_id <> $3
          AND NOT EXISTS (
            SELECT 1 FROM chat.hidden_messages h
             WHERE h.message_id = m.id AND h.user_id = $4
          )`,
      [row.id, floorSeq, ownerParticipantId, userId],
    );
    return Number(result.rows[0]?.unread ?? 0);
  }

  /** 用刚写入的最新消息和批内已缓存的参与者/状态直接组装 Conversation，免去重查数据库与重复解密。 */
  buildConversation(
    row: ConversationRow,
    state: UserConversationState,
    members: ParticipantRow[],
    lastStored: LatestMessage,
    lastContent: MessageContent,
    unreadCount: number,
  ): Conversation {
    const nextState = row.trialExpiresAt ? { ...state, hidden: true } : state;
    return conversationValue(
      row,
      nextState,
      members,
      messagePreview(lastStored, lastContent),
      unreadCount,
    );
  }

  /** 调用方已锁定会话行，列表与单会话同步共用可见性、预览和未读规则。 */
  async conversationBatch(
    tx: DbTx,
    userId: string,
    rows: ConversationRow[],
  ): Promise<Conversation[]> {
    if (!rows.length) return [];
    if (rows.some((row) => row.ownerUserId !== userId))
      throw new AppError('not_conversation_member', '不能访问此会话');
    const ids = rows.map((row) => row.id);
    // 单会话可用 (message_id, user_id) 主键逐条检查。列表共用同一用户的非空主键集合。
    const notHidden =
      rows.length === 1
        ? sql`NOT EXISTS (SELECT 1 FROM chat.hidden_messages h WHERE h.message_id=m.id AND h.user_id=${userId})`
        : sql`m.id NOT IN (SELECT h.message_id FROM chat.hidden_messages h WHERE h.user_id=${userId})`;
    const visible = sql`m.conversation_id = ${userConversationStates.conversationId}
      AND m.seq > ${userConversationStates.clearedThroughSeq}
      AND ${notHidden}`;
    const summaries = await tx.db
      .select({
        state: userConversationStates,
        owner: participants.id,
        lastId: sql<string | null>`(SELECT m.id FROM chat.messages m WHERE ${visible}
          ORDER BY m.seq DESC LIMIT 1)`,
        unread: sql<number>`(SELECT count(*)::int FROM chat.messages m WHERE ${visible}
          AND m.seq > ${userConversationStates.readSeq} AND m.sender_participant_id <> ${participants.id})`,
      })
      .from(userConversationStates)
      .leftJoin(
        participants,
        and(
          eq(participants.conversationId, userConversationStates.conversationId),
          eq(participants.kind, 'user'),
          eq(participants.refId, userConversationStates.userId),
        ),
      )
      .where(
        and(
          eq(userConversationStates.userId, userId),
          inArray(userConversationStates.conversationId, ids),
        ),
      );

    const memberRows = await tx.db
      .select()
      .from(participants)
      .where(inArray(participants.conversationId, ids))
      .orderBy(participants.joinedAt, participants.id);
    const membersByConversation = new Map<string, ParticipantRow[]>();
    for (const member of memberRows) {
      const group = membersByConversation.get(member.conversationId);
      if (group) group.push(member);
      else membersByConversation.set(member.conversationId, [member]);
    }
    const lastIds = summaries.flatMap(({ lastId }) => (lastId ? [lastId] : []));
    const previews = lastIds.length
      ? await tx.db
          .select({
            id: messages.id,
            seq: messages.seq,
            senderParticipantId: messages.senderParticipantId,
            senderKind: messages.senderKind,
            status: messages.status,
            scope: messages.scope,
            createdAt: messages.createdAt,
            // 私密和撤回摘要是固定文案，省去读取并解密正文。
            contentCiphertext: sql<Buffer | null>`CASE WHEN ${messages.scope}='normal' AND ${messages.status}='normal'
        THEN ${messages.contentCiphertext} END`,
          })
          .from(messages)
          .where(inArray(messages.id, lastIds))
      : [];
    const contents = await this.messageContents(tx, userId, previews);
    const previewsById = new Map(
      previews.map((m) => [m.id, messagePreview(m, contents.get(m.id))]),
    );
    const summaryById = new Map(summaries.map((s) => [s.state.conversationId, s]));
    return rows.map((row) => {
      const summary = summaryById.get(row.id);
      if (!summary) throw new AppError('not_conversation_member', '不能访问此会话');
      if (!summary.owner) throw new AppError('internal_error', '会话状态不完整');
      const state = UserConversationState.parse(summary.state);
      if (row.trialExpiresAt) state.hidden = true;
      const members = membersByConversation.get(row.id) ?? [];
      const lastMessage = summary.lastId ? (previewsById.get(summary.lastId) ?? null) : null;
      return conversationValue(row, state, members, lastMessage, summary.unread);
    });
  }
}

type LatestMessage = Pick<
  MessageRow,
  'id' | 'seq' | 'senderParticipantId' | 'senderKind' | 'scope' | 'status' | 'createdAt'
>;

function messagePreview(
  last: LatestMessage,
  content: MessageContent | undefined,
): NonNullable<Conversation['lastMessage']> {
  const text =
    last.status === 'recalled'
      ? last.senderKind === 'user'
        ? '你撤回了一条消息'
        : '对方撤回了一条消息'
      : last.scope === 'adult'
        ? PRIVATE_MESSAGE_PREVIEW
        : content?.type === 'text' ||
            (content?.type === 'action_card' && content.cardKind === 'pet_visit')
          ? previewText(content.text)
          : content?.type === 'nudge'
            ? '[拍一拍]'
            : content?.type === 'system' && content.code === 'contact_accepted'
              ? '通过了你的好友申请'
              : content?.type === 'contact_card'
                ? previewText(`[名片] ${content.name}`)
                : content?.type === 'system'
                  ? systemPreview(content.code, content.params)
                  : '[消息]';
  return {
    messageId: last.id,
    seq: last.seq,
    senderParticipantId: last.senderParticipantId,
    text,
    createdAt: last.createdAt.toISOString(),
  };
}

function conversationValue(
  row: ConversationRow,
  state: UserConversationState,
  members: ParticipantRow[],
  lastMessage: Conversation['lastMessage'],
  unreadCount: number,
): Conversation {
  const active = members.filter((p) => !p.leftAt);
  const former = members.filter((p) => p.leftAt);
  return Conversation.parse({
    conversationId: row.id,
    type: row.type,
    title: row.title,
    participants: active.map((p) => ({
      participantId: p.id,
      kind: p.kind,
      refId: p.refId,
      joinedAt: p.joinedAt.toISOString(),
    })),
    contentScope: row.contentScope,
    lastSeq: row.lastSeq,
    lastMessage,
    state,
    unreadCount,
    peerReadSeq:
      row.type === 'direct'
        ? (members.find((p) => p.kind === 'character' || p.kind === 'official')?.readSeq ?? 0)
        : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    group:
      row.type === 'group'
        ? {
            createdByCharacterId: row.createdByCharacterId,
            titleCustomized: row.titleCustomized,
            avatarMediaId: row.groupAvatarMediaId ?? null,
            memberLimit: GROUP_MEMBER_LIMIT,
            formerParticipants: former.map((p) => ({
              participantId: p.id,
              kind: p.kind,
              refId: p.refId,
              joinedAt: p.joinedAt.toISOString(),
            })),
          }
        : null,
  });
}

/** 群系统提示在会话列表里的摘要（客户端按 code 渲染正文，这里只给列表一个可读的文字）。 */
function systemPreview(code: string, params: Record<string, string | number | boolean>): string {
  const name = typeof params.name === 'string' ? params.name : '';
  const names = typeof params.names === 'string' ? params.names : name;
  switch (code) {
    case 'group_created':
      return '你发起了群聊';
    case 'group_invited_by_character':
      return `${name}邀请你加入了群聊`;
    case 'member_joined':
      return `${names}加入了群聊`;
    case 'member_removed':
      return `你将${names}移出了群聊`;
    case 'member_left':
      return `${name}退出了群聊`;
    case 'group_renamed':
      return typeof params.title === 'string' ? `群名已改为「${params.title}」` : '修改了群名';
    default:
      return '[系统消息]';
  }
}
