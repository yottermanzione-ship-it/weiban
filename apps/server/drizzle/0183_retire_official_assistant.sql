-- Fence previous app versions and import tools before selecting the chats to purge.
ALTER TABLE chat.conversations ADD CONSTRAINT retired_official_conversations
  CHECK (official_identity_key IS NULL) NOT VALID;

-- Realtime updates are encrypted per user. Invalidate only the owners' obsolete
-- snapshots, exactly as a client returning after retention has to rebuild.
-- One extra sequence also catches a client that was fully caught up.
WITH removed AS (
  DELETE FROM chat.conversations WHERE official_identity_key = 'official:xiaov'
  RETURNING owner_user_id
), cursors AS (
  INSERT INTO realtime.user_update_cursors AS existing (user_id, last_update_seq, trimmed_through)
  SELECT DISTINCT owner_user_id, 1, 1 FROM removed
  ON CONFLICT (user_id) DO UPDATE
    SET last_update_seq = existing.last_update_seq + 1,
        trimmed_through = existing.last_update_seq + 1
  RETURNING user_id, last_update_seq
)
SELECT pg_notify('weiban_realtime_update',
  json_build_object('userId', user_id, 'updateSeq', last_update_seq)::text)
FROM cursors;

ALTER TABLE chat.conversations VALIDATE CONSTRAINT retired_official_conversations;

UPDATE model_access.settings SET value = value #- '{internal,small_v}', updated_at = now()
WHERE key = 'model_uses' AND (value->'internal') ? 'small_v';
DELETE FROM model_access.platform_purpose_limits WHERE purpose = 'small_v';

-- pg-boss is installed on first worker start, after schema migrations on a fresh database.
DO $$
BEGIN
  IF to_regclass('pgboss.job') IS NOT NULL THEN
    DELETE FROM pgboss.job WHERE name IN ('official.reply', 'official.reply_keyed')
      AND state IN ('created', 'retry', 'active');
  END IF;
END $$;
