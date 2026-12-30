import { Inject, Injectable } from '@nestjs/common';
import { type ChatSourceRange, FreeChatSettings } from '@weiban/contracts';
import {
  AppError,
  AUDIT_LOG,
  CLOCK,
  DATABASE,
  newId,
  type AuditLog,
  type Clock,
  type Database,
  type DbTx,
} from '../../../platform/index.js';

type Reader = Pick<DbTx, 'query'>;
type Limits = { enabled: boolean; daily_limit: number; model_keys: string[]; attempts: number };

// $1 is always the authenticated user. Allow only positive, non-bonus recharge entries
// (including historical administrator top-ups) or a paid membership order.
// The broader growth entitlement also accepts other admin grants such as refunds.
const paidHistory = `(
  EXISTS (
    SELECT 1 FROM billing.accounts a
    JOIN billing.ledger_entries e ON e.account_id=a.id
    WHERE a.user_id=$1::uuid AND a.kind='user'
      AND e.type='admin_grant' AND e.amount_micros>0 AND e.bonus_delta_micros=0
      AND (e.purpose IN ('scan_recharge','opc_recharge')
        OR (e.purpose IS NULL AND e.operator_user_id IS NOT NULL))
  ) OR EXISTS (
    SELECT 1 FROM billing.membership_orders o
    WHERE o.user_id=$1::uuid AND o.price_fen>0
  )
)`;

const DAY = 86400000;
const OFFSET = 8 * 3600000;
function period(ms: number) {
  const local = Math.floor((ms + OFFSET) / DAY) * DAY;
  return {
    day: new Date(local).toISOString().slice(0, 10),
    resetAt: new Date(local + DAY - OFFSET).toISOString(),
  };
}

/** 单一全站额度。只在 beginCall 的事务内扣一次，不依赖进程缓存或定时重置。 */
@Injectable()
export class FreeChatPool {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
  ) {}

  async read(reader: Reader = this.db) {
    const { day, resetAt } = period(this.clock.nowMs());
    const {
      rows: [r],
    } = await reader.query<Limits>(
      `SELECT c.*, coalesce(d.attempts,0) AS attempts FROM billing.free_chat_config c
       LEFT JOIN billing.free_chat_days d ON d.day=$1 WHERE singleton`,
      [day],
    );
    if (!r) throw new Error('缺少免费池配置');
    const settings = FreeChatSettings.parse({
      enabled: r.enabled,
      dailyLimit: r.daily_limit,
      modelKeys: r.model_keys,
    });
    return { settings, resetAt, used: r.attempts };
  }

  async zeroPriceKeys() {
    const { rows } = await this.db.query<{ model_key: string }>(
      `SELECT i.model_key FROM billing.price_items i JOIN billing.price_versions v ON i.price_version_id=v.id
       WHERE v.status='active' GROUP BY i.model_key
       HAVING bool_and(i.price_micros=0 AND i.cost_micros=0)
          AND bool_or(i.unit='input_tokens_per_million') AND bool_or(i.unit='output_tokens_per_million')`,
    );
    return rows.map((r) => r.model_key);
  }

  async configure(adminId: string, settings: FreeChatSettings) {
    const { enabled, dailyLimit, modelKeys } = FreeChatSettings.parse(settings);
    if (
      new Set(modelKeys).size !== modelKeys.length ||
      (enabled && (!dailyLimit || !modelKeys.length))
    )
      throw new AppError('bad_request', '请设置每日共享上限并选择不重复的免费模型');
    await this.db.transaction(async (tx) => {
      await tx.query(
        'UPDATE billing.free_chat_config SET enabled=$1,daily_limit=$2,model_keys=$3 WHERE singleton',
        [enabled, dailyLimit, modelKeys],
      );
      await this.audit.record(
        {
          module: 'billing',
          action: 'free_chat.updated',
          actorType: 'admin',
          actorId: adminId,
          targetType: 'free_chat_pool',
          details: { enabled, dailyLimit, modelKeys },
        },
        tx,
      );
    });
  }

  async hasPaid(userId: string, reader: Reader = this.db) {
    const { rows } = await reader.query<{ paid: boolean }>(`SELECT ${paidHistory} AS paid`, [
      userId,
    ]);
    return rows[0]?.paid === true;
  }

  async requirePaid(userId: string, reader: Reader = this.db) {
    if (!(await this.hasPaid(userId, reader)))
      throw new AppError('forbidden', '充值过积分或购买过会员后，才可使用免费畅聊');
  }

  // A saved free-only choice or historical message must never fall back to a billed route,
  // even when its owner no longer has a qualifying entry.
  async selected(userId: string, source?: ChatSourceRange, reader: Reader = this.db) {
    const {
      rows: [r],
    } = await reader.query<{ active: boolean }>(
      `SELECT active OR EXISTS(SELECT 1 FROM billing.free_chat_sources
         WHERE user_id=$1 AND conversation_id=$2 AND last_seq >= $3 AND first_seq <= $4) AS active
        FROM billing.free_chat_users WHERE user_id=$1`,
      [userId, source?.conversationId ?? null, source?.firstSeq ?? null, source?.lastSeq ?? null],
    );
    return r?.active === true;
  }

  async choose(userId: string, selected: boolean) {
    await this.db.transaction(async (tx) => {
      if (selected) await this.requirePaid(userId, tx);
      if (selected && !(await this.read(tx)).settings.enabled)
        throw new AppError('conflict', '免费池暂未开放');
      await tx.query(
        `INSERT INTO billing.free_chat_users(user_id,active) VALUES($1,$2)
        ON CONFLICT(user_id) DO UPDATE SET active=excluded.active`,
        [userId, selected],
      );
    });
  }

  /** 在用户消息落库的同一事务里绑定。老消息重放不改原模式。 */
  async bindMessages(
    tx: DbTx,
    userId: string,
    source: ChatSourceRange,
    allowed: boolean,
    onlyFree = false,
  ) {
    const {
      rows: [member],
    } = await tx.query<{ active: boolean }>(
      'SELECT active FROM billing.free_chat_users WHERE user_id=$1 FOR SHARE',
      [userId],
    );
    if (!member?.active) {
      if (onlyFree) throw new AppError('conflict', '免费模式已切换，请重新确认后再发送');
      return;
    }
    if (!allowed) throw new AppError('bad_request', '免费畅聊只支持普通单聊的文字和图片');
    await this.requirePaid(userId, tx);
    const { settings, used } = await this.read(tx);
    if (!settings.enabled || used >= settings.dailyLimit)
      throw new AppError('conflict', settings.enabled ? '今日免费额度已用完' : '免费池暂停中');
    await tx.query(
      `INSERT INTO billing.free_chat_sources(user_id,conversation_id,first_seq,last_seq)
       VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [userId, source.conversationId, source.firstSeq, source.lastSeq],
    );
  }

  /** 租期大于整个网关调用时限。过期的旧执行者不能释放新租约。 */
  async acquire(userId: string) {
    const id = newId();
    const { rowCount } = await this.db.query(
      `UPDATE billing.free_chat_users SET lease_id=$2,expires_at=$3
       WHERE user_id=$1 AND active AND (lease_id IS NULL OR expires_at<=$4)
       AND ${paidHistory}`,
      [userId, id, new Date(this.clock.nowMs() + 180000), this.clock.now()],
    );
    return rowCount ? id : null;
  }
  async release(userId: string, id: string) {
    await this.db.query(
      'UPDATE billing.free_chat_users SET lease_id=NULL,expires_at=NULL WHERE user_id=$1 AND lease_id=$2',
      [userId, id],
    );
  }

  /** 同时保护其他用途和常规降级。免费模型专用，不能从常规模型列表绕过上限。 */
  async permits(tx: DbTx, userId: string | null, modelKey: string, lease?: string) {
    const {
      rows: [r],
    } = await tx.query<{ member: boolean; reserved: boolean; valid: boolean }>(
      `SELECT coalesce(u.active,false) AS member, $2=ANY(c.model_keys) AS reserved,
          CASE WHEN $3::uuid IS NOT NULL THEN
            c.enabled AND u.active AND u.lease_id=$3 AND u.expires_at>$4 AND ${paidHistory}
          ELSE false END AS valid
       FROM billing.free_chat_config c LEFT JOIN billing.free_chat_users u ON u.user_id=$1 WHERE c.singleton`,
      [userId, modelKey, lease ?? null, this.clock.now()],
    );
    if (!r) return false;
    return lease ? r.valid === true && r.reserved : !r.member && !r.reserved;
  }

  async authorizeSend(
    tx: DbTx,
    userId: string | null,
    modelKey: string,
    priceVersionId: string,
    lease?: string,
  ) {
    if (!lease) return this.permits(tx, userId, modelKey);
    const {
      rows: [config],
    } = await tx.query<{ daily_limit: number }>(
      `SELECT c.daily_limit FROM billing.free_chat_config c JOIN billing.free_chat_users u ON u.user_id=$1
       JOIN billing.price_versions v ON v.id=$5 AND v.status='active'
       WHERE c.enabled AND $2=ANY(c.model_keys) AND u.active AND u.lease_id=$3 AND u.expires_at>$4
       AND ${paidHistory}
       FOR SHARE OF c,u,v`,
      [userId, modelKey, lease, this.clock.now(), priceVersionId],
    );
    if (!config) return false;
    const { day } = period(this.clock.nowMs());
    const { rowCount } = await tx.query(
      `INSERT INTO billing.free_chat_days(day, attempts) VALUES($1,1)
       ON CONFLICT(day) DO UPDATE SET attempts=free_chat_days.attempts+1
       WHERE free_chat_days.attempts<$2`,
      [day, config.daily_limit],
    );
    return rowCount === 1;
  }
}
