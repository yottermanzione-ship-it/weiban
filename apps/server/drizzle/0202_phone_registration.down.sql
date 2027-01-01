-- Retire registration proofs while keeping the 24-hour SMS budget on downgrade.
UPDATE identity.phone_challenges SET purpose='login',closed=true,ready=false,checking=false,
  state_mac='',binding_id=NULL WHERE purpose='register';
--> statement-breakpoint
ALTER TABLE identity.phone_challenges DROP CONSTRAINT phone_challenges_purpose_check,
  ADD CONSTRAINT phone_challenges_purpose_check CHECK (purpose IN ('bind','login'));
