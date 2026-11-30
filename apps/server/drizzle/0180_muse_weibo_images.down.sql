ALTER TABLE ai_runtime.muse_weibo_inbox
  DROP CONSTRAINT muse_weibo_image_counts,
  DROP COLUMN last_error,
  DROP COLUMN image_lease_until,
  DROP COLUMN image_lease_id,
  DROP COLUMN image_media_ids,
  DROP COLUMN image_urls;
