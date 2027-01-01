import { newId, type DbTx } from '../../../platform/index.js';

/** 调用方已持有用户行锁。按此顺序与发码串行，不允许解封、改角色或注销恢复旧凭证。
 * 注销时剥离全部关联，仅留短期防滥用计数，不能靠反复注册注销退还额度。
 */
export async function invalidatePhoneProofs(
  tx: DbTx,
  userId: string,
  action: 'revoke' | 'unbind' | 'delete' = 'revoke',
) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('identity.phone:issue',0))");
  await tx.query(
    `UPDATE identity.phone_challenges SET closed=true,ready=false,checking=false,
        user_id=CASE WHEN $2::boolean THEN NULL ELSE user_id END,binding_id=NULL,state_mac=''
    WHERE user_id=$1 OR binding_id IN (SELECT id FROM identity.phone_bindings WHERE user_id=$1)`,
    [userId, action === 'delete'],
  );
  // 只有账号注销可移除用户 ID。解绑、封禁或修改权限后每人次数不能重新开始。
  if (action !== 'revoke')
    await tx.query('DELETE FROM identity.phone_bindings WHERE user_id=$1', [userId]);
  else
    await tx.query('UPDATE identity.phone_bindings SET id=$2 WHERE user_id=$1', [userId, newId()]);
}
