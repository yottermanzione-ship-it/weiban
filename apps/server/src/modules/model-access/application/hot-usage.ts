/** 滑动七天内成功的普通会话文本请求。查询只向应用返回排好序的模型键。 */
export const HOT_USAGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const HOT_USAGE_TTL_MS = 60 * 1000;

export const hotUsageOrderSql = `
  WITH winners AS (
    SELECT DISTINCT ON (u.user_id, coalesce(u.task_key, u.id)) u.model_key
    FROM model_access.usage_records u
    LEFT JOIN model_access.task_outcomes t
      ON t.task_key = u.task_key AND t.user_id = u.user_id AND t.purpose = u.purpose
    WHERE u.created_at >= $1 AND u.created_at < $2
      AND u.status = 'succeeded' AND u.purpose = 'chat_reply'
      AND u.billing_owner = 'user' AND u.model_role = 'chat' AND NOT u.counts_as_background
      AND u.media_units IS NULL AND u.conversation_id IS NOT NULL
      AND u.conversation_kind IN ('direct', 'group')
      AND u.scenario_mode IS DISTINCT FROM 'adult'
      AND coalesce(u.prompt_template_version, '') NOT LIKE '%:call'
      -- 小程序、宠物任务复用 chat_reply 和会话 ID，但并非用户在聊天页的文字对话。
      AND coalesce(u.prompt_template_version, '') !~ '^(play|pet)-v[0-9]+'
      -- 回执存在时，仅按明确被采用的成功记录归属。旧计费用量关联可能只对应本地兜底。
      AND ((t.task_key IS NULL AND NOT u.requires_delivery_receipt
        AND (u.conversation_kind <> 'group' OR u.task_key IS NULL OR NOT EXISTS (
          SELECT 1 FROM model_access.usage_records later
          WHERE later.task_key = u.task_key AND later.user_id = u.user_id
            AND later.purpose = u.purpose AND later.requires_delivery_receipt
        )))
        OR (t.state = 'delivered' AND u.id = t.usage_record_id))
    ORDER BY u.user_id, coalesce(u.task_key, u.id), u.completed_at DESC NULLS LAST, u.created_at DESC, u.id DESC
  )
  SELECT model_key AS "modelKey" FROM winners GROUP BY model_key
  ORDER BY count(*) DESC, model_key COLLATE "C"
`;
