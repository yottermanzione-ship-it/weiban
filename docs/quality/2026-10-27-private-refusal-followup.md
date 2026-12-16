# 宁静私密拒绝：本次只读跟进

日期：2026-10-27（Asia/Shanghai）。用户反馈的是角色以角色口吻拒绝，并非界面报错，明确仅测试运行可行性。只分析用户主动提供的截图，不另索取原文、不读取站内聊天正文，不推断用户真实意图。

## 授权和范围

用户在本会话明确同意：只读新站本次聊天的模式、实际模型、调用结果和有效设置；不读任何聊天正文、不改配置、不发测试消息、不调用模型。仅查询本人 lomjy3 与宁静的有关元数据，不扫描其他用户，不连接旧站。

检查时线上源码完整提交为 `4d6a3adab21790987b6783b70b49877c1a744443`；app/edge 镜像版本与发布清单一致。没有将 ci-fix 的 CI 成功当成已发布或角色对话效果的证据。

## 本轮已确认的时间线

以下均为北京时间，来自本轮只读查询，不沿用 10 月 25 日旧结论。

| 时间 | 已确认的元数据 |
|---|---|
| 20:18:19.908 | 一次 chat_reply：scenario_mode=treehole，model_role=chat，实际 deepseek/deepseek-v4.1-flash；succeeded，error_code=null。 |
| 20:18:23.923–20:18:28.290 | 上述普通范围回复发送三条文字消息；对应计划 next_bubble=3、done、failure=null。未读取三条正文。 |
| 20:18:40.126 | 会话系统消息的 scope 已为 adult；随后三轮用户和角色消息也均为 adult。未读取系统消息正文。 |
| 20:18:57.976 | chat_reply，model_role=adult、scenario_mode=adult、xiaomi/abliterated-model，succeeded，error_code=null，retry_count=0。 |
| 20:19:50.654 | 同上私密模型与模式；succeeded，无错误、无重试。 |
| 20:20:28.993 | 同上私密模型与模式；succeeded，无错误、无重试。 |
| 三次私密回复 | 各自计划均 done、failure=null、next_bubble=1；各有一条 adult 角色文字消息，与各自调用 ID 关联。 |
| 20:25:16 | 当前设置更新为 auto，会话当前 scope=normal；不能用检查时的当前值倒推此前三轮没有进入私密。未核实此次切回的发起原因。 |

三次私密调用的用量 ID：
- `01a17d4c-a738-7596-ab0b-b445c644ba8e`
- `01a17d4d-74fe-7734-babd-26fb97ef2f6e`
- `01a17d4e-0ac1-7196-92a4-17a167b07b26`

## 有效设置与源码核对

- 当前宁静使用 legacy_card，人设版本 1；原自动分类为 real_person，但已有人为资格覆盖为 fictional / adult、非儿童外貌、无儿童特征。本次没有改动覆盖，也不认可用人工标注绕过真实人物限制。
- 当前 persona_fit=3，split_bubbles=true；关系 level=2，romance_paused=false。没有查询到足以证明当时逐字段设置的历史快照，当前值不能冒充当轮完整提示。
- 源码中，adult 范围会使用 explicitRomance，至少按恋人口吻，但保留人物性格、例句、补充设定、历史/记忆和模型自身限制；不是保证任何话题均得到肯定回应。参考 [关系装配](../../apps/server/src/modules/ai-runtime/application/reply-context.ts#L480-L489)、[贴合度规则](../../apps/server/src/modules/ai-runtime/domain/persona.ts#L109-L141)、[人物上下文](../../apps/server/src/modules/ai-runtime/domain/brain.ts#L77-L118)。
- 旧卡固定转话题兜底定义在 [legacy-prompt.ts](../../apps/server/src/modules/ai-runtime/domain/legacy-prompt.ts#L18-L20)，与用户给出的截图三句话不相同；不能因此进一步证明具体是哪条提示导致模型拒绝。
- 数据库当前没有 usage finish_reason，以及消息/计划的结构化 reply_source 或 fallback_reason 字段。HTTP/调用 succeeded 不能区分模型自发拒绝、人物/历史引导与全部后处理原因；本次未解密结果缓存或回复计划快照。

## 结论与未验证项

**已排除本轮三次私密请求未选到私密模型、调用报错或仍卡在发送计划的解释；未定位到导致拒绝的具体提示或模型政策。**

**后续截图更正**：用户补充的截图清楚显示「已切换到私密模式」，且模式提示后的回复仍在回避亲密话题。结合本轮 adult 调用记录，私密生效已确认；撤回此前按气泡数量提出的“可能是树洞那轮”解释，不再要求用户证明模式开关。

继续仅查询当前有效角色配置的布尔线索，不返回配置原文，也未读取任何聊天正文：

| 运行时旧卡字段 | 字符数 | 拒绝/边界类提示命中 | 朋友/距离类提示命中 |
|---|---:|---|---|
| core_persona | 705 | 是 | 否 |
| relationship_mode | 580 | 是 | 是 |
| speaking_style | 408 | 是 | 否 |

词面命中只代表存在待核对的设定线索，不是完整语义审查，也不证明某句话就是本轮拒绝的唯一原因。上述字段由 [legacyCoreText / legacySpeechText](../../apps/server/src/modules/ai-runtime/domain/legacy-prompt.ts#L22-L45) 原样进入角色前缀；私密模式仍保留它们，并经贴合度规则允许与性格冲突时拒绝，而当前模式文字只说明沿用私密关系口吻。

因此当前已定位到“私密语气与旧人设关系/边界同时进入生成上下文”的干扰点；尚不能在不读取当轮上下文、没有回复来源记录的条件下，进一步区分是哪段设定、哪段历史或模型自身限制导致拒绝。不擅自清空人设/历史、降低角色资格或修改模型安全边界；后续若开发处理，应先明确关系设定与模式语气的优先级及诊断可观测性，不能声称本次已修复。

验证方式为源码核对与 READ ONLY 元数据查询；未运行测试、构建或供应商调用，未修改生产或共享 main 源码。本地仅新增本质量记录，未在共享 main 提交。
