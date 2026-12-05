ALTER TABLE plaza.role_requests
  DROP COLUMN fulfillment_attach_pending,
  DROP COLUMN fulfillment_revision;
ALTER TABLE characters.characters DROP COLUMN role_request_id;
