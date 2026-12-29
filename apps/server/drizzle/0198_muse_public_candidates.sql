-- 新权限只能查询公开角色列表和提交待审核资料，旧密钥权限不变。
ALTER TABLE identity.admin_api_keys DROP CONSTRAINT admin_api_keys_scope_check,
  ADD CONSTRAINT admin_api_keys_scope_check CHECK (scope IN ('role-requests:complete','role-requests:fulfill','muse-weibo:publish','characters:correct','muse-public:submit'));
--> statement-breakpoint
ALTER TABLE characters.public_updates DROP CONSTRAINT public_updates_source_check,
  ADD CONSTRAINT public_updates_source_check CHECK (source IN ('manual','auto_search','weibo_sync','muse'));
--> statement-breakpoint
CREATE UNIQUE INDEX public_updates_muse_key_idx ON characters.public_updates (character_id,source_key) WHERE source='muse';
