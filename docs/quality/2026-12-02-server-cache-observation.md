# 模型缓存修复后的真实调用观察

截至北京时间 2026-12-02 19:17。**这次观测无法确认 #159 普遍减少了未缓存输入。** DeepSeek V4.1 Flash 的全量有效回执命中率上升了 6.43 个百分点，同时每次有效调用的输入变长。把会话、场景、线路和输入长度配平后，每次平均多用 639 个未缓存 token；一个高频会话就足以改变差值的方向。阿布（Abliterated Model）的完整自然日样本没有前后重叠的有效会话。

## 部署与比较窗口

香港发布历史的 `release` 行记录了完整提交 `06f139f0fe4f3f150f2488e0bd3e2f87a5ecdb02` 的发布时间，为 UTC 11 月 23 日 22:36:20，换算北京时间为 **11 月 24 日 06:36:20**。之前的 Git 合并时间为北京时间 06:32:13。修复同时调整了缓存回执统计、主动消息提示的顺序，以及未发生变化的记忆内容放置。期间还有其他版本上线。[PR #159](https://github.com/yottermanzione-ship-it/weiban/pull/159)

主比较采用北京时间 11/17–11/23 与 11/25–12/1。两段各有七个完整自然日，各覆盖周一到周日一次，排除了部署当天。12/1 是后窗的一天；12/2 单独统计到 19:17，不能与全天流量直接比较。另用部署时刻前后紧邻的各 168 小时检验窗口选择的影响。

## 回执、输入与未缓存量

计数对象是成功文本调用的用量记录。先限定目录模型名末段为 `deepseek-v4.1-flash` 或 `abliterated-model`。每笔用量最多选一个已完成的文本尝试，有尝试或正规化输入大于零才进入分母。只有供应商给出的总输入、缓存读取均为有效整数，且总输入为正、读取不超过总输入时，才计入有效回执。明确零命中与缺字段分别计数。表中“有效回执”和“输入覆盖”分别按调用次数和正规化输入 token 数计算；“命中”是有效缓存读取 token 总和除以有效总输入 token 总和。每次未缓存量仅对有有效回执的成功调用可测。七日前后两种模型的无效、未留计量记录均为零，有效回执中本地估算标记均为零。[正式回执口径](https://github.com/yottermanzione-ship-it/weiban/blob/4eb8a02d7113bd19c562bb5a85b7cb4d7351793c/apps/server/src/modules/model-access/application/cache-usage-receipts.ts) · [汇总实现](https://github.com/yottermanzione-ship-it/weiban/blob/4eb8a02d7113bd19c562bb5a85b7cb4d7351793c/apps/server/src/modules/model-access/application/cache-usage-report.ts)

| 模型与窗口 | 有效回执 / 成功调用 | 输入覆盖 | 明确零 / 缺失 | 命中 token / 有效输入 token | 命中 | 每次未缓存 token |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| DeepSeek，发布前 7 天 | 3,988 / 5,696（70.01%） | 83.70% | 387 / 1,708 | 23,718,798 / 49,690,520 | 47.73% | 6,512.5 |
| DeepSeek，发布后 7 天 | 2,341 / 3,590（65.21%） | 85.09% | 205 / 1,249 | 28,237,768 / 52,134,587 | 54.16% | 10,208.0 |
| 阿布，发布前 7 天 | 17 / 40（42.50%） | 64.54% | 14 / 23 | 2,688 / 161,344 | 1.67% | 9,332.7 |
| 阿布，发布后 7 天 | 53 / 53（100%） | 100% | 19 / 0 | 87,808 / 525,958 | 16.69% | 8,267.0 |
| DeepSeek，12/1 全天 | 101 / 303（33.33%） | 37.64% | 53 / 202 | 151,733 / 419,189 | 36.20% | 2,648.1 |
| DeepSeek，12/2 至 19:17 | 67 / 187（35.83%） | 58.47% | 19 / 120 | 198,592 / 295,671 | 67.17% | 1,448.9 |
| 阿布，12/1 全天、12/2 至 19:17 | 两段分别 0 / 0 | — | 两段均 0 / 0 | 两段均 0 / 0 | — | — |

DeepSeek 有效回执每次总输入从 12,460 增到 22,270 个 token，未缓存量增加约 3,696 个。仅限私聊回复时，有效回执命中为 50.61%（3,061/3,853 次有效）和 54.54%（1,914/2,395）。主动消息对应 5.92%（175/326）和 30.33%（38/128），后窗覆盖较低，严格长度配对没有主动消息通过。

**12/1 的低覆盖可定位到一路。** 其中一条模型线路 241 次调用里有 39 个有效回执，另 202 个都有总输入数，均缺少缓存读取数；另一条线路有 62/62 个有效回执。12/2 截止时，120 个缺失也都有总输入但没有缓存读取。两段的缺失都被适配器明确记为 `missing`，没有使用本地估算。现有技术字段无法区分供应商省略与中转未透传，不能据此判断实际没有命中。[适配器字段读取](https://github.com/yottermanzione-ship-it/weiban/blob/4eb8a02d7113bd19c562bb5a85b7cb4d7351793c/apps/server/src/modules/model-access/infra/cache-usage.ts)

## 尽量比较同一类调用

以有有效回执、非本地估算、有会话归属的成功调用为候选。在库内精确匹配用户、会话、业务用途、群/私聊、情景、提示模板版本、目录模型、上游账号与上游模型名。主结果再用倍数为 1.10 的对数输入长度桶。每层最多取前后较小的调用数，按输入长度排序后等分取对，前后各用一次。相邻桶不合并，候选少的会话会落选。这里只输出聚合结果，不导出个人或会话标识。

| DeepSeek 自然日窗口的匹配方式 | 对数 / 会话数 | 每次未缓存，前 → 后 | 每对差，后减前 |
| --- | ---: | ---: | ---: |
| 同会话、同场景与线路，不限制输入长度 | 952 / 29 | 11,312.9 → 17,506.8 | +6,193.9 |
| 加 10% 长度桶 | 315 / 24 | 8,291.4 → 8,930.9 | +639.4 |
| 改用 5% 长度桶 | 278 / 19 | 8,022.8 → 8,966.8 | +944.0 |
| 10% 长度桶中去掉对数最多的会话 | 93 / 23 | 6,134.4 → 5,637.0 | −497.4 |
| 10% 长度桶再匹配相邻调用间隔档 | 284 / 20 | 7,092.0 → 8,991.5 | +1,899.5 |

主窗口 DeepSeek 前后分别有 3,383 和 2,111 次具有会话归属的有效调用，分属 165 与 89 个会话，其中 30 个会话两周都出现。严格配对留下 315 对，全部为私聊回复，实际最大输入长度比 1.087。前后配对总输入为 6,779,449 和 6,807,620，有效缓存命中率为 61.47% 和 58.68%；140 对未缓存量下降，配对差中位数为 +364。最大会话占 222 对（70.5%），它的每对差为 +1,116。按会话等权后，每次未缓存量平均少 545 个，24 个会话中 13 个下降。按请求频率加权与按会话等权回答不同的问题。

相邻间隔敏感性用同一自然日窗口内最近一次同会话、同模型线路与同场景的成功调用，按小于 5 分钟、5 至小于 30 分钟、30 至小于 60 分钟、至少 60 分钟分档。每个窗口的第一次调用没有前序观测，排除。284 对中仍有 215 对出自同一会话。该间隔是应用端代理量，供应商实际淘汰策略、流量分配和节点缓存状态不可见。

阿布在自然日窗口前后各有 3 个具备有效回执的会话，没有交集。改用截至部署时刻与从部署时刻开始的两个 168 小时窗口后，DeepSeek 命中为 47.92% → 54.55%，严格配对有 27 个会话 429 对，每对未缓存多 1,191。阿布命中为 10.90%（45/65）→15.74%（66/66），只出现 1 个会话的 3 对可比调用，每对多 1,381。少量跨界活跃流量会明显改变阿布的粗率；任何一种窗口都不足以支持阿布普遍节省的判断。

## 下一项可以验证的改动

先核对 12/1 缺回执集中的线路是否完整透传缓存用量，再用合成材料验证关系与设置片段是否在内容未变时仍发生序列化变化。后窗取 DeepSeek 私聊回复，上一次与本次相隔至多 5 分钟，属于不同任务，并且线路、模型、请求选项及缓存键未变。首次变化在动态尾部的 1,255 次中有 1,022 个有效回执，输入 17,877,091，命中 9,568,307（53.52%）。首部变化的 34 次中有 14 个有效回执，输入 133,482，命中 21,257（15.92%）；34 次里有 24 次首个变化段是关系与设置，其中 11 次有有效回执。诊断记录的是结构分类，样本构成和覆盖不同，此比较只用于选择实验。合成对照可固定同一路线、模型、输入长度和间隔，对比关系内容不变时整段序列及前缀是否稳定，再比较有效回执的未缓存量。此调查没有发出模型请求。[结构诊断定义](https://github.com/yottermanzione-ship-it/weiban/blob/4eb8a02d7113bd19c562bb5a85b7cb4d7351793c/apps/server/src/modules/model-access/domain/prompt-cache-observation.ts)

## 复核方法

香港生产 PostgreSQL 只读事务，单条查询超时 12 秒、锁等待上限 300 毫秒。所有连接、分层和配对均在数据库内完成，发回的唯一结果是类别、聚合计数及 token 数。没有查询聊天或提示正文、用户资料、密钥、请求体、加密缓存或生产日志。以下保留主表与配对的可复算 SQL；12/2 截至 19:17 的查询沿用同一状态分类，另核对回执字段是否有数字。统计公式和窗口是观察定义，不能据此换算现金、回推缺失回执的真实命中或证明部署的因果效果。

<details>
<summary>主对比的 SQL</summary>

两段查询均在同一只读事务设置下，以以下公共 CTE 开头。限定的两个目录模型合计覆盖本次筛查中 DeepSeek 和阿布对应的全部成功文本记录，未把其他模型混入分母。

```sql
WITH scope AS (
  SELECT u.id,u.user_id,u.conversation_id,u.created_at,u.model_key,u.upstream_id,u.upstream_model_id,
    u.purpose,u.conversation_kind,u.scenario_mode,u.prompt_template_version,u.estimated,
    CASE WHEN lower(u.model_key) ~ '(^|/)deepseek-v4[.]1-flash$' THEN 'DeepSeek' ELSE 'Abu' END family,
    CASE WHEN u.created_at < '2026-11-24T00:00:00+08:00' THEN 'pre' ELSE 'post' END period,
    u.input_tokens::bigint + u.cached_input_tokens + u.cache_write_5m_tokens + u.cache_write_1h_tokens AS normalized
  FROM model_access.usage_records u
  WHERE u.status='succeeded' AND u.media_units IS NULL
    AND lower(u.model_key) ~ '(^|/)(deepseek-v4[.]1-flash|abliterated-model)$'
    AND ((u.created_at >= '2026-11-17T00:00:00+08:00' AND u.created_at < '2026-11-24T00:00:00+08:00')
      OR (u.created_at >= '2026-11-25T00:00:00+08:00' AND u.created_at < '2026-12-02T00:00:00+08:00'))
), classified AS MATERIALIZED (
  SELECT s.*,CASE
    WHEN a.obs->'version' = '1'::jsonb THEN CASE
      WHEN a.obs->>'state' IN ('missing','invalid') THEN a.obs->>'state'
      WHEN a.obs->>'state' = 'reported' AND v.ok THEN 'reported' ELSE 'invalid' END
    WHEN NOT flags.has_obs AND flags.has_legacy THEN CASE
      WHEN raw.c IS NULL OR raw.c = 'null'::jsonb THEN 'missing' WHEN v.ok THEN 'reported' ELSE 'invalid' END
    ELSE 'not_recorded' END state,n.t AS total,n.c AS cached
  FROM scope s
  LEFT JOIN LATERAL (
    SELECT true AS present,a.reported_usage->'cacheUsage' AS obs,a.reported_usage->'reported' AS legacy
    FROM model_access.generation_attempts a WHERE a.usage_record_id=s.id
      AND a.phase='finished' AND a.bound_snapshot ? 'ceiling'
    ORDER BY a.finished_at DESC NULLS LAST,a.created_at DESC,a.id DESC LIMIT 1
  ) a ON true
  CROSS JOIN LATERAL (SELECT a.obs IS NOT NULL AND a.obs <> 'null'::jsonb AS has_obs,
      jsonb_typeof(a.legacy)='object' AND NOT (a.legacy ? 'cacheWriteTokens') AS has_legacy) flags
  CROSS JOIN LATERAL (SELECT CASE WHEN flags.has_obs THEN a.obs->'totalInputTokens' WHEN flags.has_legacy THEN a.legacy->'promptTokens' END t,
      CASE WHEN flags.has_obs THEN a.obs->'cachedInputTokens' WHEN flags.has_legacy THEN a.legacy->'cachedTokens' END c) raw
  CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(raw.t)='number' THEN raw.t::numeric END t,
      CASE WHEN jsonb_typeof(raw.c)='number' THEN raw.c::numeric END c) n
  CROSS JOIN LATERAL (SELECT n.t BETWEEN 1 AND 9007199254740991 AND n.c BETWEEN 0 AND n.t
      AND trunc(n.t)=n.t AND trunc(n.c)=n.c AS ok) v
  WHERE a.present OR s.normalized>0
)
```

公共 CTE 后接以下语句，得到主表、最近完整日与业务分组。

```sql
, rollup AS (
 SELECT c.*,p.label,CASE WHEN purpose='chat_reply' AND conversation_kind='direct' THEN 'direct_reply'
   WHEN purpose='chat_reply' AND conversation_kind='group' THEN 'group_reply'
   WHEN purpose='proactive' THEN 'proactive' ELSE 'other' END scene
 FROM classified c CROSS JOIN LATERAL (SELECT c.period AS label UNION ALL SELECT 'recent' WHERE c.created_at>='2026-12-01T00:00:00+08:00') p
)
SELECT family,label,CASE WHEN grouping(scene)=1 THEN 'all' ELSE scene END AS segment,
 count(*) AS calls,count(*) FILTER(WHERE state='reported') valid,count(*) FILTER(WHERE state='reported' AND cached=0) zero,
 count(*) FILTER(WHERE state='missing') missing,count(*) FILTER(WHERE state='invalid') invalid,count(*) FILTER(WHERE state='not_recorded') unrecorded,
 sum(normalized) AS allnorm,coalesce(sum(normalized) FILTER(WHERE state='reported'),0) AS coverednorm,
 coalesce(sum(total) FILTER(WHERE state='reported'),0) AS total_input,
 coalesce(sum(cached) FILTER(WHERE state='reported'),0) AS cached_input,
 count(*) FILTER(WHERE estimated AND state='reported') AS valid_estimated
FROM rollup GROUP BY GROUPING SETS ((family,label),(family,label,scene))
HAVING grouping(scene)=1 OR label IN ('pre','post')
ORDER BY family,label,segment;
```

公共 CTE 后改接以下语句，可得到 0%、5%、10% 长度约束的配对结果。宽度为 0 表示不按长度分层。间隔版与去最大会话的选样规则见上文。

```sql
, bands AS (
 SELECT c.*,width,CASE WHEN width=0 THEN 0 ELSE floor(ln(c.total)/ln(1+width))::integer END AS bucket
 FROM classified c CROSS JOIN (VALUES (0::numeric),(.05::numeric),(.10::numeric)) AS w(width)
 WHERE c.state='reported' AND NOT c.estimated AND c.conversation_id IS NOT NULL
), strata AS (
 SELECT b.*,dense_rank() OVER(ORDER BY width,bucket,family,user_id,conversation_id,purpose,
    conversation_kind,scenario_mode,prompt_template_version,model_key,upstream_id,upstream_model_id) sid
 FROM bands b
), ranked AS MATERIALIZED (
 SELECT s.*,row_number() OVER(PARTITION BY sid,period ORDER BY total,created_at,id) AS rn FROM strata s
), sizes AS (
 SELECT sid,count(*) FILTER(WHERE period='pre') n0,count(*) FILTER(WHERE period='post') n1
 FROM ranked GROUP BY sid
), slots AS (
 SELECT sid,ceil((i-0.5)*n0/least(n0,n1))::bigint before_rn,ceil((i-0.5)*n1/least(n0,n1))::bigint after_rn
 FROM sizes CROSS JOIN LATERAL generate_series(1::bigint,least(n0,n1)) i
), pairs AS MATERIALIZED (
 SELECT p.family,p.width,p.user_id,p.conversation_id,p.sid,
  CASE WHEN p.purpose='chat_reply' AND p.conversation_kind='direct' THEN 'direct_reply'
    WHEN p.purpose='chat_reply' AND p.conversation_kind='group' THEN 'group_reply'
    WHEN p.purpose='proactive' THEN 'proactive' ELSE 'other' END scene,
  p.total a,q.total b,p.total-p.cached un0,q.total-q.cached un1
 FROM slots x JOIN ranked p ON p.sid=x.sid AND p.period='pre' AND p.rn=x.before_rn
 JOIN ranked q ON q.sid=x.sid AND q.period='post' AND q.rn=x.after_rn
), overall AS (
 SELECT family,width,CASE WHEN grouping(scene)=1 THEN 'all' ELSE scene END segment,
    count(*) n,count(DISTINCT (user_id,conversation_id)) convs,count(DISTINCT sid) buckets,
    sum(a) input0,sum(b) input1,sum(un0) uncached0,sum(un1) uncached1,
    round(avg(un1-un0),1) delta_per_pair,percentile_cont(0.5) WITHIN GROUP(ORDER BY un1-un0) median_delta,
    count(*) FILTER(WHERE un1<un0) decreased, count(*) FILTER(WHERE un1=un0) tied,
    round(max(greatest(a,b)/least(a,b)),4) widest
 FROM pairs GROUP BY GROUPING SETS ((family,width),(family,width,scene))
 HAVING grouping(scene)=1 OR width=.10
)
SELECT o.*,(SELECT max(n0) FROM (SELECT count(*) n0 FROM pairs p WHERE p.family=o.family AND p.width=o.width AND (o.segment='all' OR p.scene=o.segment) GROUP BY p.user_id,p.conversation_id) per_conv) AS top_conversation_pairs
FROM overall o ORDER BY family,width,segment;
```

</details>

