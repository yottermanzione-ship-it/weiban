import { IDENTITY_DIRECTORY_PORT } from '../../identity/index.js';
import type { IdentityDirectoryPort } from '@weiban/contracts';
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  AUDIT_LOG,
  CLOCK,
  DATABASE,
  type AuditLog,
  type Clock,
  type Database,
  type DbTx,
} from '../../../platform/index.js';

type Reader = Pick<DbTx, 'query'>;

// 按当期已核实金额累计。不能由余额、会员等级、赠送积分、前端参数或某次回执猜测。
const paidHistory = `(SELECT coalesce(sum(paid_fen),0)>=500 FROM billing.free_chat_payments WHERE user_id=$1::uuid)`;
/** 生产预备版仅核对资格。没有模型上架、价格变更或用户开关。 */
@Injectable()
export class FreeChatPool {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
    @Inject(IDENTITY_DIRECTORY_PORT) private readonly directory: IdentityDirectoryPort,
  ) {}

  async hasPaid(userId: string, reader: Reader = this.db) {
    const { rows } = await reader.query<{ paid: boolean }>(`SELECT ${paidHistory} AS paid`, [
      userId,
    ]);
    return rows[0]?.paid === true;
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
}
