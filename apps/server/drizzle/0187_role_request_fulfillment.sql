ALTER TABLE characters.characters ADD COLUMN role_request_id uuid UNIQUE;
ALTER TABLE characters.characters ADD CONSTRAINT characters_role_request_draft_only
  CHECK (role_request_id IS NULL OR (kind = 'preset' AND published_revision IS NULL));

ALTER TABLE plaza.role_requests
  ADD COLUMN fulfillment_attach_pending boolean,
  ADD COLUMN fulfillment_revision integer;

CREATE INDEX role_requests_fulfillment_pending_idx ON plaza.role_requests(id)
  WHERE fulfillment_attach_pending = true;
