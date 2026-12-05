-- Preserve key audit records and revoke any keys whose permission is being retired.
UPDATE identity.admin_api_keys
SET revoked_at = COALESCE(revoked_at, now()), scope = 'role-requests:complete'
WHERE scope = 'role-requests:fulfill';
ALTER TABLE identity.admin_api_keys DROP CONSTRAINT admin_api_keys_scope_check;
ALTER TABLE identity.admin_api_keys ADD CONSTRAINT admin_api_keys_scope_check
  CHECK (scope IN ('role-requests:complete', 'muse-weibo:publish'));
