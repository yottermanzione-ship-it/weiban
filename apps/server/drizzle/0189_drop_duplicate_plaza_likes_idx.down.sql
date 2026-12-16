-- 0189 回滚：恢复 0074 创建的 plaza.likes(work_id, created_at) 索引。
CREATE INDEX IF NOT EXISTS "likes_work_created_idx" ON "plaza"."likes" ("work_id", "created_at");
