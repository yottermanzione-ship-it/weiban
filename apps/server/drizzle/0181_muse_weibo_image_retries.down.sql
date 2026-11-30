UPDATE ai_runtime.muse_weibo_inbox SET state='blocked' WHERE state='failed';
ALTER TABLE ai_runtime.muse_weibo_inbox DROP CONSTRAINT muse_weibo_inbox_state_check;
ALTER TABLE ai_runtime.muse_weibo_inbox ADD CONSTRAINT muse_weibo_inbox_state_check
  CHECK (state IN ('queued','publishing','published','blocked','withdrawn'));
ALTER TABLE ai_runtime.muse_weibo_inbox DROP COLUMN image_attempts;
