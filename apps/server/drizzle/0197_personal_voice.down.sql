-- 回退不得丢弃用户样本或留下悬空引用。有使用记录时先保留表，由值班人员按备份恢复。
DO $$
BEGIN
  IF EXISTS (SELECT FROM media.personal_voices) THEN
    RAISE EXCEPTION 'Personal voice data exists. Restore with the matching backup before downgrading.';
  END IF;
END $$;
--> statement-breakpoint
DROP TABLE media.personal_voices;
