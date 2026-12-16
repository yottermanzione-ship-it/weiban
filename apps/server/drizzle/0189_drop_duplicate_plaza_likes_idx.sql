-- S16：清理与 0061 likes_recent_idx 完全重复的 plaza.likes(work_id, created_at) 索引，保留 likes_recent_idx。
DROP INDEX IF EXISTS "plaza"."likes_work_created_idx";
