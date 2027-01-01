-- 丢弃未完成的扫描进度，不改变已采纳摘要的范围。
ALTER TABLE ai_runtime.chat_summary_states DROP COLUMN free_scan_seq;
