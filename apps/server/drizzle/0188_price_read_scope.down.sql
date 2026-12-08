-- 回退时先作废只读价目表凭证，并把 scope 改成约束允许的值，保留 key 的审计记录。
UPDATE identity.admin_api_keys
SET revoked_at = COALESCE(revoked_at, now()), scope = 'role-requests:complete'
WHERE scope = 'prices:read';
ALTER TABLE identity.admin_api_keys DROP CONSTRAINT admin_api_keys_scope_check;
ALTER TABLE identity.admin_api_keys ADD CONSTRAINT admin_api_keys_scope_check
  CHECK (scope IN ('role-requests:complete', 'role-requests:fulfill', 'muse-weibo:publish'));
