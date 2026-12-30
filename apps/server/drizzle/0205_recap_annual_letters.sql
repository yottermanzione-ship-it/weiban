-- 0191_recap_annual_letters.sql（2026-12：微伴年度来信）
--
-- 与 recap.year_recaps（10-25 年度统计回忆）并存，不改原表、不影响往年统计年报与既有用户。
-- 按 (user_id, character_id, year) 严格隔离：
-- - 用户拒绝邀请记 status = 'declined' 与 declined_at，避免聊天页反复打扰；
-- - 仅在用户主动点按「一键给我写封信」后转为 generating，生成完成后正文、角色名与口径整体按用户 DEK
--   信封加密存入 payload_ciphertext（AAD 绑定 year + character_id + contact_epoch）；表内不存明文正文或角色名；
-- - 重复点击与并发请求由唯一键 + 事务咨询锁幂等收口；失败写 failure_code / failure_message 支持显式重试。

CREATE SCHEMA IF NOT EXISTS recap;

CREATE TABLE recap.annual_letters (
  id                  uuid        PRIMARY KEY,
  user_id             uuid        NOT NULL,
  character_id        uuid        NOT NULL,
  year                integer     NOT NULL,
  contact_epoch       uuid        NOT NULL,
  conversation_id     uuid,
  status              text        NOT NULL,
  attempt_count       integer     NOT NULL DEFAULT 0,
  request_key         uuid,
  request_keys        uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(request_keys) <= 3),
  payload_ciphertext  bytea,
  usage_record_id     uuid,
  charged_micros      bigint,
  model_key           text,
  failure_code        text,
  failure_message     text,
  started_at          timestamptz,
  generated_at        timestamptz,
  declined_at         timestamptz,
  read_at             timestamptz,
  created_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL,
  version             integer     NOT NULL DEFAULT 1,
  CONSTRAINT annual_letters_owner_char_year UNIQUE (user_id, character_id, year),
  CONSTRAINT annual_letters_year_range CHECK (year BETWEEN 2026 AND 9999),
  CONSTRAINT annual_letters_status_check CHECK (status IN ('declined', 'generating', 'ready', 'failed')),
  CONSTRAINT annual_letters_attempt_nonneg CHECK (attempt_count >= 0),
  CONSTRAINT annual_letters_ready_payload CHECK (status <> 'ready' OR payload_ciphertext IS NOT NULL),
  CONSTRAINT annual_letters_version CHECK (version >= 1)
);

CREATE INDEX annual_letters_owner_char_year_idx
  ON recap.annual_letters (user_id, character_id, year DESC);
CREATE INDEX annual_letters_owner_status_idx
  ON recap.annual_letters (user_id, status);
CREATE INDEX annual_letters_character_idx
  ON recap.annual_letters (character_id);
CREATE INDEX annual_letters_conversation_status_idx
  ON recap.annual_letters (conversation_id, status)
  WHERE conversation_id IS NOT NULL;
