-- 不允许丢弃版本历史后再接收旧请求，也不扩大旧密钥范围。
DO $$
BEGIN
  IF EXISTS (SELECT FROM characters.muse_public_revisions) OR
     EXISTS (SELECT FROM identity.admin_api_keys WHERE scope='muse-public:sync') THEN
    RAISE EXCEPTION 'Muse sync data exists. Restore a matching backup before downgrading.';
  END IF;
END $$;
--> statement-breakpoint
DROP TABLE characters.muse_public_revisions;
--> statement-breakpoint
ALTER TABLE identity.admin_api_keys DROP CONSTRAINT admin_api_keys_scope_check,
  ADD CONSTRAINT admin_api_keys_scope_check CHECK (scope IN ('role-requests:complete','role-requests:fulfill','muse-weibo:publish','characters:correct','muse-public:submit'));
