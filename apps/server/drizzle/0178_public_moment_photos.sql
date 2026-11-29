-- Only newly generated platform drafts receive a photo. Existing rows keep their original presentation.
ALTER TABLE ai_runtime.public_moment_drafts ADD COLUMN photo jsonb;
