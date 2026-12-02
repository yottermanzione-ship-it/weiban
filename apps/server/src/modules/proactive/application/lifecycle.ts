import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { ChatReadPort, ContactsReadPort } from '@weiban/contracts';
import { and, eq, count } from 'drizzle-orm';
import {
  CHARACTER_PURGE_REGISTRY,
  DATABASE,
  EVENT_BUS,
  JOB_QUEUE,
  USER_DATA_REGISTRY,
  type CharacterPurgeRegistry,
  type Database,
  type DbTx,
  type EventBus,
  type JobQueue,
  type UserDataRegistry,
} from '../../../platform/index.js';
import { CHAT_READ_PORT } from '../../chat/index.js';
import { CONTACTS_READ_PORT } from '../../contacts/index.js';
import { dailyEvents, proactivePendingReply, proactiveSentLog } from '../infra/db/schema.js';
import { ProactiveGuards } from './guards.js';
import { DailyEventService } from './daily-event.service.js';
import { ProactiveMessageService } from './proactive-message.service.js';

@Injectable()
export class ProactiveLifecycle implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(JOB_QUEUE) private readonly jobs: JobQueue,
    @Inject(USER_DATA_REGISTRY) private readonly registry: UserDataRegistry,
    @Inject(CHARACTER_PURGE_REGISTRY) private readonly purgeRegistry: CharacterPurgeRegistry,
    @Inject(ProactiveGuards) private readonly guards: ProactiveGuards,
    @Inject(DailyEventService) private readonly events: DailyEventService,
    @Inject(ProactiveMessageService) private readonly messages: ProactiveMessageService,
    @Inject(CHAT_READ_PORT) private readonly chat: ChatReadPort,
    @Inject(CONTACTS_READ_PORT) private readonly contacts: ContactsReadPort,
  ) {}
  async onModuleInit(): Promise<void> {
    this.registry.register({
      module: 'proactive',
      purgeUser: (id) => this.purgeUser(id),
      countUserData: (id) => this.countUserData(id),
    });
    this.purgeRegistry.register({
      module: 'proactive',
      purge: (tx, characterId) => this.purgeCharacter(tx, characterId),
    });
    await this.jobs.work('proactive.prune_daily_events', async () => {
      await this.events.pruneOldEvents();
    });
    await this.jobs.schedule('proactive.prune_daily_events', '30 * * * *', { notify: true });
    this.bus.subscribe({
      consumer: 'proactive.on_user_message',
      eventType: 'chat.message_created',
      handle: async (event, tx) => {
        const p = event.payload;
        if (p.conversationType !== 'direct' || p.senderKind !== 'user' || !p.senderRefId) return;
        // 普通聊天绝大多数没有主动消息待回复，避免为每条消息读取会话/账号/关系并加锁。
        const [pending] = await tx.db
          .select({ userId: proactivePendingReply.userId })
          .from(proactivePendingReply)
          .where(eq(proactivePendingReply.userId, p.senderRefId))
          .limit(1);
        if (!pending) return;
        // T-20261104f：在本事务里读参与者（不锁会话行），之后才拿主动消息的用户锁和联系人版本（kernel.md「事务与端口」）。
        const participants = await this.chat.getParticipants(p.conversationId, tx);
        const character = participants.find((v) => v.kind === 'character');
        const user = participants.find((v) => v.kind === 'user' && v.refId === p.senderRefId);
        if (!character || !user) return;
        await this.guards.lock(tx, user.refId);
        const epoch = await this.contacts.getActiveContactEpoch(user.refId, character.refId, tx);
        if (!epoch || new Date(event.occurredAt) < new Date(epoch.acceptAfter)) return;
        await this.messages.markReplied(user.refId, character.refId, tx, event.occurredAt);
      },
    });
    this.bus.subscribe({
      consumer: 'proactive.on_contact_purged',
      eventType: 'contacts.contact_purged',
      handle: async (event, tx) => {
        const { userId, characterId } = event.payload;
        await this.guards.lock(tx, userId);
        if (await this.contacts.getActiveContactEpoch(userId, characterId, tx)) return;
        await this.purge(tx, userId, characterId);
      },
    });
    this.bus.subscribe({
      consumer: 'proactive.on_contact_reset',
      eventType: 'contacts.contact_reset',
      handle: async (event, tx) => {
        // 重置角色：联系人仍在，epoch 守卫会跳过清理，直接删单对账本。
        const { userId, characterId } = event.payload;
        await this.guards.lock(tx, userId);
        await this.purge(tx, userId, characterId);
      },
    });
  }
  async purgeUser(userId: string): Promise<number> {
    return this.db.transaction(async (tx) => {
      await this.guards.lock(tx, userId);
      return this.purge(tx, userId);
    });
  }
  async countUserData(userId: string): Promise<number> {
    let total = 0;
    for (const table of [dailyEvents, proactivePendingReply, proactiveSentLog]) {
      const [row] = await this.db.db
        .select({ n: count() })
        .from(table)
        .where(eq(table.userId, userId));
      total += Number(row?.n ?? 0);
    }
    return total;
  }
  /** 后台彻底删除角色：所有用户下该角色的日报、发送账本、待回复。 */
  private async purgeCharacter(tx: DbTx, characterId: string): Promise<void> {
    await tx.query('DELETE FROM proactive.daily_events WHERE character_id = $1', [characterId]);
    // 别的角色的日报里「当天和谁在一起」也指向这个角色：日报属于用户自己的记录，保留正文，
    // 只清掉已不存在的同行角色引用（with_character_id 可空），不留下悬空 id。
    await tx.query(
      'UPDATE proactive.daily_events SET with_character_id = NULL WHERE with_character_id = $1',
      [characterId],
    );
    await tx.query('DELETE FROM proactive.proactive_sent_log WHERE character_id = $1', [
      characterId,
    ]);
    await tx.query('DELETE FROM proactive.proactive_pending_reply WHERE character_id = $1', [
      characterId,
    ]);
  }

  private async purge(tx: DbTx, userId: string, characterId?: string): Promise<number> {
    let total = 0;
    for (const table of [dailyEvents, proactivePendingReply, proactiveSentLog]) {
      const result = await tx.db
        .delete(table)
        .where(
          and(
            eq(table.userId, userId),
            characterId ? eq(table.characterId, characterId) : undefined,
          ),
        );
      total += result.rowCount ?? 0;
    }
    return total;
  }
}
