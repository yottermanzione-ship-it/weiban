DROP INDEX moments.moments_recent_feed_readers;
ALTER TABLE moments.badge_state DROP COLUMN public_feed_opened_at;
ALTER TABLE ai_runtime.public_moment_drafts DROP COLUMN photo;
