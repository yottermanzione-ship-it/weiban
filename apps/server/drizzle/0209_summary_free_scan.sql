-- 仅表示这一段已经核对过免费来源，不代表已生成摘要或可以移除原文。
ALTER TABLE ai_runtime.chat_summary_states
  ADD COLUMN free_scan_seq bigint CHECK (free_scan_seq BETWEEN 0 AND 9007199254740991);
