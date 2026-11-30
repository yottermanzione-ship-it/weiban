DROP INDEX chat.character_sticker_history_idx;
ALTER TABLE chat.conversations DROP COLUMN ai_sticker_frequency, DROP COLUMN previous_ai_sticker_frequency;
DROP TABLE chat.sticker_defaults;
