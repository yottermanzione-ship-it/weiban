# 接口与事件契约（@weiban/contracts）

2027-01-02 **9.28** 年度来信正文取消额外字数上限，原有请求和状态字段不变。平台优先使用免费线路，技术故障可排队补写。[任务与验证](../../docs/tasks/annual-letter-delivery-0102.md)

2027-01-01 **9.27** 角色音色列表新增 dedicatedVoiceId，保留旧版列表。新增个人录音固定短句试听，见[音色任务](../../docs/tasks/voice-0101.md)。

2027-01-01 **9.26** 服务端 `chat.message_created` 事件可带 `freeChatOnly`，自动记忆提取跳过本轮。模型和计费内部端口可带 `replyService`，区分普通单聊与共用回复分类的独立服务。现有网页与安卓请求不增加计费参数。见[免费聊天与服务计费](../../docs/tasks/free-service-billing-0101.md)。

2026-12-31 **9.25** 短信状态可返回 bindingPolicy。启用时普通注册只走手机验证。到期后，未绑普通账号密码校验正确时返回 403，details.reason 为 phone_binding_required。新增申请绑定登录验证码和确认绑定登录两个接口。现有登录响应不增加会话类型。管理员与未启用策略的环境不变。见[任务卡](../../docs/tasks/phone-first-1231.md)。

2026-12-31 **9.24** 仅体验站新增服务端内部 IdentityPreviewTrialPort。验证指定测试手机的普通账号可选择 V1 Free，资格随当前绑定变化，不视为付款。线路未开启且本人已获资格时，状态接口可返回 previewVerified 方便区分等待线路与尚未验证。正式版计费不变。[测试服说明](../../docs/ops/staging.md)

2026-12-31 **9.23** 合并体验功能和正式管理预备接口。沿用 9.22 的登记与状态查询路径，登记仍只保存停用的线路。管理员显式启用时重验已保存的凭据和配置版本，同一事务启用专线、模型和零价。升级本身不启用线路，不复制测试密钥。[升级演练](../../docs/ops/free-pool.md)

2026-12-31 **9.22** 仅管理端预备版。从 9.16 增加管理员查看和核对人工资格、验证和加密保存未启用的聚合线路。9.17 至 9.21 属于独立体验分支。当前版本没有面向用户的免费聊天接口，原有收费路径和价格保持不变。升级含 0207，按迁移名和校验和独立追踪。

2026-12-31 **9.21** 在体验版加入 V1 Free 普通角色单聊图文模型。支持全局选择、按角色覆盖和恢复跟随。旧请求省略 characterId 时操作全局选择。只有显式 replaceFreeChat 才能在选择普通模型的同一事务中退出免费模式。dailyLimit 为 0 表示不设每日上限。新增管理端绑定和人工入账资格核对接口，密钥只写不读。详见[免费聊天与检索](../../docs/ops/free-pool.md)。

2026-12-31 **9.20** 测试版合入聊天互动设置、可选的引用和配图、重置时保留人设、年度回顾和来信。保留 9.19 的手机核验流程。按用户时区统计 2026 年，注册超过一个自然月即可参与，来信由平台承担。扫码仅沿用现有渠道。迁移 0204 至 0206 分别支持互动设置、来信与匿名请求频控。

2026-12-31 **9.19** 开放手机验证修改密码与找回密码。仅当服务端声明 passwordReset 时可用。先核验绑定手机，再提交一次性凭证与两遍新密码，同时作废所有旧会话。手机号和重置凭证都不进入持久化缓存。迁移 0203 为短期凭证补充独立用途。

2026-12-31 **9.18** 新增手机号注册。仅当服务端开启短信且返回 registration=true 时，注册页开放手机号入口。验证码、密码及设备信息验证通过后，创建自动分配微伴号的普通账号并绑定。手机号登录仍只进入已有账号。0202 扩展短期凭证用途，测试域与正式域保持独立。

2026-12-31 **9.17** 本地组合验证版，同时包含 9.14 角色音色、9.15 手机号和 9.16 公开动态免链接。当前正式站和测试站不自动切换到组合版。

2026-12-30 **9.16** 从正式版 9.13 独立开发。Muse 直同步的发布、更正、撤回和版本回查允许不传 `sourceUrl`，旧的 HTTPS 来源继续校验。角色、正文、发布方类别和日期规则不变，旧候选和微博投稿不变。保留测试分支 9.14 和 9.15 的版本号。无需新增数据库迁移。

2026-12-30 **9.15** 手机号验证码登录、绑定和解绑，0190 之后另用 0200、0201 隔离验证凭证及短期防滥用额度。正式站默认关闭。

2026-12-30 **9.14** 好友音色列表按角色返回。通用列表保留给自定义角色和导入草稿，旧版中指向其他角色的选择回落默认。新增本人本角色录音的查询、上传和删除，迁移使用预留的 0197，仅保存加密样音。已选用的个人录音只用于该好友的语音消息。用户登录和最低客户端版本不变。

2026-12-30 **9.13** 从 9.9 单独发布公开作品、获奖和活动，预留并行开发版本号。0198 引入 Muse 候选来源，0199 新增受限的同步、改期与撤回以及按版本核对。用户端仅向有效好友返回已生效的公开资料，最低客户端要求不变。详见[资料同步](../../docs/backend/2026-12-30-muse-public.md)。

2026-12-25 **9.9** 新增经期单日读取与条件保存。补充设定支持可选版本校验，钱包可返回实际充值标记。注销允许校验已有短密码，注册与新密码要求不变。客户端日志区分无响应和无法解析的响应。热门榜沿用 `hotOrder`，按近七天有效聊天请求排序。保留已有管理端接口和 WebSocket v1 帧，最低客户端版本不变。服务端需先执行迁移 0190。

2026-12-04 **9.0** 管理后台移除 Jev 专用决策协议及其模型配置。上游和规划历史仍可读取。旧客户端提交的平台内部规划模型字段会被忽略。公开作品图片继续按已有的公开线索和搜索条件查询。WebSocket v1 帧兼容 2.x 至 9.x。

2026-12-04 **8.0** 小V同学退役，移除客服资料、合成联系人、补齐会话和官方客服群发接口。历史用量与已转发消息仍可解析，现有会话清理通过原同步协议送达。

角色主动活动由该角色当前聊天场景的文字模型判断，旧生态配置中的 `decisionModelKey` 兼容返回 `null`。媒体访问链接在 URL 片段携带失效时间，便于客户端换新；服务端继续以加密凭证核验下载权限和有效期。

2026-12-03 **7.26** 用户积分明细可标明扫码充值、会员或注册赠送。按客户端时区请求时，跨页的同一天返回完整增减积分及记录数。原分页及筛选兼容。

2026-12-03 **7.25** 新增管理员只读渠道连接列表。管理员可按用户、微信 / 微博 / QQ 和绑定状态分页查看新版直连与原站转接，接口仅返回站内身份、连接状态和观察时间。

2026-12-02 服务端 `PlayReadPort` 增加查询待生成回信用户的方法，慢信每五分钟按信件的送达时间和状态补派任务。客户端线协议沿用 7.24。

2026-12-02 服务端模型端口支持只读查询场景实际选中的文字模型。群记忆可据此判断等待复核的原批次是否适合重试。客户端线协议沿用 7.24。

2026-12-02 **7.24** 后台客户端异常列表支持按多个异常分类筛选（`kinds` 以逗号分隔，已有单分类 `kind` 仍可使用），以及按总次数升序或降序分页。默认按最近出现排序。迁移 0182 记录每个问题在最近版本内已知的最高数字构建号，以识别修复后的再次发生。

2026-11-30 **7.23** Muse 图片准备按稿件最多领取六轮，失败五分钟后重试，耗尽后回执为终态 failed。新增 imageAttempts 和 maxImageAttempts，保留具体失败原因及图片位置；旧纯文字稿仍兼容。角色临时下架时暂停，已成功图片继续复用。迁移 0181。

2026-11-30 **7.22** Muse 微博投稿可选 images 原图 URL 数组，最多九张、按提交顺序展示。回执新增可选图片总数、已存数量、失败原因和失败位置；旧文字稿兼容。主图保存原始字节，全部图片就绪后投递。迁移 0180。

2026-11-30 **7.21** 陪伴设置新增 AI 表情包总开关、全局默认频率及单聊/群聊覆盖。明确聊天反馈通过 settings.updated 通知本人。旧客户端和既有账号默认开启、少发。迁移 0179。

2026-11-30 朋友圈读取端口增加按实际浏览时间查找读者的能力。服务内部可以只投递公共动态，让回到朋友圈的旧好友接收新稿。动态展示沿用现有图片和链接字段，客户端线协议版本为 7.20。迁移 0178。

2026-11-27 **7.20** 聊天客户端可提交静默五秒后积攒的一批消息，旧客户端也执行静默等待。陪伴设置新增聊天记忆选项，已保存的设置沿用原模型窗口。Muse 可用专用权限提交公开微博并查询发布进度。迁移 0175 至 0177。

2026-11-23 **7.19** 管理后台用量汇总支持按场景和实际上游模型查询，并可选返回有效缓存命中率、回执覆盖率及各类回执的数量。现有用量和金额字段沿用原口径，无数据库迁移。

2026-11-23 **7.18** 扫码到账支持筛选待核对记录，并按条读取核对原因、通知原文和候选订单。新收款监控按服务端反馈补报待核对通知的原文。旧版监控继续使用现有签名上报。

2026-11-23 **7.17** 管理后台支持分别保存线路采购单价。模型目录返回售价与成本的比较区间。

2026-11-20 **7.16** 加入后台模型任务结果、各线路尝试、实际扣退及费用来源查询。普通私聊可以按屏幕内的原消息查询缺失回复，并在该消息上按轮次重试。同步事件 `reply_delivery` 通知客户端刷新对应消息的状态。

2026-11-20 管理后台契约 **7.15** 在现有用户目录查询添加最近活跃的正反排序。未活跃账号始终排末尾，先排序再分页。旧管理端可继续使用原有排序值，本次无需数据库迁移。

2026-11-20 普通私聊可通过服务端 `ChatReadPort.readMessages` 的可选参数 `replyStartsForUserId` 读取已送达首泡的触发序号。仅向会话所有者的普通范围内部读取提供此元数据。HTTP、WebSocket、客户端消息和安卓契约保持 7.14。

2026-11-19 管理后台契约 **7.14** 提供用户及角色的分页目录与按需详情、模型编辑的版本校验、文本场景排行榜和用量来源筛选。删除模型保留独立上游账号与历史账目。

2026-11-10 后台密码重置契约 **7.10**：新增管理员为普通用户设置密码接口，返回退出的旧登录数量；密码不返回、不入审计内容。用户详情提供双次输入弹窗，重置同时吊销全部旧会话并清除该账号登录名锁定，保留封禁状态。仅新增管理接口，无数据库迁移，不提高客户端最低版本；同步安卓生成代码，现有安卓安装包无需更新。接管变更评估见 [任务卡](../../docs/tasks/T-20261110-admin-password-reset.md)。

2026-11-09 迁移首次价契约 **7.9**：会员报价追加可选 `firstPurchaseAvailableByPlan`（月卡、季卡、年卡分别一次）及管理员逐用户报价接口。旧 `firstPurchaseAvailable` 保留为保守总开关，本轮使用任一档后为 false，避免旧页面承诺已用过的首价。旧订单与支付快照保留；同步安卓生成代码，不提高最低客户端协议版本。

2026-11-08 收款通知兼容契约 **7.8**：监控到账请求追加可选 `reviewReason`，仅固定不确定/多金额/汇总三类，并纳入v2签名。没有该字段的旧请求及心跳继续v1；不提高最低客户端版本，无迁移。可疑金额仅存待核对，不匹配订单。服务端须先部署，再交付监控1.0.4；接管评估见[任务卡](../../docs/tasks/T-20261108i-payment-notice-compatibility.md)。

2026-11-08 收款监控简化契约 **7.7**：到账响应追加可选通知发布时间、购买类型与购买内容；设备设置返回可选启用状态，报账返回可选购买类型。全部由已有订单和记录派生，无迁移、不提高最低版本，旧报账签名及字段不变。接管授权评估见 [任务卡](../../docs/tasks/T-20261108h-payment-monitor-simple-setup.md)。

所有模块之间、前后端之间（网页、安卓原生客户端、管理后台）的接口，以这里为唯一准绳。

2026-11-08 扫码支付契约 **7.6**：新增积分/会员扫码订单、收款设置、签名监控配对/心跳/到账及人工核对接口。付款状态完全由服务器决定；无客户端“确认已付款”写入口。旧充值/会员接口的固定 `paymentEnabled:false` 保留，避免已打开旧页面因响应格式变化而中断；新页面以独立扫码可用性接口为准。最低客户端版本不提升。新安卓收款监控为独立管理工具，不替换微伴主应用。

2026-11-08 操作引导契约 **7.5**：新增当前账号的引导已见集合读取、合并及原子首次展示接口，三种章节标识只增不减；不改变旧主题或权限接口。最低客户端版本不变，安卓同步生成，现有正式壳无需重新安装。迁移0161仅给账号偏好追加已见集合；注销随原偏好清理。申请与接管评估见 [T-20261108b](../../docs/tasks/T-20261108b-onboarding-persistence.md)。

2026-11-08 安卓通知与设备契约 **7.4**：`DeviceInfo.installationId` 可选随机软件实例标识；`PATCH /me/session/device` 只更新当前会话。新增请求侧 `local_poll` 通道及仅当前账号/会话/设备可读的补收、确认接口，复用 `NotificationEnvelope`，不向旧客户端响应新增严格枚举。旧客户端保持兼容、最低版本不变、无数据库迁移；安卓同步生成。申请与接管评估见 [T-20261108a](../../docs/tasks/T-20261108a-android-notifications-devices.md)。

2026-11-07 后台用量契约 **7.3**：`AdminUsageRecord` 新增可选 `audioInputTokens` / `audioOutputTokens`，展示实时通话供应商的分模态数据；旧记录无数据时缺省。只增可选字段，不提高最低客户端版本，不改现有聊天和连接帧；安卓同步生成，无数据库迁移。开发接管授权评估见 [T-20261107g](../../docs/tasks/T-20261107g-update-usage-admin.md)。

2026-11-07 电话上下文契约 **7.2**：通话记录新增可选双方文字，沿用消息加密与来源；新增服务器内事务端口附入既有记录，不产生第二条消息或回复。旧客户端忽略追加字段、最低版本不变；安卓生成代码同步，无数据库迁移。申请与接管评估见[变更评估](../../docs/architecture/2026-11-07-call-context-contract-change.md)。

2026-11-05 情景预设契约 **7.1**：陪伴设置追加可选预设编号/显示名，模式列表追加可选自定义项；原内置枚举和隐私范围语义保持不变，旧客户端忽略新增字段。管理员目录通过支持事务的只读端口供回复链路使用。同步安卓生成代码，最低客户端版本不变。申请见 [实施前评估](../../docs/architecture/2026-11-05-scenario-runtime-contract-change.md)。

2026-11-05 定价纠正契约 **7.0**：总经理明确售价按官方模型价格，采购/参考成本另记；撤销 6.0 的成本加三成强制覆盖和相关计算导出，管理端恢复填写售价及官方价预填。固定私密模型线上现有输入、缓存命中、输出售价已按 GPT-6 Astra 对齐。保留限时折扣、小V免费、历史价目/流水及 6.1 的事务和分页改进。因改变价格写入含义及删除导出升主版本；WebSocket v1 帧不变，兼容 2.x～7.x，最低客户端要求不提高。申请及评估见 [任务卡](../../docs/tasks/T-20261105a-official-pricing.md)。**下方 6.0 的成本定价描述仅为被撤销的历史记录。**

2026-11-04 后续收尾契约 **6.1**：朋友圈角色可见性读取增加可选事务；通话端口增加按所属用户读取已结束通话的只读方法，通话后续任务只保存 ID。后台搜索实体增加可选游标、每页数量及后续游标，默认仍 50 条；角色卡成长文本新增可选 L6，不改写旧卡，使用新字段前须刷新网页/后台。保持 6.x 兼容与最低客户端版本，同步安卓生成契约和六阶段令牌，不新增安卓界面。申请与接管评估见[任务卡](../../docs/tasks/T-20261104h-web-remaining.md)。

2026-11-04 本轮收尾契约 **6.0**：管理端新价格写入必须以明确成本为依据，服务端日常基价按成本加三成计算（整数微元向上取整），保留已核定语音参考成本、限时折扣、小V免费和历史版本。管理页面同步改为成本表单；旧后台页面需刷新。读取接口和最低客户端版本不变。`MediaTranscriptPort.getTranscript` 增加可选事务用于语音熟悉度补计。申请与接管评估见 [任务卡](../../docs/tasks/T-20261104g-product-closeout.md)。

- 最终修改权：架构负责人。
- 其他负责人要改接口：先在 `docs/tasks/` 或交接说明中提出**契约变更申请**（改什么、为什么、影响谁），架构负责人评估影响后批准并修改本目录，实现方再改代码。
- 格式决策见 `docs/decisions/ADR-0003-tech-stack.md` 第 10 项；包的构建与使用方式见 `docs/decisions/ADR-0014-contracts-packaging.md`。

## 格式

**Zod 4 schema 是唯一源头**（Zod 是 TypeScript 的数据校验库）。同一份定义同时是：

1. TypeScript 类型（`z.infer<typeof X>`），服务器和网页直接 import；
2. 运行时校验（服务器校验请求、网页校验响应、所有模块校验事件载荷）；
3. JSON Schema 与 OpenAPI 文档（`generate` 导出到 `generated/`）。**安卓原生客户端（Kotlin）的数据类由这份 JSON Schema 自动生成**，不手写（ADR-0011 第 2 条）。

HTTP 接口用 `defineEndpoint({ method, path, auth, params, query, body, response, summary })` 描述，服务器据此注册路由校验，网页据此生成类型安全的调用函数。

## 命令

| 命令                                        | 作用                                                                                                                  |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `pnpm --filter @weiban/contracts typecheck` | 类型检查：`src/`（不带 Node 类型，网页也能用）与 `scripts/`、`test/`（带 Node 类型）分两次检查                        |
| `pnpm --filter @weiban/contracts build`     | 编译到 `dist/`（JS + 类型声明），供直接用 Node 运行、不经过 TypeScript 转译的场景（导入条件 `weiban-dist`，ADR-0014） |
| `pnpm --filter @weiban/contracts generate`  | 导出 `generated/json-schema.json`（JSON Schema 2020-12）与 `generated/openapi.json`（OpenAPI 3.1）                    |
| `pnpm test`（仓库根）                       | 运行本包 `test/` 下的单元测试                                                                                         |

`dist/`、`generated/` 是构建产物，不进仓库。

### 导出文件的结构

- `json-schema.json`：`$defs` 是全部具名定义（`src/index.ts` 导出的每个 schema；事件以 `Events.` 开头；WebSocket 帧以 `Client` / `Server` 开头）；`endpoints` 是每个 HTTP 接口的 `method`、`path`、`auth`、`successStatus` 和各部分（`params` / `query` / `body` / `response`）的 `$ref`。接口里没有名字的内联 schema 命名为「分组.接口名.Params / Query / Body / Response」。
- 响应和具名定义按**输出形态**导出（服务器发出的样子，带默认值的字段为必填）；请求部分按**输入形态**导出（带默认值的字段可省略）。同一定义两种形态不同时，输入形态另起名「原名Input」。
- `openapi.json`：同一批定义放在 `components.schemas`；路径参数写成 `{name}`；204 表示无内容；失败统一引用 `ApiError`。

## 目录

| 文件                             | 内容                                                                                       | 使用方                      |
| -------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------- |
| `src/version.ts`                 | 契约版本号                                                                                 | 全部                        |
| `src/common.ts`                  | ID、时间、错误码与错误格式、分页、`defineEndpoint`、接收端容错工具                         | 全部                        |
| `src/http/identity.ts`           | 注册登录、会话、我的资料、通知设置、界面偏好（主题）、注销、邀请码与注销进度（管理）       | web、android、admin、server |
| `src/http/model-access.ts`       | 模型目录、模型选择、角色模型覆盖、模型状态；管理：上游（平台密钥，只有掩码）、模型目录维护 | web、android、admin、server |
| `src/http/billing.ts`            | 钱包、流水、价目表、用量汇总；管理：加扣余额、价目表版本、上游账单、对账                   | web、android、admin、server |
| `src/http/characters.ts`         | 角色分类（硬性边界依据）、展示字段与头像、角色广场、资料页、管理后台角色库                 | web、android、admin、server |
| `src/http/admin-content.ts`      | 管理后台内容维护：情景模式维护、人设版本列表与回滚（T-049，ADM-05 / ADM-06）               | admin、server               |
| `src/http/contacts.ts`           | 添加角色、通讯录、备注、自定义头像、专属称呼、删除恢复                                     | web、android、server        |
| `src/http/chat.ts`               | 会话、参与者、消息内容、消息、已读、撤回、会话状态                                         | web、android、server        |
| `src/http/sync.ts`               | 每用户更新日志与补拉（多端同步）                                                           | web、android、server        |
| `src/http/push.ts`               | 推送设备登记、通知载荷格式；管理员提醒（1.3，管理）                                        | web、android、admin、server |
| `src/http/companion.ts`          | 陪伴设置（秒回、拆条），数据归 ai-runtime                                                  | web、android、server        |
| `src/http/media.ts`              | 图片上传（我的头像、通讯录头像；管理员上传角色头像）                                       | web、android、admin、server |
| `src/ws.ts`                      | WebSocket 帧协议                                                                           | web、android、server        |
| `src/events.ts`                  | 领域事件（以 `Events` 命名空间导出）                                                       | server 各模块               |
| `src/ports/`                     | 模块之间的同步接口（端口），含 `billing.ts` 计费端口                                       | server 各模块               |
| `src/character-card.ts`          | 严格 WB-Card 1.0 完整卡与草稿卡                                                            | server、admin               |
| `scripts/`                       | 导出脚本（`generate.ts` 入口，`contract-documents.ts` 转换逻辑）                           | —                           |
| `test/`                          | 契约单元测试（关键 schema 正反两面、导出脚本）                                             | —                           |
| `test-vectors/`（待建，D-L0-17） | 同步协议一致性测试用例（JSON），网页与安卓都必须通过（ADR-0011、ADR-0013）                 | web、android                |

## 当前范围

v2.0 将 WB-Card 1.0 完整卡、可保存未完成的草稿卡与媒体下载/读取端口并入契约。v1.3 补了计费对账与管理所需的只读端口（批量取用户名、按用量记录 / 日期查扣费、有价格的模型键）、结算 / 解冻的上游 ID、对账第 ② 层结果事件、统一的「管理员提醒」事件与接口。v1.2 补了邀请码注册赠送余额、管理后台「注销未完成」列表与重新触发、账号状态端口。v1.1 在 v1.0 基础上补了计费（安全优先透支、后台计入规则）、管理后台用量查询（ADM-08，L2 使用）、默认识图模型和历史人物形象策略。v1.0 覆盖 L0、L1 所需：账号、界面偏好、模型选择与计费、角色基础信息与展示字段、通讯录、会话与消息、同步、推送、陪伴设置（秒回 / 拆条）、媒体（头像）、领域事件、端口。后续层由架构负责人按 `docs/architecture/dev-plan.md` 扩展。

## 版本规则

1. `CONTRACT_VERSION` 形如 `主.次`，**1.0 起生效**：
   - 次版本加一：新增接口、事件、可选字段、错误码、消息类型、更新类型、WebSocket 帧类型、设置分块、通知种类，以及下面第 3 条列出的「接收端容错字段」的新取值。
   - 主版本加一：删除字段、改字段含义、改必填，以及给**其他**出现在服务器响应里的枚举新增取值（旧客户端会解析失败）。要把这类枚举改成可以平滑扩展，先把它改为 `tolerantEnum`（这本身是次版本变更），之后新增取值就是次版本变更。
2. 0.x 阶段（尚无实现代码）允许不兼容改动，只升次版本；该阶段的记录保留在下方「变更记录」。
   - **1.1 的一次性例外**（架构负责人 T-020 决定）：1.1 给三个**响应枚举**新增了取值（`PortraitPolicy` 加 `classical_art_only`、`SpendCategory` 加 `planning`、`AdminCatalogEntry.defaultFor` 加 `vision`），按第 1 条本应升主版本。理由是此时**还没有任何客户端实现**（网页 D-L0-12、管理后台 D-L0-13、安卓 D-L0-18 均未开工，服务器也还没有用到这三个枚举的模块），不存在会解析失败的旧客户端；同时把前两个改为接收端容错（第 3 条）。**从第一个客户端任务合并起，此例外失效**，严格按第 1 条执行。
3. **接收端容错**（客户端必须容忍新版本服务器发来的、它不认识的东西）。契约里由「接收端 schema」把不认识的值解析为保留字 `unsupported`，不报错：

   | 位置                                                             | 接收端 schema                    | 客户端行为                   |
   | ---------------------------------------------------------------- | -------------------------------- | ---------------------------- |
   | 消息内容 `Message.content`                                       | `ReceivedMessageContent`         | 显示「当前版本不支持此消息」 |
   | 更新日志 `UserUpdate`（补拉接口、`update` 帧）                   | `ReceivedUserUpdatePayload`      | 推进游标，跳过               |
   | 设置分块 `settings.updated.section`                              | `tolerantEnum(SettingsSection)`  | 忽略                         |
   | 服务器 WebSocket 帧 `ServerFrame`                                | 内置                             | 忽略                         |
   | 错误码 `ApiError.error.code`、帧里的 `code`                      | `ReceivedErrorCode`              | 按通用失败提示               |
   | 通知种类 `NotificationPayload.kind`                              | `tolerantEnum(NotificationKind)` | 按普通通知显示               |
   | 模型能力 `ModelInfo.capabilities`                                | `tolerantEnum(ModelCapability)`  | 不显示该能力                 |
   | 主题 `UserPreferences.theme`                                     | `ReceivedAppTheme`               | 按默认主题 green 显示        |
   | 形象策略 `CharacterClassification.derived.portraitPolicy`（1.1） | `tolerantEnum(PortraitPolicy)`   | 按 `forbidden` 对待          |
   | 流水用途分组 `LedgerEntry.category`（1.1）                       | `tolerantEnum(SpendCategory)`    | 归入「其他」显示             |
   | 用量明细用途 `AdminUsageRecord.purpose`（1.1，管理后台）         | `tolerantEnum(ModelPurpose)`     | 显示原始值或「其他」         |

| 注销进度模块名 `AccountDeletionModuleProgress.module`（1.2，管理后台） | `tolerantEnum(ModuleName)` | 显示「其他模块」 |
| 管理员提醒 `AdminAlert.kind` / `severity`（1.3，管理后台） | `tolerantEnum(AdminAlertKind)` 等 | 显示「其他提醒」/ 按 warning |

- 已知类型但内容不合法的，仍然校验失败（不掩盖服务器的错误）。
- 服务器发出数据前用**严格**版本校验：`MessageContent`、`UserUpdatePayload`、`ServerFrameStrict`、`ErrorCode` 等。客户端发给服务器的数据（请求体、`ClientFrame`）一律严格。
- `unsupported` 是保留字，任何真实的类型名、枚举值都不得使用它。
- 安卓端（Kotlin）不运行 Zod，必须在反序列化配置里实现同样的行为（未知多态类型 → 默认分支，未知枚举值 → 兜底值），由 Android 负责人在 D-L0-18 落实并用协议用例验证。

## 变更记录

### 9.8（2026-12-15，角色存量修正与头像交付）

- 新增 `PATCH /api/v1/admin/characters/:characterId/profile`（scope `characters:correct`）：存量修正干净卡名、微博绑定（昵称/头像/UID）与头像，立即生效、不触发人设重检，写审计；无实质变化时幂等跳过，旧卡修改前自动留存快照。`weibo.enabled: false` 会对新旧卡均停用公开绑定且不抓取 `weibo.avatarUrl`；新卡 `weibo.enabled: true` 须同时保证草稿与已发布版均有头像 URL 否则整单 422 拒绝。对外公开的 `CharacterSummary.name` / `CharacterProfile.name` 保持 32 字符向后兼容上限（超过 32 字符的生效微博昵称回退展示干净卡名，最长 80 字符的完整微博昵称仍保留于管理端、投稿绑定与搜索），AI 运行时始终使用干净卡名。
- `POST /api/v1/admin/role-requests/:requestId/fulfill` 在 `character` 对象内新增可选 `character.avatarUrl`（HTTPS 公开来源，顶层严格对象拒绝根级 `avatarUrl`；省略时取 `character.card.data.profileExtra.weibo.avatarUrl`）；两者都没有或抓图失败时检查报 `failedChecks: ['avatar']`，不静默上架空头像。制作申请带微博标记时须填写 5–20 位数字 `userId`（否则报 `required_fields`），同稿带图重试幂等复用已有有效头像，真人与非真人分类冲突返回 422 拒绝。自 #197 起常规制作申请走规则检查与本地儿童特征检测，不再触发付费 AI 评测。

### 9.7（2026-12-09，Muse 图片诊断）

- `GET /api/v1/admin/ecology/muse-weibo/:receiptId/image-diagnostics` 使用管理会话，按回执号重新抓取该稿件的原图，返回每张图的地址、HTTP 状态、失败类别（超时 / DNS / TLS / 网络 / 地址不允许）和耗时。只读诊断，不保存图片、不改变回执状态、不返回图片正文。

### 9.6（2026-12-08，价目表只读凭证）

- `GET /api/v1/admin/billing/prices` 使用管理会话或 `prices:read` 凭证只读当前生效的价目表版本、状态及每模型的售价与成本（微元与积分两种单位）。供 Muse 等自动化读取北京服实时价目；没有生效版本时 404。

### 9.5（2026-12-06，角色制作评测反馈）

- 角色制作结果可在「人设稳定检查未通过」时返回题目和问题维度的枚举列表。

### 9.4（2026-12-05，角色制作交付）

- `POST /api/v1/admin/role-requests/:requestId/fulfill` 为一份申请提交唯一新角色草稿，按正常人设及安全评测发布，再完成申请与通讯录交付。使用独立的 `role-requests:fulfill` 凭证。

### 9.3（2026-12-05，Muse 微博绑定目录）

- `GET /api/v1/admin/ecology/muse-weibo/bindings` 使用管理会话或 `muse-weibo:publish` 凭证，返回可投稿的公开预设角色编号、显示名、微博昵称及已填写的微博账号 ID。每页最多扫描 100 个候选角色。即使当前页没有匹配项，也要用 `nextCursor` 继续请求，直到游标为 `null`。

### 9.2（2026-12-05，角色制作队列）

- `GET /api/v1/admin/role-requests/work-queue` 使用管理会话或 `role-requests:complete` 凭证读取开放申请的制作资料。支持按状态筛选和游标分页。返回的资料限定在申请编号、状态、角色设定及用户随申请提交的参考资料。

### 9.1（2026-12-05，宠物探望邀请）

- `ActionCardKind` 新增 `pet_visit`。角色可在与用户的日常私聊里邀请对方探望共同领养的有效宠物。邀请沿现有卡片消息同步，旧客户端仍可读取卡片正文。
- `ref` 是 `{ kind: 'pet', id: 宠物 ID }`，`visit` 按钮可重复打开宠物详情。点击不记录 `actionChoice`，宠物互动仍由用户在详情页发起。转发时只保留邀请正文。
- 服务端发送新邀请时通过 `PostMessageInput.expectedPetName` 带上生成时的名字，与存储的宠物名字核对。此字段仅在服务端传递。

### 5.7（2026-11-04，ChatReadPort 全部读方法可选事务、上游权限类拒绝提醒）

- 端口 `ChatReadPort`：`getParticipants`、`findDirectConversation`、`findOfficialConversation`、`readMessages` 新增可选参数 `tx`（`getConversation`、`getMessage` 原来就有）。调用方拿着事务时必须传，见 `docs/backend/kernel.md`「事务与端口」。传 `tx` 时在调用方事务里执行：`getParticipants` 不锁会话行；其余方法锁会话行（`FOR UPDATE`）到调用方事务结束。不传时行为不变。服务器内部过渡类型 `ChatReadInTxPort`（T-20261104c）随之删除。
- `AdminAlertKind` 新增 `upstream_auth_rejected`（上游权限类拒绝）：同一上游短时间内多次回 401 / 403、但同一把密钥的连通测试是好的（这类回答按内容被拒处理，上游不标失效）。发出方 model_access，级别 warning，合并键 `upstream_auth_rejected:{upstreamId}`；说明只有上游名称、次数和时间窗。阈值、时间窗与冷却期在服务器 `product-params.ts` 的 `UPSTREAM_AUTH_REJECTED_ALERT`。旧版后台读到这一种按接收端容错显示 `unsupported`，不报错。
- 端口参数只在服务器模块之间使用，不影响客户端；提醒种类是新增可选取值，按规则升次版本；Android 生成产物同步版本号。WebSocket 鉴权已放行 5.x，不用改。
- 依据：任务卡 `docs/tasks/T-20261104f-tx-hardening.md`（T-20261104c、T-20261104a 交接遗留）。

### 5.6（2026-11-04，联网查找候选的身份与出处、后台搜索身份修正）

- `CharacterSearchCandidate`（3.30 联网查找的候选）新增**可选**字段：`candidateId`（候选 ID，`web_` + 22 位）、`identity`（一句身份说明，只按固定规则从公开结果的标题括注或摘要首句摘出，或取后台核实的说明；不调用模型、不编，摘不出为 null）、`identitySourceUrl`、`sources`（逐项出处，最多 5 条）、`entityKey`（公开资料标识如 `baike:…` / `wiki:zh:…`，或后台人工关联的 `manual:<uuid>`）、`unverified`、`ambiguous`、`action`（add / chat / create，`tolerantEnum`）、`characterId`、`conversationId`、`added`、`character`。原有 `name`、`title`、`description`、`sourceUrl` 含义不变，旧客户端只读这四个字段不受影响。同名的不同人物分开列出：只有同一公开资料标识或后台登记的实体才合并成一项。
- 新增 `SearchEndpoints.resolveCandidate`（`POST /api/v1/search/character-candidates/resolve`，请求体只有 `candidateId`，严格校验）：点击候选时服务器重读保存的候选和当前实体关联，返回 `WebCandidateResolution`（添加 / 去聊天的官方角色，或创建页预填资料）。不接受客户端提交的名字和网址，不收费、不联网；候选过期（24 小时）或不存在返回 404。添加仍走 `POST /contacts` 的添加闸门。
- `SiteSearchResult.entityKey` / `sourceUrl` 开始有值：官方角色被后台关联到实体时为实体键与实体登记的第一条出处（字段本身 5.5 已有）。
- 新增后台 `SearchAdminEndpoints`（均为管理员）：实体列表 / 详情、新建、修改身份说明与出处、关联 / 取消关联标识与官方角色、合并、拆分，官方角色搜索别名查看与修改（添加待审核、通过、驳回、从搜索里去掉、恢复）。每次修改必须写 2～200 字原因，写审计，返回含修正历史（谁、何时、改了什么、原因）。
- 新增端口 `WebCandidateSearchPort`（model-access 提供，plaza 聚合层调用）；`CharacterSearchPort` 新增 `resolveEntities`，`CharacterSearchNameHit` 新增 `entityKey`、`sourceUrl`。
- 联网查找的额度、公共缓存、租约去重与按实际供应商结果计费含义不变（S 原样）；同一个词并发时后到的等先到的那次结果，不再打一次供应商。
- 只新增可选字段、接口与 schema，不删不改旧字段含义，按规则升次版本；Android 生成产物同步版本号与新 schema。WebSocket 鉴权已放行 5.x，不用改。
- 依据：`docs/refactor/24-character-search.md` 第 3 步，任务卡 `docs/tasks/T-20261104e-character-search-p1-step3.md`。

### 5.5（2026-11-04，站内角色搜索：联想与聚合结果）

- 新增 `SearchEndpoints.suggest`（`GET /api/v1/search/suggest?q=`）：站内联想，边输入边查。按名字、经审核别名、关键词做精确、前缀、完整拼音、拼音首字母与包含匹配，只查已上架官方角色、上架中的广场作品和本人角色（私人角色只按本人查）。返回最多 8 条 `SiteSearchSuggestion`（名字、命中方式、命中的别名 / 关键词、出现在哪些来源）和最多 5 条 `didYouMean` 错字建议（同音字、单处编辑；只在没有精确命中时给，点击才采用，服务器不改写搜索词）。
- 新增 `SearchEndpoints.results`（`GET /api/v1/search/characters?q=&prefer=&cursor=&limit=`）：站内聚合结果。每项 `SiteSearchResult` 是一个角色或作品（不按名字、头像或模型合并人物），带来源 `source`（official / plaza / own）、主动作 `action`（add 添加 / view_work 看作品 / chat 去聊天 / open_own 打开自己的角色）、一句身份说明 `identity`（只取本站已审核资料）、`unverified` 与 `ambiguous`（同名多项且查不到身份时客户端显示「暂未核实身份」），以及角色 / 作品 / 会话 ID 和卡片。排序先看文本相关性，再看 `prefer` 指定的来源、已添加，热度最后；每页 20 条、稳定游标。预留 `entityKey`、`sourceUrl`（本版恒为 null，第 3 步才用）。
- 两个接口都不调用模型、不收费、不联网；1 个字、空白或超过 64 字时客户端只用站内结果，不提示联网查找。站内没有结果时沿用原有的 `characterCandidates`（3.30 联网查找，字段与含义不变）。
- 新增端口 `CharacterSearchPort`（characters 提供官方 / 本人角色投影，plaza 的聚合层调用）。
- 接收端容错：`source`、`action`、`match`、`matchedTerm.kind` 都用 `tolerantEnum`，以后新增取值读成 `unsupported`，客户端退回打开资料 / 作品页。
- 只新增接口与 schema、不删不改旧字段，按规则升次版本；Android 生成产物同步版本号与新 schema。WebSocket 鉴权已放行 5.x，不用改。
- 依据：`docs/refactor/24-character-search.md` 第 1、2 步，任务卡 `docs/tasks/T-20261104b-character-search-p1.md`。

### 5.4（2026-11-04，熟悉度升级事件放开第 6 阶段）

- 领域事件 `growth.familiarity_leveled_up`（`Events.FamiliarityLeveledUp`）载荷 `level` 的上限由写死的 5 改为跟 `FamiliarityLevel` 走（3.25 起六阶段，上限 6），下限仍为 2。原来升到第 6 阶段「伴侣」时发布事件校验失败，整个加分事务回滚，用户永远停在第 5 阶段、每条消息都重复报错（生产 2026-11-03 日志，任务卡 `docs/tasks/T-20261104d-familiarity-level6-event.md`）。
- 其余熟悉度阶段相关 schema 已核对：`FamiliarityLevel`（1–6）、`FamiliarityInfo`、`FamiliarityStageThresholds` / `FamiliarityStageSettings`（长度 6）、系统提示 `familiarity_level_up` 与 `card_obtained` 的参数（通用 `params`，无上限）都已是六阶段，不用改。
- 事件只在服务器模块之间流转，不发给客户端；放宽取值范围、不删不改字段，按规则升次版本；Android 生成产物同步版本号。WebSocket 鉴权已放行 5.x，不用改。

### 5.3（2026-11-03，服务器磁盘与备份提醒种类）

- `AdminAlertKind` 新增 `host_disk_high`（磁盘空间不足）、`backup_failed`（备份失败）。这两种提醒从 5.2 起就由香港服务器运维脚本（`deploy/hk/disk-check.sh`、`deploy/hk/backup.sh`）直接写进表 `push.admin_alerts`，管理后台按接收端容错显示成 `unsupported`；现在正式进契约，后台显示中文名。
- 这条路径仍然**不推送**到手机，要打开后台才看得到；合并键与触发条件见 `docs/ops/hk-server.md` 第六节。
- 新增可选取值、不删不改旧字段，按规则升次版本；Android 生成产物同步版本号。旧版后台读到这两种仍显示 `unsupported`，不报错。WebSocket 鉴权已放行 5.x，不用改。
- 依据：任务卡 `docs/tasks/T-20261103i-backup-retention-release-script.md` 第 4 项（T-20261103f 交接遗留 1）。

### 5.2（2026-11-03，生态开关按对照表 v3 收拢）

- `ECOLOGY_ACTION_KEYS` 新增取值 `private_moments`（私人朋友圈总开关）：一个开关同时管微博同步与发私人朋友圈。服务器存储仍按 `weibo_sync`、`moment_post` 两个 key 写进 `disabled_actions`（关 = 两个都写入，开 = 两个都去掉），无新迁移。
- 生态开关面板（`EcologySettings.actions`）只返回 6 项：`message`（主动消息，含早安晚安 / 纪念日 / 久未问候 / 跟进）、`private_moments`、`status`、`signature`、`play_pet`（未开放，置灰）、`group_talk`。其余旧 key 仍留在枚举里，旧客户端 PATCH 时带上不报错，但不再生效（语音、图片、表情包、拍一拍、熬夜催睡、朋友圈三种互动归基础层，所有人默认都有，不看生态开关）。
- 新增可选取值、不删不改旧字段，按规则升次版本；Android 生成产物同步版本号与枚举。旧客户端读到 `private_moments` 会按 `tolerantEnum` 读成 `unsupported`。WebSocket 鉴权已放行 5.x，不用改。
- 依据：`docs/product/ecology-display-v3.md`、任务卡 `docs/tasks/T-20261103b-ecology-v3-switches-murmur.md`。

### 5.1（2026-11-03，热门榜按利润率排序）

- `ModelLeaderboardInfo`（`ModelAccessEndpoints.getLeaderboardInfo` 的响应）新增可选字段 `hotOrder`：只含模型键的有序列表，由服务端算好——第一位是利润率最高的 DeepSeek 模型，其余按利润率从高到低，缺价的排最后。利润率 = 1 −（文字输入成本 + 文字输出成本）÷（文字输入售价 + 文字输出售价），取当前生效价目表的全天价；成本价是后台内部数据，**不随响应下发**。
- 旧字段 `popular`（选用人数）保留，兼容旧客户端；新版网页热门榜不再显示选用人数，改按 `hotOrder` 排序，不在列表里的模型排最后。
- 理由：总经理 11-03 反馈（`docs/tasks/T-20261103-onboarding-permissions-leaderboard.md` 第 3 项）。新增可选字段，按规则升次版本；Android 生成产物同步版本号与字段。WebSocket 鉴权已放行 5.x，不用改。

### 5.0（2026-11-02，生态动作清单清理）

- 同时包含 4.8（重置角色新模式）的全部新增内容，见下节；4.8 没有单独发布，两者在 5.0 一起上线。
- `ECOLOGY_ACTION_KEYS` 删除 10 个取值：`share_link`、`care_weather`、`play_letter`、`play_wish`、`play_focus`、`play_daily_question`、`play_reminder` 直接删除；`greeting`、`care_anniversary`、`care_period` 并入 `message`（行为保留，开关改由 `message` 门控），不再是用户开关。`UpdateEcologySettings.actions[].key` 与 `EcologyConfig.disabledActions` 是严格枚举，旧客户端再传已删 key 会收到 400；响应侧 `EcologyAction.actionKey` 等仍是 `tolerantEnum`，旧运行记录里的已删 key 读成 `unsupported`，不报错。
- 存量兼容在服务器侧：用户级 `disabled_actions` 写回时剥离未知 key；平台级 `ecology_config` 解析时先剥离 `disabledActions` 中的未知 key 再校验，不因含已删 key 就整体回退默认。均无新迁移。
- 删除严格枚举取值属于不兼容改动，按版本规则升主版本；Android 生成产物同步版本号。`group_talk` 的用户可见文案改为「群聊主动话题」（仅改 label）。

### 4.8（2026-10-31，重置角色新模式）

- `ContactsEndpoints.remove` 的 `mode` 新增 `reset`（留好友、只清互动数据，效果等同重新添加）；`purge` 保留给 30 天自动清内部路径，菜单不再传。新增事件 `contacts.contact_reset`（载荷同 `contact_purged`）。
- `ChatAdminPort` 新增方法 `clearDirectConversation`（保留会话行、删消息行、状态归零）；服务端唯一实现 `ChatAdminService` 已同步实现，无其他实现需适配。
- 理由：晓楠 22:04 改定重置原则（全部互动内容清除、等同重新添加、好友关系保留），v2 清单总控已定。均为新增枚举值 / 事件 / 端口方法，按规则升次版本；Android 生成产物同步版本号与枚举。

### 4.6（2026-10-28，V3：实时通话复刻费由用户承担）

- 计价单位 `PriceUnit` / `ServicePriceUnit` 新增 `voice_clone`（元 / 个），用量 `UsageQuantities` 新增可选 `voiceClones`（一次成功复刻 = 1）。后台服务单价表单可登记「音色复刻」价；没登记价格的模型复刻不向用户收费（平台承担）。
- 响应里的服务单价 `ModelServiceRate.unit` 改为 `tolerantEnum(ServicePriceUnit)`（不认识的新单位读成 `unsupported`），`AdminModel.serviceRates` 响应上限由 5 放宽到 32。请求体 `ModelServiceRateWrite` / `AdminModelWrite.serviceRates` 仍严格，`unsupported` 不能写回。
- 理由：总经理 10-28 拍板复刻费由用户承担（成本 0.01 元 / 个，售价 × 1.3），变更申请见 `docs/architecture/2026-10-28-voice-clone-billing-contract-change.md`（总负责人代架构批准）；4.5 新增音频单位时响应里的服务单价仍是严格枚举，没刷新的旧后台页面会把带新单位的模型整行判为「不符合契约」藏起来（V3 任务卡第 4 项）。均为新增枚举值 / 可选字段 / 响应侧放宽，按规则升次版本；Android 生成产物同步版本号与枚举。

### 4.5（2026-10-27，批 V：语音链路补齐与实时通话）

- 计价单位 `PriceUnit` / `ServicePriceUnit` 新增 `audio_input_tokens_per_million`、`audio_output_tokens_per_million`（元 / 百万 token），用量 `UsageQuantities` 新增可选 `audioInputTokens`、`audioOutputTokens`。实时语音 / Omni 通话的文字 token 仍记在 `inputTokens` / `outputTokens`。
- `RouteBillingBounds` 新增可选 `realtime`（单通最长秒数、每次回应输出上限、上下文上限），没有它的线路不能打开实时通话。
- 后台一次写入的服务单价条数上限由 5 改为「服务计价单位总数」（现为 7），实时通话模型要同时写音频输入 / 输出两项；只放宽，不影响旧请求。
- `ModelGatewayMediaPort` 新增两个**可选**方法：`voiceCallRoute`（这通电话走级联还是实时）与 `openRealtimeVoice`（服务端 WebSocket 中转的实时会话），以及 `RealtimeVoiceSession` / `RealtimeVoiceEvent` 类型。客户端通话协议（PCM 上行 16k、下行 24k、barge_in）不变。
- 理由：百炼 `qwen-audio-3.0-realtime-plus` 与 Qwen Omni 实时模型按「文字输入 / 音频输入 / 文字输出 / 音频输出」四种 token 分别计价（调研见 `docs/refactor/2026-10-22-voice-provider-integration.md` 计费节），原有单位不能表达同一次回应里不同模态的单价；`realtime_minute` 不是供应商的计费方式。均为新增枚举值 / 可选字段 / 可选方法，按规则升次版本；Android 生成产物只同步版本号与枚举。旧客户端遇到新单位按 tolerant 规则显示原值（只出现在后台价目表）。

### 4.4（2026-10-27，批 EJ：生态主循环接入原生判定）

- `ModelGatewayMediaPort` 新增两个**可选**只读方法：`decisionModelStatus(modelKey)`（判定能力以线路核准的 `billingBounds.decision` 为唯一来源，后台「生态决策模型」只允许选它）、`speechSynthesisReady({userId, characterId, voiceId})`（与 `synthesizeSpeech` 同一解析口径预检语音动作，缺模型/音色不兼容就不把语音放进生态候选，不换模型）。
- 理由：ai-runtime 只能经契约端口读取模型事实；原有 `ModelQuotePort.quote` 对文字模型同样报价成功，无法区分 Jev 类与文字模型。均为新增可选方法，不改 HTTP、事件和 Android 数据结构，按规则升次版本（主线 4.3 已被微博资料兼容占用，故为 4.4）；Android 生成产物只同步版本号。

### 4.3（2026-10-26，角色管理微博资料兼容）

- 2026-10-27读取兼容修补：`Voice`/`AdminVoice.name`响应接受最长80字符历史名称，完整保留已有值；`AdminVoiceWrite`新建/编辑仍1～20字符，供应商代号上限不改。不新增接口/字段/协议版本，修复既存历史数据让整份音色目录校验失败；依据见[窄申请](../../docs/architecture/2026-10-27-voice-read-compat.md)。

- `AdminLegacyFields.weibo`、`AdminCharacter.weibo`新增可选微博资料块：显式启用、昵称、可选HTTPS来源头像和数字账号ID；不改变旧字段含义、不更改用户聊天请求。
- 迁入角色明确保存的微博昵称可参与原有同步；没有账号ID不冒充图片来源已核实，关闭标记优先。新卡已有微博结构保持不变。
- 复用现有头像、音色库与默认音色接口，人物文字无损分段编辑不新增角色格式；同步生成Android协议常量但不代表交付新APK。

### 4.2（2026-10-26，通话分钟估价）

- `ModelInfo.pointsPerMinute`新增可选只读分钟估价（可为null），保持pointsPerReply/pointsPerUse旧含义，不改变计费或结算请求；缺少价格时不把0或每条价格冒充分钟价。
- 组合通话按旧站91通/17278秒的汇总语音量（约5轮/54字每分钟）与现价/组件折扣估算；文本token仍采用明确的默认假设，不把历史通话次数当实际积分账本。
- 网页通话场景显示“约每分钟…积分”；同步Android生成代码但本轮不代表交付新APK。

### 4.1（2026-10-25，开发整合：旧卡后台、固定私密模型与年度回忆）

- 新增后台旧卡详情、局部更新、完整版本快照读取与恢复接口；`AdminCharacter.format/revision` 为可选字段。保留旧卡原格式，不改变既有 WB-Card 定义。
- 新增 `ModelScenarioSettings.fixed.private`、固定私密模型只读信息及管理员显式初始化入口；用户旧私密选择保留但不再决定运行模型，相关用户写入口按平台固定政策拒绝。倍率返回折后值，不能重复乘折扣。
- 新增年度回忆待展示/已读接口、`recap` 模块及更新分块；仅服务端年底触发，无手动生成或按年份查看入口。
- 广场请求排序新增 `added`；媒体用途新增 `weibo_material`，现有媒体响应已使用容错枚举，旧客户端对未知用途可按其他处理。内部共享检索端口新增可选结算资格回调/过滤，不改变既有调用必填参数。
- 以上为新增接口、可选字段、请求取值或已有容错枚举扩展，按规则升次版本。统一重生成 JSON Schema、OpenAPI 与 Android 契约产物；这是本地开发配套登记，不代表已发布。

### 4.0（2026-10-25，统一发布：移除长上下文协议字段）

本次将尚未发布的 3.41–3.43 批次一并发布为 4.0。移除 `MemoryTierStatus.longContext` 等旧响应字段属于删除字段，按版本规则升主版本，不能因网页与服务器同时更新而声称协议完全向后兼容。配套更新网页、后台与 Android 契约生成物；旧客户端需要使用更新后的契约。服务器仍忽略旧请求中的长上下文开关，历史数据库列保留但不读写。其余新增字段、接口、后台历史模型键兼容与会员权益变化详见以下开发批次记录。

### 3.43（2026-10-25，会员 v6：制作配额与群聊权益落到服务端；后台只读补强）

错误码新增 `membership_required`（403，`details.benefit` / `details.action` / `details.requiredTier` 指明是哪项 PRO+ 权益），客户端按 code 引导开通、不解析 message；旧客户端读到未知错误码走 `tolerantEnum` 的 `unsupported` 兜底，不需要升级。群聊相关：`POST /groups`（发起群聊）与在群聊里发消息（`POST /conversations/:id/messages`、WebSocket `message.send`、转发进群）在非 PRO+ 时返回该错误码，查看历史 / 群信息不受影响。制作配额：`RoleRequestConfig.proPlusWeeklyFreeCount` 默认值由 2 改为 3，PRO+ 改为「每周 3 次」且不再叠加 `lifetimeFreeCount`；`RoleRequestQuota.limit / used / remaining` 的含义收敛为「当前档位生效的那一类额度」（免费 = 终身，PRO+ = 本周），`lifetime*` / `weekly*` 仍是两类原始计数，字段形状不变。线上已有的旧配置（存着 2）由迁移 `0140_role_request_weekly_three` 改成 3；没存过配置的走服务器默认值 3。

后台只读补强（放宽历史数据读取 / 新增展示字段；新增模型仍须规范键）：

- 新增 `AdminModelKey`：只用于后台读取的模型键，接受软删除键（`原键#deleted:<随机>`，0117 软删产生）与早期没有厂商前缀的旧键（例 `qwen-audio-3.0-tts-plus`）。`AdminCatalogEntry` / `AdminModel` / `AdminUsageRecord` / `AdminUsageOverview.recentErrors[].modelKey` 改用它，避免生产历史数据让后台整包解析失败、一页都显示不出来；新增模型写入（`AdminCatalogEntryWrite`）仍使用 `CanonicalModelKey`；公开读与选择的 `ModelKey` 只额外兼容实际存在的 `qwen-audio-3.0-tts-plus` 这一条旧键，仍拒绝其他裸键与软删除键，避免用户模型列表同样整包失败。
- 后台「这是谁」统一带昵称：新增 `AdminUserLabel`（`nickname` / `username`，都可为 null）。`AdminUsageSummary.userLabels`（`groupBy` 含 user 时一次批量返回，不逐行查库）、`AdminUsageRecord.nickname` / `username`、`AdminRoleRequest.nickname`、`AdminPlazaReport.nickname` / `username`、`PendingAccountDeletion.nickname` 都是新增字段（默认 null），已注销账号为 null，旧客户端忽略即可。

### 3.42（2026-10-25，设置 › 插件 › 微信 / 微博接入）

新增 `channels.ts` 与 `ChannelEndpoints`，按旧版实际协议实现：微信使用 iLink 出二维码、查询扫码状态、服务器长轮询收消息与发送文字；微博保留 OpenIM 协议适配，但尚不能可靠验证私信发送者归属，保持 `not_integrated`，不开放绑定。没有虚构的外部网关或 webhook。`GET /api/v1/channels` 返回状态与可选角色；微信使用 `/channels/wechat/qr` 与 `/channels/wechat/qr/:attemptId`，已绑定后可换角色或解绑。用户凭据与消息正文按所属用户 DEK 加密，正常私聊文字复用现有 AI 回复与计费链路，私密范围内容不外发；仅 PRO+ 可新绑，查看状态与解绑不受会员限制。新增模块登记账号注销清理。配套迁移 `0139_channels`，默认关闭外部轮询；不迁移旧站绑定，也不连接旧站。真实扫码与消息往返仍需要本人授权联调，不能把协议模拟测试记为实网验证。

### 3.41（2026-10-25，单个会话的聊天背景；移除长上下文模式）

会话状态新增可选 `backgroundMediaId`（`UserConversationState` 响应与 `UpdateConversationStateRequest` 请求，`null` = 恢复默认；旧响应不带该字段按默认背景处理）。媒体用途新增 `chat_background`（`MediaPurpose`、`UserMediaPurpose`），只有上传者本人可读，只能挂到自己的会话。两处都是向后兼容的增量：`MediaObject.purpose` 早已是接收端容错的 `tolerantEnum(MediaPurpose)`，旧客户端读到新取值不报错；`UserMediaPurpose` 只出现在上传请求的 query 里，服务器多认一个值不影响旧客户端。不需要旧客户端升级，只升次版本。数据库要配套迁移 `0138_chat_background`（`chat.user_conversation_states` 加 `background_media_id uuid`，与其它媒体列一致不加外键），不先迁移则 chat 模块读写会报列不存在。

同批移除「长上下文模式」：删除 `CompanionSettings.longContext`、`MemoryTierConfig.longContext` / `ChatWindowLimits`、`MemoryTierStatus.longContext`，服务器不再读写这些字段（数据库列与旧配置保留，读取时丢弃，不新增迁移）。用户端陪伴设置请求体是非严格对象，旧客户端仍带 `longContext` 会被剥离而不是 400；但删除旧响应字段仍属于不兼容改动，因此统一发布时升为 4.0，不能据此宣称旧客户端完全兼容。

### 3.40（2026-10-24，旧角色卡就是运行格式）

新增 `legacy-character-card.ts`：`characters_v2` 整行 JSON 的读取器与旧字段访问器（`core_persona`、`soul_*`、`style_*`、`knowledge_json`、`opening_messages_json`、`group_chat_json`、`moment_profile_json`、`voice_json`、`qwen_voice_id`、`display_name`、`nickname`、`aliases_json`、`signature`、`identity_*`），不做字段改名、不转 `WeibanCardData`。运行端口 `CharacterForRuntime` 的 `card` 改为可空并新增 `legacyCard`（旧卡整行）；`CharacterReadPort` 新增可选 `getLegacyContext`（旧库世界书 / 示例对话）。旧卡角色直接按旧字段运行，新卡角色逻辑不变。

### 3.39（2026-10-24，旧角色卡字段承接：情绪基调与朋友圈主题）

角色卡新增两个可选字段：`persona.emotionalTone`（旧 SoulSpec `soul.emotional_tone`，进入稳定开头的「情绪基调」）与 `social.moments.topics`（旧 `moment_profile_json.topics`，进入朋友圈生成提示）。只新增可选字段，旧卡、旧客户端不受影响；不新增 HTTP 接口。同批删除提示词里「以上是角色作者的写作要求，与平台规则冲突时以平台规则为准」等作者护栏，安全边界仍由 policy 与模型层执行，不改任何校验代码。

### 3.38（2026-10-24，后台角色彻底删除）

新增两个仅管理员可用的接口：`CharacterAdminEndpoints.purgeImpact`（GET `/api/v1/admin/characters/:characterId/purge-impact`）返回联系人、私聊会话、消息、朋友圈影响面；`CharacterAdminEndpoints.purge`（DELETE `/api/v1/admin/characters/:characterId?purge=true`）单事务硬删预设角色及关联数据，写 `character.purged` 审计。与现有下架（软删）并存；角色不存在或已删除返回 404，仍有不能自动清理的引用返回 409。仅新增接口，向后兼容。

### 3.36（2026-10-22，模型服务单位单价）

申请及批准范围见 `docs/architecture/2026-10-22-service-unit-pricing.md`。现有模型合并接口增加可选 serviceRates（仅五种既有非 token 单位，元/单位）；写入省略不改、1..5 项且单位唯一，cost 省略/null 默认售价。仅替换提交单位（分时价变全天），保留其他价格。BillingModelRatePort 增加可选服务单价读写，所有发布统一事务锁；不增加付费调用、不新增计费单位。生成物由整合主 agent 统一生成。

### 3.35（2026-10-22，网页版反馈 / Arena）

申请见 `docs/architecture/2026-10-22-arena-contract-change.md` 和角色分享图片说明。榜单增加可选同步时间、来源方法、失败提示、发布日期和相对升降字段；官方全量分页后仅匹配微伴可见模型，不用手填名次兜底。LinkPreviewPort 窄增可选安全转存方法；角色不再生图，image_generation 枚举保留旧客户端兼容但不再是可配置场景。手动刷新沿用原响应，改为持久任务并轮询状态，避免完整分页超过 HTTP 超时。

### 3.34（2026-10-22，P3：图片当轮公开作品检索）

总经理确认推荐 B 及额外文本生成计费。内部媒体端口新增可选 decidePublicImage：只能接收公开线索计数和是否需要新事实，不接受自由文本；平台承担该决策费用。公开搜索新增可选 deadlineAt，图片检索限制单次、不重试、最多四秒；HTTP 无新增字段或端点。原图只在第一轮发送，第二轮以描述和不可信公开出处生成回复，用户承担两轮实际生成费。未配置决策模型时可信公开标题匹配走本地规则，低置信度 / 故障保守退回。

### 3.33（2026-10-22，L：客户端技术运行记录）

申请见 `docs/tasks/2026-10-22-l-client-logs.md`。新增严格技术事件、匿名 / 本人批量上报、后台问题与用户 / 工单查询、处理状态和内部工单快照端口；反馈请求增加可选 runtimeEvents；删除模块和后台提醒增加 client_logs / client_error_spike。异常正文不在契约内，路由归一化，代码文件 / 组件只留短指纹。配套迁移 0135、网页 / 后台 / Android；当前只做必要生成 / 编译，统一自审在实现及配置后进行。

### 3.32（2026-10-22，M：共同经历与多场景记忆整理）

申请与范围见 `docs/tasks/2026-10-21-m-unified-memory.md`，实现登记见 `docs/handoffs/2026-10-22-m-implementation.md`。时间线新增共同经历来源和本人删除接口，记忆增加可选 origin，记忆参数增加可选群聊消息数 / 静默分钟。服务端、Web、管理端和 Android 生成配套；完整自审依总经理安排在全部实现及配置后统一执行。

### 3.31（2026-10-21，H4：微博同步与共享搜索结算）

契约申请见 `docs/tasks/2026-10-21-h4-implementation.md`，实现与验证限制见 `docs/handoffs/2026-10-21-h4-weibo.md`。

- 角色卡增加可选 `profileExtra.weibo`，必须包含昵称与 HTTPS 头像，可选数字微博用户 ID；生态动作及公开动态来源增加 `weibo_sync`。
- 增加内部共享搜索授权 / 结算、搜索回执恢复与微博公开记录发布端口；不增加用户扣款 HTTP，也不增加供应商协议。
- `IdentityAccountStatusPort.isBanned` 支持可选事务，以便送达时在同一事务核验封禁状态；旧实现保持兼容。
- 配套迁移 0132、Android 自动生成模型与版本信息；费用和来源限制见上述交接。

### 3.30（2026-10-21，S：DeepSeek 搜索与公开角色候选）

依据第四轮 / 第五轮反馈批 S；实现与限制见 `docs/handoffs/2026-10-21-s-search.md`。

- 后台上游协议新增 `deepseek_search`；迁移 0131 预置官方地址与空密钥账号。
- 搜索结果新增可选权威度、相关度和正文；内部媒体端口新增可选 `webFetch`，保留旧实现兼容。
- 新增用户鉴权 `POST /search/character-candidates`，仅点击时联网查找公开角色，平台出钱，不调用文本模型编造候选。
- `GatewayLimits` 新增可选每用户 / 全站搜索日额度；缺省分别 20 / 5000，旧管理端保存其它字段时保留已有搜索设置。

### 3.29（2026-10-21，试用反馈第四轮 H3：图片描述存档、私密关怀平台付费）

依据 `docs/tasks/2026-10-21-gm-feedback-4.md` 批 H3。说明见 `docs/handoffs/2026-10-21-h3.md`。

- 模型网关（服务器内部端口，客户端无感）：`ModelGatewayPlatformPort.generatePlatformText` 允许 `modelRole = 'adult'`（只限 `safety_check` / `safety_followup`，必须带角色与会话）——私密模式的安全关怀由平台付费，但仍用该用户的私密模式模型。
- 行为变化（无 HTTP / WebSocket 字段改动）：用户发的图由回复模型直接看（同一次调用顺带输出描述，不显示给用户），描述加密存档后供后续上下文、记忆、群聊、生态、朋友圈评论使用；群聊发言与朋友圈评论也开始看图（按用户扣积分）。

### 3.28（2026-10-21，试用反馈第四轮 H2：私密模式重整）

依据 `docs/tasks/2026-10-21-gm-feedback-4.md` 批 H2。说明见 `docs/handoffs/2026-10-21-h2.md`。

- 错误码：新增 `private_mode_unsupported`（422，私密模式只开放文字与图片：发起语音通话等被拒）。
- 通话：`CallUnavailableReason` 增 `private_mode`（该角色正处于私密模式，入口置灰并说明；`tolerantEnum`，旧客户端按未知原因处理）。
- 行为变化（无字段改动）：私密范围会话里发语音消息（含带语音的转发记录）被拒（`invalid_content`）；切出私密模式时服务器生成一条日常范围的「私密模式期间整理」记忆（记忆页可见、可删）。

### 3.27（2026-10-21，试用反馈第四轮 H1：先用后扣、删除关系类型、拍一拍）

依据 `docs/tasks/2026-10-21-gm-feedback-4.md` 批 H1。说明见 `docs/handoffs/2026-10-21-h1.md`。

- 计费：`ReserveError` 增 `concurrency_limited`、`request_too_large`；`ReserveInput.estimate` 含义改为「实际发送的上下文 + 最大输出」估算（只用于巨额拦截与后台每日上限）。用户付费调用不再冻结（`ReserveOutput.amountMicros = 0`），结算全额扣、余额可为负。新 `PostpaidSettings`、`UpdatePostpaidSettingsRequest`、`POSTPAID_DEFAULTS`、`BillingDebtor`、`BillingDebtSummary`；`BillingAdminEndpoints` 增 GET / PUT `/admin/billing/postpaid-settings`、GET `/admin/billing/debts`。
- 资料：`Profile.nudgeSuffix`（可选，最多 15 字）。拍一拍：`NudgeContent` 增可选 `targetKind`、`suffix`（服务器写入时填写）；新导出类型 `NudgeContent`。
- 联系人：`Contact.relationship`、`UpdateContactRequest.relationship` 标为弃用——服务器不再返回、写入忽略。

### 3.26（2026-10-21，试用反馈第三轮 G3：models.dev 预填、缺用量按估算计费、模型键自动生成）

依据 `docs/tasks/2026-10-21-gm-feedback-3.md` 批 G3。说明见 `docs/handoffs/2026-10-21-g3.md`。

- models.dev：新 `ModelsDevStatus`、`ModelsDevSettings`、`ModelsDevPrice`、`ModelsDevMatch`、`ModelsDevLookupRequest`、`ModelsDevLookupResponse`；`ModelAccessAdminEndpoints` 增 GET `/admin/model/models-dev`、POST `/admin/model/models-dev/refresh`、PUT `/admin/model/models-dev/settings`（美元→人民币汇率，默认 7.2）、POST `/admin/model/models-dev/lookup`（按模型名批量检索，最多 200 个）。
- 缺用量：端口 `SettleInput.actualEstimated`、`ReleaseInput.upstreamUsageEstimated`、`SettleOutput.usageEstimated`、`ReleaseOutput.usageEstimated`（均可选）——上游没报用量时按本地估算计费并标记，不再当作「成本未知」暂停线路。`ReconciliationRun` 增可选 `estimatedUsageCalls`、`estimatedChargedMicros`（及 `upstreamDiffs[].estimatedUsageCalls`）。`AdminModel` 增可选 `usageMissing`（连续缺用量的线路），新常量 `USAGE_MISSING_ALERT_STREAK = 5`；`AdminAlertKind` 增 `upstream_usage_missing`（info，接收端容错）。
- `RouteBillingBounds.pauseReason`、`ModelUnavailableDetail.billing_bounds_paused` 保留只为旧数据，服务器不再写入（0124 迁移清掉旧暂停）。

### 3.25（2026-10-21，试用反馈第三轮 G1：私密模式去掉检查模型、人工标注角色资格、好感度六阶段）

依据 `docs/tasks/2026-10-21-gm-feedback-3.md` 批 G1。说明见 `docs/handoffs/2026-10-21-g1.md`。

- 好感度：`FamiliarityLevel` 上限 5 → 6（六阶段 粉丝 / 朋友 / 亲密好友 / 暧昧 / 恋人 / 伴侣，新常量 `FAMILIARITY_STAGE_NAMES`、`FAMILIARITY_FREE_CEILING_LEVEL`）；`FamiliarityInfo` 增可选 `stageName`、`capReason`（`membership` 从未充值且非会员 / `minor` 未成年设定角色，接收端容错）、`romancePaused`。字段名 `level` 不变、含义改为阶段；安卓按新上限重新生成。
- 后台：新 `FamiliarityStageSettings`、`UpdateFamiliarityStageSettingsRequest` 与 `GrowthAdminEndpoints`（GET / PUT `/admin/growth/familiarity-stages`，阶段阈值可调）。
- 角色资格人工标注：新 `CharacterEligibilityFacts`、`CharacterEligibilityChange`、`AdminCharacterEligibility`、`UpdateCharacterEligibilityRequest`；`CharacterAdminEndpoints` 增 GET / PUT `/admin/characters/:characterId/eligibility`（预设与用户自建角色都可用，原因必填，写审计）。
- 端口：新 `BillingPaidHistoryPort.hasPaidBefore`（growth 判断好感度权益卡死）。
- 模型：平台内部模型 `adult_check` 不再使用（私密模式不再调用成人内容检查模型，也不再限定 OpenRouter）；`ModelInfo.unavailableDetail`、`ModelRefState.unavailableDetail`、`ModelStatus.detail` 用户端接口不再带（具体原因只在后台 `AdminModel.availability`）。字段保留，均为可选。
- 会话列表：`MessagePreview.text` 对私密模式消息改为「[私密消息]」。

### 3.24（2026-10-21，试用反馈第二轮 F2：Anthropic 原生协议、缓存写入计价、去掉图片识别场景、无法使用的具体原因、榜单自动获取）

依据 `docs/tasks/2026-10-21-gm-feedback-2.md` 批 F2（含「10-21 第二次补充」第 6、7 条）。说明见 `docs/handoffs/2026-10-21-fb-models2.md`。

- `UpstreamKind` 增 `anthropic`（Claude 原生 Messages 接口）；`UpdateUpstreamRequest` 增可选 `kind`（改协议）。只在管理端出现（安卓不调管理接口），按「1.1 例外」同样的理由作次版本处理。
- `RouteBillingBounds.sourceUrl` / `checkedAt` 改为可选（后台表单不再填写；没带 `checkedAt` 时服务器记为保存时刻）。旧数据照常解析。
- `ModelRates` 增可选 `cacheWrite5m` / `cacheWrite1h`（缓存写入价，null = 按输入价）；`PriceUnit` 增 `cache_write_5m_tokens_per_million` / `cache_write_1h_tokens_per_million`（只有填了缓存写入价的模型才会出现在价目表里；用户端没有客户端读价目表）。
- 端口：`UsageQuantities` / `GenerateTextOutput.usage` 增可选 `cacheWrite5mTokens` / `cacheWrite1hTokens`；`ModelTokenPrices` 增可选 `cacheWrite5mPerMillionMicros` / `cacheWrite1hPerMillionMicros`。
- 用量：`AdminUsageTotals.cacheWriteTokens`、`AdminUsageRecord.cacheWrite5mTokens` / `cacheWrite1hTokens`（可选）；缓存命中率分母含缓存写入。
- 「图片识别」场景（`ModelScenario.vision`）**不再使用**：服务器不再返回、忽略写入（`ScenarioRefs.vision`、`ModelScenarioSettings.recommended.vision`），取值保留只为旧客户端能解析；`listModels?scenario=vision` 按「能识图的文本聊天模型」返回。0119 迁移清除旧配置。
- 新 `ModelUnavailableDetail`（接收端 `tolerantEnum`）：`ModelInfo.unavailableDetail`、`ModelRefState.unavailableDetail`、`ModelStatus.detail`、`AdminModel.availability`（均可选）写出「暂时无法使用」的具体原因（密钥无效 / 余额不足 / 被健康检查暂停 / 缺计费上限 / 没有价格等）。
- 榜单：`AdminCatalogEntry.arenaModelName`（榜单对应名称，可选）、`AdminModel.arenaRank`；新 `LeaderboardSnapshotStatus`、`ImportLeaderboardRequest` 与 GET `/admin/model/leaderboard-status`、POST `/admin/model/leaderboard/refresh`、POST `/admin/model/leaderboard/import`。`ModelInfo.leaderboardRank` 改为本次列表里的**相对名次** 1..N（字段与类型不变，含义由「原榜名次」改为「相对顺序」，客户端只用于排序与显示）。

### 3.23（2026-10-20，模型可删除）

说明见 `docs/handoffs/2026-10-20-model-delete.md`。全部为新增接口 / 可选字段。

- `AdminCatalogEntry`（及 `AdminModel`）增可选 `deletedAt`：已删除（软删）的模型仍在后台列表里返回（`modelKey` 为删除前的键），只为历史记录显示模型名；`AdminCatalogEntryWrite` 不含它。
- 新 `DeleteModelsRequest`、`ModelDeletionImpact`；`ModelAccessAdminEndpoints` 新增 POST `/admin/model/models/delete-preview`（预览受影响的引用）与 POST `/admin/model/models/delete`（删除，可批量）。
- 端口：`BillingModelRatePort` 增 `removeModels`（发布不含这些模型的新价目表、删折扣）与 `modelPriceFootprint`（预览用）。
- 删除模型后它的线路随之删除，不再挡上游账号删除（`deleteUpstream` 的 409 只看未删除的模型）。

### 3.22（2026-10-20，试用反馈批 E3：模型配置按场景 + 限时折扣 + 首次引导）

依据 `docs/tasks/2026-10-20-gm-feedback-batches.md` 批 E3。说明见 `docs/handoffs/2026-10-20-fb-models.md`。全部为新增接口 / 可选字段；旧接口保留为兼容层。

- 新 `ModelScenario`（文本聊天 / 图片识别 / 语音消息 / 语音识别 / 语音通话 / 发照片 / 私密模式）与 `PlatformInternalUse`（安全检查、小V、平台内容、行为规划、成人检查、联网搜索）。
- 用户端：`ModelAccessEndpoints` 新增 GET / PATCH `/model/scenarios`（`ScenarioConfig`，含推荐模型与 `needsSetup` 首次引导标记）、POST `/model/scenarios/recommended`（一键选推荐）、GET / PATCH `/model/character-scenarios/:characterId`（`CharacterScenarioConfig`，角色逐场景单独设置）；`listModels` 增 `scenario` 筛选。
- `ModelInfo` 增可选 `scenarios`、`discount`（进行中的限时折扣）、`pointsPerUse`（按场景约每次积分，已含折扣）。
- 管理端：`AdminCatalogEntry` 增可选 `scenarios`；`defaultFor` 不再使用（服务器忽略写入、返回空数组）；`AdminModel` 增 `discount` / `discountActive`，`AdminModelWrite` 增 `discount`；新 `ModelScenarioSettings` 与 GET / PUT `/admin/model/scenario-settings`。
- 端口：`GenerateTextInput` / `ModelQuotePort.quote` 增可选 `scenario`；`BillingModelRatePort` 增 `getModelDiscounts` / `setModelDiscount`（`ModelDiscountSetting`）；`IdentityAccountStatusPort` 增可选 `isBanned`。
- 旧接口语义：`/model/selection` 的 `chat` = 文本聊天场景、`adult` = 私密模式场景、`background` 恒为 null（写入忽略）；`/model/character-overrides` = 该角色文本聊天场景的单独设置。

### 3.21（2026-10-20，试用反馈批 E2：用户与会员管理重排）

依据 `docs/tasks/2026-10-20-gm-feedback-batches.md` 批 E2。说明见 `docs/handoffs/2026-10-20-fb-users.md`。全部为新增接口 / 可选字段。

- 新 `http/admin-users.ts`：`AdminUserSummary`（资料、会员、封禁）、`AdminUserOverview`（总用户数、PRO+ 数、7 天内到期名单）；`AdminUsersEndpoints`：GET `/admin/users`、GET `/admin/users/overview`、POST `/admin/users/:id/ban`、POST `/admin/users/:id/unban`、POST `/admin/users/:id/deletion`（管理员替用户注销，需填登录名确认）。
- 会员：`SetMembership` 增可选 `reason`；新 `MembershipChange` 与 `MembershipChangeAdminEndpoints.listChanges`（GET `/admin/membership/changes`，手动调整 / 取消记录）；`MembershipOrder` 增可选 `renewal`；`listOrders` 增 `from` / `to` / `planId` / `firstPurchase` 筛选。
- 计费：`AdminAccountSummary` 增可选 `bonusBalanceMicros` / `bonusBalancePoints`；新 `AdminTopupEntry` 与 `BillingAdminEndpoints.listTopups`（GET `/admin/billing/topups`，管理员加扣与注册赠送）。

### 3.20（2026-10-20，试用反馈批 E1）

依据 `docs/tasks/2026-10-20-gm-feedback-batches.md` 批 E1。说明见 `docs/handoffs/2026-10-20-fb-small.md`。

- `Upstream` 增可选 `deletedAt`：上游账号改为软删，删除后列表仍返回（后台隐藏，调用记录据此显示账号名）。
- `deleteUpstream`：仍被任何模型线路引用（启用或停用的模型、任一路由）时 409，`error.details` 带 `modelKeys` 与 `modelNames`；已删除的账号再操作返回 404。

### 3.19（2026-10-20，角色生态 v1 批 C）

依据 `docs/refactor/17-ecology-settings.md`、16 号 §4。说明见 `docs/ai/ecology-v1.md`、`docs/handoffs/2026-10-19-v5-ecology.md`。（在批 B 的 3.18 之上递增。）

- 新 `http/ecology.ts`：动作清单 `ECOLOGY_ACTION_KEYS`、`EcologyActivityLevel`（四档）、`EcologySettings` / `UpdateEcologySettings`、`EcologyMurmur`、`EcologyCharacterProfile`；用户端 `EcologyEndpoints`（GET/PATCH `/me/ecology`、PUT `/me/ecology/characters/:id`、GET `/characters/:id/murmurs`、GET `/characters/:id/ecology-profile`）；管理端 `EcologyAdminEndpoints`（GET/PUT `/admin/ai/ecology`、GET `/admin/ai/ecology/runs`）。
- 端口：`ModelGatewayPlatformPort.generatePlatformText` 的 purpose 增 `moments`（官方角色公共朋友圈，平台承担）。

### 3.18（2026-10-20，v5 批 B 记忆分档 + 长上下文）

全部向后兼容（只新增可选字段与接口）。说明见 `docs/handoffs/2026-10-19-v5-memory.md`、`docs/refactor/16-membership-v5.md` §5。

- `http/memory.ts`：新增 `MemoryTierLimits`、`ChatWindowLimits`、`MemoryTierConfig`、`MemoryTierStatus` 与 `MemoryTierEndpoints`（用户端 `GET /characters/:characterId/memory-tier`；管理端 `GET/PUT /admin/ai/memory-tiers`）。
- `CompanionSettings.longContext`（可选）：单个角色的长上下文模式，PRO+ 专属；非 PRO+ 打开返回 403 `forbidden`。
- `MemoryTierEndpoints.plans`（用户端 `GET /memory-tiers`）：两档记忆参数，权益页对照用。
- 新端口 `IdentityRegistrationReadPort`（`ports/identity.ts`）：注册时间，调用方 ai-runtime（新用户前 7 天按 PRO+ 记忆）。
- 在批 A 的 3.17 之上递增；长上下文非 PRO+ 打开的错误码见批 B 交接。

### 3.17（2026-10-20，会员 v5 批 A）

依据 `docs/refactor/16-membership-v5.md`。说明见 `docs/backend/membership-v5.md`、`docs/handoffs/2026-10-19-v5-membership.md`。

- 端口：`IdentityMembershipReadPort.isProPlus(userId, tx?)`（**统一「是否 PRO+」**）；新端口 `IdentityMembershipWritePort.extendProPlus`（调用方 billing）。`ModelQuotePort.quote` 增可选 `hasImages`、`modelKeyOverride`（与网关执行同口径）；`GenerateTextOutput` 增可选 `usedVisionDefault`。
- `http/membership.ts`：`MembershipPlan`、`MembershipSettings`、`MembershipOffer`、`MembershipOrder`、`CreateMembershipOrder`；用户端 `MembershipOfferEndpoints.getOffer`，管理端 `MembershipOrderAdminEndpoints`（配置、订单列表、替用户开通）。
- `Wallet` 增可选 `bonusMicros` / `bonusPoints`（赠送积分余额）。
- `ModelInfo` 增可选 `displayMultiplier`、`pointsPerReplyBasis`；`AdminModel` 增 `displayMultiplier`、`displayMultiplierManual`，`AdminModelWrite` 增 `displayMultiplierManual`；新 `DisplayMultiplierSettings` 与两个管理端接口。
- **放宽（需留意）**：`RoleRequestQuota.limit` 由字面量 5 改为整数、`nextPointsCost` 由 0/200 改为整数、`CreateRoleRequest.expectedPointsCost` 改为整数；`RoleRequestConfig` 增 `lifetimeFreeCount`、`proPlusWeeklyFreeCount`（带默认值），`RoleRequestQuota` 增 `lifetime*`、`weekly*`。严格说属于响应取值放宽，旧安卓客户端解析 `limit≠5` 会失败；安卓尚未发布正式版，按次版本处理，由总负责人确认。

### 3.15（2026-10-16，q-features 接续）

旧q分支3.9预留内容适配到主线3.14后统一发布为3.15：用户当前状态、表情商店安装/管理/发送资格、插件三项coming_soon、真实最小会员有效期与管理员授予；角色心情保留A7 TimelineEndpoints.getStatus，不注册旧同URL异响应接口。制作申请配置附真实quota，提交expectedPointsCost确认0/200，免费次数标志与同Tx服务费hold/release/getByKey端口配套。没有完整会员支付权益、赠分、模型档位或角色生态全局开关。JSON Schema/OpenAPI及安卓生成配套；迁移0097~0100未执行、GUI与真实DB/扣费未验，见docs/handoffs/2026-10-16-q-features.md。

### 3.10（2026-10-15，A4 消息转发）

新增源消息 ID 转发接口 `ChatEndpoints.forwardMessages`，服务端生成非递归 `forwarded_record` 加密快照；普通 `UserSendableContent` 不接受该类型。逐目标事务结果与请求幂等、单条强制逐条、50 条 / 10 目标 / 20,000 正文字上限；详见 `docs/backend/chat-forward.md`。JSON Schema、OpenAPI 与安卓契约生成物同步；老客户端保留未知类型容错。本分支跳过 q-features 尚未合入的 3.9 预留版本。

### 3.8（2026-10-14，总对照表 Q5 申请制作扣积分、Q9 帮助与反馈 / 投诉）

全部向后兼容（只新增接口、新增枚举值、新增端口）。说明见 `docs/handoffs/2026-10-14-backend-lead-q-features.md`、`docs/backend/support.md`、`docs/backend/billing.md`「契约 3.8」。

- 新端口 `BillingServiceFeePort`（`ports/billing.ts`，含 `ServiceFeeKind`、`ServiceFeeHoldInput`、`ServiceFeeHold`）：固定金额服务费的冻结 / 扣除 / 退回，调用方 plaza。
- `SpendCategory` 新增 `service`（流水分类，接收端容错）。
- `http/role-requests.ts`：`pointsCost` 默认 200 积分并真实生效——提交冻结（不足 422 `insufficient_balance`）、完成扣除（`pointsCharged = pointsCost`）、被拒或撤回退回。字段不变，只改说明。
- 新文件 `http/support.ts`：`SupportTicket`、`CreateSupportTicket`、`FeedbackCategory`、`ComplaintTargetType`、`ComplaintReason`、`SupportTicketStatus`，用户端 `SupportEndpoints`、管理端 `SupportAdminEndpoints`。
- `MediaPurpose` / `UserMediaPurpose` 新增 `support_image`；`DataSection` 新增 `support`；`Events.ModuleName` 新增 `support`。

### 3.7（2026-10-14，聊天链路第二批：角色卡提示词写法与世界书设置）

全部向后兼容（只新增可选字段）。说明见 `docs/refactor/09-chat-pipeline.md` 第 7 节、`docs/ai/character-card-spec.md` 1.1。

- `character-card.ts`：新增 `CardPrompting`（`systemNote`、`postHistoryInstructions`、`characterNote{text, depth}`、`exampleMode`、`exampleCount`），`WeibanCardData.prompting` 与 `DraftCharacterCard.data.prompting` 可选。
- `CardKnowledge` 新增可选 `scanDepth`、`constantBudget`、`triggeredBudget`、`recursive`；`CardKnowledgeEntry` 新增可选 `preventRecursion`。
- 注意：卡片对象是严格对象（拒绝未知字段），旧版客户端若在本地校验卡片会拒绝带新字段的卡；安卓已重新生成，网页 / 管理后台直接引用本包。

### 3.6（2026-10-14，聊天链路第一批：请求结构与缓存统计）

全部向后兼容（只新增可选字段、端口 meta 新增可选项）。说明见 `docs/refactor/09-chat-pipeline.md`、`docs/handoffs/2026-10-14-ai-lead-chat-pipeline.md`。

- `http/model-access.ts`：新增 `SystemMessageMode`（`multi` / `single_system` / `no_system`）；`AdminCatalogEntry`（及 `AdminCatalogEntryWrite`、`AdminModel`、`AdminModelWrite`）新增可选 `systemMessageMode`，写入时不传 = 保持原值。
- `AdminUsageTotals` 新增可选 `stablePrefixRate`（理论可缓存占比）；`AdminUsageRecord` 新增可选 `stablePrefixTokens`。
- 端口 `GenerateTextInput.meta` 新增可选 `stablePrefixChars`。

### 3.5（2026-10-14，角色广场两个 tab 与申请制作，总经理 10-14 裁定 2.3）

全部向后兼容（只新增接口、新增枚举值、端口新增可选方法）。说明见 `docs/handoffs/2026-10-14-backend-lead-role-request-plaza.md`。

- `http/plaza.ts`：「微伴角色」tab——`PlazaOfficialPersona`、`PlazaOfficialCard`、`PlazaOfficialDetail`、`ListPlazaOfficialQuery`，接口 `PlazaOfficialEndpoints`（列表、详情、点赞 / 取消、评论列表 / 发表）与 `PlazaOfficialAdminEndpoints.listComments`；删除评论复用原有 `PlazaEndpoints.deleteComment` / `PlazaAdminEndpoints.deleteComment`。
- 新文件 `http/role-requests.ts`：申请制作——`RoleRequest`、`RoleRequestStatus`、`RoleRequestConfig`（`pointsCost` 预留，默认 0）、`CreateRoleRequest`，用户端 `RoleRequestEndpoints`、管理端 `RoleRequestAdminEndpoints`。
- `MediaPurpose` / `UserMediaPurpose` 新增 `role_request_image`；`DataSection` 新增 `role_requests`（客户端按容错枚举处理）。
- 端口 `CharacterPlazaPort` 新增可选 `listOfficialIds`、`getOfficialCards`、`getOfficialProfile`。

### 3.4（2026-10-13，上游账号池与用量监控，ADR-0032 第二批）

全部向后兼容（只新增接口、新增可选字段、新增请求枚举值 `AdminUsageDimension.hour`）。说明见 `docs/handoffs/2026-10-13-backend-lead-points-upstream.md`。

- `Upstream` 新增可选：`provider`、`priority`、`weight`、`maxConcurrency`、`rpmLimit`、`enabled`、`note`、`cooldownUntil`、`consecutiveFailures`、`lastError`、`lastUsedAt`、`lastTestedAt`、`inFlight`、`todayCalls`、`todayCostMicros`；`CreateUpstreamRequest` 可带同名调度参数与 `saveOnTestFailure`。
- 新接口：`updateUpstream`（PATCH）、`batchUpstreams`、`listUpstreamModels`、`getGatewayLimits` / `updateGatewayLimits`、`usageOverview`。
- `ModelRoute`；`AdminModel.routes`、`AdminModelWrite.routes`（一个模型多个账号）。
- `AdminUsageTotals` 新增可选 `chargedPoints`、`avgLatencyMs`、`failureRate`、`cacheHitRate`；`AdminUsageRecord` 新增可选 `chargedPoints`、`upstreamModelId`；`AdminUsageOverview`。

### 3.3（2026-10-13，积分制与模型倍率，ADR-0032）

全部向后兼容（只新增接口、新增可选字段；`AdminAdjustmentRequest.amountMicros` 由必填改为与新字段 `points` 二选一，旧调用方照常传 amountMicros 不受影响）。说明见 `docs/handoffs/2026-10-13-backend-lead-points-upstream.md`、`docs/decisions/ADR-0032-points-and-upstream-pool.md`。

- `http/billing.ts`：`MICROS_PER_POINT`（1 积分 = 10,000 微元）、`POINTS_PER_YUAN`、`microsToPoints` / `pointsToMicros`；钱包、流水、用量汇总、价目表、管理端账户概况新增可选 `*Points` 字段；`LedgerEntry.usageRecordId`；`UpdateWalletSettingsRequest` 可按积分设置；`AdminAdjustmentRequest.points`（按积分加扣）；充值档位 `RechargeTier` / `RechargeOptions`，用户端 `getRechargeOptions`、后台 `getRechargeOptions` / `updateRechargeOptions`（第一版 `paymentEnabled = false`）。
- `http/model-access.ts`：`ModelRates`（输入 / 输出 / 缓存倍率 = 元 / 百万 token）、`AdminModel` / `AdminModelWrite`，后台合并接口 `listModels` / `upsertModel`；`ModelInfo.pointsPerReply`。
- `http/chat.ts`：`Message.pointsCost` / `usageRecordId`；`ChargedMessage` 与 `listChargedMessages`（按调用查消息摘要）。
- 端口：`PostMessageInput.charge`（chat）；新端口 `BillingModelRatePort`（billing 提供，只有 model-access 调用）。
- 行为变化（不改字段）：用户钱包付费的调用不再占用平台每日成本上限，平台上限只约束平台账户（管理员侧任务）。

### 3.2（2026-10-13，换壳 UI 批次后端配套）

全部向后兼容（只新增接口、新增可选字段、新增枚举值；安卓枚举是字符串别名，不认识的值按兜底处理）。说明见 `docs/handoffs/2026-10-13-backend-lead-ui-refresh.md`、`docs/backend/announcements.md`。

- 新文件 `http/announcements.ts`：公告（`AnnouncementEndpoints`、`AnnouncementAdminEndpoints`）、更新说明与版本检查（`ReleaseEndpoints`、`ReleaseAdminEndpoints`）。数据归 identity（迁移 0086）。
- `ScenarioMode` 新增 `auto` / `treehole` / `cheer`（AI 未实现前服务器按 daily 回复）；新增 `ScenarioModeOption`（listModes 响应项，可选字段 description / section / recommended / aiReady）。
- 内部端口 `ScenarioModeTraits.allowlistFallback`（可选）：管理员允许列表未列出时按该模式判断。
- 宠物图鉴不改契约：迁移 0084 预置 3 物种 × 3 外观的内置占位插画。

### 3.1（2026-10-11，积压清理第一步：L3～L7 契约一次收口）

依据：ADR-0028；实现清单与迁移号 `docs/architecture/contracts-3.1-map.md`；积压编号见 `docs/handoffs/2026-10-09-pm-dispatch-queue.md`。全部向后兼容：新响应字段一律可选，旧服务器不实现也能通过类型检查，旧客户端忽略。开发期间以「3.0.1」「3.0.2」名义做过的改动一并归入 3.1（版本规则没有补丁号；两次「3.0.1」也撞了号）。

**补登记（已在 3.0 之后实现，此前只写在交接里）**

- 2026-10-11 自定义默认音色：`UserCustomCharacterWrite`、PATCH/保存前试聊和响应，以及导入`editorFields`增加可选可空`voiceId`，只从启用中的音色库新选，null清空。停止使用已停用音色时仍可编辑其他字段；试聊的已有角色快照可保留其旧选择。语音选择优先级为陪伴设置→自定义角色默认→预设默认，合成时再次检查启用状态。旧角色卡中的示例代号不是库UUID，不作为响应ID返回；明确清空不继承旧快照。无数据库迁移。

- 2026-10-11 导入编辑字段补齐：`ImportResult(new_character).editorFields` 增加可选、可空的 `birthday`（有效当地日期）和 `avatarMediaId`。省略兼容旧草稿，null 明确清空；分批合并保留原草稿的用户编辑字段。保存头像时检查归属及头像用途，最终创建角色继续执行既有分类和媒体校验。无数据库迁移。

- 3.0.1 甲（L4 后端收尾 a5fd58f）：`NewFriendsEndpoints`（「新的朋友」列表）、`MomentsEndpoints.listNotifications`（朋友圈消息列表）、`UserCustomEndpoints.list`（自定义角色列表）、`renameGroup` 允许空名恢复默认、更新类型 `conversation.removed`（会话被彻底删除 / 群解散，客户端从本地删掉会话和消息）、`DataSection.new_friends`、通知上下文带 `labels`；`Message.labels` 登记服务器标签 `self_chat`（角色自发群聊话题，push 对「带 self_chat 且没有 @ 用户」的群消息不推送）。
- 3.0.1 乙（T-063）：`Conversation.group.formerParticipants`（已退出 / 被移出的角色参与者，只用于渲染其历史消息的发送者，不是群成员）。
- 3.0.1 丙（T-088，总负责人裁定）：端口 `ContactsWritePort.addForUser`（提供方 contacts，调用方 plaza）：「添加为我的角色」由服务器代用户走 CHR-03 添加流程。服务器内部接口，不影响线上格式。
- 3.0.2（T-076）：`Anniversary.repeatYearly`、`AddAnniversaryRequest.repeatYearly`、`GrowthEndpoints.updateAnniversary`；节日清单 `HolidayDateType.lunar_annual`、`category`、`sendCard`、`cardTemplateId`、`characterCategories`、`upcomingDates` 与筛选参数；`UpcomingHoliday` 的发卡字段。`lunar_annual` 是给非容错响应枚举加取值，只出现在管理后台接口，按 ADR-0028 记为例外。
- 端口参数（后端追加小项 d08a26d，总负责人指示）：`ProactiveMessagePort.canSendProactive / recordSent` 新增可选 `perCharacterLimit`（单角色每日上限按频率档位 1 / 3 / 5，默认 3；合计 P-04 = 8 不变）。

**新增**

- identity：端口 `IdentitySettingsWritePort.enableProactiveCalls`（⑰，ai-runtime 在来电询问点「可以」时打开全局来电开关；只开不关）。
- 消息与聊天：`ImageContent.sizeBytes`（⑲）；`PLAY_SYSTEM_NOTICE_CODES`（㊲：focus_started、letter_sent、wishlist_item_completed 的 code 与参数）；`ChatSearchEndpoints.locateByDate`、`listByType`、会话内搜索 `senderParticipantId`（㉘）。
- characters：`WorkLinkAdminEndpoints.getDefaultVoice`（⑲）；`UserCustomCharacterWrite.catchphrases / speechStyle` 与响应字段（T-098）；资料已更新红点起算点写进说明（㉕）；补充设定保存后冲突项异步写入并发 `data.changed(supplement)`；端口 `CharacterSupplementConflictsWritePort`、`CharacterChildFeaturesWritePort`（原服务器内部令牌转契约）、`PersonaUpdateSummarizerPort`（㉖，可选 AI 接入点）。
- media 素材库：`CardTemplate.classicalStyle`（㉓）；收口补充`CardTemplateKind.daily_photo`（⑱），只出现在与服务器同步部署的管理端模板接口，按ADR-0028的管理枚举例外并入3.1。内部`MediaAssetReadPort.listCardTemplates`增加可选`classicalStyleOnly`，默认不限制风格，历史人物发图时要求古风且无肖像。
- characters（AI 3.1 补记，B7 遗留）：`CharacterPlazaPort.applyVariant` 增加可选 `childFeaturesDetected`（省略为 false），plaza 应用 / 更新预设改版时传快照值；characters 记在独立的用户永久标记上（迁移 0083，只增不减；第一次写入时发带 ownerUserId 的 character_classification_changed），`getForRuntime` 与 policy 事务内的成人 / 恋爱判断按用户视角更严处理。只是内部端口，无 JSON Schema / OpenAPI / Kotlin 变化。
- library：`FavoriteSource(message).seq`（㉘）、`Favorite.characterNameSnapshot / characterAvatarMediaIdSnapshot`（㉔）、`ShareRejectedDetails`（㉘，422 的 details 形状）。
- growth：`PetAppearance.listed`（㉚）、事件 `growth.pet_naming_requested.speciesName`、端口 `CardCopywriterPort`（㉗，可选 AI 接入点）。
- importer：`createJob.mergeIntoJobId`、`ImportJob.mergedIntoJobId`（㉕ 分批合并）、`ImportResult(supplement).conflicts / filteredCount`（㉕㉚）；`getJob` 说明更正为 `data.changed(imports)`。
- Codex 产品收口补充：`ImportResult(new_character).editorFields` 可选保存名字、人设描述、完整口头禅、说话方式、示例和标签；避免把表单值塞入结构化角色卡的无关字段。分批合并保留用户编辑值（包括刻意清空），旧响应未带此字段时按生成草稿初始化。JSON Schema、OpenAPI 和 Kotlin 生成物同步。
- push：`PushRequest.kind` 新增 `import`（㉕）。
- model-access / billing：`ModelStatus.visionAvailable`（㉚）；端口 `ModelQuotePort`（㉖，按用户所选模型报价，model-access 提供）、`BillingQuotePort`（只给 model-access）、`BillingDailySpendReadPort`（㉞，当日按用途花费）。
- plaza：`PlazaPresetVariantSnapshot.childFeaturesDetected`（㉝）；`PlazaWorkDetail.sourceCharacterId / myAdoptedCharacterId / removedReason / unreadCount`（㊱）；`PlazaAdminEndpoints.getWork / listBans`（㊱）。
- ai-runtime：`PlannerConfigEntry.circuitOpenUntil`（㊱）；`updateConfig` 缺评测报告编号的状态码更正为 400。
- play：寄信响应 `replyDelayReason`（㊲）；`PlayAgentPort.deliverLetterReply` 提前调用时的返回语义写明。
- `DataSection` 新增 `supplement`（接收端容错，次版本）。

Android 生成物已用 `pnpm android:generate` 重生成。

### 3.0（2026-10-09，T-062：L4～L7 一次定稿）

依据：ADR-0024～0027；对照表 `docs/architecture/contracts-3.0-map.md`。只新增，不删字段、不改已有含义；升主版本是因为给响应枚举新增了取值（`MediaObject.purpose` 同时改为接收端容错、`AdminCatalogEntry.defaultFor`、`UpstreamKind`）。

- **消息**：新增 image、voice、sticker、link、contact_card、call_record、letter、daily_question、action_card；`TextContent.mentions`；`Message.actionChoice`；`Conversation.group`。用户可发 image / voice / sticker / link。
- **新文件**：`http/chat-groups.ts`（群聊、卡片按钮、搜索）、`character-extras.ts`（关系网、补充设定、人设更新提示、作品链接、默认音色、自定义角色来源）、`assets.ts`（表情包、音色、卡面模板）、`moments.ts`、`calls.ts`（含音频流协议）、`growth-cards.ts`、`pets.ts`、`library.ts`、`importer.ts`、`plaza.ts`、`play.ts`、`ai-runtime-extras.ts`（共享开关、群聊陪伴设置、安静状态、行为规划管理）、`ports/social.ts`。
- **扩展**：media（用途、语音、缩略图、转文字、链接预览）、health（默认值设置、一键清空、症状标签）、timeline（时间线列表）、contacts（名片「不感兴趣」）、companion（`voiceId`）、model-access（`defaultFor`、`UpstreamKind`）、模型网关（图片附件、`modelKeyOverride`、`ModelGatewayMediaPort`）、policy（`PolicyExtensionPort`）、chat 端口（`ChatGroupReadPort`、`ChatGroupAdminPort`、读取排除标签 / 消息）、characters 端口（关系网、作品链接、音色、`CharacterPlazaPort`）、media 端口。
- **事件**：36 个（`events.ts`「3.0」段）；**更新类型**：message.updated、call.updated、media.transcript_ready、moments.badge_updated、moments.post_changed、data.changed；**通知种类**：moments、letter、import；**错误码** 12 个；`ModuleName` 新增 health、calls、plaza、play。

### 2.5（2026-10-09，L3 集成：T-050 / T-051 / T-052 / T-054 / T-058）

各 L3 分支都以 2.5 新增接口，集成后统一为一个 2.5：growth（熟悉度）、simulation（推演）、timeline（你不在时卡片）、proactive（日报/节日/主动消息端口，ADR-0023）、health（经期日记契约）。只新增，不改旧字段。Android 生成物在合并后统一重生成。

### 2.3（2026-10-08，T-043）

契约申请及接管架构影响自审先于实现，见 `docs/tasks/T-043-l2-memory-persona.md`、ADR-0018；沿用已合并T-030的总经理接管授权，不将Claude登记为审批者，独立复核待安排。

新增记忆管理HTTP（受限写入/幂等/分页/服务端来源与scope）、允许情景模式列表；Contact关系和陪伴贴合度/模式/主动行为设置均为可选新增字段，旧2.2调用仍可使用。新增只读AdultModelReadPort，ChatAdminPort.setContentScope及ChatParticipantPort.postMessage增加可选Tx，后者可选expectedScope保证版本与发送同事务。无删字段/改必填/扩已有枚举，因此升次版本。安卓由同一schema重新生成，不手改生成物。

### 2.0（2026-10-05，T-030）

开发接管授权下的契约影响自审，见 `docs/tasks/T-030-character-card-and-policy.md`。独立审查待交付；未把原架构负责人登记为审批者。

- 角色卡从任意JSON占位变成严格WB-Card 1.0；管理接口接受 `DraftCharacterCard`，上架/运行时使用完整 `CharacterCard`。分类、资格、系统提示词和克隆参数不放进卡片。未知规则字段拒绝，原始扩展仅放管理备注且不进入提示词。
- 将媒体读取端口及带凭证的二进制下载路由并入契约；OpenAPI按真实图片类型导出。
- JSON Schema导出支持递归JSON定义，引用统一落在顶层 `$defs`，避免安卓生成器遇到悬空引用。
- 这是收紧旧占位写入范围的不兼容变更，因此升主版本。

### 1.3（2026-10-06，T-026）

依据：后端 T-023 交接说明「给架构」的 6 条申请（`docs/handoffs/2026-10-05-backend-lead-T-023.md`）。设计见 `docs/architecture/billing.md` v1.4（4.1、5.2、8.2、8.4、10.1 节），决策见 `docs/decisions/ADR-0017-billing-contract-requests-t026.md`。全部为次版本变更（只新增、改说明），1.2 的服务器实现不改代码也能通过类型检查。

- **新增**：
  - 端口 `IdentityDirectoryPort`（申请 1）：`getUsernames(userIds)`（批量取用户名，管理后台展示与按用户名搜索用，调用方不得存用户名）、`listAdminUserIds()`（push 给管理员发提醒用）。单独成接口，不并入 `IdentityReadPort`。
  - 端口 `BillingChargeQueryPort`（申请 2、5）：`getChargesByUsageRecordIds`、`listChargesByDay`（北京日期、分页）、`listActivePricedModelKeys`；类型 `UsageCharge`、`UsageChargePage`。只读，单独成接口，不并入 `BillingReadPort`。
  - `SettleInput.upstreamId`、`ReleaseInput.upstreamId`（可选，申请 3）：网关应当传，用于对账第 ③ 层与「各上游近 30 天成本」。
  - 事件 `model_access.usage_reconciled`：对账第 ② 层由 model-access 比对，结果交回 billing 写进当天的对账记录；`ReconciliationRun.usageReconciledAt`、`usageAmountMismatch`（可选）。
  - 管理员提醒（申请 6）：事件 `platform.admin_alert_raised`（任何模块可发）、`AdminAlertKind` / `AdminAlertSeverity` / `AdminAlertFacts` / `AdminAlert`、`PushAdminEndpoints`（`GET /admin/alerts`、`POST /admin/alerts/:alertId/acknowledge`），通知种类 `NotificationKind` 新增 `admin_alert`。数据归 push。
- **改说明（无结构改动）**：
  - `activatePriceVersion`：首版不支持预约生效（`effectiveFrom` 晚于现在 400，技术债 TD-026）；不再在 billing 检查「启用模型缺价」（申请 4、5）。
  - `upsertCatalogEntry`：保存为启用时当前价目表没有该模型价格 → 422 `model_unavailable`（申请 5）。
  - `AdminAccountSummary.username` 来源写明。
- **确认偏差（只改设计文档）**：流水只增不改用触发器实现、而非单靠撤销权限（申请 4），见 `billing.md` 5.2 第 2 条。
- 顺带修正：上方「接收端容错」表格中 1.2 那一行被空行隔开、不在表格里。

### 1.2（2026-10-05，T-024）

依据：后端 T-018 交接说明的两条契约变更申请（`docs/handoffs/2026-10-05-backend-lead-T-018.md`）、PRD ADM-01 第 6 条 / ACC-04（注册赠送余额）、`docs/architecture/security-and-privacy.md` 5.1 第 2 条（注销未完成）。设计见 `docs/architecture/billing.md` 8.3 节。全部为次版本变更（只新增），1.1 的服务器实现不改代码也能通过类型检查。

- **新增**：
  - 邀请码注册赠送余额：`CreateInviteRequest`（`createInvite` 的请求体，新增可选 `bonusMicros`，默认 0，上限 `INVITE_BONUS_MAX_MICROS` = 1,000 元）；`Invite.bonusMicros`（服务器必须返回；schema 写成可选只为兼容 1.1 的实现，客户端缺省按 0）。
  - 事件 `identity.user_registered` 载荷新增可选 `signupBonus: { amountMicros, grantedByUserId }`：billing 订阅后记 `admin_grant` 流水「注册赠送」。**不采用**「billing 提供端口给 identity 调用」：identity（底层）不能调用 billing（中层），ADR-0004 / R2。
  - 端口 `IdentityAccountStatusPort.getAccountStatus`（`AccountStatus` = `active` / `deleting`，不存在为 null）：收到注册事件要新建数据的模块先确认账号仍是 active。单独成接口，不并入 `IdentityReadPort`，免得已有实现编译失败。
  - 管理接口 `IdentityAdminEndpoints.listPendingDeletions`（`GET /admin/account-deletions`）、`retryDeletion`（`POST /admin/account-deletions/:userId/retry`），及 `PendingAccountDeletion`、`AccountDeletionModuleProgress`（模块名接收端容错）。
- **写明（无结构改动）**：注销 `DELETE /me` 密码错误返回 **403 `invalid_credentials`**，不新增错误码；客户端只按 `unauthenticated` 判断登录失效（`engineering-standards.md` 第 4 节第 2 条）。`createInvite` 成功 201、支持 `Idempotency-Key` 写进接口说明。

### 1.1（2026-10-05，T-020）

依据：`docs/product/input/2026-10-04-pm-rulings-2.md`（A1、B4、B5）、PRD v1.3（MDL-05、MDL-10 第 6 条、ADM-08、PLAN-03）、AI 负责人变更申请（`docs/ai/runtime-overview.md` 第 15 节第 5、12、14、15 条）。设计见 `docs/architecture/billing.md` v1.2（6.6、7、10.1 节）、`hard-boundaries.md` v1.2。

- **新增**：
  - 用途 `safety_followup`（安全关怀次日跟进，放入 `BUDGET_EXEMPT_PURPOSES`，不属于后台用途）、`behavior_planning`（行为规划）。
  - 安全优先透支：`SAFETY_OVERDRAFT_PURPOSES`、`GenerateTextInput.safetyPriority`、`ReserveInput.safetyOverdraft`、`ReserveOutput.usedSafetyOverdraft`、`AdminLedgerEntry.safetyOverdraft`。
  - `GenerateTextInput.countAsBackground` / `ReserveInput.countAsBackground`：非后台用途的主动调用按后台计入后台每日上限（只能更严）。
  - `GenerateTextInput.meta.conversationKind`。
  - 管理后台用量与费用（ADM-08）：`ModelAccessAdminUsageEndpoints`（`POST /admin/model/usage/summary`、`/records`、`/export`）及 `AdminUsageFilter`、`AdminUsageTotals`、`AdminUsageSummary*`、`AdminUsageRecord`、`ADMIN_USAGE_EXPORT_MAX_ROWS`。
  - `ReleaseOutput`（平台吸收成本）。
- **修改**：
  - `PortraitPolicy` 恢复 `classical_art_only`（裁定 A1：管理员标注的历史人物只生成古风插画形象）；`CharacterClassification.derived.portraitPolicy` 改为接收端容错；`PolicyPort.checkImageGeneration` 新增可选 `style`。
  - `SpendCategory` 新增 `planning`；`LedgerEntry.category` 改为接收端容错。
  - `AdminCatalogEntry.defaultFor` 新增 `vision`（平台默认识图模型，裁定 B5）。
  - `BillingReservationPort.release` 返回值由 `void` 改为 `ReleaseOutput`（尚无实现，调用方不受影响）。
- 响应枚举新增取值按次版本处理的理由见「版本规则」第 2 条的一次性例外。
- 复核（无改动）：成人模式模型注释已在 1.0 按 B1、B2 修正（`UpdateModelSelectionRequest`、`ModelSelection.adult`）。

### 1.0（2026-10-05，T-014 / D-L0-04）

依据：T-014 任务卡、`docs/product/input/2026-10-04-pm-rulings-2.md`（B1、B2）、PRD v1.2（ACC-02、SOC-03、SVC-01 第 7 条）、质量问题 Q-001～Q-009（Codex 登记）。

- **工程化**：共享 tsconfig（`src` 用 `base.json`，脚本与测试用 `node.json`）；声明 `@types/node`（Q-004）；新增 `build`（`dist/`，导入条件 `weiban-dist`）；导出脚本改为 `scripts/generate.ts`，同时产出 JSON Schema 与 OpenAPI，逐接口导出路由与内联 schema（Q-005）；新增单元测试；纳入 Prettier 格式检查。
- **删除**：`CurrentUser.ageConfirmed`、`IdentityEndpoints.confirmAge`（`POST /me/age-confirmation`）、事件 `identity.age_confirmed`、`IdentityReadPort.isAgeConfirmed`、错误码 `age_not_confirmed` / `group_conversation`、`ChatAdminPort.setContentScope` 的 `group_conversation` 错误（PRD v1.2 取消年龄确认和「群聊只用日常」）。
- **删除并拆分**：`BillingPort` 拆为 `BillingReservationPort`（冻结 / 结算 / 解冻，只有 model-access 可引用）和 `BillingReadPort`（`getSpendStatus`），为 R9 加固（Q-009）。
- **新增**：界面偏好 `UserPreferences`（`theme: green | pink`）、`GET/PATCH /me/preferences`、事件 `identity.preferences_updated`、设置分块 `preferences`（主题所有设备同步）；接收端容错 `UNSUPPORTED`、`tolerantEnum`、`unknownTypeFallback`、`ReceivedMessageContent` / `UnsupportedContent`、`ReceivedUserUpdatePayload` / `UnsupportedUpdate`、`ServerUnsupportedFrame` / `ServerFrameStrict`、`ReceivedErrorCode`、`NotificationKind`、`SettingsSection`（Q-003）；`AdminCharacterUpdate`、`ConversationParams`、`MessageParams` 导出。
- **修改**：
  - `AdminCharacterUpdate` 不再复用带默认值的新建 schema；`Profile.gender` 去掉默认值，`UpdateProfileRequest` 改为独立定义（Q-001）。
  - `CharacterClassificationInput` / `CharacterClassification` 加组合校验：`real_person` 必须有 `realPersonKind`，其他必须为 null（Q-006）。
  - `BalanceRestored` 载荷新增 `availableMicros`、`trigger`（`crossed_zero` / `topped_up_after_rejection`），加余额后不跨零也会发出；`SpendStatus` 新增 `insufficient`（Q-008，`billing.md` 6.3）。
  - `SyncEndpoints.getState` 改为全量重建的**第一步**（固定重建起点），重建后从该点补拉（Q-002，`message-reliability.md` 4.2）。
  - `Message.content`、`UserUpdate`、`ServerFrame`、`ApiError.code`、WebSocket 错误帧的 `code`、`NotificationPayload.kind`、`ModelInfo.capabilities` 改用接收端容错 schema。
  - 注释：成人模式模型可以选任何模型，`adult_content` 只是信息标签（B1）；没设成人模式模型时不能开启成人模式、不自动改用聊天模型（B2）。
  - `estimateAndReserve` 注释：同时原子预留平台每日成本预算（Q-007，`billing.md` 第 7 节）。

### 0.2（2026-10-04，T-009）

依据：ADR-0010、ADR-0011、ADR-0012、ADR-0007 修订、T-006 设计申请。

- **删除** BYOK：`Credential*`、`Provider`、`/model/credentials*`、`/model/providers`、`credential_exists` / `credential_test_failed` 错误码、`credential_status_changed` / `credential_deleted` 事件、`ModelGatewayPort.probeCredential`、更新类型 section `model_credentials`。**删除** `bridge.ts`（ADR-0011）。
- **新增** `http/billing.ts`、`ports/billing.ts`、`billing.*` 事件、`model_access.model_status_changed`、管理后台上游与模型目录接口、错误码 `model_not_allowed` / `insufficient_balance` / `upstream_test_failed` / `price_version_immutable`。
- **修改** `ModelRef` 改用 `modelKey`；`ModelCapability` 增加 `image_generation`；`ModelStatus.reason`；`ModelPurpose`（去掉 `connectivity_test`，增加 `admin_eval`、`admin_upstream_test`）；`BACKGROUND_PURPOSES` 去掉 `import_analysis`；`GenerateTextInput.meta`。
- **policy**：去掉年龄 / 群聊 / 成人模型原因码，新增 `checkModelForCharacter`、`adultContentModelAllowed`；`PortraitPolicy` 简化为 `forbidden` / `allowed`；`shareImageLabel` 只对真人。
- **characters**：头像改为 `{ image, display }`，新增 `CharacterDisplay`。**media**：新增 `character_avatar` 用途与管理员上传接口。

### 0.1（2026-10-04，T-004）

首版。

## 已知事项

### 2.5（T-052 新增接口，2026-10-09）

新增日报发布与分页、管理员节日 CRUD、主动消息事务账本/计数和用户时区节日端口。日报来源 UUID 用于幂等，拒绝任意 raw 原始模型 JSON；发送账本必须与聊天消息共用 Tx，并强制 P03/P04。模块名新增 proactive 以登记账号删除清单。仅扩展已发布 2.4 接口，不修改旧字段；契约申请与实现影响见 `docs/decisions/ADR-0023-proactive-data-ports.md`。其他 L3 分支的 2.5 新接口需要合并源码后统一重生成，不能覆盖彼此的 Kotlin 文件。

- 协议一致性用例 `test-vectors/` 待建（D-L0-17）。

### 2.1（T-034）

消息分页新增可选coverage（扫描seq范围和隐藏/清空负记录），解决新设备无法识别合法空洞的问题；旧响应字段不变。协议一致性向量与接收降级规则同源；后端L1实现必须返回coverage。

### 2.2（T-040）

推送载荷新增可选recipientUserId、recipientSessionId、notificationId；NotificationEnvelope要求这三个归属字段，接收端核对当前账号/会话并去重后展示。载荷仍保留v1的kind/title/body/deepLink等根字段，旧解析器可忽略新增字段；不改既有必填字段或含义。新接收端拒绝缺归属的旧推送载荷展示私密正文，防止退出/换账号后迟到通知。新增PushDevice类型导出，内部只读端口补可选事务与通知专用读取，不改变HTTP操作。推送本身不是消息送达证明。

模型状态事件兼容追加previousDefaultFor，保留下架前默认用途；故障通知可识别未手动设置模型的用户，当前已有新默认或模型恢复时不发送旧故障。
