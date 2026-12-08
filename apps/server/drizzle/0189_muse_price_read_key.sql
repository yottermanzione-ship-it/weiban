-- 2026-12-08：登记 Muse 的价目表只读凭证（仅 SHA-256，明文由操作者离线保管）。
-- 只在已存在有效管理员时登记；CI / 空库在迁移阶段还没有管理员，因此不会生成。
INSERT INTO identity.admin_api_keys
  (id, name, key_hash, key_prefix, scope, created_by, created_at, last_used_at, expires_at, revoked_at)
SELECT
  '5e605025-45dd-4df4-8603-ccca7b4aacfd',
  'muse-price-read',
  decode('0f020e3f08ca816a9b5731a9cd6a520d0fc5ac9eb1b96c6e6ff15999443b28d5', 'hex'),
  'wbak_F1d',
  'prices:read',
  u.id,
  now(),
  NULL,
  NULL,
  NULL
FROM identity.users u
WHERE u.role = 'admin' AND u.status = 'active' AND u.banned_at IS NULL
ORDER BY u.created_at, u.id
LIMIT 1
ON CONFLICT (key_hash) DO NOTHING;
