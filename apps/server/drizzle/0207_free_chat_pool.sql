CREATE TABLE billing.free_chat_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  daily_limit integer NOT NULL DEFAULT 0 CHECK (daily_limit >= 0),
  model_keys text[] NOT NULL DEFAULT '{}',
  CHECK (NOT enabled OR (cardinality(model_keys) > 0))
);
INSERT INTO billing.free_chat_config DEFAULT VALUES;
CREATE TABLE billing.free_chat_days (
  day date PRIMARY KEY,
  attempts integer NOT NULL CHECK (attempts >= 0)
);
CREATE TABLE billing.free_chat_users (
  user_id uuid PRIMARY KEY,
  active boolean NOT NULL DEFAULT false,
  session_salt uuid NOT NULL DEFAULT gen_random_uuid(),
  lease_character_id uuid,
  lease_id uuid,
  expires_at timestamptz
);
-- A missing override follows the user's global choice. False is an explicit paid override.
CREATE TABLE billing.free_chat_characters (
  user_id uuid NOT NULL REFERENCES billing.free_chat_users(user_id) ON DELETE CASCADE,
  character_id uuid NOT NULL,
  active boolean NOT NULL,
  PRIMARY KEY(user_id,character_id)
);
-- Queued messages keep their free-only restriction after the user opts out.
CREATE TABLE billing.free_chat_sources (
  user_id uuid NOT NULL REFERENCES billing.free_chat_users(user_id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  clear_seq bigint NOT NULL DEFAULT 0,
  first_seq bigint NOT NULL,
  last_seq bigint NOT NULL CHECK (last_seq >= first_seq),
  PRIMARY KEY(user_id,conversation_id,last_seq)
);

-- Corrections classify one existing manual receipt. No money/points are created or mutated.
CREATE TABLE billing.free_chat_decisions (
  entry_id uuid PRIMARY KEY REFERENCES billing.ledger_entries(id) ON DELETE CASCADE,
  confirmed_fen integer NOT NULL CHECK (confirmed_fen >= 0),
  reviewed_at timestamptz NOT NULL
);
CREATE TABLE billing.free_chat_membership_decisions (
  entry_id uuid PRIMARY KEY REFERENCES billing.membership_orders(id) ON DELETE CASCADE,
  confirmed_fen integer NOT NULL CHECK (confirmed_fen >= 0),
  reviewed_at timestamptz NOT NULL
);
-- Source amounts are counted once. An expired membership remains a purchase.
-- Unknown legacy manual credits can be confirmed separately from the immutable wallet ledger.
CREATE VIEW billing.free_chat_payments AS
SELECT o.user_id, o.id AS source_id, 'scan'::text AS kind,
  CASE WHEN o.base_fen=500 AND o.amount_fen BETWEEN 490 AND 499 THEN 500
       ELSE o.amount_fen END::bigint AS paid_fen,
  o.amount_fen::bigint AS recorded_fen, o.created_at
FROM billing.scan_orders o
JOIN billing.scan_receipts r ON r.order_id=o.id AND r.status='matched'
  AND r.channel=o.channel AND r.amount_fen=o.amount_fen
JOIN billing.ledger_entries e ON e.id=o.ledger_entry_id AND e.type='admin_grant'
  AND e.purpose='scan_recharge' AND e.amount_micros>0 AND e.bonus_delta_micros=0
  AND e.idempotency_key='scan_payment:'||o.id::text
JOIN billing.accounts a ON a.id=e.account_id AND a.kind='user' AND a.user_id=o.user_id
WHERE o.status='paid' AND o.kind='recharge' AND o.paid_at IS NOT NULL
UNION ALL
SELECT m.user_id, m.id,
  CASE WHEN d.entry_id IS NOT NULL THEN 'reviewed_member'
       WHEN r.id IS NOT NULL OR x.confirmed THEN 'membership' ELSE 'pending_member' END,
  CASE WHEN d.entry_id IS NOT NULL THEN d.confirmed_fen
       WHEN r.id IS NOT NULL OR x.confirmed THEN m.price_fen ELSE 0 END,
  m.price_fen, m.created_at
FROM billing.membership_orders m
LEFT JOIN billing.scan_orders o ON o.id=m.client_order_id
LEFT JOIN billing.scan_receipts r ON o.user_id=m.user_id AND o.kind='membership' AND o.membership_order_id=m.id
  AND o.amount_fen=m.price_fen AND o.status='paid' AND o.paid_at IS NOT NULL
  AND r.order_id=o.id AND r.status='matched' AND r.channel=o.channel AND r.amount_fen=o.amount_fen
LEFT JOIN billing.free_chat_membership_decisions d ON d.entry_id=m.id
CROSS JOIN LATERAL (
  -- 金额写在备注中的人工单需核对实收，不使用套餐标价代替。
  SELECT btrim(COALESCE(m.note,'')) ~ '^(已收款|确认收款|已到账|确认到账|已付款|已支付|付款成功|收款成功)$' AS confirmed
) x
WHERE m.price_fen>0 AND (r.id IS NOT NULL OR (o.id IS NULL AND COALESCE(m.note,'') !~*
  '(赠|退[款费]|退回|补偿|奖励|活动|福利|兑换|系统|迁移|测试|免[费单]|冲正|未付|未支|未到账|未收|没有付|没付|待付|待收|未结|取消|拒付|撤销|白送|礼物|送会员|^送|无偿|补发|支付失败|gift|test|refund)'))
UNION ALL
SELECT a.user_id, e.id,
  CASE WHEN e.type='admin_deduct' THEN 'refund'
       WHEN d.entry_id IS NOT NULL THEN 'reviewed'
       WHEN x.confirmed THEN 'manual'
       ELSE 'pending' END,
  CASE WHEN e.type='admin_deduct' THEN e.amount_micros/10000
       WHEN d.entry_id IS NOT NULL THEN d.confirmed_fen
       WHEN x.confirmed THEN e.amount_micros/10000
       ELSE 0 END,
  e.amount_micros/10000, e.created_at
FROM billing.accounts a
JOIN billing.ledger_entries e ON e.account_id=a.id
LEFT JOIN billing.free_chat_decisions d ON d.entry_id=e.id
CROSS JOIN LATERAL (
   SELECT COALESCE(e.reason,'') ~* '(确认收款|充值到账|到账补单|实收|实付|支付成功|已收款|已到账|转账到账|^((微信|支付宝|手动|人工|扫码|用户|线下|积分|代客|代|后台)[[:space:]]*)*(充值|补单|补账|代充|收款|转账)[[:space:]0-9.元积分¥￥]*$)'
     AND COALESCE(e.reason,'') !~* '([0-9０-９]|未|非|无|不|没|待|失败|错误|疑|否|取消|作废|重复|虚拟|活动|优惠券|撤销|异常|不足|扣款|核实|待核|会员|减免|欠款|垫付|取消|示例|样例)' AS confirmed
) x
WHERE a.kind='user' AND a.user_id IS NOT NULL AND e.purpose IS NULL
  AND e.operator_user_id IS NOT NULL
  AND starts_with(e.idempotency_key,'admin:'||a.user_id::text||':')
  AND ((e.type='admin_grant' AND e.bonus_delta_micros=0 AND e.amount_micros>=10000
        AND COALESCE(e.reason,'') !~* '(退[款费]|返还|退回|补偿|迁移|赠|福利|奖励|活动奖|系统|测试|误[发加充]|扣回|冲正|兑换码|礼物|签到|补贴|迁入|还原|回滚|恢复|赔付|bonus|refund|gift|test)')
    OR (e.type='admin_deduct' AND e.amount_micros<0
        AND COALESCE(e.reason,'') ~* '(退款|退费|撤销充值|充值冲正|原路退回|退回充值|退回实付|扣回充值|refund)'
        AND COALESCE(e.reason,'') !~* '(未退|不退|无需退款|退款失败|测试|赠送|补偿)'));
