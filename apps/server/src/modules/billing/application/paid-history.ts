/**
 * 3.25（G1-7 好感度权益卡死）：这位用户是否付过费（契约 BillingPaidHistoryPort）。
 * 扫码充值和管理员代充写入 admin_grant。注册、迁移、会员赠送的积分不算充值。
 * 开通过 PRO+ = 有会员订单。两者任一即算付过费，一旦付过永久算（不会因会员到期回落）。
 */
import { Inject, Injectable } from '@nestjs/common';
import type { BillingPaidHistoryPort, Tx } from '@weiban/contracts';
import { asDbTx, DATABASE, type Database, type DbTx } from '../../../platform/index.js';

/** 账户内只把真实扫码入账和手动代充算作充值。未来新增赠送用途默认不触发余额提醒。 */
export async function hasRecharged(tx: DbTx, accountId: string): Promise<boolean> {
  const result = await tx.query<{ credited: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM billing.ledger_entries
       WHERE account_id = $1 AND type = 'admin_grant' AND amount_micros > 0
         AND (purpose IS NULL OR purpose = 'scan_recharge')
     ) AS credited`,
    [accountId],
  );
  return result.rows[0]?.credited === true;
}

@Injectable()
export class PaidHistoryService implements BillingPaidHistoryPort {
  constructor(@Inject(DATABASE) private readonly database: Database) {}

  async hasPaidBefore(userId: string, tx?: Tx): Promise<boolean> {
    const run = tx ? asDbTx(tx) : this.database;
    const result = await run.query<{ paid: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM billing.ledger_entries e
         JOIN billing.accounts a ON a.id = e.account_id
         WHERE a.user_id = $1 AND a.kind = 'user' AND e.type = 'admin_grant'
           AND (e.purpose IS NULL OR e.purpose NOT IN (
             'signup_bonus', 'membership_bonus', 'migration_member_compensation', 'migration_welcome_bonus'
           ))
       ) OR EXISTS (
         SELECT 1 FROM billing.membership_orders o WHERE o.user_id = $1
       ) AS paid`,
      [userId],
    );
    return result.rows[0]?.paid === true;
  }
}
