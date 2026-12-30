-- 不静默丢弃候选、审核记录或权限记录。新数据已产生时由值班人员选择配套备份。
ALTER TABLE identity.admin_api_keys DROP CONSTRAINT admin_api_keys_scope_check,
  ADD CONSTRAINT admin_api_keys_scope_check CHECK (scope IN ('role-requests:complete','role-requests:fulfill','muse-weibo:publish','characters:correct'));
--> statement-breakpoint
ALTER TABLE characters.public_updates DROP CONSTRAINT public_updates_source_check,
  ADD CONSTRAINT public_updates_source_check CHECK (source IN ('manual','auto_search','weibo_sync'));
--> statement-breakpoint
DROP INDEX characters.public_updates_muse_key_idx;
