-- Each instance has a separate database, secret and scope. Never persist the clear phone or verification code.
CREATE TABLE identity.phone_bindings (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL UNIQUE REFERENCES identity.users(id) ON DELETE CASCADE,
  number_mac text NOT NULL UNIQUE,
  masked_phone text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE identity.phone_challenges (
  id uuid PRIMARY KEY,
  number_mac text NOT NULL,
  ip_mac text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('bind','login')),
  user_id uuid REFERENCES identity.users(id) ON DELETE CASCADE,
  state_mac text NOT NULL,
  binding_id uuid,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  ready boolean NOT NULL DEFAULT false,
  checking boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0,
  closed boolean NOT NULL DEFAULT false
);
--> statement-breakpoint
CREATE INDEX phone_challenge_number_time ON identity.phone_challenges(number_mac,created_at);
--> statement-breakpoint
CREATE INDEX phone_challenge_user_time ON identity.phone_challenges(user_id,created_at);
--> statement-breakpoint
CREATE INDEX phone_challenge_created ON identity.phone_challenges(created_at);
