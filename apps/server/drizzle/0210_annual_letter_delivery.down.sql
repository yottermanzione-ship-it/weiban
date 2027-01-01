-- 旧版本只接受三枚请求键。保留新记录全部去重信息，不截断已写入的键。
DROP INDEX recap.annual_letters_delivery_idx;
ALTER TABLE recap.annual_letters
  DROP COLUMN retry_at,
  DROP COLUMN retry_round,
  ADD CONSTRAINT annual_letters_request_keys_check CHECK (cardinality(request_keys) <= 3) NOT VALID;
