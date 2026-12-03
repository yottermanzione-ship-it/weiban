-- Restores schema compatibility. Deleted conversations are recoverable only from backup.
ALTER TABLE chat.conversations DROP CONSTRAINT retired_official_conversations;
