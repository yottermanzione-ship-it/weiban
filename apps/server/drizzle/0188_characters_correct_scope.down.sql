DELETE FROM identity.admin_api_keys WHERE scope = 'characters:correct';
ALTER TABLE identity.admin_api_keys DROP CONSTRAINT admin_api_keys_scope_check;
ALTER TABLE identity.admin_api_keys ADD CONSTRAINT admin_api_keys_scope_check
  CHECK (scope IN ('role-requests:complete', 'role-requests:fulfill', 'muse-weibo:publish'));
