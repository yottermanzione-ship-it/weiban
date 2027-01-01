-- 仅已请求、未交付的来信可以排队。按原请求去重，不再因技术失败锁死。
ALTER TABLE recap.annual_letters
  DROP CONSTRAINT annual_letters_request_keys_check,
  ADD COLUMN retry_at timestamptz,
  ADD COLUMN retry_round integer NOT NULL DEFAULT 0 CHECK (retry_round >= 0);

CREATE INDEX annual_letters_delivery_idx ON recap.annual_letters (retry_at)
  WHERE retry_at IS NOT NULL AND status IN ('failed','generating');

-- 旧版本在第 3 次失败时覆盖了实际原因。只有最近一次写作确实因技术问题失败才自动接续。
UPDATE recap.annual_letters AS l
SET retry_at = now()
WHERE l.status = 'failed' AND l.failure_code = 'attempt_limit_reached'
  AND l.request_key IS NOT NULL AND l.started_at IS NOT NULL
  AND (SELECT u.error_code FROM model_access.usage_records AS u
       WHERE u.user_id = l.user_id AND u.character_id = l.character_id
         AND u.purpose = 'annual_letter' AND u.billing_owner = 'platform'
         AND u.created_at >= l.started_at AND u.created_at <= l.updated_at
       ORDER BY u.created_at DESC, u.id DESC LIMIT 1)
       IN ('truncated_reasoning', 'truncated', 'empty_output','timeout','provider_error','budget_exceeded');
UPDATE recap.annual_letters SET retry_at = started_at + interval '3 minutes'
WHERE status = 'generating' AND request_key IS NOT NULL;
