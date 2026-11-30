ALTER TABLE ai_runtime.muse_weibo_inbox
  ADD COLUMN image_attempts integer NOT NULL DEFAULT 0
    CHECK (image_attempts >= 0 AND image_attempts <= 6);
ALTER TABLE ai_runtime.muse_weibo_inbox DROP CONSTRAINT muse_weibo_inbox_state_check;
ALTER TABLE ai_runtime.muse_weibo_inbox ADD CONSTRAINT muse_weibo_inbox_state_check
  CHECK (state IN ('queued','publishing','published','blocked','withdrawn','failed'));
