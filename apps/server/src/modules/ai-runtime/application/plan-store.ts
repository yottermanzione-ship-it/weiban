import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, count, desc, eq, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import {
  Id,
  REPLY_QUIET_MS,
  Timestamp,
  MODEL_TASK_OUTCOME_PORT,
  type ModelTaskOutcomePort,
  type ChatReplyTriggerReadPort,
  type IdentityAccountStatusPort,
  type SyncPort,
  type Tx,
} from '@weiban/contracts';
import {
  AppError,
  asDbTx,
  CLOCK,
  DATABASE,
  ENVELOPE_CRYPTO,
  JOB_QUEUE,
  LOGGER,
  modelTaskKey,
  newId,
  type Clock,
  type Database,
  type DbTx,
  type EnvelopeCrypto,
  type JobQueue,
  type Logger,
} from '../../../platform/index.js';
import { IDENTITY_ACCOUNT_STATUS_PORT } from '../../identity/index.js';
import { CHAT_REPLY_TRIGGER_READ_PORT } from '../../chat/index.js';
import { SYNC_PORT } from '../../realtime/index.js';
import {
  companionSettings,
  adultBoundaryStates,
  replyPlans,
  memories,
  memoryStates,
  simulationStates,
  dailyEvents,
  moodStates,
  healthCareLedger,
  proactivePlans,
  userChatActivity,
  groupCompanionSettings,
  groupSelfChats,
  groupInvites,
  groupReplyPlans,
} from '../infra/db/schema.js';
import {
  REPLY_WAIT_MAX_MS,
  RETRYABLE_WAIT_FAILURES,
  retryableWait,
} from '../domain/reply-delivery.js';
export const GENERATE_REPLY_JOB = 'ai.generate_reply';
/** T-20261103e：等待中回复的定时巡检。 */
export const SWEEP_WAITING_REPLIES_JOB = 'ai.sweep_waiting_replies';
export type ReplyPlan = typeof replyPlans.$inferSelect;
export function replyModelTaskKey(
  row: ReplyPlan,
  purpose: 'chat_reply' | 'safety_followup' | 'safety_check' = 'chat_reply',
) {
  return modelTaskKey(
    row.userId,
    (purpose === 'chat_reply' ? '' : purpose + ':') + 'reply:' + row.id,
  );
}
export interface EnqueueReply {
  userId: string;
  characterId: string;
  conversationId: string;
  triggerId: string;
  triggerSeq: number;
  kind: 'message' | 'greeting';
  triggeredAt?: string;
}
/** T-066 迁移 0038 的表（都按 user_id 归属）。 */
const T066_TABLES = [
  'summary_refund_jobs',
  'memory_sharing_settings',
  'chat_visits',
  'joint_events',
  'moments_plans',
  'card_referrals',
  // T-072：P-45 静默、来电记录
  'user_quiet_states',
  'call_attempts',
  // T-082：领养提议（一次）、名场面评估记录
  'pet_proposals',
  'moment_card_attempts',
  // T-090：行为规划决策记录
  'planning_decisions',
  'character_self_reports',
  'pending_anniversary_letters',
  'quirk_actions',
  // v5 角色生态 v1（迁移 0109、0110）
  'ecology_settings',
  'ecology_character_settings',
  'ecology_runs',
  'ecology_profiles',
  // H2（迁移 0129）：切出私密模式的整理任务
  'private_digests',
  // H3（迁移 0130）：图片描述存档
  'image_captions',
  'weibo_deliveries',
  'shared_episode_states',
  'shared_episode_months',
  'shared_episodes',
  'call_memory_jobs',
  'group_memory_states',
  // T-20261103j（迁移 0156）：被上游安全策略拦过、不再发给模型的消息登记
  'model_blocked_messages',
] as const;
@Injectable()
export class ReplyPlanStore {
  async replyBatches(
    tx: Tx,
    userId: string,
    characterId: string,
    conversationId: string,
    triggerIds: string[],
  ) {
    const batches = new Map<string, { firstSeq: number | null; lastSeq: number }>();
    if (!triggerIds.length) return batches;
    const rows = await asDbTx(tx)
      .db.select({
        id: replyPlans.triggerId,
        first: replyPlans.batchFirstSeq,
        last: replyPlans.triggerSeq,
      })
      .from(replyPlans)
      .where(
        and(
          eq(replyPlans.userId, userId),
          eq(replyPlans.characterId, characterId),
          eq(replyPlans.conversationId, conversationId),
          eq(replyPlans.kind, 'message'),
          inArray(replyPlans.triggerId, triggerIds),
        ),
      );
    for (const row of rows) batches.set(row.id, { firstSeq: row.first, lastSeq: row.last });
    return batches;
  }

  constructor(
    @Inject(DATABASE) readonly db: Database,
    @Inject(CLOCK) readonly clock: Clock,
    @Inject(ENVELOPE_CRYPTO) readonly crypto: EnvelopeCrypto,
    @Inject(JOB_QUEUE) readonly jobs: JobQueue,
    @Inject(IDENTITY_ACCOUNT_STATUS_PORT) readonly accounts: IdentityAccountStatusPort,
    @Optional() @Inject(LOGGER) readonly logger?: Logger,
    @Optional() @Inject(MODEL_TASK_OUTCOME_PORT) private readonly outcomes?: ModelTaskOutcomePort,
    @Optional() @Inject(SYNC_PORT) private readonly sync?: SyncPort,
    @Optional()
    @Inject(CHAT_REPLY_TRIGGER_READ_PORT)
    private readonly triggers?: ChatReplyTriggerReadPort,
  ) {}
  async receipt(
    tx: DbTx,
    row: ReplyPlan,
    state: Parameters<ModelTaskOutcomePort['record']>[0]['state'],
    reason: string | null,
    usageRecordId?: string | null,
    retryAt?: Date,
    purpose: 'chat_reply' | 'safety_followup' = 'chat_reply',
  ) {
    if (row.kind !== 'message') return;
    await this.outcomes?.record(
      {
        userId: row.userId,
        taskKey: replyModelTaskKey(row, purpose),
        purpose,
        state,
        reason: reason && /^[a-z][a-z0-9_]{0,79}$/.test(reason) ? reason : null,
        usageRecordId: Id.safeParse(usageRecordId).success ? usageRecordId : null,
        retryAt: retryAt?.toISOString(),
      },
      tx,
    );
    if (state !== 'delivered' || row.failure || row.retryEpoch > 0)
      await this.notifyDelivery(tx, row);
  }
  async manualTriggerVisible(row: ReplyPlan, tx: DbTx): Promise<boolean> {
    if (!row.manualRequested) return true;
    const visible = await this.triggers?.visibleReplyTriggers(
      row.userId,
      row.conversationId,
      [row.triggerId],
      tx,
    );
    return visible?.includes(row.triggerId) === true;
  }
  async notifyDelivery(tx: DbTx, row: ReplyPlan) {
    if (row.kind !== 'message') return;
    await this.sync?.appendUpdate(tx, row.userId, {
      type: 'data.changed',
      data: { section: 'reply_delivery', characterId: row.characterId, itemId: row.triggerId },
    });
  }
  async lock(tx: DbTx, userId: string, conversationId?: string): Promise<boolean> {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('ai_runtime:user:' || $1,0))", [
      userId,
    ]);
    if (conversationId)
      await tx.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('ai_runtime:conversation:' || $1,0))",
        [conversationId],
      );
    return (await this.accounts.getAccountStatus(userId, tx)) === 'active';
  }
  replyWindow(userId: string, conversationId: string, tx: DbTx) {
    return this.triggers?.replyWindow(userId, conversationId, tx);
  }
  async retireBeforeRestart(
    tx: DbTx,
    userId: string,
    characterId: string,
    conversationId: string,
    throughSeq: number,
  ) {
    if (!(await this.lock(tx, userId, conversationId)))
      throw new AppError('unauthenticated', '账号已失效');
    const active = await tx.db
      .select({ id: replyPlans.id })
      .from(replyPlans)
      .where(
        and(
          eq(replyPlans.userId, userId),
          eq(replyPlans.characterId, characterId),
          eq(replyPlans.conversationId, conversationId),
          lte(replyPlans.triggerSeq, throughSeq),
          inArray(replyPlans.status, ['queued', 'generating', 'sending', 'waiting']),
        ),
      )
      .for('update');
    for (const plan of active) await this.cancel(plan.id, 'source_unavailable', tx);
  }
  async enqueue(tx: DbTx, input: EnqueueReply): Promise<void> {
    for (const id of [input.userId, input.characterId, input.conversationId, input.triggerId])
      if (!Id.safeParse(id).success) throw new AppError('bad_request', '无效回复任务');
    if (!(await this.lock(tx, input.userId, input.conversationId))) return;
    if (input.triggeredAt && !Timestamp.safeParse(input.triggeredAt).success)
      throw new AppError('bad_request', '无效触发时间');
    const window = await this.replyWindow(input.userId, input.conversationId, tx);
    const floor = window?.clearedThroughSeq ?? 0;
    // 延迟到达的旧好友通过事件也要检查。无序号的旧招呼只有从未清空时有效。
    if (floor > 0 && input.triggerSeq <= floor) return;
    // A new message must never wait behind a deliberate cold-shoulder delay, especially a plea for help.
    if (input.kind === 'message')
      await tx.query(
        `UPDATE ai_runtime.reply_plans SET status='cancelled', input_ciphertext=NULL,
          result_ciphertext=NULL, lease_id=NULL, lease_until=NULL
         WHERE user_id=$1 AND conversation_id=$2 AND next_bubble=0
           AND status IN ('generating','sending') AND id IN (
             SELECT plan_id FROM ai_runtime.quirk_actions WHERE user_id=$1
             AND kind IN ('read_delay','shy_typing')
           )`,
        [input.userId, input.conversationId],
      );
    const dueAt =
      window?.quietUntil ??
      new Date(
        (input.triggeredAt ? Date.parse(input.triggeredAt) : this.clock.nowMs()) +
          (input.kind === 'message' ? REPLY_QUIET_MS : 0),
      );
    const firstSeq =
      window?.latest &&
      window.latest.seq >= input.triggerSeq &&
      window.latest.firstSeq <= input.triggerSeq
        ? window.latest.firstSeq
        : input.triggerSeq;
    if (input.kind === 'message') {
      // The event inbox deduplicates replay. Preserve the first wake/plan ID across a burst.
      const [pending] = await tx.db
        .select({
          id: replyPlans.id,
          triggerSeq: replyPlans.triggerSeq,
          batchFirstSeq: replyPlans.batchFirstSeq,
        })
        .from(replyPlans)
        .where(
          and(
            eq(replyPlans.conversationId, input.conversationId),
            sql`${replyPlans.triggerSeq}>${floor}`,
            eq(replyPlans.kind, 'message'),
            eq(replyPlans.status, 'queued'),
            eq(replyPlans.manualRequested, false),
            eq(replyPlans.retryEpoch, 0),
            isNull(replyPlans.inputCiphertext),
            isNull(replyPlans.failure),
          ),
        )
        .orderBy(desc(replyPlans.triggerSeq))
        .limit(1);
      if (pending) {
        const batchFirstSeq = Math.min(pending.batchFirstSeq ?? pending.triggerSeq, firstSeq);
        await tx.db
          .update(replyPlans)
          .set({
            batchFirstSeq,
            ...(input.triggerSeq > pending.triggerSeq
              ? {
                  triggerId: input.triggerId,
                  triggerSeq: input.triggerSeq,
                  dueAt,
                  createdAt: input.triggeredAt ? new Date(input.triggeredAt) : this.clock.now(),
                }
              : {}),
          })
          .where(eq(replyPlans.id, pending.id));
        if (
          !window?.partial &&
          window?.latest?.seq === input.triggerSeq &&
          window.latest.firstSeq < input.triggerSeq
        )
          await this.schedule(tx, pending.id, dueAt);
        return;
      }
    }
    const [row] = await tx.db
      .insert(replyPlans)
      .values({
        id: newId(),
        ...input,
        batchFirstSeq: input.kind === 'message' ? firstSeq : null,
        status: 'queued',
        dueAt,
        createdAt: input.triggeredAt ? new Date(input.triggeredAt) : this.clock.now(),
      })
      .onConflictDoNothing()
      .returning();
    if (row) {
      const spread = row.kind === 'message' ? parseInt(row.id.slice(-4), 16) % 401 : 0;
      await this.schedule(tx, row.id, new Date(dueAt.getTime() + spread));
    }
  }
  schedule(tx: DbTx, planId: string, dueAt: Date) {
    return this.jobs.sendCoalesced(
      GENERATE_REPLY_JOB,
      { planId },
      { tx, singletonKey: planId, startAfter: dueAt, retryLimit: 10, retryBackoff: true },
    );
  }
  async claim(id: string): Promise<ReplyPlan | null> {
    const first = await this.get(id);
    if (!first) return null;
    return this.db.transaction(async (tx) => {
      if (!(await this.lock(tx, first.userId, first.conversationId))) return null;
      const [row] = await tx.db
        .select()
        .from(replyPlans)
        .where(eq(replyPlans.id, id))
        .for('update');
      if (!row || !['queued', 'generating', 'sending'].includes(row.status)) return null;
      const window = await this.replyWindow(row.userId, row.conversationId, tx);
      const floor = window?.clearedThroughSeq ?? 0;
      if (floor > 0 && row.triggerSeq <= floor) {
        await this.cancel(id, 'source_unavailable', tx);
        return null;
      }
      if (row.dueAt > this.clock.now()) {
        await this.schedule(tx, row.id, row.dueAt);
        return null;
      }
      if (row.status === 'sending') return row;
      if (row.status === 'generating' && row.leaseUntil && row.leaseUntil > this.clock.now())
        return null;
      {
        if (window?.partial) return null;
        if (window?.quietUntil && window.quietUntil > this.clock.now()) {
          await tx.db
            .update(replyPlans)
            .set({ dueAt: window.quietUntil })
            .where(eq(replyPlans.id, id));
          await this.schedule(tx, id, window.quietUntil);
          return null;
        }
        // The chat write is authoritative even if its event is still waiting in the outbox.
        if (!row.manualRequested && window?.latest && window.latest.seq > row.triggerSeq) {
          if (
            row.kind === 'message' &&
            row.status === 'queued' &&
            !row.failure &&
            row.retryEpoch === 0 &&
            this.clock.nowMs() - row.createdAt.getTime() < 60_000
          ) {
            await this.schedule(tx, id, new Date(this.clock.nowMs() + 500));
          } else await this.cancel(id, undefined, tx);
          return null;
        }
      }
      const active = await tx.db
        .select({ id: replyPlans.id })
        .from(replyPlans)
        .where(
          and(
            eq(replyPlans.conversationId, row.conversationId),
            ne(replyPlans.id, id),
            floor > 0 ? sql`${replyPlans.triggerSeq}>${floor}` : undefined,
            inArray(replyPlans.status, ['generating', 'sending']),
          ),
        )
        .limit(1);
      if (active.length) {
        await this.schedule(tx, id, new Date(this.clock.nowMs() + 2000));
        return null;
      }
      const [newest] = await tx.db
        .select({ id: replyPlans.id })
        .from(replyPlans)
        .where(
          and(
            eq(replyPlans.conversationId, row.conversationId),
            eq(replyPlans.status, 'queued'),
            eq(replyPlans.manualRequested, false),
          ),
        )
        .orderBy(desc(replyPlans.triggerSeq), desc(replyPlans.createdAt))
        .limit(1);
      if (row.status === 'queued' && !row.manualRequested && newest?.id !== id) {
        await this.cancel(id, undefined, tx);
        return null;
      }
      if (!row.manualRequested) {
        const superseded = await tx.db
          .update(replyPlans)
          .set({ status: 'cancelled', inputCiphertext: null, resultCiphertext: null })
          .where(
            and(
              eq(replyPlans.conversationId, row.conversationId),
              eq(replyPlans.status, 'queued'),
              ne(replyPlans.id, id),
              eq(replyPlans.manualRequested, false),
            ),
          )
          .returning();
        for (const p of superseded) await this.cancelledReceipt(tx, p);
      }
      const [claimed] = await tx.db
        .update(replyPlans)
        .set({
          status: 'generating',
          leaseId: newId(),
          leaseUntil: new Date(this.clock.nowMs() + 120000),
        })
        .where(eq(replyPlans.id, id))
        .returning();
      return claimed ?? null;
    });
  }
  /** Snapshot preparation can cross a second edit or send. Release the lease without calling the model. */
  async readyForModel(row: ReplyPlan): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lock(tx, row.userId, row.conversationId))) return false;
      const [current] = await tx.db
        .select({ status: replyPlans.status, lease: replyPlans.leaseId })
        .from(replyPlans)
        .where(eq(replyPlans.id, row.id));
      if (current?.status !== 'generating' || current.lease !== row.leaseId) return false;
      const window = await this.replyWindow(row.userId, row.conversationId, tx);
      if (
        (window?.clearedThroughSeq ?? 0) > 0 &&
        (window?.clearedThroughSeq ?? 0) >= row.triggerSeq
      ) {
        await this.cancel(row.id, 'source_unavailable', tx);
        return false;
      }
      if (row.kind !== 'message') return true;
      const superseded =
        !row.manualRequested && window?.latest && window.latest.seq > row.triggerSeq;
      if (superseded) {
        const next = await tx.query(
          `UPDATE ai_runtime.reply_plans SET batch_first_seq=least(coalesce(batch_first_seq,trigger_seq),$3) WHERE conversation_id=$1 AND id<>$2 AND status='queued' AND kind='message' AND NOT manual_requested RETURNING id`,
          [row.conversationId, row.id, row.batchFirstSeq ?? row.triggerSeq],
        );
        if (next.rows.length) {
          await this.cancel(row.id, undefined, tx);
          return false;
        }
      }
      if (
        !window?.partial &&
        !superseded &&
        (!window?.quietUntil || window.quietUntil <= this.clock.now())
      )
        return true;
      const dueAt = new Date(
        Math.max(window?.quietUntil?.getTime() ?? 0, this.clock.nowMs() + 250),
      );
      await tx.db
        .update(replyPlans)
        .set({
          status: 'queued',
          dueAt,
          leaseId: null,
          leaseUntil: null,
          inputCiphertext: null,
        })
        .where(eq(replyPlans.id, row.id));
      await this.schedule(tx, row.id, dueAt);
      return false;
    });
  }
  async get(id: string): Promise<ReplyPlan | null> {
    const [row] = await this.db.db.select().from(replyPlans).where(eq(replyPlans.id, id));
    return row ?? null;
  }
  async seal(tx: DbTx, row: ReplyPlan, part: 'input' | 'result', value: unknown): Promise<Buffer> {
    return this.crypto.seal(row.userId, `ai:plan:${row.id}:${part}`, JSON.stringify(value), tx);
  }
  async open(row: ReplyPlan, part: 'input' | 'result'): Promise<unknown> {
    const cipher = part === 'input' ? row.inputCiphertext : row.resultCiphertext;
    if (!cipher) throw Error('回复计划缺少密文');
    const plain = await this.crypto.open(row.userId, `ai:plan:${row.id}:${part}`, cipher);
    try {
      return JSON.parse(plain.toString('utf8')) as unknown;
    } finally {
      plain.fill(0);
    }
  }
  private async cancelledReceipt(
    tx: DbTx,
    row: ReplyPlan,
    purpose: 'chat_reply' | 'safety_followup' = 'chat_reply',
  ) {
    if (row.nextBubble || !row.failure) return;
    const deliberate = ['source_unavailable', 'manual_retry', 'superseded'].includes(row.failure);
    await this.receipt(
      tx,
      row,
      deliberate ? 'cancelled' : 'failed',
      row.failure,
      null,
      undefined,
      purpose,
    );
  }
  async cancel(
    id: string,
    reason?: string,
    transaction?: DbTx,
    purpose: 'chat_reply' | 'safety_followup' = 'chat_reply',
  ): Promise<void> {
    const apply = async (tx: DbTx) => {
      const [row] = await tx.db
        .update(replyPlans)
        .set({
          status: 'cancelled',
          inputCiphertext: null,
          resultCiphertext: null,
          leaseId: null,
          leaseUntil: null,
          ...(reason ? { failure: reason } : {}),
        })
        .where(
          and(
            eq(replyPlans.id, id),
            inArray(replyPlans.status, ['queued', 'generating', 'sending', 'waiting']),
          ),
        )
        .returning();
      if (row) await this.cancelledReceipt(tx, row, purpose);
    };
    if (transaction) await apply(transaction);
    else await this.db.transaction(apply);
  }
  /**
   * T-20261103e：确定性失败直接作废，failure 记原因（如 db_23514）。只动还在进行中的计划；
   * 已发出的气泡不受影响，作废后也不会再发。返回是否真的改了。
   */
  async fail(id: string, reason: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const rows = await tx.db
        .update(replyPlans)
        .set({
          status: 'cancelled',
          failure: reason,
          inputCiphertext: null,
          resultCiphertext: null,
          leaseId: null,
          leaseUntil: null,
        })
        .where(
          and(
            eq(replyPlans.id, id),
            inArray(replyPlans.status, ['queued', 'generating', 'sending']),
          ),
        )
        .returning();
      for (const row of rows)
        if (row.nextBubble === 0) await this.receipt(tx, row, 'failed', reason);
      return rows.length > 0;
    });
  }
  async reconcile(): Promise<void> {
    const rows = await this.db.db
      .select({ id: replyPlans.id })
      .from(replyPlans)
      .where(
        or(
          and(
            inArray(replyPlans.status, ['queued', 'sending']),
            lte(replyPlans.dueAt, this.clock.now()),
          ),
          and(eq(replyPlans.status, 'generating'), lte(replyPlans.leaseUntil, this.clock.now())),
        ),
      )
      .limit(200);
    for (const row of rows)
      await this.jobs.sendCoalesced(
        GENERATE_REPLY_JOB,
        { planId: row.id },
        { singletonKey: row.id, retryLimit: 10, retryBackoff: true },
      );
  }
  async recover(userId?: string, wake?: 'balance' | 'model'): Promise<void> {
    if (userId && !Id.safeParse(userId).success) throw new AppError('bad_request', '无效恢复任务');
    // 每个会话只恢复最新批次，旧waiting一起取消；超过一页以持久任务继续，不遗漏后面的用户。
    const allowed =
      wake === 'balance'
        ? ['insufficient_balance']
        : wake === 'model'
          ? [
              ...RETRYABLE_WAIT_FAILURES,
              'not_configured',
              'no_route',
              'no_matching_route_bounds',
              'invalid_key',
              'quota_exhausted',
              'model_not_allowed',
              'capability_missing',
            ]
          : null;
    const { rows } = await this.db.query<{ user_id: string; conversation_id: string }>(
      `
      SELECT user_id,conversation_id FROM (
        SELECT DISTINCT ON (user_id,conversation_id) user_id,conversation_id,failure,due_at
        FROM ai_runtime.reply_plans WHERE status='waiting' AND ($1::uuid IS NULL OR user_id=$1)
        ORDER BY user_id,conversation_id,trigger_seq DESC,created_at DESC
      ) latest WHERE failure IS DISTINCT FROM 'interrupted' AND ($2::text[] IS NULL OR failure=ANY($2))
        AND (failure IS DISTINCT FROM 'budget_exceeded' OR due_at<=$3) LIMIT 200`,
      [userId ?? null, allowed, this.clock.now()],
    );
    for (const row of rows)
      await this.requeueLatestWaiting(
        row.user_id,
        row.conversation_id,
        (plan) =>
          plan.failure !== 'interrupted' &&
          (!allowed || allowed.includes(plan.failure ?? '')) &&
          (plan.failure !== 'budget_exceeded' || plan.dueAt <= this.clock.now()),
      );
    if (rows.length === 200)
      await this.jobs.send(
        'ai.recover_replies',
        { userId, wake, target: 'direct' },
        {
          retryLimit: 10,
          retryBackoff: true,
        },
      );
  }
  /**
   * T-20261103e 定时巡检（每 5 分钟）：模型临时不可用而等待的回复，退避重试，最长等 6 小时。
   * 1. 可重试类等待、用户消息已超过 6 小时的：作废（failure = wait_expired），不再回复；
   * 2. 每个会话看最新的 waiting：属于可重试类、到了重试时间（due_at，按已恢复次数退避）、没超时的，
   *    复用 recover 的做法——只恢复最新批次、旧 waiting 一起取消、retry_epoch + 1（换新的幂等键）。
   * 积分不足、没选模型这类要用户自己处理的等待不碰：会话最新批次是这类时整段跳过，仍由原触发点恢复。
   */
  async sweepWaiting(): Promise<{ expired: number; recovered: number }> {
    const now = this.clock.now();
    const cutoff = new Date(now.getTime() - REPLY_WAIT_MAX_MS);
    const retryable = [...RETRYABLE_WAIT_FAILURES, 'budget_exceeded'];
    const expired = await this.db.transaction(async (tx) => {
      const rows = await tx.db
        .update(replyPlans)
        .set({
          status: 'cancelled',
          failure: 'wait_expired',
          inputCiphertext: null,
          resultCiphertext: null,
          leaseId: null,
          leaseUntil: null,
        })
        .where(
          and(
            eq(replyPlans.status, 'waiting'),
            inArray(replyPlans.failure, retryable),
            lt(replyPlans.createdAt, cutoff),
            or(ne(replyPlans.failure, 'budget_exceeded'), lte(replyPlans.dueAt, now)),
          ),
        )
        .returning();
      for (const row of rows) await this.cancelledReceipt(tx, row);
      return rows.length;
    });
    const candidates = await this.db.query<{ user_id: string; conversation_id: string }>(
      `SELECT user_id, conversation_id FROM (
         SELECT DISTINCT ON (user_id, conversation_id) user_id, conversation_id, failure, due_at, created_at
         FROM ai_runtime.reply_plans WHERE status='waiting'
         ORDER BY user_id, conversation_id, trigger_seq DESC, created_at DESC
       ) latest
       WHERE failure = ANY($1::text[]) AND due_at <= $2 AND created_at >= $3
       LIMIT 200`,
      [retryable, now, cutoff],
    );
    let recovered = 0;
    for (const c of candidates.rows)
      if (
        await this.requeueLatestWaiting(
          c.user_id,
          c.conversation_id,
          (row) =>
            (retryableWait(row.failure) || row.failure === 'budget_exceeded') &&
            row.dueAt <= now &&
            row.createdAt >= cutoff,
        )
      )
        recovered++;
    if (expired || recovered)
      this.logger?.info(
        { code: 'ai_reply_wait_sweep', expired, recovered },
        'ai.sweep_waiting_replies',
      );
    return { expired, recovered };
  }
  /**
   * 每个会话只恢复最新批次，旧 waiting 一起取消（账号不可用时全部取消、不恢复）。
   * 在会话锁里重新找最新的 waiting；只取消不比它新的，选出之后才进入等待的新批次不会被误取消。
   * accept（巡检用）：最新批次不符合条件时整段不动。返回是否恢复了一个批次。
   */
  private async requeueLatestWaiting(
    userId: string,
    conversationId: string,
    accept?: (row: ReplyPlan) => boolean,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const active = await this.lock(tx, userId, conversationId);
      const [latest] = await tx.db
        .select()
        .from(replyPlans)
        .where(
          and(
            eq(replyPlans.userId, userId),
            eq(replyPlans.conversationId, conversationId),
            eq(replyPlans.status, 'waiting'),
          ),
        )
        .orderBy(desc(replyPlans.triggerSeq), desc(replyPlans.createdAt))
        .limit(1)
        .for('update');
      if (!latest || (accept && !accept(latest))) return false;
      const cancelled = await tx.db
        .update(replyPlans)
        .set({
          status: 'cancelled',
          inputCiphertext: null,
          resultCiphertext: null,
          leaseId: null,
          leaseUntil: null,
        })
        .where(
          and(
            eq(replyPlans.conversationId, conversationId),
            eq(replyPlans.userId, userId),
            eq(replyPlans.status, 'waiting'),
            active
              ? and(
                  ne(replyPlans.id, latest.id),
                  lte(replyPlans.triggerSeq, latest.triggerSeq),
                  or(isNull(replyPlans.failure), ne(replyPlans.failure, 'interrupted')),
                )
              : undefined,
          ),
        )
        .returning();
      for (const row of cancelled) await this.cancelledReceipt(tx, row);
      if (!active) return false;
      const [updated] = await tx.db
        .update(replyPlans)
        .set({
          status: 'queued',
          inputCiphertext: null,
          retryEpoch: latest.retryEpoch + 1,
          dueAt: this.clock.now(),
        })
        .where(and(eq(replyPlans.id, latest.id), eq(replyPlans.status, 'waiting')))
        .returning();
      if (updated) {
        await this.schedule(tx, latest.id, this.clock.now());
        await this.receipt(tx, updated, 'deferred', updated.failure, null, updated.dueAt);
      }
      return !!updated;
    });
  }
  async purgeTrial(
    transaction: Tx,
    input: { userId: string; characterId: string; conversationId: string },
  ): Promise<void> {
    const tx = asDbTx(transaction);
    await tx.db
      .delete(adultBoundaryStates)
      .where(
        and(
          eq(adultBoundaryStates.userId, input.userId),
          eq(adultBoundaryStates.conversationId, input.conversationId),
          eq(adultBoundaryStates.characterId, input.characterId),
        ),
      );
    await tx.db
      .delete(replyPlans)
      .where(
        and(
          eq(replyPlans.userId, input.userId),
          eq(replyPlans.conversationId, input.conversationId),
          eq(replyPlans.characterId, input.characterId),
        ),
      );
  }

  async purgeUser(userId: string): Promise<number> {
    return await this.db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('ai_runtime:user:' || $1,0))", [
        userId,
      ]);
      const a = await tx.db.delete(replyPlans).where(eq(replyPlans.userId, userId)).returning();
      const b = await tx.db
        .delete(companionSettings)
        .where(eq(companionSettings.userId, userId))
        .returning();
      const c = await tx.db.delete(memories).where(eq(memories.userId, userId)).returning();
      const d = await tx.db.delete(memoryStates).where(eq(memoryStates.userId, userId)).returning();
      const e = await tx.db
        .delete(simulationStates)
        .where(eq(simulationStates.userId, userId))
        .returning();
      const f = await tx.db.delete(dailyEvents).where(eq(dailyEvents.userId, userId)).returning();
      const g = await tx.db.delete(moodStates).where(eq(moodStates.userId, userId)).returning();
      const h = await tx.db
        .delete(healthCareLedger)
        .where(eq(healthCareLedger.userId, userId))
        .returning();
      const i = await tx.db
        .delete(proactivePlans)
        .where(eq(proactivePlans.userId, userId))
        .returning();
      const j = await tx.db
        .delete(userChatActivity)
        .where(eq(userChatActivity.userId, userId))
        .returning();
      const adult = await tx.db
        .delete(adultBoundaryStates)
        .where(eq(adultBoundaryStates.userId, userId))
        .returning();
      return (
        (await tx.db.delete(groupReplyPlans).where(eq(groupReplyPlans.userId, userId)).returning())
          .length +
        adult.length +
        a.length +
        b.length +
        c.length +
        d.length +
        e.length +
        f.length +
        g.length +
        h.length +
        i.length +
        j.length +
        (
          await tx.db
            .delete(groupCompanionSettings)
            .where(eq(groupCompanionSettings.userId, userId))
            .returning()
        ).length +
        (await tx.db.delete(groupSelfChats).where(eq(groupSelfChats.userId, userId)).returning())
          .length +
        (await tx.db.delete(groupInvites).where(eq(groupInvites.userId, userId)).returning())
          .length +
        (await this.purgeT066(tx, userId))
      );
    });
  }
  /** T-066 新表（迁移 0038）的注销清理。 */
  private async purgeT066(tx: DbTx, userId: string): Promise<number> {
    let n = 0;
    for (const table of T066_TABLES)
      n +=
        (await tx.query(`DELETE FROM ai_runtime.${table} WHERE user_id=$1`, [userId])).rowCount ??
        0;
    n +=
      (
        await tx.query(
          'UPDATE ai_runtime.muse_weibo_inbox SET recipient_cursor=NULL WHERE recipient_cursor=$1',
          [userId],
        )
      ).rowCount ?? 0;
    return n;
  }
  async countUserData(userId: string): Promise<number> {
    const [groupReplies] = await this.db.db
      .select({ n: count() })
      .from(groupReplyPlans)
      .where(eq(groupReplyPlans.userId, userId));
    const [adult] = await this.db.db
      .select({ n: count() })
      .from(adultBoundaryStates)
      .where(eq(adultBoundaryStates.userId, userId));
    let t066 = Number(
      (
        await this.db.query<{ n: string }>(
          'SELECT count(*) n FROM ai_runtime.muse_weibo_inbox WHERE recipient_cursor=$1',
          [userId],
        )
      ).rows[0]?.n ?? 0,
    );
    for (const table of T066_TABLES)
      t066 += Number(
        (
          await this.db.query<{ n: string }>(
            `SELECT count(*) n FROM ai_runtime.${table} WHERE user_id=$1`,
            [userId],
          )
        ).rows[0]?.n ?? 0,
      );
    const [a] = await this.db.db
      .select({ n: count() })
      .from(replyPlans)
      .where(eq(replyPlans.userId, userId));
    const [b] = await this.db.db
      .select({ n: count() })
      .from(companionSettings)
      .where(eq(companionSettings.userId, userId));
    const [c] = await this.db.db
      .select({ n: count() })
      .from(memories)
      .where(eq(memories.userId, userId));
    const [d] = await this.db.db
      .select({ n: count() })
      .from(memoryStates)
      .where(eq(memoryStates.userId, userId));
    const [e] = await this.db.db
      .select({ n: count() })
      .from(simulationStates)
      .where(eq(simulationStates.userId, userId));
    const [f] = await this.db.db
      .select({ n: count() })
      .from(dailyEvents)
      .where(eq(dailyEvents.userId, userId));
    const [g] = await this.db.db
      .select({ n: count() })
      .from(moodStates)
      .where(eq(moodStates.userId, userId));
    const [h] = await this.db.db
      .select({ n: count() })
      .from(healthCareLedger)
      .where(eq(healthCareLedger.userId, userId));
    const [i] = await this.db.db
      .select({ n: count() })
      .from(proactivePlans)
      .where(eq(proactivePlans.userId, userId));
    const [j] = await this.db.db
      .select({ n: count() })
      .from(userChatActivity)
      .where(eq(userChatActivity.userId, userId));
    const [k] = await this.db.db
      .select({ n: count() })
      .from(groupCompanionSettings)
      .where(eq(groupCompanionSettings.userId, userId));
    const [l] = await this.db.db
      .select({ n: count() })
      .from(groupSelfChats)
      .where(eq(groupSelfChats.userId, userId));
    const [m] = await this.db.db
      .select({ n: count() })
      .from(groupInvites)
      .where(eq(groupInvites.userId, userId));
    return (
      t066 +
      (groupReplies?.n ?? 0) +
      (adult?.n ?? 0) +
      (k?.n ?? 0) +
      (l?.n ?? 0) +
      (m?.n ?? 0) +
      (i?.n ?? 0) +
      (j?.n ?? 0) +
      (h?.n ?? 0) +
      (a?.n ?? 0) +
      (b?.n ?? 0) +
      (c?.n ?? 0) +
      (d?.n ?? 0) +
      (e?.n ?? 0) +
      (f?.n ?? 0) +
      (g?.n ?? 0)
    );
  }
}
