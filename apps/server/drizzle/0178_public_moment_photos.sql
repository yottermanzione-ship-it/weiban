-- Only newly generated platform drafts receive a photo. Existing rows keep their original presentation.
ALTER TABLE ai_runtime.public_moment_drafts ADD COLUMN photo jsonb;

-- Badge initialization and imported seen cursors do not indicate that a friend opened the new feed.
ALTER TABLE moments.badge_state ADD COLUMN public_feed_opened_at timestamptz;
CREATE INDEX moments_recent_feed_readers ON moments.badge_state(public_feed_opened_at)
  WHERE public_feed_opened_at IS NOT NULL;
