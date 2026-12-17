ALTER TABLE model_access.usage_records ADD COLUMN IF NOT EXISTS requires_delivery_receipt boolean NOT NULL DEFAULT false;
