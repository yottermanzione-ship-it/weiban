ALTER TABLE ai_runtime.muse_weibo_inbox
  ADD COLUMN image_urls text[] NOT NULL DEFAULT '{}',
  ADD COLUMN image_media_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN image_lease_id uuid,
  ADD COLUMN image_lease_until timestamptz,
  ADD COLUMN last_error text,
  ADD CONSTRAINT muse_weibo_image_counts CHECK (cardinality(image_urls) <= 9 AND cardinality(image_media_ids) <= cardinality(image_urls));
