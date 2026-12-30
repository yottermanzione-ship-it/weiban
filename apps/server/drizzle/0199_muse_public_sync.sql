-- 独立开通，现有微博或候选投递权限不具备直发能力。
ALTER TABLE identity.admin_api_keys DROP CONSTRAINT admin_api_keys_scope_check,
  ADD CONSTRAINT admin_api_keys_scope_check CHECK (scope IN ('role-requests:complete','role-requests:fulfill','muse-weibo:publish','characters:correct','muse-public:submit','muse-public:sync'));
--> statement-breakpoint
CREATE TABLE characters.muse_public_revisions (
  character_id uuid NOT NULL REFERENCES characters.characters(id) ON DELETE CASCADE,
  entry_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  update_id uuid NOT NULL REFERENCES characters.public_updates(id) ON DELETE CASCADE,
  operation text NOT NULL CHECK (operation IN ('publish','withdraw')),
  authority text NOT NULL CHECK (authority IN ('artist','studio','organizer','publisher','award_body')),
  source_url text NOT NULL,
  source_key text NOT NULL,
  digest text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY(character_id,entry_id,revision)
);
--> statement-breakpoint
CREATE INDEX muse_public_revisions_source_idx ON characters.muse_public_revisions(character_id,source_key);
--> statement-breakpoint
CREATE INDEX muse_public_revisions_update_idx ON characters.muse_public_revisions(update_id);
