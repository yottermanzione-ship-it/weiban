CREATE TABLE media.personal_voices (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  character_id uuid NOT NULL,
  duration_ms integer NOT NULL CHECK (duration_ms BETWEEN 3000 AND 20000),
  selected boolean NOT NULL DEFAULT false,
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 128000),
  sample_ciphertext bytea NOT NULL CHECK (octet_length(sample_ciphertext) BETWEEN 1 AND 131072),
  created_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX personal_voice_pair_uq ON media.personal_voices (user_id, character_id);
--> statement-breakpoint
CREATE INDEX personal_voice_role_idx ON media.personal_voices (character_id);
