import { IDENTITY_DIRECTORY_PORT, IDENTITY_PREVIEW_TRIAL_PORT } from '../../identity/index.js';
import type { IdentityDirectoryPort, IdentityPreviewTrialPort } from '@weiban/contracts';
import { PriceService } from './prices.js';
import { createHash } from 'node:crypto';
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

// 按当期已核实金额累计。不能由余额、会员等级、赠送积分、前端参数或某次回执猜测。
const paidHistory = `(SELECT coalesce(sum(paid_fen),0)>=500 FROM billing.free_chat_payments WHERE user_id=$1::uuid)`;
// 真实收款和体验授权互相独立。试用只对启用中的单一 V1 Free 线路生效，不参与财务查询。
const freeAccess = (flag: '$2' | '$6' | '$7') =>
  `(${paidHistory} OR (${flag}::boolean AND EXISTS (
    SELECT 1 FROM billing.free_chat_config trial
    WHERE trial.singleton AND trial.enabled AND trial.model_keys=ARRAY['weiban/v1-free']::text[]
  )))`;
const leaseIsActive = `coalesce((SELECT active FROM billing.free_chat_characters ch
  WHERE ch.user_id=u.user_id AND ch.character_id=u.lease_character_id), u.active)`;
const DAY = 86400000;
const OFFSET = 8 * 3600000;
function period(ms: number) {
  const local = Math.floor((ms + OFFSET) / DAY) * DAY;
  return {
    day: new Date(local).toISOString().slice(0, 10),
    resetAt: new Date(local + DAY - OFFSET).toISOString(),
  };
}

/** 默认不限总次数。在 beginCall 的事务内记一次调用，不依赖进程缓存或定时重置。 */
@Injectable()
export class FreeChatPool {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
    @Inject(PriceService) private readonly prices: PriceService,
    @Inject(IDENTITY_DIRECTORY_PORT) private readonly directory: IdentityDirectoryPort,
    @Inject(IDENTITY_PREVIEW_TRIAL_PORT) private readonly trial: IdentityPreviewTrialPort,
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

  async bindingVersion() {
    return this.db.transaction(async (tx) => (await this.prices.activeVersion(tx))?.id ?? null);
  }
  async ensureBenefitPrice(actor: string, tx: DbTx, version: string | null) {
    const {
      rows: [cfg],
    } = await tx.query<{ model_keys: string[] }>(
      'SELECT model_keys FROM billing.free_chat_config WHERE singleton FOR UPDATE',
    );
    if (!cfg || cfg.model_keys.some((key) => key !== 'weiban/v1-free'))
      throw new AppError('conflict', '免费池配置已变更');
    await this.prices.ensureBenefitPrice(actor, tx, version);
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

  async configure(adminId: string, settings: FreeChatSettings, transaction?: DbTx) {
    const { enabled, dailyLimit, modelKeys } = FreeChatSettings.parse(settings);
    if (new Set(modelKeys).size !== modelKeys.length || (enabled && !modelKeys.length))
      throw new AppError('bad_request', '请选择不重复的免费模型');
    const save = async (tx: DbTx) => {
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
    };
    if (transaction) await save(transaction);
    else await this.db.transaction(save);
  }

  async hasPaid(userId: string, reader: Reader = this.db) {
    const { rows } = await reader.query<{ paid: boolean }>(`SELECT ${paidHistory} AS paid`, [
      userId,
    ]);
    return rows[0]?.paid === true;
  }

  async verifiedTester(userId: string) {
    return this.trial.isVerifiedTester(userId);
  }

  async canUseFreeChat(userId: string, tx?: DbTx) {
    const trial = await this.trial.isVerifiedTester(userId, tx);
    if (!trial) return this.hasPaid(userId, tx);
    const { rows } = await (tx ?? this.db).query<{ allowed: boolean }>(
      `SELECT ${freeAccess('$2')} AS allowed`,
      [userId, trial],
    );
    return rows[0]?.allowed === true;
  }

  private async requireAccess(userId: string, tx: DbTx) {
    if (!(await this.canUseFreeChat(userId, tx)))
      throw new AppError('forbidden', '累计充值或购买会员满 5 元后即可使用 V1 Free');
  }

  async reviews() {
    const { rows } = await this.db.query<{
      entry_id: string;
      note: string;
      kind: 'recharge' | 'membership';
      user_id: string;
      recorded_fen: string;
      credited_fen: string;
      created_at: Date;
    }>(`WITH candidates AS (
       SELECT p.*, sum(paid_fen) OVER (PARTITION BY user_id) AS total
       FROM billing.free_chat_payments p
     )
     SELECT source_id entry_id, CASE WHEN c.kind='pending_member' THEN 'membership' ELSE 'recharge' END AS kind,c.user_id,recorded_fen,greatest(0,total) credited_fen,c.created_at,
            left(CASE WHEN c.kind='pending_member' THEN '人工会员 · '||coalesce(m.note,'无备注') ELSE coalesce(e.reason,'') END,200) AS note
       FROM candidates c LEFT JOIN billing.ledger_entries e ON e.id=c.source_id AND c.kind='pending'
       LEFT JOIN billing.membership_orders m ON m.id=c.source_id AND c.kind='pending_member'
       WHERE c.kind IN ('pending','pending_member') AND total<500
       ORDER BY c.created_at,c.source_id LIMIT 200`);
    const names = rows.length
      ? await this.directory.getUsernames([...new Set(rows.map((r) => r.user_id))])
      : {};
    return {
      items: rows.map((r) => ({
        entryId: r.entry_id,
        kind: r.kind,
        note: r.note,
        username: names[r.user_id] ?? '',
        userId: r.user_id,
        recordedFen: Number(r.recorded_fen),
        creditedFen: Number(r.credited_fen),
        createdAt: r.created_at.toISOString(),
      })),
    };
  }

  /** 只给无法自动归类的既有人工入账补充认款证据。原流水和余额不可修改。 */
  async review(adminId: string, entryId: string, confirmedFen: number) {
    return this.db.transaction(async (tx) => {
      const {
        rows: [payment],
      } = await tx.query<{ user_id: string; recorded_fen: string; kind: string }>(
        `SELECT p.user_id,p.recorded_fen,p.kind FROM billing.free_chat_payments p
         JOIN billing.accounts a ON a.user_id=p.user_id AND a.kind='user'
         WHERE p.source_id=$1 AND p.kind IN ('pending','reviewed','pending_member','reviewed_member') FOR UPDATE OF a`,
        [entryId],
      );
      if (!payment) throw new AppError('not_found', '这条记录不需要核对');
      const membership = payment.kind.endsWith('_member');
      const prior = await tx.query<{ confirmed_fen: number }>(
        membership
          ? 'SELECT confirmed_fen FROM billing.free_chat_membership_decisions WHERE entry_id=$1'
          : 'SELECT confirmed_fen FROM billing.free_chat_decisions WHERE entry_id=$1',
        [entryId],
      );
      if (prior.rows.length) {
        if (prior.rows[0]!.confirmed_fen !== confirmedFen)
          throw new AppError('conflict', '这条记录已经核对过');
        return { eligible: await this.hasPaid(payment.user_id, tx) };
      }
      if (await this.hasPaid(payment.user_id, tx)) return { eligible: true };
      const recorded = Number(payment.recorded_fen);
      if (
        !Number.isSafeInteger(confirmedFen) ||
        confirmedFen < 0 ||
        (confirmedFen > recorded &&
          !(!membership && confirmedFen === 500 && recorded >= 490 && recorded < 500))
      )
        throw new AppError('bad_request', '确认的金额不能超过实际补账金额，五元档差额除外');
      await tx.query(
        membership
          ? 'INSERT INTO billing.free_chat_membership_decisions(entry_id,confirmed_fen,reviewed_at) VALUES ($1,$2,$3)'
          : 'INSERT INTO billing.free_chat_decisions(entry_id,confirmed_fen,reviewed_at) VALUES ($1,$2,$3)',
        [entryId, confirmedFen, this.clock.now()],
      );
      await this.audit.record(
        {
          module: 'billing',
          action: 'free_chat.reconciled',
          actorType: 'admin',
          actorId: adminId,
          targetType: membership ? 'membership_order' : 'ledger_entry',
          targetId: entryId,
          details: { confirmedFen, recordedFen: recorded },
        },
        tx,
      );
      return { eligible: await this.hasPaid(payment.user_id, tx) };
    });
  }

  async choice(userId: string, characterId?: string, reader: Reader = this.db) {
    const {
      rows: [r],
    } = await reader.query<{ active: boolean; override: boolean | null }>(
      `SELECT u.active, ch.active AS override FROM billing.free_chat_users u
       LEFT JOIN billing.free_chat_characters ch ON ch.user_id=u.user_id AND ch.character_id=$2
       WHERE u.user_id=$1`,
      [userId, characterId ?? null],
    );
    return {
      selected: r?.override ?? r?.active ?? false,
      ...(characterId
        ? { characterId, inherited: r?.override == null, globalSelected: r?.active ?? false }
        : {}),
    };
  }

  // A historical free-only message must never turn into a billed reply after toggling.
  async selected(userId: string, source?: ChatSourceRange, reader: Reader = this.db) {
    if (!source) return (await this.choice(userId, undefined, reader)).selected;
    const {
      rows: [r],
    } = await reader.query<{ active: boolean }>(
      `SELECT coalesce(ch.active,u.active) OR EXISTS(SELECT 1 FROM billing.free_chat_sources
         WHERE user_id=$1 AND conversation_id=$2 AND last_seq >= $3 AND first_seq <= $4) AS active
       FROM billing.free_chat_users u LEFT JOIN billing.free_chat_characters ch
         ON ch.user_id=u.user_id AND ch.character_id=$5 WHERE u.user_id=$1`,
      [userId, source.conversationId, source.firstSeq, source.lastSeq, source.characterId ?? null],
    );
    return r?.active === true;
  }

  /** 只查历史来源，不用此刻的选择判定旧消息。供自动记忆补扫按批跳过免费输入。 */
  async freeSourceSeqs(
    userId: string,
    conversationId: string,
    seqs: Array<number | { seq: number; firstSeq: number; lastSeq: number }>,
    reader: Reader = this.db,
  ) {
    if (!seqs.length) return new Set<number>();
    const ranges = seqs.map((s) =>
      typeof s === 'number' ? { seq: s, firstSeq: s, lastSeq: s } : s,
    );
    const { rows } = await reader.query<{ seq: string }>(
      `SELECT t.seq FROM unnest($3::bigint[],$4::bigint[],$5::bigint[]) t(seq,low_seq,high_seq)
       JOIN LATERAL (
         SELECT first_seq FROM billing.free_chat_sources
          WHERE user_id=$1 AND conversation_id=$2 AND last_seq>=t.low_seq ORDER BY last_seq LIMIT 1
       ) batch ON batch.first_seq<=t.high_seq`,
      [
        userId,
        conversationId,
        ranges.map((r) => r.seq),
        ranges.map((r) => r.firstSeq),
        ranges.map((r) => r.lastSeq),
      ],
    );
    return new Set(rows.map((r) => Number(r.seq)));
  }

  async choose(userId: string, selected: boolean, characterId?: string, inherit = false) {
    return this.db.transaction((tx) =>
      this.chooseInTransaction(tx, userId, selected, characterId, inherit),
    );
  }

  async chooseInTransaction(
    tx: DbTx,
    userId: string,
    selected: boolean,
    characterId?: string,
    inherit = false,
  ) {
    if (inherit && !characterId) throw new AppError('bad_request', '请选择角色');
    if (selected && !inherit) await this.requireAccess(userId, tx);
    if (selected && !inherit && !(await this.read(tx)).settings.enabled)
      throw new AppError('conflict', '免费池暂未开放');
    // 首次选择时还没有用户行。与收消息的共享锁配对，保证事件和来源使用同一个选择。
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('free-chat-choice:' || $1,0))", [
      userId,
    ]);
    await tx.query(
      `INSERT INTO billing.free_chat_users(user_id,active) VALUES($1,$2)
         ON CONFLICT(user_id) DO UPDATE SET active=CASE WHEN $3::uuid IS NULL
           THEN excluded.active ELSE billing.free_chat_users.active END`,
      [userId, characterId ? false : selected, characterId ?? null],
    );
    if (!characterId) return;
    if (inherit)
      await tx.query(
        'DELETE FROM billing.free_chat_characters WHERE user_id=$1 AND character_id=$2',
        [userId, characterId],
      );
    else
      await tx.query(
        `INSERT INTO billing.free_chat_characters(user_id,character_id,active) VALUES($1,$2,$3)
         ON CONFLICT(user_id,character_id) DO UPDATE SET active=excluded.active`,
        [userId, characterId, selected],
      );
  }

  async bindMessages(
    tx: DbTx,
    userId: string,
    source: ChatSourceRange,
    allowed: boolean,
    onlyFree = false,
  ) {
    const batch = await this.messageBatch(tx, userId, source.characterId);
    await batch.bind(source, allowed, onlyFree);
  }

  async messageBatch(tx: DbTx, userId: string, characterId?: string) {
    await tx.query(
      "SELECT pg_advisory_xact_lock_shared(hashtextextended('free-chat-choice:' || $1,0))",
      [userId],
    );
    const { selected } = await this.choice(userId, characterId, tx);
    return {
      selected,
      bind: (source: Omit<ChatSourceRange, 'characterId'>, allowed: boolean, onlyFree: boolean) =>
        this.bindRange(tx, userId, source, selected, allowed, onlyFree),
    };
  }

  private async bindRange(
    tx: DbTx,
    userId: string,
    source: Omit<ChatSourceRange, 'characterId'>,
    selected: boolean,
    allowed: boolean,
    onlyFree: boolean,
  ) {
    if (!selected) {
      if (onlyFree) throw new AppError('conflict', '免费模式已切换，请重新确认后再发送');
      return;
    }
    if (!allowed) throw new AppError('bad_request', 'V1 Free 仅支持普通单聊的文字和图片');
    await this.requireAccess(userId, tx);
    const { settings, used } = await this.read(tx);
    if (!settings.enabled || (settings.dailyLimit > 0 && used >= settings.dailyLimit))
      throw new AppError('conflict', settings.enabled ? '今日免费额度已用完' : '免费池暂停中');
    await tx.query(
      `INSERT INTO billing.free_chat_sources(user_id,conversation_id,first_seq,last_seq,clear_seq)
       VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [
        userId,
        source.conversationId,
        source.firstSeq,
        source.lastSeq,
        source.clearedThroughSeq ?? 0,
      ],
    );
  }

  // The upstream only receives a pseudonym. A conversation reset/clear rotates it.
  async session(userId: string, characterId: string, conversationId: string, lease: string) {
    const {
      rows: [row],
    } = await this.db.query<{ salt: string; epoch: string }>(
      `SELECT session_salt AS salt,coalesce((SELECT clear_seq FROM billing.free_chat_sources
        WHERE user_id=$1 AND conversation_id=$2 ORDER BY last_seq DESC LIMIT 1),0)::text AS epoch
        FROM billing.free_chat_users WHERE user_id=$1 AND lease_id=$3 AND lease_character_id=$4`,
      [userId, conversationId, lease, characterId],
    );
    if (!row) throw new AppError('conflict', '本次免费聊天已结束，请重新发送');
    return createHash('sha256')
      .update([row.salt, userId, characterId, conversationId, row.epoch].join('|'))
      .digest('hex');
  }

  /** 单账号共享一个在途请求。到期的执行者不能释放新租约。 */
  async acquire(userId: string, characterId?: string) {
    const id = newId();
    return this.db.transaction(async (tx) => {
      const trial = await this.trial.isVerifiedTester(userId, tx);
      const { rowCount } = await tx.query(
        `UPDATE billing.free_chat_users u SET lease_id=$2,expires_at=$3,lease_character_id=$5
       WHERE user_id=$1 AND coalesce((SELECT active FROM billing.free_chat_characters ch WHERE ch.user_id=$1 AND ch.character_id=$5),u.active)
       AND (lease_id IS NULL OR expires_at<=$4) AND ${freeAccess('$6')}`,
        [
          userId,
          id,
          new Date(this.clock.nowMs() + 180000),
          this.clock.now(),
          characterId ?? null,
          trial,
        ],
      );
      return rowCount ? id : null;
    });
  }

  async release(userId: string, id: string) {
    await this.db.query(
      'UPDATE billing.free_chat_users SET lease_id=NULL,lease_character_id=NULL,expires_at=NULL WHERE user_id=$1 AND lease_id=$2',
      [userId, id],
    );
  }

  async permits(
    tx: DbTx,
    userId: string | null,
    modelKey: string,
    lease?: string,
    characterId?: string | null,
    chat = true,
  ) {
    const trial =
      !!lease &&
      !!userId &&
      chat &&
      modelKey === 'weiban/v1-free' &&
      (await this.trial.isVerifiedTester(userId, tx));
    const {
      rows: [r],
    } = await tx.query<{ member: boolean; reserved: boolean; valid: boolean }>(
      `SELECT coalesce(ch.active,u.active,false) AS member, $2=ANY(c.model_keys) AS reserved,
        CASE WHEN $3::uuid IS NOT NULL THEN c.enabled AND ${leaseIsActive}
          AND u.lease_character_id IS NOT DISTINCT FROM $5 AND u.lease_id=$3 AND u.expires_at>$4
          AND ${freeAccess('$6')}
        ELSE false END AS valid FROM billing.free_chat_config c
        LEFT JOIN billing.free_chat_users u ON u.user_id=$1
        LEFT JOIN billing.free_chat_characters ch ON ch.user_id=u.user_id AND ch.character_id=$5 WHERE c.singleton`,
      [userId, modelKey, lease ?? null, this.clock.now(), characterId ?? null, trial],
    );
    if (!r) return false;
    return lease ? r.valid === true && r.reserved : (!chat || !r.member) && !r.reserved;
  }

  /** 仅从平台账号的年度来信冻结调用。派发时在同一事务中重新核对启用状态、价目表和总额度。 */
  async permitsAnnualLetter(tx: DbTx, priceVersionId?: string) {
    const {
      rows: [config],
    } = await tx.query<{ daily_limit: number }>(
      `SELECT c.daily_limit FROM billing.free_chat_config c
       JOIN billing.price_versions v ON v.status='active'
       WHERE c.singleton AND c.enabled AND c.model_keys=ARRAY['weiban/v1-free']::text[]
       AND ($1::uuid IS NULL OR v.id=$1)
       AND (SELECT bool_and(i.price_micros=0 AND i.cost_micros=0)
                AND bool_or(i.unit='input_tokens_per_million') AND bool_or(i.unit='output_tokens_per_million')
              FROM billing.price_items i WHERE i.price_version_id=v.id AND i.model_key='weiban/v1-free')
       FOR SHARE OF c,v`,
      [priceVersionId ?? null],
    );
    if (!config) return false;
    return priceVersionId ? this.countSend(tx, config.daily_limit) : true;
  }

  async authorizeSend(
    tx: DbTx,
    userId: string | null,
    modelKey: string,
    priceVersionId: string,
    lease?: string,
    characterId?: string | null,
    chat = true,
  ) {
    if (!lease) return this.permits(tx, userId, modelKey, undefined, characterId, chat);
    const trial =
      !!userId &&
      chat &&
      modelKey === 'weiban/v1-free' &&
      (await this.trial.isVerifiedTester(userId, tx));
    const {
      rows: [config],
    } = await tx.query<{ daily_limit: number }>(
      `SELECT c.daily_limit FROM billing.free_chat_config c JOIN billing.free_chat_users u ON u.user_id=$1
       JOIN billing.price_versions v ON v.id=$5 AND v.status='active'
       WHERE c.enabled AND $2=ANY(c.model_keys) AND ${leaseIsActive}
       AND u.lease_character_id IS NOT DISTINCT FROM $6 AND u.lease_id=$3 AND u.expires_at>$4
       AND ${freeAccess('$7')} FOR SHARE OF c,u,v`,
      [userId, modelKey, lease, this.clock.now(), priceVersionId, characterId ?? null, trial],
    );
    if (!config) return false;
    return this.countSend(tx, config.daily_limit);
  }

  private async countSend(tx: DbTx, dailyLimit: number) {
    const { day } = period(this.clock.nowMs());
    const { rowCount } = await tx.query(
      `INSERT INTO billing.free_chat_days(day,attempts) VALUES($1,1)
       ON CONFLICT(day) DO UPDATE SET attempts=free_chat_days.attempts+1
       WHERE $2::int=0 OR free_chat_days.attempts<$2`,
      [day, dailyLimit],
    );
    return rowCount === 1;
  }
}
