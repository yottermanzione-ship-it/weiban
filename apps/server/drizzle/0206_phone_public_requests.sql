-- Separate request-frequency protection, independent of the billable SMS quota.
CREATE TABLE identity.phone_public_requests (
  number_mac text NOT NULL,
  ip_mac text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX phone_public_request_time ON identity.phone_public_requests(created_at);
