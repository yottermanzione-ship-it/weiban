-- 回退时先作废只读价目表凭证，避免约束移除后留下无用途的有效 key。
UPDATE identity.admin_api_keys
SET revoked_at = COALESCE(revoked_at, now())
WHERE scope = 'prices:read';
ALTER TABLE identity.admin_api_keys DROP CONSTRAINT admin_api_keys_scope_check;
ALTER TABLE identity.admin_api_keys ADD CONSTRAINT admin_api_keys_scope_check
  CHECK (scope IN ('role-requests:complete', 'role-requests:fulfill', 'muse-weibo:publish'));
