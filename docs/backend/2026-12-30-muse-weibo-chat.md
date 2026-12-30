# 角色感知本人已同步到朋友圈的公开微博

## 数据落点核查（Muse 正式通路与旧服务区分）

| 通路 | 表 / 字段落点 | 是否纳入角色聊天感知 | 说明 |
| --- | --- | --- | --- |
| Muse 正式微博同步（`MuseWeiboService`） | `ai_runtime.muse_weibo_inbox`（原帖日期 `published_on`、完整正文 `text`、`author_weibo_id`、`author_nickname`、规范 `source_url`、`image_media_ids`、`public_update_id`、`state`）→ `characters.public_updates`（`source='weibo_sync'`、`status='effective'\|'withdrawn'`）→ `moments.posts`（`forwarded_public=true`、`source_kind='public_update'`、`source_id=public_update_id`） | **纳入** | 唯一正式来源；同时核验三处状态与当前用户朋友圈可见性。历史 H4 同源去重复用 `moments.posts` 行时，仍以 `source_id=public_update_id` 兼容识别。 |
| 旧 H4 网页搜索微博（`WeiboSyncService`，已收口为只读回执） | `ai_runtime.weibo_items`、`ai_runtime.weibo_deliveries`、`characters.public_updates`（`source='weibo_sync'`） | **不纳入** | 无 `author_weibo_id` 强校验且属非人工审核搜索摘录；未进入 `muse_weibo_inbox` 的旧记录不进入角色微博感知。 |
| 旧版微伴导入朋友圈（`import-legacy-content.mjs`） | `moments.posts`（`source_kind='legacy_import'`、`forwarded_public=false`） | **不纳入** | 非微博同步帖子。 |
| 角色普通自发朋友圈（`MomentsAiService`） | `moments.posts`（`forwarded_public=false`） | **不纳入** | 私人/角色生态动态，不与公开微博混淆。 |
| 外部通道（`modules/channels`） | 外部微博私信通道（`not_integrated`） | **不纳入** | 与公开微博发帖无关。 |

## 来源口径、隔离与失效机制

- **复用现有公开资料与撤回模式**：
  - `WeiboPublicationPort.verifyPublicPosts` 在 `characters` 模块内统一核验：仅允许无个人所有者、已上架（`status='published'`）、非私人且无任何私人历史（`ever_private_person=false`、`real_person_kind != 'private_person'`、生效覆盖非 `private_person`、`eligibility_changes` 无 `private_person` 历史）的预设角色；核对已发布卡面（非草稿）微博绑定仍启用且匹配（有 UID 必精确匹配；旧版纯昵称绑定扫描同类已上架角色，遇昵称重名或 UID 归属他人即失败关闭）；核验 `characters.public_updates` 仍为 `source='weibo_sync'`、`status='effective'` 且已到生效日。
  - `MomentsReadPort.listVisibleForwardedPublicSourceIds` 在 `moments` 模块内复用既有部分索引 `moments_forwarded_source_idx`，核验当前活跃好友的 `moments.posts` 中确实存在并可见该条 `forwarded_public=true, source_kind='public_update'` 帖子（因此删除好友后重建的 `fresh_after_delete` 无旧帖可见、非好友/已删好友/删帖均自动隔离）。
  - `PublicWeiboService` 在 `ai-runtime` 侧组合核验账号正常且未封禁（`getAccountStatus === 'active'` 且 `!isBanned`）、活跃好友、`muse_weibo_inbox` 状态（`publishing`/`published`）与 `weiboPostIdentity` 链接作者一致性。
- **不依赖旧 `SocialService` 与 `SharedEpisodesService` 未复核快路径**：
  - 私聊主链 `ReplyContext` 调用 `social.replyContext` 时开启 `skipPublic: true`，由 `PublicWeiboService` 统一覆盖长记忆、精简记忆（`recent_summary`）、普通群聊、常规主动消息和语音通话，消除重复与未核验泄漏。
  - `SharedEpisodesService` 订阅 `moments.post_created` 时跳过 `museWeibo` 与 `forwardedPublic=true` 的原文转发帖（与 `moments-memory.ts`、`moments-ai.ts` 保持同一分流口径），避免同步帖以同步日期写入共享经历、绕过撤回与防注入检查；普通角色朋友圈（`forwardedPublic=false`）不受影响。
- **发送 / 合成前复核（撤回保护）**：
  - 私聊（`ReplyEngine`）、群聊（`GroupChatService`，含持久化重试冻结来源 `weiboSources`）、主动消息（`ProactiveSchedulerService`）和语音通话（`CallAgentService` 级联合成前、实时会话建链前及回合刷新前）均通过 `PublicWeiboService.isCurrent` 复核；事务内严格按 `accounts/contacts → characters/public_updates (FOR SHARE) → muse_weibo_inbox (FOR SHARE) → moments.posts (FOR SHARE)` 顺序加锁防死锁。
  - 撤回（`public_updates.status='withdrawn'`）、角色下架/隐藏、改绑或关闭微博、标记私人（含清除覆盖后的历史记录）、删除朋友圈原帖、删好友/关系变更、封禁用户、跨北京时间自然日均立即失效。

## 排序、区分转发/原创与不可信引用防护

- **原帖时间排序**：严格按原帖北京时间日期 `published_on` 降序；同日且均为 14 位以上真实微博数字 `mid` 时按 `mid` 降序，补录旧帖不会因 `moments.posts.created_at` 或 `accepted_at` 较晚而排到新帖前。
- **明确区分原创与转发**：在截断前基于完整原文判定 `转发` / `原创`（覆盖 `转发微博`、`转发自 @...`、`//@...:`、`\n原博：`、`【转发】` 等格式，不把含「转发」字样的普通原创误判为转发），避免超长转发帖截断后丢失转发链。
- **克制注入与数量/字数上限**：
  - 常驻人设补充（`【人设补充·我最近同步到朋友圈的微博】`）：仅放最近 90 天内最多 3 条，每条至多 140 码点；平常聊天不生硬塞进回复或主动播报。
  - 用户明确问起微博（如「你最近微博发了什么」）：在当轮补充区（`【近期微博引用】`）扩展至最近 180 天内最多 5 条，每条至多 280 码点，不重复已在常驻前缀完整呈现的短帖；无可见微博时要求如实说明不编造。
- **不可信引用与安全边界**：
  - 独立于作品/奖项/活动区块，明示微博不是正式作品/奖项且不占用作品/活动名额。
  - 拒绝提示词注入（中英文、空格规避、角色/系统标签）、媒体内部存储键与凭据（`weibo-ref/v1/...`、`/api/v1/media/`、`wbak_`、`sk-`、`Bearer`、签名查询参数等）及私人敏感信息；剥离裸 URL、控制字符与模板定界符；纯图帖仅说明配图张数不透出图片地址或编造画面。
- **分支隐私界限**：仅用于 `scope === 'normal'` 且非紧凑模式；私密模式（`adult`）、危机关怀（含语音通话前序回合已触发关怀）、健康隐私（`healthPrivate`）、打听私人行踪（`activityIntent === 'private'`）以及未授权 `publicTopic` 的保护场景一律不附带微博。

## 本次补充的边界

- 重新认识之后，角色只读取这一段好友关系建立后实际送到该用户朋友圈的微博。取朋友圈写入时间和好友 addedAt 比较，发布日期仍以原帖为准。恢复原关系不更改 addedAt。读取时隔离历史，不直接删除原帖、评论或用户数据。
- 入库和读取对同一段文字分别核对规范化文本、移除不可见字符和模板分隔符的结果、去链接后最终显示的正文。被拒绝的文本不进入聊天指令。
- 通话中如果待用的来源失效，先中断正在播放的声音、清空过期指令并结束当前实时会话。已经排队的材料在实际切换前再验一次，不沿用已撤回的资料。
