-- An account change must never refund a reserved SMS. The service clears actor linkage on deletion.
ALTER TABLE identity.phone_challenges DROP CONSTRAINT phone_challenges_user_id_fkey;
--> statement-breakpoint
ALTER TABLE identity.phone_challenges ADD CONSTRAINT phone_challenges_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES identity.users(id) ON DELETE SET NULL;
