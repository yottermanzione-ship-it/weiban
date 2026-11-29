CREATE TABLE chat.sticker_defaults (
  user_id uuid PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT true,
  frequency text NOT NULL DEFAULT 'low' CHECK (frequency IN ('low','normal','high'))
);
ALTER TABLE chat.conversations ADD COLUMN ai_sticker_frequency text
  CHECK (ai_sticker_frequency IN ('off','low','normal','high')),
  ADD COLUMN previous_ai_sticker_frequency text CHECK (previous_ai_sticker_frequency IN ('inherit','off','low','normal','high'));
CREATE INDEX character_sticker_history_idx ON chat.messages(conversation_id,seq DESC)
  WHERE sender_kind='character' AND scope='normal' AND status='normal';
