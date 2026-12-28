CREATE TABLE billing.free_chat_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  daily_limit integer NOT NULL DEFAULT 0 CHECK (daily_limit >= 0),
  model_keys text[] NOT NULL DEFAULT '{}',
  CHECK (NOT enabled OR (daily_limit > 0 AND cardinality(model_keys) > 0))
);
INSERT INTO billing.free_chat_config DEFAULT VALUES;
CREATE TABLE billing.free_chat_days (
  day date PRIMARY KEY,
  attempts integer NOT NULL CHECK (attempts >= 0)
);
CREATE TABLE billing.free_chat_users (
  user_id uuid PRIMARY KEY,
  active boolean NOT NULL DEFAULT false,
  lease_id uuid,
  expires_at timestamptz
);
-- Queued messages keep their free-only restriction after the user opts out.
CREATE TABLE billing.free_chat_sources (
  user_id uuid NOT NULL REFERENCES billing.free_chat_users(user_id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  first_seq bigint NOT NULL,
  last_seq bigint NOT NULL CHECK (last_seq >= first_seq),
  PRIMARY KEY(user_id,conversation_id,last_seq)
);
