ALTER TABLE identity.phone_challenges DROP CONSTRAINT phone_challenges_purpose_check,
  ADD CONSTRAINT phone_challenges_purpose_check CHECK (purpose IN ('bind','login','register','reset'));
