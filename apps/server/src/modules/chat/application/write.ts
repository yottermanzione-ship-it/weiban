import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  ClientMsgId,
  REPLY_QUIET_MS,
  ForwardSnapshotContent,
  ForwardedRecordContent,
  Id,
  MessageContent,
  type Message,
  type AiStickerFrequency,
  type MediaMetadata,
  type PostMessageInput,
  type PostMessageError,
  type PortResult,
  type IdentityReadPort,
  type PolicyPort,
  type SyncPort,
} from '@weiban/contracts';
import {
  AppError,
  CLOCK,
  ENVELOPE_CRYPTO,
  OUTBOX,
  newId,
  parseContract,
  type Clock,
  type DbTx,
  type EnvelopeCrypto,
  type Outbox,
} from '../../../platform/index.js';
import { POLICY_PORT } from '../../policy/index.js';
import { IDENTITY_READ_PORT } from '../../identity/index.js';
import {
  MEDIA_READ_PORT,
  MEDIA_SYSTEM_PORT,
  MEDIA_STICKER_CHECK,
  type MediaReadPort,
  type MediaStickerCheck,
  type MediaSystemPort,
} from '../../media/index.js';
import { SYNC_PORT } from '../../realtime/index.js';
import {
  conversations,
  messages,
  participants,
  userConversationStates,
} from '../infra/db/schema.js';
import {
  ChatStore,
  type ConversationRow,
  type MessageRow,
  type MessageView,
  type ParticipantRow,
} from './store.js';
import { CHAT_PET_VISIT_READ, type ChatPetVisitRead } from '../tokens.js';

import { allowStickerDelivery, writeStickerOptions } from './sticker-preferences.js';
import {
  isStandaloneStickerReduction,
  mentionsSendingOtherMedia,
  stickerFeedback,
} from '../../../platform/sticker-feedback.js';

const LABEL_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

/** 去重、排序、过滤非法值；最多 8 个。chat 不理解标签含义，只负责存与下发。 */
export function normalizeLabels(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const set = new Set<string>();
  for (const v of input) if (typeof v === 'string' && LABEL_PATTERN.test(v)) set.add(v);
  return [...set].sort().slice(0, 8);
}

export interface PrefetchedUserMedia {
  chatImages: Record<string, MediaMetadata>;
  chatVoices: Record<string, MediaMetadata>;
}

/** 同一事务合批写路径共享的会话上下文，避免逐气泡重复查询同一发送者/状态/隐藏集/幂等键/成员。 */
export interface ChatBatchWriteContext {
  sender: ParticipantRow;
  view: MessageView;
  members: ParticipantRow[];
  unreadCount: number;
  existingByClientMsgId: Map<string, MessageRow>;
  stateHiddenSynced: boolean;
}

@Injectable()
export class ChatWriteService {
  constructor(
    @Inject(POLICY_PORT) private readonly policy: PolicyPort,
    @Inject(ChatStore) private readonly store: ChatStore,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENVELOPE_CRYPTO) private readonly crypto: EnvelopeCrypto,
    @Inject(OUTBOX) private readonly outbox: Outbox,
    @Inject(SYNC_PORT) private readonly sync: SyncPort,
    @Inject(MEDIA_SYSTEM_PORT) private readonly media: MediaSystemPort,
    @Inject(MEDIA_STICKER_CHECK) private readonly stickers: MediaStickerCheck,
    @Inject(MEDIA_READ_PORT) private readonly mediaRead: MediaReadPort,
    @Inject(IDENTITY_READ_PORT) private readonly identity: IdentityReadPort,
    @Inject(CHAT_PET_VISIT_READ) private readonly petVisit: ChatPetVisitRead,
  ) {}
  async post(
    tx: DbTx,
    row: ConversationRow,
    input: PostMessageInput,
    senderKind?: 'system',
    prefetched?: PrefetchedUserMedia,
    batch?: ChatBatchWriteContext,
  ): Promise<PortResult<Message, PostMessageError>> {
    return this.write(tx, row, input, senderKind, false, prefetched, undefined, batch);
  }
  /** Only the server source-ID forwarding service calls this. Never exposed through sendMessage. */
  async postForward(tx: DbTx, row: ConversationRow, input: PostMessageInput) {
    const content =
      input.content.type === 'forwarded_record'
        ? ForwardedRecordContent.parse(input.content)
        : ForwardSnapshotContent.parse(input.content);
    const items =
      content.type === 'forwarded_record' ? content.items.map((i) => i.content) : [content];
    const uniqueIds = [
      ...new Set(
        items.flatMap((item) =>
          item.type === 'image' || item.type === 'voice' || item.type === 'sticker'
            ? [item.mediaId.toLowerCase()]
            : item.type === 'link' && item.coverMediaId
              ? [item.coverMediaId.toLowerCase()]
              : [],
        ),
      ),
    ];
    const forwardMeta = new Map<string, Pick<MediaMetadata, 'sizeBytes'>>();
    if (uniqueIds.length) {
      if (this.mediaRead.getMediaMetadataMany) {
        const found = await this.mediaRead.getMediaMetadataMany(row.ownerUserId, uniqueIds, tx);
        for (const id of uniqueIds) {
          const meta = found[id];
          if (!meta) throw new AppError('not_found', '找不到媒体');
          forwardMeta.set(id, meta);
        }
      } else {
        for (const id of uniqueIds) {
          const meta = this.mediaRead.getMediaMetadata
            ? await this.mediaRead.getMediaMetadata(row.ownerUserId, id, tx)
            : await this.mediaRead.getMedia(row.ownerUserId, id, tx);
          forwardMeta.set(id, meta);
        }
      }
    }
    return this.write(tx, row, { ...input, content }, undefined, true, undefined, forwardMeta);
  }
  private async write(
    tx: DbTx,
    row: ConversationRow,
    input: PostMessageInput,
    senderKind: 'system' | undefined,
    verifiedForward: boolean,
    prefetched?: PrefetchedUserMedia,
    forwardMeta?: ReadonlyMap<string, Pick<MediaMetadata, 'sizeBytes'>>,
    batch?: ChatBatchWriteContext,
  ): Promise<PortResult<Message, PostMessageError>> {
    let content = parseContract(MessageContent, input.content);
    // labels 只接受服务器端发送方传入（participant 端口）；用户经 HTTP / WebSocket 发送时由 user.ts 构造输入，不会带上。
    const labels = normalizeLabels(input.labels);
    const idempotencyKey = input.idempotencyKey;
    if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9:_-]{1,200}$/.test(idempotencyKey))
      throw new AppError('bad_request', '消息幂等键不正确');
    parseContract(Id, input.senderParticipantId);
    if (row.archivedAt)
      return { ok: false, error: 'not_conversation_member', message: '请先重新添加好友' };
    if (row.trialExpiresAt && row.trialExpiresAt <= this.clock.now())
      return { ok: false, error: 'not_conversation_member', message: '这次试聊已结束' };
    if (
      batch &&
      (batch.sender.id !== input.senderParticipantId ||
        batch.sender.conversationId !== row.id ||
        batch.sender.refId !== row.ownerUserId)
    )
      throw new AppError('not_conversation_member', '批次发送者与会话不匹配');
    const sender = batch
      ? batch.sender
      : (
          await tx.db
            .select()
            .from(participants)
            .where(
              and(
                eq(participants.id, input.senderParticipantId),
                eq(participants.conversationId, row.id),
              ),
            )
        )[0];
    if (sender?.kind === 'user') parseContract(ClientMsgId, idempotencyKey);
    // 已退出 / 被移出群的角色不能再发言（幂等重试也不行，避免迟到的 AI 回复进群）。
    if (sender?.leftAt)
      return { ok: false, error: 'not_conversation_member', message: '发送者已不在此群聊中' };
    const system = senderKind === 'system' && input.senderParticipantId === row.systemParticipantId;
    if (!sender && !system)
      return { ok: false, error: 'not_conversation_member', message: '发送者不在此会话中' };
    if ((content.type === 'system') !== system)
      return { ok: false, error: 'invalid_content', message: '不能以该身份发送系统消息' };
    const petVisitCard =
      content.type === 'action_card' && content.cardKind === 'pet_visit' ? content : null;
    if (
      petVisitCard &&
      (row.type !== 'direct' ||
        row.contentScope !== 'normal' ||
        row.trialExpiresAt ||
        row.officialIdentityKey ||
        !row.characterId ||
        sender?.kind !== 'character' ||
        sender.refId !== row.characterId ||
        petVisitCard.ref?.kind !== 'pet' ||
        !Id.safeParse(petVisitCard.ref.id).success ||
        petVisitCard.actions.length !== 1 ||
        petVisitCard.actions[0]?.actionId !== 'visit')
    )
      return { ok: false, error: 'invalid_content', message: '宠物邀请只能发送到对应的日常私聊' };
    const view = batch?.view ?? (await this.store.view(tx, row, row.ownerUserId));
    const existing = batch
      ? batch.existingByClientMsgId.get(idempotencyKey)
      : (
          await tx.db
            .select()
            .from(messages)
            .where(
              and(
                eq(messages.conversationId, row.id),
                eq(messages.senderParticipantId, input.senderParticipantId),
                eq(messages.clientMsgId, idempotencyKey),
              ),
            )
        )[0];
    if (existing) {
      // A completed forward returns its atomic receipt before entering writer. An occupied
      // derived key here therefore belongs to another send, never pretend it is this forward.
      if (verifiedForward)
        return {
          ok: false,
          error: 'invalid_content',
          message: '转发请求编号已被占用，请重新选择消息发起转发',
        };
      const value = await this.store.message(tx, row, existing, view);
      // 幂等重试只确认原消息，不能借旧键取回本人已隐藏/清空的正文。
      if (existing.seq <= view.state.clearedThroughSeq || view.hidden.has(existing.id)) {
        value.content = null;
        value.quote = null;
      }
      return { ok: true, value };
    }
    // 清空和发送由同一把会话行锁排序。重置不换好友关系版本，旧消息的回复不能跨过清空位置。
    if (
      row.type === 'direct' &&
      sender?.kind === 'character' &&
      input.replyToUserSeq != null &&
      view.state.clearedThroughSeq > 0 &&
      input.replyToUserSeq <= view.state.clearedThroughSeq
    )
      return { ok: false, error: 'invalid_content', message: '本次回复对应的聊天已清空' };
    if (row.type === 'group' && sender?.kind === 'character' && input.replyToUserSeq != null) {
      const { rows: newer } = await tx.query(
        `SELECT 1 FROM chat.messages m WHERE m.conversation_id=$1 AND m.seq>greatest($2::bigint,$3::bigint)
         AND m.sender_kind='user' AND m.status='normal'
         AND NOT EXISTS (SELECT 1 FROM chat.hidden_messages h WHERE h.user_id=$4 AND h.message_id=m.id)
         LIMIT 1`,
        [row.id, input.replyToUserSeq, view.state.clearedThroughSeq, row.ownerUserId],
      );
      if (newer.length)
        return { ok: false, error: 'invalid_content', message: '已有更新的用户发言' };
    }
    if (petVisitCard) {
      if (!input.expectedPetName)
        return { ok: false, error: 'invalid_content', message: '宠物邀请缺少生成时的名字' };
      const pet = await this.petVisit.getActivePetForVisit(row.ownerUserId, sender!.refId, tx);
      if (
        !pet ||
        pet.petId !== petVisitCard.ref?.id ||
        pet.name !== input.expectedPetName ||
        !petVisitCard.text.includes(input.expectedPetName)
      )
        return { ok: false, error: 'invalid_content', message: '邀请对应的宠物已变化' };
    }
    if (
      sender?.kind === 'character' &&
      content.type === 'sticker' &&
      !(await allowStickerDelivery(tx, row.ownerUserId, row.id, idempotencyKey))
    ) {
      return { ok: false, error: 'ai_sticker_skipped', message: '已按当前表情包设置跳过附图' };
    }
    let repliesToRoleSticker = false;
    if (content.type === 'nudge') {
      // 参与者主键是 PostgreSQL uuid，批内查找也应接受大小写混用的输入。
      const targetId = content.targetParticipantId.toLowerCase();
      const target = batch
        ? batch.members.find((p) => p.id === targetId)
        : (
            await tx.db
              .select({ id: participants.id, kind: participants.kind, refId: participants.refId })
              .from(participants)
              .where(
                and(
                  eq(participants.id, content.targetParticipantId),
                  eq(participants.conversationId, row.id),
                ),
              )
          )[0];
      if (!target)
        return { ok: false, error: 'invalid_content', message: '拍一拍目标不在此会话中' };
      // 3.27（H1）：服务器盖上被拍一方的类型和拍一拍后缀快照（客户端传的忽略）；目前只有用户能设后缀。
      const suffix =
        target.kind === 'user'
          ? ((await this.identity.getProfile(target.refId, tx))?.nudgeSuffix ?? '').trim()
          : '';
      content = {
        type: 'nudge',
        targetParticipantId: content.targetParticipantId,
        targetKind:
          target.kind === 'user' ? 'user' : target.kind === 'official' ? 'official' : 'character',
        ...(suffix ? { suffix: suffix.slice(0, 15) } : {}),
      };
    }
    // 3.28（H2）：私密模式只开放文字与图片——用户不能发语音（语音输入），角色也不发语音。
    if (
      row.contentScope === 'adult' &&
      (content.type === 'voice' ||
        (content.type === 'forwarded_record' &&
          content.items.some((item) => item.content.type === 'voice')))
    )
      return {
        ok: false,
        error: 'invalid_content',
        message: '私密模式只支持文字和图片，暂时不能发语音',
      };
    // L5（T-069）：用户发的图片、语音、表情、链接封面必须是本人可用的媒体（MediaSystemPort.canUse）。
    let resolvedImageSizeBytes: number | null = null;
    if (sender?.kind === 'user' && !verifiedForward) {
      if (content.type === 'forwarded_record')
        return { ok: false, error: 'invalid_content', message: '聊天记录只能从真实源消息转发' };
      const check = await this.validateUserMedia(tx, sender.refId, content, prefetched);
      if (check.error) return { ok: false, error: 'invalid_content', message: check.error };
      if (check.sizeBytes !== undefined) resolvedImageSizeBytes = check.sizeBytes;
    }
    let quoteMessageId = input.quoteMessageId;
    if (input.quoteMessageId) {
      parseContract(Id, input.quoteMessageId);
      const [source] = await tx.db
        .select()
        .from(messages)
        .where(and(eq(messages.id, input.quoteMessageId), eq(messages.conversationId, row.id)));
      const byRole = sender?.kind === 'character' && row.type === 'direct';
      if (
        !source ||
        source.status === 'recalled' ||
        source.seq <= view.state.clearedThroughSeq ||
        view.hidden.has(source.id) ||
        (byRole &&
          (source.status !== 'normal' ||
            source.senderKind !== 'user' ||
            source.scope !== 'normal' ||
            row.contentScope !== 'normal' ||
            source.contentType !== 'text' ||
            !!source.labels?.length))
      ) {
        // The source may have disappeared between generation and delivery.
        if (!byRole) return { ok: false, error: 'invalid_content', message: '不能引用此消息' };
        quoteMessageId = undefined;
      } else {
        repliesToRoleSticker =
          source.senderKind === 'character' &&
          source.contentType === 'sticker' &&
          source.scope === 'normal';
      }
    }
    if (row.contentScope === 'adult') {
      const members = batch
        ? batch.members.filter((p) => p.kind === 'character' && !p.leftAt)
        : await tx.db
            .select()
            .from(participants)
            .where(
              and(
                eq(participants.conversationId, row.id),
                eq(participants.kind, 'character'),
                isNull(participants.leftAt),
              ),
            );
      if (!members.length)
        return { ok: false, error: 'invalid_content', message: '该会话不能发送成人范围消息' };
      for (const member of members) {
        const decision = await this.policy.checkAdultGeneration(
          { userId: row.ownerUserId, characterId: member.refId, conversationId: row.id },
          tx,
        );
        if (!decision.allowed)
          return { ok: false, error: 'invalid_content', message: '角色资格已变化，请回到日常模式' };
      }
    }
    // 群聊 @：只保留仍在群里的参与者（SOC-04 第 1 条）；私聊忽略。
    let mentionedParticipantIds: string[] = [];
    if (row.type === 'group' && content.type === 'text' && content.mentions?.length) {
      const active = batch
        ? batch.members.filter((p) => !p.leftAt)
        : await tx.db
            .select({ id: participants.id })
            .from(participants)
            .where(and(eq(participants.conversationId, row.id), isNull(participants.leftAt)));
      const ids = new Set(active.map((p) => p.id));
      mentionedParticipantIds = [...new Set(content.mentions.map((m) => m.toLowerCase()))].filter(
        (m) => ids.has(m),
      );
    }
    // 3.1（积压 ⑲）：图片消息从媒体记录填入字节数（客户端据此判断「添加到表情」是否可用）。
    if (content.type === 'image' && content.sizeBytes == null) {
      const sizeBytes =
        resolvedImageSizeBytes ??
        forwardMeta?.get(content.mediaId.toLowerCase())?.sizeBytes ??
        (await this.imageSize(tx, row.ownerUserId, content.mediaId));
      if (sizeBytes !== null) content = { ...content, sizeBytes };
    }
    const id = newId();
    const at = this.clock.now();
    const [current] = await tx.db
      .update(conversations)
      .set({
        lastSeq: sql`${conversations.lastSeq} + 1`,
        updatedAt: at,
        ...(!system && sender?.kind === 'user' && content.type !== 'call_record'
          ? {
              replyQuietUntil: sql`greatest(${conversations.replyQuietUntil}, ${new Date(at.getTime() + REPLY_QUIET_MS).toISOString()}::timestamptz)`,
            }
          : {}),
      })
      .where(eq(conversations.id, row.id))
      .returning();
    if (!current) throw new AppError('not_found', '会话不存在');
    const encrypted = await this.crypto.seal(
      row.ownerUserId,
      `chat:message:${id}`,
      JSON.stringify(content),
      tx,
    );
    const [stored] = await tx.db
      .insert(messages)
      .values({
        id,
        conversationId: row.id,
        seq: current.lastSeq,
        senderParticipantId: input.senderParticipantId,
        senderKind: system ? 'system' : sender!.kind,
        clientMsgId: idempotencyKey,
        // 升级前已生成、升级后才送达的回复没有来源字段，仍按原消息查证。
        freeChatOnly:
          input.freeChatOnly ??
          (sender?.kind === 'character' &&
          (input.replyToUserSeq != null || idempotencyKey.startsWith('reply:'))
            ? null
            : false),
        contentCiphertext: encrypted,
        quoteMessageId: quoteMessageId ?? null,
        status: 'normal',
        scope: current.contentScope,
        labels: labels.length ? labels : null,
        contentType: content.type,
        createdAt: at,
        recalledAt: null,
        // v3.3：只有角色发言（participant 端口）能带扣费信息
        ...(input.charge && sender?.kind === 'character'
          ? {
              chargedMicros: Math.max(0, Math.round(input.charge.chargedMicros)),
              usageRecordId: input.charge.usageRecordId,
            }
          : {}),
      })
      .returning();
    if (!stored) throw new AppError('internal_error', '消息未能保存');
    if (sender?.kind === 'character') await input.onInserted?.(tx);
    const targetHidden = row.trialExpiresAt !== null;
    if (!batch || !batch.stateHiddenSynced) {
      if (!batch || view.state.hidden !== targetHidden || row.trialExpiresAt !== null) {
        await tx.db
          .update(userConversationStates)
          .set({ hidden: targetHidden })
          .where(eq(userConversationStates.conversationId, row.id));
      }
      if (batch) {
        batch.stateHiddenSynced = true;
        view.state = { ...view.state, hidden: targetHidden };
      }
    }
    batch?.existingByClientMsgId.set(idempotencyKey, stored);
    const value = await this.store.message(tx, current, stored, view, batch ? content : undefined);
    await this.sync.appendUpdate(tx, row.ownerUserId, {
      type: 'message.created',
      data: { message: value },
    });
    const conversation = batch
      ? this.store.buildConversation(
          current,
          view.state,
          batch.members,
          stored,
          content,
          batch.unreadCount,
        )
      : await this.store.conversation(tx, current);
    await this.sync.appendUpdate(tx, row.ownerUserId, {
      type: 'conversation.updated',
      data: { conversation },
    });
    await this.outbox.publish(tx, 'chat.message_created', 'chat', {
      conversationId: row.id,
      conversationType: row.type as 'direct' | 'group',
      messageId: id,
      seq: current.lastSeq,
      senderParticipantId: input.senderParticipantId,
      senderKind: system ? 'system' : (sender!.kind as 'user' | 'character' | 'official'),
      senderRefId: sender?.refId ?? null,
      ...(input.freeChatOnly ? { freeChatOnly: true as const } : {}),
      contentType: content.type,
      scope: current.contentScope as 'normal' | 'adult',
      quoteMessageId: quoteMessageId ?? null,
      mentionedParticipantIds,
      userRecipientIds: [row.ownerUserId],
    });
    if (
      sender?.kind === 'user' &&
      current.contentScope === 'normal' &&
      !current.officialIdentityKey &&
      !verifiedForward &&
      content.type === 'text'
    ) {
      let choice = stickerFeedback(content.text, repliesToRoleSticker);
      if (
        choice === undefined &&
        current.type === 'direct' &&
        current.characterId &&
        !current.trialExpiresAt &&
        !input.quoteMessageId &&
        isStandaloneStickerReduction(content.text) &&
        (await this.canApplyStandaloneStickerReduction(tx, current, view))
      ) {
        choice = 'low';
      }
      const previous = current.previousAiStickerFrequency as AiStickerFrequency | 'inherit' | null;
      const frequency =
        choice === 'undo' ? (previous === 'inherit' ? null : (previous ?? undefined)) : choice;
      if (frequency !== undefined && current.aiStickerFrequency !== frequency) {
        if (choice === 'undo') {
          await tx.query(
            'UPDATE chat.conversations SET ai_sticker_frequency=$2, previous_ai_sticker_frequency=NULL WHERE id=$1',
            [row.id, frequency],
          );
        } else {
          await writeStickerOptions(
            tx,
            { userId: row.ownerUserId, conversationId: row.id },
            { aiStickerFrequency: frequency },
          );
        }
        await this.sync.appendUpdate(tx, row.ownerUserId, {
          type: 'settings.updated',
          data: {
            section: 'companion',
            characterId: row.characterId,
            stickerPreferenceChange: { conversationId: row.id, frequency },
          },
        });
      }
    }
    return { ok: true, value };
  }
  private async canApplyStandaloneStickerReduction(
    tx: DbTx,
    current: ConversationRow,
    view: MessageView,
  ): Promise<boolean> {
    const seq = current.lastSeq - 1;
    if (seq <= view.state.clearedThroughSeq) return true;
    // Optional context must never prevent saving the user's message, even for unreadable old data.
    await tx.query('SAVEPOINT sticker_feedback_context');
    try {
      const [previous] = await tx.db
        .select()
        .from(messages)
        .where(and(eq(messages.conversationId, current.id), eq(messages.seq, seq)));
      if (
        !previous ||
        previous.scope !== 'normal' ||
        previous.status !== 'normal' ||
        previous.labels?.includes('forwarded') ||
        view.hidden.has(previous.id)
      )
        return true;
      if (previous.contentType === 'image' || previous.contentType === 'voice')
        return previous.senderKind !== 'character';
      if (previous.contentType && previous.contentType !== 'text') return true;
      const content = await this.store.content(tx, current, previous);
      if (!content) return false;
      if (content.type === 'text') return !mentionsSendingOtherMedia(content.text);
      return (
        previous.senderKind !== 'character' ||
        (content.type !== 'image' && content.type !== 'voice')
      );
    } catch {
      await tx.query('ROLLBACK TO SAVEPOINT sticker_feedback_context');
      return false;
    } finally {
      await tx.query('RELEASE SAVEPOINT sticker_feedback_context');
    }
  }

  private async imageSize(tx: DbTx, ownerUserId: string, mediaId: string): Promise<number | null> {
    try {
      const meta = this.mediaRead.getMediaMetadata
        ? await this.mediaRead.getMediaMetadata(ownerUserId, mediaId, tx)
        : await this.mediaRead.getMedia(ownerUserId, mediaId, tx);
      return meta.sizeBytes;
    } catch {
      return null;
    }
  }

  private async validateUserMedia(
    tx: DbTx,
    userId: string,
    content: MessageContent,
    prefetched?: PrefetchedUserMedia,
  ): Promise<{ error: string | null; sizeBytes?: number }> {
    switch (content.type) {
      case 'image': {
        if (prefetched) {
          const meta = prefetched.chatImages[content.mediaId.toLowerCase()];
          return meta
            ? { error: null, sizeBytes: meta.sizeBytes }
            : { error: '图片不存在或不能发送' };
        }
        if (this.media.findUsable) {
          const meta = await this.media.findUsable(userId, content.mediaId, ['chat_image'], tx);
          return meta
            ? { error: null, sizeBytes: meta.sizeBytes }
            : { error: '图片不存在或不能发送' };
        }
        return (await this.media.canUse(userId, content.mediaId, ['chat_image'], tx))
          ? { error: null }
          : { error: '图片不存在或不能发送' };
      }
      case 'voice': {
        if (prefetched) {
          return prefetched.chatVoices[content.mediaId.toLowerCase()]
            ? { error: null }
            : { error: '语音不存在或不能发送' };
        }
        return (await this.media.canUse(userId, content.mediaId, ['chat_voice'], tx))
          ? { error: null }
          : { error: '语音不存在或不能发送' };
      }
      case 'sticker':
        return (await this.stickers.canSendSticker(
          userId,
          {
            stickerId: content.stickerId,
            source: content.source,
            mediaId: content.mediaId,
          },
          tx,
        ))
          ? { error: null }
          : { error: '表情不存在或不能发送' };
      case 'link': {
        if (!content.coverMediaId) return { error: null };
        if (prefetched) {
          return prefetched.chatImages[content.coverMediaId.toLowerCase()]
            ? { error: null }
            : { error: '链接封面不存在' };
        }
        return (await this.media.canUse(userId, content.coverMediaId, ['chat_image'], tx))
          ? { error: null }
          : { error: '链接封面不存在' };
      }
      default:
        return { error: null };
    }
  }
}
