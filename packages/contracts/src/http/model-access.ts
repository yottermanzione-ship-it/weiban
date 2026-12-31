/**
 * model-access 模块：模型目录、用户的模型选择、模型可用状态；管理后台的上游（平台密钥）与模型目录维护。
 * 需求：MDL（PRD v1.2 计费章节）。设计见 docs/architecture/billing.md 第 3、9 节，决策 ADR-0012。
 *
 * v0.2（T-009）：BYOK 全部删除。用户不再填写密钥，只选择平台模型目录里的模型（modelKey）。
 * 安全规则：任何响应都不包含上游密钥原文或密文，只有前 4 后 4 位掩码（docs/architecture/security-and-privacy.md 第 3 节）。
 * 价格不在本文件：见 http/billing.ts（价目表归 billing 模块）。模型清单、标签、排行榜数据由 AI 负责人维护（docs/ai/model-catalog.md）。
 * v1.1（T-020）：默认识图模型（defaultFor 新增 vision）；管理后台用量与费用查询（ADM-08，billing.md 10.1 节）。
 * v3.3（2026-10-13，ADR-0032）：后台「模型」页用**倍率**表达价格（输入 / 输出 / 缓存三个倍率，数值 = 每百万 token
 * 的人民币价格）。新增合并接口 listModels / upsertModel（目录 + 倍率一次保存，后端自动生成并发布新价目表版本），
 * 取代分别维护「模型目录」和「价目表」；旧的 catalog / price-versions 接口保留给高级操作。ModelInfo 新增「约每条积分」。
 * v3.4（2026-10-13，ADR-0032 第二批）：上游账号池——一行上游 = 一个上游账号（同一服务商可多个），新增服务商、
 * 优先级、权重、并发 / 每分钟请求上限、启用、冷却与健康字段；模型路由（一个模型 → 多个账号）；修改账号、批量操作、
 * 拉取账号可用模型；每用户并发 / 频率上限与健康参数；用量看板（平均延迟、失败率、缓存命中率、积分、按小时、概览）。
 * 3.24（2026-10-21，试用反馈第二轮 F2）：上游协议新增 anthropic（Claude 原生 Messages）；倍率增「缓存写入 5 分钟 / 1 小时」；
 * 去掉「图片识别」场景（图片随文本聊天 / 私密模式模型）；计费上限的资料链接与核对日期改为可选；模型「暂时无法使用」带具体原因；
 * 榜单自动获取（榜单对应名称、抓取状态、立即刷新、粘贴导入），用户端名次按相对顺序重新编号。
 * 3.25（2026-10-21，试用反馈第三轮 G1）：私密模式不再调用「成人内容检查」模型、也不再限定走 OpenRouter
 * （平台内部模型 adult_check 不再使用）；模型「暂时无法使用」的具体原因只给后台看，用户端接口不再带。
 */
import { z } from 'zod';
import { PriceUnit, ServicePriceUnit } from '../price-unit.js';
import {
  API_PREFIX,
  Id,
  LocalDate,
  NoContent,
  Timestamp,
  cursorPage,
  defineEndpoint,
  tolerantEnum,
} from '../common.js';
import { BillingOwner, ModelPurpose } from '../ports/model-gateway.js';
import { AdminUserLabel } from './admin-users.js';
import { adminTaskEndpoints } from './model-outcomes.js';
export {
  AdminTaskState,
  AdminTaskFilter,
  AdminModelTask,
  AdminTaskAttempt,
  VoiceCancellationReason,
} from './model-outcomes.js';

// ---------- 模型目录 ----------
export const ModelLeaderboardSource = z.object({
  label: z.string().trim().min(1).max(80),
  url: z.url({
    protocol: /^https$/,
    hostname: /^(www\.)?(arena|lmarena)\.ai$/,
    error: '来源须为Arena官方HTTPS链接',
  }),
  asOf: LocalDate.nullable(),
});
export const ModelLeaderboardInfo = z.object({
  source: ModelLeaderboardSource.nullable(),
  fetchedAt: Timestamp.nullable().optional(),
  method: z.enum(['fetch', 'paste']).nullable().optional(),
  lastError: z.string().max(300).nullable().optional(),
  /** 兼容旧客户端解码，当前服务端固定返回空数组。 */
  popular: z.array(z.object({ modelKey: z.string(), users: z.number().int().nonnegative() })),
  /**
   * 热门榜顺序（最多前 1000 个模型键），按近七天普通文本聊天的有效请求次数降序。
   * 同次数按模型键排列。客户端按此顺序展示，未列出的模型排在后面。
   */
  hotOrder: z.array(z.string()).max(1000).optional(),
});

/**
 * 平台内的模型键**规范格式**，例 "deepseek/deepseek-v4-pro"：小写「出品方/模型名」。
 * 新增 / 修改模型的写入契约只接受它（`AdminCatalogEntryWrite` / `AdminModelWrite`）。
 */
export const CanonicalModelKey = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,47}\/[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/);
export type CanonicalModelKey = z.infer<typeof CanonicalModelKey>;

/**
 * 3.27：生产 `model_access.model_catalog` 里唯一一条真实存在、没有厂商前缀的旧键
 * （百炼 TTS；enabled = true、scenarios 含 voice_message，所以用户端要能读到它、也要能选它）。
 * 公开契约**只额外承认这一条字面量**，不是「裸键放行」；其它没有 "厂商/模型名" 的键仍然不合法。
 */
export const LEGACY_MODEL_KEY = 'qwen-audio-3.0-tts-plus' as const;

/**
 * 平台内的模型键，例 "deepseek/deepseek-v4-pro"。用户选择、价目表、用量都用它。
 * 3.27：规范格式之外，只额外接受上面那一条真实历史键（`LEGACY_MODEL_KEY`）；
 * 后台新增 / 修改模型用的写入契约仍只接受 `CanonicalModelKey`。
 */
export const ModelKey = z.union([CanonicalModelKey, z.literal(LEGACY_MODEL_KEY)]);
export type ModelKey = z.infer<typeof ModelKey>;

/**
 * 3.27：**后台读取**用的模型键。只放宽后台响应（`AdminCatalogEntry` / `AdminModel` /
 * `AdminUsageRecord`，以及 3.43 的 `AdminUsageOverview.recentErrors[].modelKey`），
 * 用户端只额外承认一条真实历史键（见 `ModelKey` / `LEGACY_MODEL_KEY`），写入（`*Write`）仍用
 * `CanonicalModelKey`，不要把宽校验扩散到公开契约。
 *
 * 生产 `model_access.model_catalog` 里真实存在两类通不过规范 `CanonicalModelKey` 正则的键：
 * 1. 软删除行：0117 迁移在删除时把 `model_key` 改成「原键#deleted:<随机>」腾出原键，
 *    原键存 `original_model_key`；该列为空时后台读到的就是带后缀的键
 *    （例 openai/gpt-6.1-sol#deleted:01a159b9、google/gemini-3.8-flash#deleted:01a159b9）；
 * 2. 早期没有「出品方/模型名」前缀的旧键（没有 "/"，例 qwen-audio-3.0-tts-plus）。
 * 两种前缀都可能被软删除，所以后缀单独放一条规则。
 *
 * 后台「调用记录」也用同一套规则（`AdminUsageRecord`，明细 / 导出 / 详情是同一个类型）：
 * `model_access.usage_records` 里仍有旧键（例 qwen-audio-3.0-tts-plus），而客户端对响应整包解析，
 * 一行不合格整页明细就空白。
 */
export const AdminModelKey = z.union([
  ModelKey,
  /** 软删除键：原键（带厂商前缀）+ `#deleted:<随机>`。 */
  z
    .string()
    .regex(
      /^[a-z0-9][a-z0-9._-]{0,47}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,79}#deleted:[0-9A-Za-z-]{1,64}$/,
    ),
  /** 早期没有厂商前缀的旧键。 */
  z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/),
  /** 没有厂商前缀的旧键被软删除。 */
  z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}#deleted:[0-9A-Za-z-]{1,64}$/),
]);
export type AdminModelKey = z.infer<typeof AdminModelKey>;

/**
 * 模型能力。adult_content = 无审查 / 允许成人内容的模型：只能用于有成人资格的角色
 * （hard-boundaries.md 第 4 节「模型层闸门」、billing.md 第 9 节）。
 * 对用户它只是「允许成人内容」信息标签，不是选为成人模式模型的前提（pm-rulings-2 B1）。
 * 新增能力是次版本变更：客户端解析 ModelInfo 时不认识的能力变为 'unsupported'，不显示即可。
 */
export const ModelCapability = z.enum([
  'vision',
  'voice_input',
  'voice_output',
  'web_search',
  'image_generation',
  'adult_content',
]);
export type ModelCapability = z.infer<typeof ModelCapability>;

export const PriceTier = z.enum(['cheap', 'medium', 'expensive']);

/**
 * 3.22（试用反馈批 E3）：模型使用场景。每个场景用户单独选一个模型（不做多模态「直接听语音 / 直接生成」）。
 * - chat 文本聊天（私聊、群聊回复；记忆整理、角色生态里「发文字」等后台文字任务也按它走）；
 *   3.24 起用户发的图片也随文本聊天模型（私密模式下随私密模式模型）发送，文本聊天 / 私密模式模型应具备识图能力；
 * - vision 图片识别：**3.24 起不再使用**（服务器不再返回这个场景、忽略对它的写入，0119 迁移已清除旧配置）；
 *   取值保留只为旧客户端能解析；
 * - voice_message 语音消息（角色发语音的合成；角色音色绑定了具体语音模型时以音色为准）；
 * - speech_recognition 语音识别（用户语音转文字，含通话里听用户）；
 * - voice_call 语音通话（通话中对话用的文本模型）；
 * - image_generation 已停用的发照片配置，仅保留旧客户端解析；自主发图不调用生图；
 * - private 私密模式聊天（原「成人模式模型」）。
 */
export const ModelScenario = z.enum([
  'chat',
  'vision',
  'voice_message',
  'speech_recognition',
  'voice_call',
  'image_generation',
  'private',
]);
export type ModelScenario = z.infer<typeof ModelScenario>;

/**
 * 3.22：平台内部模型（用户不可选，后台指定）。safety 安全检查与关怀跟进；
 * platform_content 平台承担的内容生成（官方角色公共朋友圈、搜索候选）；planner 是已停用的历史配置；
 * adult_check 成人内容检查——**3.25 起不再使用**（私密模式不再调用检查模型，服务器忽略写入、不再返回，取值保留只为兼容）；
 * web_search 联网搜索。
 * 角色生态使用角色当前的聊天模型。
 */
export const PlatformInternalUse = z.enum([
  'safety',
  'platform_content',
  'planner',
  'adult_check',
  'web_search',
]);
export type PlatformInternalUse = z.infer<typeof PlatformInternalUse>;

/** 3.22：限时折扣（后台设置）。rate 0.01～0.99（最多 2 位小数）；[startsAt, endsAt) 期间生效，到期自动恢复原价。 */
export const ModelDiscount = z
  .object({
    rate: z.number().min(0.01).max(0.99),
    startsAt: Timestamp,
    endsAt: Timestamp,
  })
  .refine((d) => Date.parse(d.endsAt) > Date.parse(d.startsAt), {
    message: '结束时间必须晚于开始时间',
    path: ['endsAt'],
  });
export type ModelDiscount = z.infer<typeof ModelDiscount>;

/** 3.22：用户端看到的进行中折扣。 */
export const ModelDiscountInfo = z.object({
  rate: z.number().min(0.01).max(0.99),
  endsAt: Timestamp,
});

/**
 * 3.24：模型「暂时无法使用」的具体原因。**3.25 起只在后台接口返回**（AdminModel.availability）；用户端接口
 * （ModelInfo.unavailableDetail、ModelRefState.unavailableDetail、ModelStatus.detail）不再带，用户端统一显示中性文案。
 * - model_removed 已下架 / 删除；no_route 没有可用线路；upstream_disabled 线路的上游账号都被停用；
 * - upstream_invalid_key 上游密钥无效；upstream_quota_exhausted 上游余额不足；
 * - upstream_unavailable 上游连接异常，被健康检查暂停（探测连通后自动恢复）；upstream_cooldown 连续失败后短暂暂停；
 * - billing_bounds_missing 线路缺计费上限；billing_bounds_paused 用量核对未通过，线路已暂停；
 * - price_missing 当前价目表没有这个模型的价格；output_limit_too_small 线路最大输出小于一条回复需要的额度。
 * 客户端用 tolerantEnum 解析：不认识的新原因显示通用「暂时无法使用」。
 */
export const ModelUnavailableDetailValue = z.enum([
  'model_removed',
  'no_route',
  'upstream_disabled',
  'upstream_invalid_key',
  'upstream_quota_exhausted',
  'upstream_unavailable',
  'upstream_cooldown',
  'billing_bounds_missing',
  'billing_bounds_paused',
  'price_missing',
  'output_limit_too_small',
]);
export type ModelUnavailableDetail = z.infer<typeof ModelUnavailableDetailValue>;
export const ModelUnavailableDetail = tolerantEnum(ModelUnavailableDetailValue);

export const ModelInfo = z.object({
  modelKey: ModelKey,
  displayName: z.string(),
  /** 模型出品方英文展示名，例「DeepSeek」。用户看不到上游（走哪个接口）。 */
  vendorName: z.string(),
  /** 价格档位，由价目表推算，用于列表上的「便宜 / 中等 / 较贵」标签；具体价格见 billing 价目表。 */
  priceTier: PriceTier,
  capabilities: z.array(tolerantEnum(ModelCapability)),
  /** 展示标签，例：「中文好」「长记忆」「后台推荐」，由 AI 负责人维护。 */
  tags: z.array(z.string()),
  /**
   * 榜单名次。3.24 起是**相对名次**：本次返回的列表里有名次的模型按原榜名次排序后重新编号 1、2、3…N
   * （原榜第 1、3、4、9 名 → 1、2、3、4），不显示原始名次；没上榜为 null。
   */
  leaderboardRank: z.number().int().positive().nullable(),
  /** 与上一份有效快照按当前模型集合比较，正数为上升；无可比数据为 null。 */
  leaderboardChange: z.number().int().nullable().optional(),
  /** 当前是否可用（上游故障时为 false，下架的模型不出现在列表中）。 */
  available: z.boolean(),
  /** 3.24：不可用的具体原因。3.25 起用户端接口不再带（只后台可见）。 */
  unavailableDetail: tolerantEnum(ModelUnavailableDetailValue).nullable().optional(),
  /**
   * v3.3：约每条回复消耗多少积分（按 cost-estimate.md 7.2「标准回复」用量和当前售价估算，1 元 = 100 积分）。
   * 用户端价目表只显示这个数；当前价目表没有该模型的 token 价格时为 null。
   */
  pointsPerReply: z.number().nonnegative().nullable().optional(),
  /** 4.2：通话约每分钟积分，按当前组件售价/折扣及用量假设估算；只展示，不是按分钟固定扣费。 */
  pointsPerMinute: z.number().nonnegative().nullable().optional(),
  /**
   * 3.17（会员 v5，16 号 §2）：pointsPerReply 的来源。recent_7d = 最近 7 天该模型聊天回复的平均实扣；
   * default = 数据不足，按默认假设（发给模型约 1 万 token、八成命中缓存、回复约 200 token）和当前售价估算。
   */
  pointsPerReplyBasis: z.enum(['recent_7d', 'default']).optional(),
  /**
   * 3.17：积分消耗倍率（只展示，例 1.0 显示「×1.0」；扣费按实际 token × 售价，不按倍率）。
   * 后台手填优先；否则 = (0.8×输入售价 + 0.2×输出售价) / 基准模型同算式。算不出时为 null。
   */
  displayMultiplier: z.number().nonnegative().nullable().optional(),
  /** 3.22：后台标注这个模型可用于哪些场景（模型配置页按场景只列可用的模型）。 */
  scenarios: z.array(tolerantEnum(ModelScenario)).optional(),
  /**
   * 3.22：进行中的限时折扣（没有或已过期为 null / 不带）。rate = 折扣系数（0.5 = 5 折），
   * 扣费按「售价 × rate」，pointsPerReply / pointsPerUse 已是折后数；displayMultiplier 仍是原倍率，
   * 界面显示「消耗倍率 ~~×1.0~~ ×0.5 · 限时 5 折」。
   */
  discount: ModelDiscountInfo.nullable().optional(),
  /**
   * 3.22：按场景估算「约每次多少积分」（已含折扣）：文本类场景（文本聊天 / 图片识别 / 语音通话 / 私密模式）= 约每条回复；
   * 语音消息 = 约 100 字一条；语音识别 = 约 15 秒一条；发照片 = 1 张。算不出为 null，不适用的场景不带。
   */
  pointsPerUse: z
    .object({
      chat: z.number().nonnegative().nullable(),
      vision: z.number().nonnegative().nullable(),
      voice_message: z.number().nonnegative().nullable(),
      speech_recognition: z.number().nonnegative().nullable(),
      voice_call: z.number().nonnegative().nullable(),
      image_generation: z.number().nonnegative().nullable(),
      private: z.number().nonnegative().nullable(),
    })
    .partial()
    .optional(),
});
export type ModelInfo = z.infer<typeof ModelInfo>;

/**
 * 3.28：平台固定的私密模型（用户不可选，只读展示）。
 * - `displayMultiplier` 是**已含进行中折扣**的实际展示倍率；`discountRate` 只用于文案，
 *   **不要再乘一次**（否则会重复打折）。
 * - `available=false` 表示此刻不能进私密模式（模型停用 / 线路或价格有问题）；没有配置时整个 `model` 为 null。
 */
export const PrivateModelInfo = z.object({
  modelKey: ModelKey,
  displayName: z.string(),
  /** 实际展示倍率（已含折扣）；价格算不出时为 null。 */
  displayMultiplier: z.number().nonnegative().nullable(),
  /** 进行中的限时折扣系数（0.5 = 5 折），仅用于文案；已包含在上面的倍率里。 */
  discountRate: z.number().positive().lte(1).nullable(),
  /** 此刻能否用于私密模式。 */
  available: z.boolean(),
});
export type PrivateModelInfo = z.infer<typeof PrivateModelInfo>;

// ---------- 用户的模型选择 ----------

export const ModelRef = z.object({ modelKey: ModelKey });
export type ModelRef = z.infer<typeof ModelRef>;

export const ModelRefState = ModelRef.extend({
  /** 该选择当前是否可用。 */
  available: z.boolean(),
  unavailableReason: z.enum(['model_removed', 'provider_unavailable']).nullable(),
  /** 3.24：不可用的具体原因。3.25 起用户端接口不再带（只后台可见）。 */
  unavailableDetail: ModelUnavailableDetail.nullable().optional(),
});

/** 模型的三种用途（术语见 glossary：聊天模型、后台模型、成人模式模型）。 */
export const ModelRole = z.enum(['chat', 'background', 'adult', 'adult_check']);
export type ModelRole = z.infer<typeof ModelRole>;

export const ModelSelection = z.object({
  /** 未设置时使用平台默认聊天模型（管理员在模型目录中标记）。 */
  chat: ModelRefState.nullable(),
  /** 不设置时后台功能沿用聊天模型。 */
  background: ModelRefState.nullable(),
  /**
   * 成人模式模型。不设置时成人模式**不能开启**（422 adult_model_missing，提示去「服务 → 模型」选择），
   * 不会自动改用聊天模型（pm-rulings-2 B2）。
   */
  adult: ModelRefState.nullable(),
});
export type ModelSelection = z.infer<typeof ModelSelection>;

/**
 * 修改全局模型选择。chat / background 不能选 adult_content 模型（422 model_not_allowed），
 * 因为全局选择会作用到真人和儿童角色。
 * adult（成人模式模型）可以选目录里任何模型：adult_content 只是信息标签，列表把带标签的排在前面，
 * 但不限制只能选它（pm-rulings-2 B1、PRD MDL-02 第 3 条）。真正的闸门是「无审查模型只能给有成人资格的角色用」
 * （网关调用时 checkModelForCharacter）和「开启成人模式前必须已设置成人模式模型」（adult_model_missing）。
 */
export const UpdateModelSelectionRequest = z.object({
  chat: ModelRef.nullable().optional(),
  background: ModelRef.nullable().optional(),
  adult: ModelRef.nullable().optional(),
});

export const CharacterModelOverride = z.object({
  characterId: Id,
  chat: ModelRefState.nullable(),
});

/** 某个角色当前能否回复，用于私聊顶部系统横条。 */
export const ModelStatus = z.object({
  characterId: Id.nullable(),
  available: z.boolean(),
  reason: z
    .enum([
      'not_configured', // 没有可用的模型（平台默认也未配置）
      'insufficient_balance', // 余额不足（billing 判定）
      'provider_unavailable', // 模型暂时不可用
      'model_removed', // 所选模型已下架
    ])
    .nullable(),
  /** 角色单独设置的模型不可用、全局模型正常时为 true，界面显示「临时改用默认模型」按钮。 */
  canFallbackToDefault: z.boolean(),
  /** 3.24：具体原因。3.25 起不再带（只后台可见），横条统一显示中性文案。 */
  detail: ModelUnavailableDetail.nullable().optional(),
  /**
   * 3.1（积压 ㉚）：识图能否使用（截图导入、发图给角色看）= 解析出的聊天模型有 vision 能力。
   * 3.24 起只看文本聊天模型（不再有图片识别场景）。客户端据此提前禁用截图导入入口；旧服务器不带时按 true（失败时再提示）。
   */
  visionAvailable: z.boolean().optional(),
});
export type ModelStatus = z.infer<typeof ModelStatus>;

/** 3.22：每个场景一项（字段名 = 场景）；未传的场景不改，null = 清除。 */
export const ScenarioRefs = z
  .object({
    chat: ModelRef.nullable(),
    vision: ModelRef.nullable(),
    voice_message: ModelRef.nullable(),
    speech_recognition: ModelRef.nullable(),
    voice_call: ModelRef.nullable(),
    image_generation: ModelRef.nullable(),
    private: ModelRef.nullable(),
  })
  .partial();

/** 3.22：用户在某个场景的配置。 */
export const ScenarioSelection = z.object({
  scenario: tolerantEnum(ModelScenario),
  /** 用户选的模型；null = 未配置（该场景的功能不可用，首次使用时引导配置）。 */
  selection: ModelRefState.nullable(),
  /** 后台为该场景指定的推荐模型（只用于「一键选推荐」，不是兜底默认）；未指定为 null。 */
  recommendedModelKey: ModelKey.nullable(),
  /**
   * 3.28：该场景的模型由平台固定（目前只有 private），用户不能改；`selection` 是平台配置的结果。
   * 普通场景不带这个字段。
   */
  fixedByAdmin: z.boolean().optional(),
});

export const ScenarioConfig = z.object({
  scenarios: z.array(ScenarioSelection),
  /** 文本聊天还没配置：客户端弹出首次引导，配置前不能发消息。 */
  needsSetup: z.boolean(),
});
export type ScenarioConfig = z.infer<typeof ScenarioConfig>;

export const UpdateScenarioConfigRequest = z.object({
  selections: ScenarioRefs,
  /** 仅用户明确选择普通聊天模型或恢复跟随时，原子切换计费模式。 */
  replaceFreeChat: z.boolean().optional(),
});

/** 3.22：某角色逐场景的单独设置；selection = null 表示跟随场景设置，effective = 实际会用的模型。 */
export const CharacterScenarioConfig = z.object({
  characterId: Id,
  scenarios: z.array(
    z.object({
      scenario: tolerantEnum(ModelScenario),
      selection: ModelRefState.nullable(),
      effective: ModelRefState.nullable(),
    }),
  ),
});
export type CharacterScenarioConfig = z.infer<typeof CharacterScenarioConfig>;

/** dailyLimit 为 0 表示只统计，不截断。上游忙时暂停免费模型，绝不转为收费。 */
export const FreeChatSettings = z
  .object({
    enabled: z.boolean(),
    dailyLimit: z.number().int().min(0).max(10000000),
    modelKeys: z.array(CanonicalModelKey).max(20),
  })
  .strict();
export type FreeChatSettings = z.infer<typeof FreeChatSettings>;
export const FreeChatStatus = z.object({
  selected: z.boolean(),
  /** 仅体验站当前本人通过测试手机号验证、线路未开启时返回。不能凭此字段申请权限。 */
  previewVerified: z.boolean().optional(),
  unlimited: z.boolean().optional(),
  inherited: z.boolean().optional(),
  globalSelected: z.boolean().optional(),
  characterId: Id.optional(),
  state: z.enum(['closed', 'ready', 'exhausted', 'unavailable', 'payment_required']),
  remaining: z.number().int().nonnegative(),
  resetAt: Timestamp,
});
export type FreeChatStatus = z.infer<typeof FreeChatStatus>;
export const FreeChatManualReview = z.object({
  entryId: Id,
  kind: z.enum(['recharge', 'membership']),
  username: z.string(),
  note: z.string().max(200),
  userId: Id,
  recordedFen: z.number().int().positive(),
  creditedFen: z.number().int().nonnegative(),
  createdAt: Timestamp,
});
export const FreeChatReviewQueue = z.object({ items: z.array(FreeChatManualReview) });
export const FreeChatDecision = z
  .object({
    entryId: Id,
    confirmedFen: z.number().int().min(0).max(100000000),
  })
  .strict();
export const FreeChatOverview = z.object({
  /** 仅管理员可见，已启用专线的凭据版本。更换时原样提交。 */
  activeRevision: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  /** 仅向管理员返回。停用预备线路的版本号，切换线路或更换凭据后失效。 */
  preparedRevision: z.string().min(1).max(90).optional(),
  settings: FreeChatSettings,
  used: z.number().int().nonnegative(),
  resetAt: Timestamp,
  eligible: z.array(z.object({ modelKey: CanonicalModelKey, displayName: z.string() })),
});
export type FreeChatOverview = z.infer<typeof FreeChatOverview>;
export const ModelAccessEndpoints = {
  getFreeChat: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/model/free-chat`,
    auth: 'user',
    query: z.object({ characterId: Id.optional() }).strict(),
    response: FreeChatStatus,
    summary: '查看免费图文单聊资格与默认或角色选择',
  }),
  setFreeChat: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/model/free-chat`,
    auth: 'user',
    body: z
      .object({
        selected: z.boolean(),
        characterId: Id.optional(),
        inherit: z.boolean().optional(),
      })
      .strict(),
    response: FreeChatStatus,
    summary: '切换仅使用免费图文单聊，保留原模型选择',
  }),
  getLeaderboardInfo: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/model/leaderboard-info`,
    auth: 'user',
    response: ModelLeaderboardInfo,
    summary: 'Arena 榜单来源与热门榜模型键顺序（仅顺序）',
  }),
  listModels: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/model/models`,
    auth: 'user',
    query: z.object({
      capability: ModelCapability.optional(),
      scenario: ModelScenario.optional(),
    }),
    response: z.object({ items: z.array(ModelInfo) }),
    summary: '模型目录（带价格档位、能力、标签、排行名次）；具体价格调 GET /billing/prices',
  }),
  getSelection: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/model/selection`,
    auth: 'user',
    response: ModelSelection,
    summary: '全局模型选择',
  }),
  updateSelection: defineEndpoint({
    method: 'PATCH',
    path: `${API_PREFIX}/model/selection`,
    auth: 'user',
    body: UpdateModelSelectionRequest,
    response: ModelSelection,
    summary:
      '修改全局模型选择。chat / background 选无审查（adult_content）模型 → 422 model_not_allowed；adult 不限模型（adult_content 只是信息标签）',
  }),
  getCharacterOverride: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/model/character-overrides/:characterId`,
    auth: 'user',
    params: z.object({ characterId: Id }),
    response: CharacterModelOverride,
    summary: '某角色单独设置的聊天模型',
  }),
  setCharacterOverride: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/model/character-overrides/:characterId`,
    auth: 'user',
    params: z.object({ characterId: Id }),
    body: z.object({ chat: ModelRef.nullable() }),
    response: CharacterModelOverride,
    summary:
      '为角色单独设置聊天模型；null 恢复使用全局默认。无审查模型只能给有成人资格的角色设置，否则 403 model_not_allowed',
  }),
  getScenarioConfig: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/model/scenarios`,
    auth: 'user',
    response: ScenarioConfig,
    summary: '3.22：按场景的模型配置（含后台推荐模型、是否需要首次引导）',
  }),
  /**
   * 3.28：平台固定私密模型（用户只读）。稳定 200：未配置时 `{ model: null }`，不用 204，
   * 免得客户端把空 body 当 JSON 解析失败。`displayMultiplier` 已含进行中的折扣。
   */
  privateModel: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/model/private-model`,
    auth: 'user',
    response: z.object({ model: PrivateModelInfo.nullable() }),
    summary:
      '3.28：平台固定私密模型（用户不可选）；未配置时 model=null；倍率已含折扣，不要再乘 discountRate',
  }),
  updateScenarioConfig: defineEndpoint({
    method: 'PATCH',
    path: `${API_PREFIX}/model/scenarios`,
    auth: 'user',
    body: UpdateScenarioConfigRequest,
    response: ScenarioConfig,
    summary:
      '3.22：修改场景配置。模型须启用且后台标注可用于该场景（否则 422 model_unavailable）；私密模式以外的场景不能选无审查模型（422 model_not_allowed）',
  }),
  applyRecommendedScenarios: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/model/scenarios/recommended`,
    auth: 'user',
    body: z.object({ overwrite: z.boolean().optional() }),
    response: ScenarioConfig,
    summary:
      '3.22：一键选推荐：把后台推荐模型写入未配置的场景（overwrite = true 时覆盖全部）；私密模式不自动选',
  }),
  getCharacterScenarios: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/model/character-scenarios/:characterId`,
    auth: 'user',
    params: z.object({ characterId: Id }),
    response: CharacterScenarioConfig,
    summary: '3.22：某角色逐场景的单独设置（未指定 = 跟随场景设置）',
  }),
  updateCharacterScenarios: defineEndpoint({
    method: 'PATCH',
    path: `${API_PREFIX}/model/character-scenarios/:characterId`,
    auth: 'user',
    params: z.object({ characterId: Id }),
    body: UpdateScenarioConfigRequest,
    response: CharacterScenarioConfig,
    summary:
      '3.22：为角色逐场景单独指定模型（null = 跟随场景设置）。无审查模型只能给有成人资格的角色，否则 403 model_not_allowed',
  }),
  getModelStatus: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/model/status`,
    auth: 'user',
    query: z.object({ characterId: Id.optional() }),
    response: ModelStatus,
    summary: '模型可用状态，用于系统横条（含余额不足）',
  }),
} as const;

// ---------- 管理后台：上游（平台密钥） ----------

export const UpstreamStatus = z.enum([
  'active',
  'invalid', // 密钥无效 / 被作废
  'quota_exhausted', // 平台在该上游的余额用完（需要总经理去供应商处充值）
  'unavailable', // 重试后仍失败
]);
export type UpstreamStatus = z.infer<typeof UpstreamStatus>;

/** v1 只有 OpenAI 兼容接入；个别非兼容的语音 / 图片接口由 AI 负责人在适配器中处理并以新取值加入。 */
/** 3.0：dashscope = 阿里云百炼原生接口（语音、图片）；bocha_search = 博查搜索；jev 仅用于读取历史账号。 */
/**
 * 3.24：anthropic = Claude 原生 Messages 接口（`POST {baseUrl}/v1/messages`，x-api-key 鉴权）：system 单独传、
 * 稳定开头打缓存断点（cache_control）、读回缓存读取 / 写入（5 分钟 / 1 小时）用量。中转站给的 Claude 地址填在 baseUrl
 * （带不带 /v1 都可以）。只用于文本模型；只在管理端出现。
 */
export const UpstreamKind = z.enum([
  'openai_compatible',
  'dashscope',
  'bocha_search',
  'jev',
  'anthropic',
  'deepseek_search',
]);

/** v3.4：上游账号的调度参数（可空 = 不限）。 */
const UpstreamLimitFields = {
  /** 服务商标识（后台下拉：xiaomi_mimo / dashscope / deepseek / moonshot / zhipu / openrouter / openai_compatible…），只用于分组展示。 */
  provider: z.string().min(1).max(40),
  /** 优先级：数字小的先用；同一模型多个账号时先在最小优先级的一组里按权重分流。 */
  priority: z.number().int().min(0).max(1000),
  /** 权重（同优先级内按比例分流），1～1000。 */
  weight: z.number().int().min(1).max(1000),
  /** 同时进行中的调用上限；null = 不限。 */
  maxConcurrency: z.number().int().min(1).max(10_000).nullable(),
  /** 每分钟请求上限；null = 不限。 */
  rpmLimit: z.number().int().min(1).max(100_000).nullable(),
  /** 停用后不再分配调用（进行中的调用不受影响）。 */
  enabled: z.boolean(),
  note: z.string().max(200).nullable(),
};

export const Upstream = z.object({
  upstreamId: Id,
  /** 展示名，例「DeepSeek 官方」「阿里云百炼」「OpenRouter」。 */
  name: z.string().min(1).max(40),
  kind: UpstreamKind,
  baseUrl: z.url(),
  /** 掩码，例 "sk-a…9xQz"。 */
  maskedKey: z.string().max(16),
  status: UpstreamStatus,
  statusChangedAt: Timestamp,
  createdAt: Timestamp,
  // ---- v3.4 上游账号池（旧服务器不带，客户端按默认值处理）----
  provider: UpstreamLimitFields.provider.optional(),
  priority: UpstreamLimitFields.priority.optional(),
  weight: UpstreamLimitFields.weight.optional(),
  maxConcurrency: UpstreamLimitFields.maxConcurrency.optional(),
  rpmLimit: UpstreamLimitFields.rpmLimit.optional(),
  enabled: z.boolean().optional(),
  note: UpstreamLimitFields.note.optional(),
  /** 连续失败后自动暂停到这个时间（期间不分配调用）；null = 没有暂停。 */
  cooldownUntil: Timestamp.nullable().optional(),
  consecutiveFailures: z.number().int().nonnegative().optional(),
  /** 最近一次失败的类别（网关内部错误码，不含上游原文），例 rate_limited / quota_exhausted / invalid_key。 */
  lastError: z.string().max(64).nullable().optional(),
  lastUsedAt: Timestamp.nullable().optional(),
  lastTestedAt: Timestamp.nullable().optional(),
  /** 当前进行中的调用数（本进程内存计数）。 */
  inFlight: z.number().int().nonnegative().optional(),
  /** 今天（北京时间）的调用次数与上游成本（微元）。 */
  todayCalls: z.number().int().nonnegative().optional(),
  todayCostMicros: z.number().int().nonnegative().optional(),
  /**
   * 3.20：删除时间（软删）。非空 = 已删除：密钥已清空、不参与调度、不能再被模型指向；
   * 列表仍返回它，只为让历史调用记录能显示账号名，后台的账号列表与线路选择应隐藏它。
   */
  deletedAt: Timestamp.nullable().optional(),
});
export type Upstream = z.infer<typeof Upstream>;

const ConfigurableUpstreamKind = UpstreamKind.exclude(['jev']);

export const CreateUpstreamRequest = z.object({
  name: z.string().min(1).max(40),
  kind: ConfigurableUpstreamKind,
  baseUrl: z.url(),
  /** 密钥原文，只在此请求和 rotateKey 请求中出现。服务器去除首尾空白后先做连通测试。 */
  apiKey: z.string().min(8).max(512),
  // ---- v3.4（可省，省略时：provider = kind、priority 1、weight 100、不限并发 / 频率、启用）----
  provider: UpstreamLimitFields.provider.optional(),
  priority: UpstreamLimitFields.priority.optional(),
  weight: UpstreamLimitFields.weight.optional(),
  maxConcurrency: UpstreamLimitFields.maxConcurrency.optional(),
  rpmLimit: UpstreamLimitFields.rpmLimit.optional(),
  enabled: z.boolean().optional(),
  note: UpstreamLimitFields.note.optional(),
  /**
   * v3.4：连通测试失败也保存（状态按失败原因记为异常，06-old-ui-spec 9.4「测试不通过也允许保存」）。
   * 不传 / false 时保持原规则：测试失败 422 upstream_test_failed，不保存。
   */
  saveOnTestFailure: z.boolean().optional(),
});

/** v3.4：修改上游账号（不含密钥；换密钥用 rotateUpstreamKey）。只改传了的字段。 */
export const UpdateUpstreamRequest = z.object({
  name: z.string().min(1).max(40).optional(),
  /** 3.24：改协议（例 OpenAI 兼容 → Anthropic）；与改地址一样清空冷却、按「需要重新测试」处理。 */
  kind: ConfigurableUpstreamKind.optional(),
  baseUrl: z.url().optional(),
  provider: UpstreamLimitFields.provider.optional(),
  priority: UpstreamLimitFields.priority.optional(),
  weight: UpstreamLimitFields.weight.optional(),
  maxConcurrency: UpstreamLimitFields.maxConcurrency.optional(),
  rpmLimit: UpstreamLimitFields.rpmLimit.optional(),
  enabled: z.boolean().optional(),
  note: UpstreamLimitFields.note.optional(),
});

/** v3.4：批量操作上游账号。 */
export const UpstreamBatchRequest = z.object({
  upstreamIds: z.array(Id).min(1).max(100),
  action: z.enum(['test', 'enable', 'disable']),
});

/** v3.4：从上游账号拉取到的可用模型（OpenAI 兼容 GET {baseUrl}/models；3.24 Anthropic 协议 GET {baseUrl}/v1/models 的 id 列表）。 */
export const UpstreamModelList = z.object({
  items: z.array(z.object({ id: z.string().max(200) })),
});

export const UpstreamTestFailure = z.enum([
  'invalid_key',
  'insufficient_balance',
  'network_error',
  'provider_error',
]);

/** 连通测试失败时 422 upstream_test_failed 的 details 结构。 */
export const UpstreamTestFailedDetails = z.object({ reason: UpstreamTestFailure });

// ---------- 管理后台：模型目录 ----------

/**
 * v3.6：系统消息放法（docs/refactor/09-chat-pipeline.md 第 5 节）。不同平台对「多条 / 中间插入的系统消息」支持不一：
 * - multi：原样发送（默认）；
 * - single_system：只保留第一条系统消息，其余系统消息改成用户消息（开头注明「系统提示，不是用户说的话」），相邻同角色合并；
 * - no_system：连第一条也改成用户消息（个别不认 system 角色的模型）。
 * 上架新模型时用评测集验证该选哪种。
 */
export const SystemMessageMode = z.enum(['multi', 'single_system', 'no_system']);
export type SystemMessageMode = z.infer<typeof SystemMessageMode>;

/**
 * 3.16：管理员依据供应商规格核准，绑定到具体路由；缺失即调用前拒绝，不猜模型上限。
 * 3.24：sourceUrl（资料来源链接）、checkedAt（核对时间）改为可选，后台表单不再填写。保存时没带 checkedAt 的，
 * 服务器记为保存时刻（用于判断「用量未知暂停」与重新核对的先后）；带了的不能晚于服务器当前时间。
 */
export const RouteBillingBounds = z
  .object({
    format: z.literal('billing-bounds-v1'),
    pauseReason: z.literal('usage_unknown').optional(),
    sourceUrl: z
      .url({ protocol: /^https$/ })
      .max(2048)
      .optional(),
    checkedAt: Timestamp.optional(),
    text: z
      .object({
        contextTokens: z.number().int().min(1).max(10000000),
        maxOutputTokens: z.number().int().min(1).max(32000),
        totalOutputIncludesReasoning: z.literal(true),
        outputParameter: z.enum(['max_tokens', 'max_completion_tokens']),
        maxImages: z.number().int().min(0).max(20),
      })
      .optional(),
    tts: z
      .object({
        maxTextBytes: z.number().int().min(1).max(100000),
        counting: z.enum(['codepoints', 'utf16', 'utf8_bytes']),
      })
      .optional(),
    asr: z
      .object({
        maxSeconds: z.number().int().min(1).max(86400),
        billingStepSeconds: z.number().int().min(1).max(3600),
      })
      .optional(),
    image: z
      .object({
        sizes: z.array(z.enum(['1024x1024', '768x1024', '1024x768'])).min(1),
        quality: z.literal('standard'),
        count: z.literal(1),
      })
      .optional(),
    search: z
      .object({ maxResults: z.number().int().min(1).max(10), billableCalls: z.literal(1) })
      .optional(),
    decision: z.object({ maxInputTokens: z.number().int().min(1).max(10000000) }).optional(),
    /**
     * 4.5：实时语音 / Omni 通话（服务端 WebSocket 中转；按供应商每次回应报告的文字 / 音频 token 结算）。
     * maxSessionSeconds = 单通最长秒数；maxResponseOutputTokens = 每次回应的输出上限（发给供应商，也用于估算）；
     * contextTokens = 会话上下文上限（人设 + 记忆 + 通话内容），用于估算每次回应的输入。
     */
    realtime: z
      .object({
        maxSessionSeconds: z.number().int().min(60).max(7200),
        maxResponseOutputTokens: z.number().int().min(1).max(32000),
        contextTokens: z.number().int().min(1).max(10000000),
      })
      .optional(),
  })
  .strict();
export type RouteBillingBounds = z.infer<typeof RouteBillingBounds>;

export const AdminCatalogEntry = z.object({
  /**
   * 3.27：后台读取放宽（软删除键 `原键#deleted:<随机>`、没有厂商前缀的旧键），
   * 见 `AdminModelKey`；写入仍严格用 `CanonicalModelKey`（`AdminCatalogEntryWrite`）。
   */
  modelKey: AdminModelKey,
  displayName: z.string().min(1).max(60),
  vendorName: z.string().min(1).max(40),
  upstreamId: Id,
  /** 上游那边的模型名。 */
  upstreamModelId: z.string().min(1).max(128),
  capabilities: z.array(ModelCapability),
  tags: z.array(z.string().max(16)).max(10),
  /** 手填的榜单名次（原榜名次）；3.24 起自动获取的榜单里匹配到的名次优先（见 arenaModelName）。 */
  leaderboardRank: z.number().int().positive().nullable(),
  /**
   * 3.24：榜单对应名称（榜单上这个模型叫什么，例 claude-opus-4-8）；自动获取榜单时按它匹配名次
   * （不区分大小写、忽略首尾空白）。写入时不传 = 保持原值；null = 清除。导入配置时取文件的 arena_model。
   */
  arenaModelName: z.string().trim().min(1).max(120).nullable().optional(),
  sortOrder: z.number().int(),
  /**
   * 作为平台默认模型（每种最多一个）；无审查模型不能设为默认。
   * v1.1：vision = 平台默认识图模型（pm-rulings-2 B5、PRD ADM-05 第 9 条）：用途为 vision 时，
   * 若用户（或角色覆盖）解析出的聊天模型没有 vision 能力，网关改用它，费用照常从用户余额扣；
   * 必须具备 vision 能力；未设置时网关返回 capability_missing（billing.md 3.2 节）。
   * 历史默认用途：planner 为旧版行为规划；speech_synthesis / speech_recognition /
   * image_generation / web_search = 平台提供的语音合成、语音识别、图片生成、联网搜索服务（MED，平台未设置即「未开通」）。
   * **3.22 起不再使用**：平台默认改为「场景推荐模型」与「平台内部模型」（ModelScenarioSettings），
   * 服务器忽略写入的值、返回空数组；字段保留只为旧客户端能解析。
   */
  defaultFor: z.array(
    z.enum([
      'chat',
      'background',
      'vision',
      'planner',
      'adult_check',
      'speech_synthesis',
      'speech_recognition',
      'image_generation',
      'web_search',
    ]),
  ),
  enabled: z.boolean(),
  /** 3.22：可用于哪些场景（后台勾选）；写入时不传 = 保持原值（新建为空）。 */
  scenarios: z.array(ModelScenario).optional(),
  /** v3.6：系统消息放法；写入时不传 = 保持原值（新建默认 multi）。 */
  systemMessageMode: SystemMessageMode.optional(),
  billingBounds: RouteBillingBounds.nullable().optional(),
  updatedAt: Timestamp,
  /**
   * 3.23：删除时间（软删）。非空 = 已删除：不在用户端、场景可选列表、推荐 / 内部模型里，线路已删除，
   * 恒为停用；列表仍返回它（modelKey 为删除前的键），只为让历史调用记录、用量、对账能显示模型名。
   * 后台的模型表格与各处模型选择应隐藏它。删除后可以用同一个键重新添加（与已删除的记录互不影响）。
   */
  deletedAt: Timestamp.nullable().optional(),
  archiveId: z.string().optional(),
  catalogRevision: z.string().optional(),
});
export type AdminCatalogEntry = z.infer<typeof AdminCatalogEntry>;

/**
 * 3.27：写入仍只接受 `CanonicalModelKey`（必须有「小写厂商/模型名」）。宽校验只给后台**读取**
 * （`AdminCatalogEntry` / `AdminModel`），公开的 `ModelKey` 也只额外承认 `LEGACY_MODEL_KEY` 一条，
 * 免得新增 / 修改模型时能写入 `#deleted:` 或任意没有厂商前缀的键。
 */
export const AdminCatalogEntryWrite = AdminCatalogEntry.omit({
  updatedAt: true,
  deletedAt: true,
  archiveId: true,
  catalogRevision: true,
}).extend({
  modelKey: CanonicalModelKey,
  // 7.3：模型/厂商显示名采用英文；读取仍兼容历史记录，生产名称独立核对后更名。
  displayName: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[\x20-\x7e]+$/u, '模型名称请使用英文'),
  vendorName: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[\x20-\x7e]+$/u, '厂商名称请使用英文'),
});

/**
 * v3.4：模型路由——这个模型可以走哪些上游账号（按优先级、权重调度，失败自动切换到下一个）。
 * 目录条目的 upstreamId / upstreamModelId 是「主路由」（优先级最小、权重最大的那条）的镜像，旧接口照常可用。
 */
/** 线路采购单价，微元 / 对应计价单位。未填的单位沿用价目表成本。 */
export const RouteCostRates = z.partialRecord(
  PriceUnit,
  z.number().int().nonnegative().max(100_000_000_000),
);
export type RouteCostRates = z.infer<typeof RouteCostRates>;

export const ModelRoute = z.object({
  upstreamId: Id,
  /** 该账号那边的模型名（不同服务商同一模型可能叫法不同）。 */
  upstreamModelId: z.string().min(1).max(128),
  priority: z.number().int().min(0).max(1000),
  weight: z.number().int().min(1).max(1000),
  enabled: z.boolean(),
  billingBounds: RouteBillingBounds.nullable().optional(),
  costRates: RouteCostRates.nullable().optional(),
});
export type ModelRoute = z.infer<typeof ModelRoute>;

// ---------- 管理后台：模型（目录 + 倍率合并，v3.3） ----------

/**
 * v3.3：模型倍率（ADR-0032）。三个数值 = **每百万 token 的人民币价格（元）**，最多 4 位小数。
 * input = 未命中缓存的输入，output = 输出，cache = 命中缓存的输入。
 * 1 元 = 100 积分，所以用户每百万 token 消耗的积分 = 倍率 × 100。
 */
export const ModelRates = z.object({
  input: z.number().nonnegative().max(100_000),
  output: z.number().nonnegative().max(100_000),
  cache: z.number().nonnegative().max(100_000),
  /**
   * 3.24：缓存写入价（元 / 百万 token，可选；5 分钟 / 1 小时两档，按上游提供的填）。上游报告缓存写入 token 时按它计价
   * （Anthropic 原生协议会报告）；不填 / null = 按普通输入价（input）计。OpenAI 兼容通道通常只报告缓存读取。
   * 中转站的分档价格（按用量档位）目前只用基础档。
   */
  cacheWrite5m: z.number().nonnegative().max(100_000).nullable().optional(),
  cacheWrite1h: z.number().nonnegative().max(100_000).nullable().optional(),
});
export type ModelRates = z.infer<typeof ModelRates>;

/** 3.36：非 token 单价，金额为元 / 该单位。 */
export const ModelServiceRateWrite = z.strictObject({
  unit: ServicePriceUnit,
  /** 7.0：按官方模型价格维护的售价，独立于采购成本；限时折扣在结算时应用。 */
  price: z.number().nonnegative().max(100_000),
  /** 采购或已核定参考成本；省略沿用同售价的旧兼容行为，不会据此覆盖售价。 */
  cost: z.number().nonnegative().max(100_000).nullable().optional(),
});
export type ModelServiceRateWrite = z.infer<typeof ModelServiceRateWrite>;
/**
 * 响应里的服务单价。4.6：`unit` 改为接收端容错（不认识的新单位变成 'unsupported'），
 * 旧后台页面遇到新计价单位时这一行仍能列出、上架 / 下架；编辑保存时不回写 'unsupported' 项。
 */
export const ModelServiceRate = ModelServiceRateWrite.extend({
  unit: tolerantEnum(ServicePriceUnit),
  hasTimeBands: z.boolean().optional(),
});
export type ModelServiceRate = z.infer<typeof ModelServiceRate>;
/** 4.5：上限 = 服务计价单位总数（实时通话模型同时有音频输入 / 输出两项）。 */
const ServiceRatesWrite = z
  .array(ModelServiceRateWrite)
  .min(1)
  .max(ServicePriceUnit.options.length)
  .refine(
    (rates) => new Set(rates.map((r) => r.unit)).size === rates.length,
    '同一计价单位不能重复',
  );

/**
 * v3.3：后台「模型」页的一行 = 目录条目 + 当前生效价目表里的倍率。
 * 3.27：`modelKey` 跟 `AdminCatalogEntry` 一样放宽（真实目录里有软删除键、没有厂商前缀的旧键），
 * 用户端接口不受影响。
 */
export const AdminModel = AdminCatalogEntry.extend({
  /** 4.6：响应上限由 5 放宽到 32（5 已小于计价单位总数；新单位不能让整行不符合契约而被后台藏起来）。 */
  serviceRates: z.array(ModelServiceRate).max(32).optional(),
  /** 售价倍率（用户被扣的钱）；当前生效价目表里没有该模型的 token 价格时为 null（例：语音、图片模型）。 */
  rates: ModelRates.nullable(),
  /** 成本倍率（上游收平台的钱，对账用）；默认与售价相同（个人测试阶段加价系数 1.00）。 */
  costRates: ModelRates.nullable(),
  /** 当前价目表里这个模型有分时价（例 DeepSeek 夜间半价）：用倍率保存后会变成全天统一价。 */
  hasTimeBands: z.boolean(),
  /** 约每条回复消耗多少积分（cost-estimate.md 7.2「标准回复」），rates 为 null 时为 null。 */
  pointsPerReply: z.number().nonnegative().nullable(),
  /** 现行折后售价与采购成本的比值，按标准回复或各服务计价单位比较。 */
  priceToCost: z
    .object({ min: z.number().nonnegative(), max: z.number().nonnegative() })
    .nullable()
    .optional(),
  /** v3.4：模型路由（按优先级升序）。 */
  routes: z.array(ModelRoute).optional(),
  /** 3.17：后台手填的展示倍率；null = 自动计算。 */
  displayMultiplierManual: z.number().nonnegative().nullable().optional(),
  /** 3.17：实际展示给用户的倍率（手填或自动），算不出为 null。 */
  displayMultiplier: z.number().nonnegative().nullable().optional(),
  /** 3.22：限时折扣设置（含未开始 / 已结束的）；null = 没有。 */
  discount: ModelDiscount.nullable().optional(),
  /** 3.22：折扣此刻是否生效。 */
  discountActive: z.boolean().optional(),
  /** 3.24：自动获取的榜单里按榜单对应名称匹配到的原榜名次；没有快照或没匹配上为 null。 */
  arenaRank: z.number().int().positive().nullable().optional(),
  /** 3.24：此刻对用户是否可用及具体原因（与用户端同一口径）。 */
  availability: z
    .object({ available: z.boolean(), detail: ModelUnavailableDetail.nullable() })
    .optional(),
  /**
   * 3.26（G3-2）：哪些线路最近连续没有返回用量（上游没报 token 数，系统已按本地估算计费、标记「估算」，不再暂停线路）。
   * 只列连续次数 > 0 的线路；上游重新报用量就清零。次数达到 USAGE_MISSING_ALERT_STREAK 时后台提示一次。
   */
  usageMissing: z
    .array(
      z.object({
        upstreamId: Id,
        upstreamModelId: z.string(),
        streak: z.number().int().positive(),
        since: Timestamp.nullable(),
      }),
    )
    .optional(),
});
export type AdminModel = z.infer<typeof AdminModel>;

export const AdminModelPreview = AdminModel.pick({
  modelKey: true,
  displayName: true,
  vendorName: true,
  upstreamId: true,
  upstreamModelId: true,
  enabled: true,
  capabilities: true,
  scenarios: true,
  sortOrder: true,
  deletedAt: true,
  rates: true,
  hasTimeBands: true,
  pointsPerReply: true,
  priceToCost: true,
  displayMultiplier: true,
  displayMultiplierManual: true,
  discount: true,
  discountActive: true,
  availability: true,
  usageMissing: true,
}).extend({
  routes: z.array(ModelRoute.omit({ billingBounds: true, costRates: true })).optional(),
  serviceRates: z
    .array(ModelServiceRate.omit({ cost: true }).strip())
    .max(32)
    .optional(),
});
export type AdminModelPreview = z.infer<typeof AdminModelPreview>;

export const AdminModelLabel = AdminCatalogEntry.pick({
  modelKey: true,
  displayName: true,
  deletedAt: true,
  archiveId: true,
});
export type AdminModelLabel = z.infer<typeof AdminModelLabel>;

export const AdminModelDirectoryFilter = z.object({
  q: z.string().trim().max(200).optional(),
  scenario: ModelScenario.optional(),
  status: z.enum(['on', 'off']).optional(),
});
export type AdminModelDirectoryFilter = z.infer<typeof AdminModelDirectoryFilter>;

/**
 * 7.11：后台「测试模型」——对模型当前启用的每条线路发一条最小文本请求（固定「你好」、最多 8 token），
 * 直接反映「账号测试通过但模型调用失败」的情况。不发用户账单、不写用量记录，只写审计。
 */
export const AdminModelTestRoute = z
  .object({
    upstreamId: Id,
    upstreamName: z.string().max(120),
    upstreamModelId: z.string().max(200),
    kind: z.string().max(40),
    ok: z.boolean(),
    /** HTTP 状态码；网络层失败为 null。 */
    statusCode: z.number().int().min(0).max(599).nullable(),
    latencyMs: z.number().int().min(0).max(120000),
    /** 供应商错误码（如 invalid_model / rate_limited），成功为 null。 */
    errorCode: z.string().max(80).nullable(),
    /** 供应商错误说明（已截断，不含密钥与请求头）。 */
    errorMessage: z.string().max(300).nullable(),
    inputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type AdminModelTestRoute = z.infer<typeof AdminModelTestRoute>;

export const AdminModelTestResult = z
  .object({
    modelKey: z.string().max(200),
    /** 目录里是否启用（停用模型仍可测试，但要如实告诉后台）。 */
    enabled: z.boolean(),
    routes: z.array(AdminModelTestRoute).max(8),
    /** 例如「该模型类型不支持文本测试」；正常测试为 null。 */
    skipped: z.string().max(300).nullable(),
  })
  .strict();
export type AdminModelTestResult = z.infer<typeof AdminModelTestResult>;

/** 3.26（G3-2）：同一条线路连续多少次没返回用量后，后台提示一次（只提示，不停用）。 */
export const USAGE_MISSING_ALERT_STREAK = 5;

export const AdminModelWrite = AdminCatalogEntryWrite.extend({
  /** null 表示新建，修订值用于拒绝过期编辑。 */
  expectedRevision: z.string().min(1).max(32).nullable().optional(),
  /** 3.36：省略不改；只替换传入单位（含分时价）为全天价，其他单位完整保留。 */
  serviceRates: ServiceRatesWrite.optional(),
  /**
   * 售价倍率。传 null = 不改 token 价格（语音、搜索等非 token 计价通过 serviceRates 维护）。
   * 与当前价格不同时，后端复制当前生效价目表、替换这个模型的输入 / 输出 / 缓存三项价格，生成新版本并立即发布。
   */
  rates: ModelRates.nullable(),
  /** 成本倍率；不传或 null = 与售价倍率相同。 */
  costRates: ModelRates.nullable().optional(),
  /**
   * v3.4：模型路由（整体替换，至少 1 条、账号不能重复）。不传 = 只保证 upstreamId / upstreamModelId 这条路由存在。
   * 传了时 upstreamId / upstreamModelId 以路由里的主路由为准（服务器自动同步）。
   */
  routes: z.array(ModelRoute).min(1).max(20).optional(),
  /** 3.17：展示倍率手填值（最多 2 位小数）；null = 改为自动计算；不传 = 不改。 */
  displayMultiplierManual: z.number().min(0).max(1000).nullable().optional(),
  /** 3.22：限时折扣；null = 取消折扣；不传 = 不改。扣费按折后售价，成本不变。 */
  discount: ModelDiscount.nullable().optional(),
});

/**
 * 3.22：场景推荐模型（只用于用户端「一键选推荐」）与平台内部模型（用户不可选）。
 * 字段名 = 场景 / 内部用途；null = 未指定。推荐模型须启用且可用于该场景；内部模型不能是无审查模型
 * （adult_check 除外）。3.24：recommended.vision 不再使用（忽略写入、不再返回）。
 */
export const ModelScenarioSettings = z.object({
  recommended: z
    .object({
      chat: ModelKey.nullable(),
      vision: ModelKey.nullable(),
      voice_message: ModelKey.nullable(),
      speech_recognition: ModelKey.nullable(),
      voice_call: ModelKey.nullable(),
      image_generation: ModelKey.nullable(),
      private: ModelKey.nullable(),
    })
    .partial(),
  internal: z
    .object({
      safety: ModelKey.nullable(),
      platform_content: ModelKey.nullable(),
      planner: ModelKey.nullable(),
      adult_check: ModelKey.nullable(),
      web_search: ModelKey.nullable(),
    })
    .partial(),
  /**
   * 3.28：平台**固定**的场景模型（用户不可选、运行时无条件使用）。目前只有 `private`。
   * 与 `recommended` 完全分开：推荐只影响「一键选推荐 / 管理员调用兜底」，固定才是私密模式的实际来源。
   * 字段不存在 = 从未初始化；`{ private: null }` = 管理员主动清空（不会被自动初始化复活）。
   */
  fixed: z
    .object({
      private: ModelKey.nullable(),
    })
    .partial()
    .optional(),
});
export type ModelScenarioSettings = z.infer<typeof ModelScenarioSettings>;

/** 3.23：删除模型（单个 / 批量）。键必须是现存（未删除）的模型。 */
export const DeleteModelsRequest = z.object({
  modelKeys: z
    .array(ModelKey)
    .min(1)
    .max(100)
    .refine((keys) => new Set(keys).size === keys.length, { message: '模型键不能重复' }),
});
export type DeleteModelsRequest = z.infer<typeof DeleteModelsRequest>;

/**
 * 3.23：删除模型会清理的引用（预览 = 将要清理；执行 = 已清理）。
 * 用户的场景配置 / 角色设置被清掉后回到「未配置」/「跟随」，由首次引导重新选。
 */
export const ModelDeletionImpact = z.object({
  ecologyDecision: z.boolean().optional(),
  revision: z.string().optional(),
  upstreamAccounts: z
    .array(z.object({ upstreamId: Id, name: z.string(), shared: z.boolean() }))
    .optional(),
  models: z.array(z.object({ modelKey: ModelKey, displayName: z.string(), enabled: z.boolean() })),
  /** 场景配置里用到这些模型的用户数（去重）与配置条数。 */
  users: z.number().int().nonnegative(),
  scenarioSelections: z.number().int().nonnegative(),
  /** 单独指定了这些模型的角色数（按「用户 × 角色」去重）与设置条数。 */
  characters: z.number().int().nonnegative(),
  characterOverrides: z.number().int().nonnegative(),
  /** 场景推荐模型里用到它们的场景、平台内部模型里用到它们的用途。 */
  recommended: z.array(ModelScenario),
  internal: z.array(PlatformInternalUse),
  /** 线路条数、限时折扣个数、当前价目表里有价格的模型个数。 */
  routes: z.number().int().nonnegative(),
  discounts: z.number().int().nonnegative(),
  pricedModels: z.number().int().nonnegative(),
  /** 展示倍率的基准模型是其中之一（删除后改为未设置）。 */
  displayMultiplierBase: z.boolean(),
  /** 只在执行结果里：去掉这些模型后发布的新价目表版本；没有价格要去掉时为 null。 */
  priceVersionId: Id.nullable().optional(),
});
export type ModelDeletionImpact = z.infer<typeof ModelDeletionImpact>;

/** 3.17：展示倍率的基准模型（倍率 = 1.00 的那个）；null = 未设置，自动倍率不显示。 */
export const DisplayMultiplierSettings = z.object({ baseModelKey: ModelKey.nullable() });
export type DisplayMultiplierSettings = z.infer<typeof DisplayMultiplierSettings>;

/**
 * 3.24：自动获取的榜单状态（后台「模型管理」顶部）。服务器每天抓取一次榜单来源链接（也可「立即刷新」）；
 * 网站开启人机验证等原因抓不到时保留上次结果、写明原因，可改用「粘贴榜单文本 / CSV」导入。
 */
export const LeaderboardSnapshotStatus = z.object({
  eligibleCount: z.number().int().nonnegative().optional(),
  source: ModelLeaderboardSource.nullable(),
  /** 当前生效的榜单快照（没有为 null）。 */
  snapshot: z
    .object({
      fetchedAt: Timestamp,
      /** fetch = 服务器自动抓取；paste = 后台粘贴 / 上传导入。 */
      method: z.enum(['fetch', 'paste']),
      entries: z.number().int().nonnegative(),
      publishedAt: LocalDate.nullable().optional(),
      sourceUrl: z.url().nullable().optional(),
      totalRows: z.number().int().nonnegative().nullable().optional(),
    })
    .nullable(),
  /** 最近一次抓取 / 导入尝试的时间与失败原因（成功时 lastError 为 null）。 */
  lastAttemptAt: Timestamp.nullable(),
  lastError: z.string().max(300).nullable(),
  /** 启用的模型里匹配上的（原榜名次、用户端相对名次）。 */
  matched: z.array(
    z.object({
      modelKey: ModelKey,
      displayName: z.string(),
      arenaModelName: z.string(),
      rank: z.number().int().positive(),
      relativeRank: z.number().int().positive(),
    }),
  ),
  /**
   * 启用的模型里没匹配上的（没手动指定时 arenaModelName 为 null）：用户端不显示名次、排在后面。
   * 3.36：附带按名称相似度算出的候选（最多 3 条），供后台「榜单匹配」手动纠错；不会自动套用。
   */
  unmatched: z.array(
    z.object({
      modelKey: ModelKey,
      displayName: z.string(),
      arenaModelName: z.string().nullable(),
      suggestions: z
        .array(
          z.object({
            name: z.string(),
            rank: z.number().int().positive(),
            score: z.number().min(0).max(1),
          }),
        )
        .optional(),
    }),
  ),
});

/** 3.36：后台「榜单匹配」手动指定 / 清除某个模型的榜单对应名称（null = 改为默认按模型名自动匹配）。 */
export const UpdateArenaNameRequest = z.object({
  arenaModelName: z.string().trim().min(1).max(120).nullable(),
});
export type UpdateArenaNameRequest = z.infer<typeof UpdateArenaNameRequest>;
export type LeaderboardSnapshotStatus = z.infer<typeof LeaderboardSnapshotStatus>;

/** 3.24：粘贴导入榜单：从网页复制的表格文本或 CSV（含「名次 / 模型名」），最多 1MB。 */
export const ImportLeaderboardRequest = z.object({ text: z.string().min(1).max(1_000_000) });

// ---------- 3.26（G3-1）：models.dev 公开模型数据（价格、上下文、最大输出、能否识图） ----------

/**
 * 3.26：models.dev（https://models.dev/api.json，开源项目 sst/models.dev 维护的公开模型目录）的本地缓存状态。
 * 服务器每天抓取一次、后台可手动刷新；抓取失败保留上次结果并写明原因。价格原文是美元 / 百万 token，
 * 按 usdCnyRate（后台可改，默认 7.2）换算成人民币用于预填。
 */
export const ModelsDevStatus = z.object({
  sourceUrl: z.string(),
  /** 当前缓存的抓取时间；还没有成功抓取过为 null。 */
  fetchedAt: Timestamp.nullable(),
  modelCount: z.number().int().nonnegative(),
  providerCount: z.number().int().nonnegative(),
  lastAttemptAt: Timestamp.nullable(),
  /** 最近一次抓取失败的原因（成功后清空）。 */
  lastError: z.string().max(300).nullable(),
  /** 1 美元 = 多少人民币。 */
  usdCnyRate: z.number().positive().max(100),
});
export type ModelsDevStatus = z.infer<typeof ModelsDevStatus>;

export const ModelsDevSettings = z.object({ usdCnyRate: z.number().min(0.01).max(100) });
export type ModelsDevSettings = z.infer<typeof ModelsDevSettings>;

/** 每百万 token 的价格四项（缺的为 null）。 */
export const ModelsDevPrice = z.object({
  input: z.number().nonnegative().nullable(),
  output: z.number().nonnegative().nullable(),
  cacheRead: z.number().nonnegative().nullable(),
  cacheWrite: z.number().nonnegative().nullable(),
});
export type ModelsDevPrice = z.infer<typeof ModelsDevPrice>;

/** 按模型名匹配到的 models.dev 条目。 */
export const ModelsDevMatch = z.object({
  /** models.dev 的服务商 ID 与名称（例 anthropic / Anthropic；优先官方服务商）。 */
  providerId: z.string(),
  providerName: z.string(),
  modelId: z.string(),
  name: z.string(),
  /** true = 模型名（规范化后）完全一致；false = 去掉日期 / latest 等后缀后才对上，请核对。 */
  exact: z.boolean(),
  /** 其他服务商里同名条目的个数（同一个模型在多个平台上架）。 */
  alternatives: z.number().int().nonnegative(),
  /** 官方价格（美元 / 百万 token）；models.dev 没有价格时四项都是 null。 */
  priceUsd: ModelsDevPrice,
  /** 按当前汇率换算的人民币价格（元 / 百万 token，4 位小数）。 */
  priceCny: ModelsDevPrice,
  contextTokens: z.number().int().positive().nullable(),
  maxOutputTokens: z.number().int().positive().nullable(),
  /** 输入是否支持图片；models.dev 没写为 null。 */
  supportsImage: z.boolean().nullable(),
});
export type ModelsDevMatch = z.infer<typeof ModelsDevMatch>;

export const ModelsDevLookupRequest = z.object({
  items: z
    .array(
      z.object({
        /** 上游模型名（例 claude-opus-4-6、anthropic/claude-opus-4.6）。 */
        name: z.string().trim().min(1).max(200),
        /** 出品方（例 Anthropic、DeepSeek），用来在多个服务商里优先选官方那条。 */
        vendor: z.string().max(60).optional(),
      }),
    )
    .min(1)
    .max(200),
});
export type ModelsDevLookupRequest = z.infer<typeof ModelsDevLookupRequest>;

export const ModelsDevLookupResponse = z.object({
  fetchedAt: Timestamp.nullable(),
  usdCnyRate: z.number().positive(),
  /** 与请求 items 一一对应；匹配不到为 null。还没有缓存时全部为 null（看 fetchedAt）。 */
  items: z.array(z.object({ name: z.string(), match: ModelsDevMatch.nullable() })),
});
export type ModelsDevLookupResponse = z.infer<typeof ModelsDevLookupResponse>;

/** v3.4：每用户限流与健康参数（后台「模型管理」设置）。 */
export const GatewayLimits = z.object({
  /** 每个用户同时进行中的模型调用上限；null = 不限。超出时这次调用按「模型暂时不可用」返回。 */
  perUserConcurrency: z.number().int().min(1).max(1000).nullable(),
  /** 每个用户每分钟模型调用上限；null = 不限。 */
  perUserRpm: z.number().int().min(1).max(100_000).nullable(),
  /** 账号连续失败多少次后自动暂停。 */
  failureThreshold: z.number().int().min(1).max(100),
  /** 自动暂停多少秒后再试。 */
  cooldownSeconds: z.number().int().min(10).max(86_400),
  searchCandidatesPerUserDay: z.number().int().min(1).max(1000).optional(),
  searchCandidatesGlobalDay: z.number().int().min(1).max(100000).optional(),
});
export type GatewayLimits = z.infer<typeof GatewayLimits>;

export const FreePoolBinding = z.object({
  configured: z.boolean(),
  verified: z.boolean(),
  preparedRevision: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
});
export type FreePoolBinding = z.infer<typeof FreePoolBinding>;

export const ModelAccessAdminEndpoints = {
  getFreeChatPool: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/free-chat/binding`,
    auth: 'admin',
    response: FreePoolBinding,
    summary: '查看聚合线路的登记状态，不触发上游访问',
  }),
  provisionFreeChat: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/free-chat/binding`,
    auth: 'admin',
    body: z
      .object({
        apiKey: z
          .string()
          .trim()
          .regex(/^freellmapi-[a-zA-Z0-9._~-]{10,480}$/u),
        // 旧版首次登记可省略。已存在的凭据必须提交读取时的版本，防止覆盖另一页面刚换的密钥。
        preparedRevision: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
      })
      .strict(),
    response: FreePoolBinding,
    summary: '只验证并保存聚合服务密钥，不上架模型或修改价格',
  }),
  activatePreparedFreeChat: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/free-chat/activate`,
    auth: 'admin',
    body: z.object({ preparedRevision: z.string().min(1).max(90) }).strict(),
    response: FreeChatOverview,
    summary: '仅核验并启用当前环境已登记的专用线路，不取回密钥',
  }),
  provisionActiveFreeChat: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/free-chat/provision`,
    auth: 'admin',
    body: z
      .object({
        apiKey: z
          .string()
          .trim()
          .min(20)
          .max(500)
          .regex(/^freellmapi-[a-zA-Z0-9._~-]+$/u),
        activeRevision: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
      })
      .strict(),
    response: FreeChatOverview,
    summary: '验证并绑定内部聚合服务，配置三项零价格，保留原来的模型和价格',
  }),
  freeChatReviews: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/free-chat/reviews`,
    auth: 'admin',
    response: FreeChatReviewQueue,
    summary: '只列未达到门槛的待核人工入账，不含补偿、赠送和已核记录',
  }),
  decideFreeChatReview: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/admin/model/free-chat/reviews`,
    auth: 'admin',
    body: FreeChatDecision,
    response: z.object({ eligible: z.boolean() }),
    summary: '仅确认指定人工记录的免费聊天资格金额，不变动余额。零元表示不计入',
  }),
  getFreeChatOverview: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/free-chat`,
    auth: 'admin',
    response: FreeChatOverview,
    summary: '查看免费单聊共享池与今日使用量',
  }),
  setFreeChatPool: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/admin/model/free-chat`,
    auth: 'admin',
    body: FreeChatSettings,
    response: FreeChatOverview,
    summary: '配置免费单聊池的共享上限与模型顺序',
  }),
  getScenarioSettings: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/scenario-settings`,
    auth: 'admin',
    response: ModelScenarioSettings,
    summary: '3.22：场景推荐模型与平台内部模型',
  }),
  updateScenarioSettings: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/admin/model/scenario-settings`,
    auth: 'admin',
    body: ModelScenarioSettings.extend({
      internal: ModelScenarioSettings.shape.internal.omit({ planner: true }),
    }),
    response: ModelScenarioSettings,
    summary: '3.22：修改场景推荐模型与平台内部模型（只改传了的键，写审计）',
  }),
  /**
   * 3.28：一次性初始化固定私密模型——仅当 `fixed` 字段从未存在、且当前推荐私密模型有效时，
   * 把它复制到 `fixed.private` 并写审计；`fixed:null` 表示管理员主动清空，不会自动复活。
   * 不连接生产数据、不批量回填用户选择。
   */
  initializeFixedPrivateModel: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/private-model/initialize`,
    auth: 'admin',
    response: ModelScenarioSettings,
    summary:
      '3.28：一次性初始化固定私密模型（仅当 fixed 从未存在时，复制当前推荐私密模型；已初始化或已主动清空时 409）',
  }),
  getDisplayMultiplierSettings: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/display-multiplier`,
    auth: 'admin',
    response: DisplayMultiplierSettings,
    summary: '3.17：展示倍率基准模型',
  }),
  updateDisplayMultiplierSettings: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/admin/model/display-multiplier`,
    auth: 'admin',
    body: DisplayMultiplierSettings,
    response: DisplayMultiplierSettings,
    summary: '3.17：修改展示倍率基准模型（写审计）；只影响展示，不影响扣费',
  }),
  getLeaderboardSource: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/leaderboard-source`,
    auth: 'admin',
    response: ModelLeaderboardSource.nullable(),
    summary: '3.14：榜单来源配置',
  }),
  updateLeaderboardSource: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/admin/model/leaderboard-source`,
    auth: 'admin',
    body: ModelLeaderboardSource,
    response: ModelLeaderboardSource,
    summary: '3.14：管理员维护Arena榜单来源/日期；模型名次沿原leaderboardRank',
  }),
  getLeaderboardStatus: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/leaderboard-status`,
    auth: 'admin',
    response: LeaderboardSnapshotStatus,
    summary: '3.24：自动获取的榜单状态（快照时间、失败原因、匹配 / 未匹配的模型）',
  }),
  updateArenaName: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/admin/model/leaderboard/match/:modelKey`,
    auth: 'admin',
    params: z.object({ modelKey: z.string() }),
    body: UpdateArenaNameRequest,
    response: LeaderboardSnapshotStatus,
    summary:
      '3.36：后台「榜单匹配」手动指定 / 清除某个模型的榜单对应名称（null = 改回默认按模型名自动匹配），写审计',
  }),
  refreshLeaderboard: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/leaderboard/refresh`,
    auth: 'admin',
    response: LeaderboardSnapshotStatus,
    summary:
      '3.24：立即抓取榜单来源链接；失败保留上次结果，lastError 写明原因（例 网站开启人机验证）。写审计',
  }),
  importLeaderboard: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/leaderboard/import`,
    auth: 'admin',
    body: ImportLeaderboardRequest,
    response: LeaderboardSnapshotStatus,
    summary:
      '3.24：粘贴榜单文本 / CSV 导入（抓取不到时的兜底）；一条都解析不出时 422 bad_request。写审计',
  }),
  getModelsDevStatus: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/models-dev`,
    auth: 'admin',
    response: ModelsDevStatus,
    summary: '3.26：models.dev 公开模型数据的缓存状态与汇率',
  }),
  refreshModelsDev: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/models-dev/refresh`,
    auth: 'admin',
    response: ModelsDevStatus,
    summary: '3.26：立即重新抓取 models.dev；失败保留上次缓存，lastError 写明原因。写审计',
  }),
  updateModelsDevSettings: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/admin/model/models-dev/settings`,
    auth: 'admin',
    body: ModelsDevSettings,
    response: ModelsDevStatus,
    summary: '3.26：修改美元→人民币汇率（只影响预填，不改已保存的价格）。写审计',
  }),
  lookupModelsDev: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/models-dev/lookup`,
    auth: 'admin',
    body: ModelsDevLookupRequest,
    response: ModelsDevLookupResponse,
    summary: '3.26：按模型名（可带出品方）批量检索 models.dev，用于添加 / 编辑模型、导入配置时预填',
  }),
  upstreamModelReferences: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/upstreams/model-references`,
    auth: 'admin',
    query: z.object({
      ids: z
        .string()
        .max(5650)
        .refine(
          (value) => value.split(',').every((id) => Id.safeParse(id).success),
          '上游账号编号格式无效',
        ),
    }),
    response: z.object({
      items: z.array(
        z.object({
          upstreamId: Id,
          modelKey: AdminModelKey,
          displayName: z.string(),
          upstreamModelId: z.string(),
        }),
      ),
    }),
    summary: '按上游账号读取现存模型的线路引用摘要，含已下架模型。',
  }),
  listUpstreams: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/upstreams`,
    auth: 'admin',
    response: z.object({ items: z.array(Upstream) }),
    summary: '上游列表（只有掩码）',
  }),
  createUpstream: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/upstreams`,
    auth: 'admin',
    body: CreateUpstreamRequest,
    response: Upstream,
    summary:
      '登记上游：先连通测试（记平台账户），成功才保存。失败 422 upstream_test_failed（details.reason）',
  }),
  rotateUpstreamKey: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/admin/model/upstreams/:upstreamId/key`,
    auth: 'admin',
    params: z.object({ upstreamId: Id }),
    body: z.object({ apiKey: z.string().min(8).max(512) }),
    response: Upstream,
    summary: '更换上游密钥（先测试再替换）',
  }),
  testUpstream: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/upstreams/:upstreamId/test`,
    auth: 'admin',
    params: z.object({ upstreamId: Id }),
    query: z.object({ quotaVerified: z.literal('yes').optional() }),
    response: Upstream,
    summary: '手动连通测试，可附管理员已核实供应商额度的确认',
  }),
  deleteUpstream: defineEndpoint({
    method: 'DELETE',
    path: `${API_PREFIX}/admin/model/upstreams/:upstreamId`,
    auth: 'admin',
    params: z.object({ upstreamId: Id }),
    response: NoContent,
    summary:
      '3.20：删除上游（软删，历史调用记录保留可读）；仍被任何模型线路引用（含停用的模型）时 409 conflict，error.details = { modelKeys, modelNames }',
  }),
  updateUpstream: defineEndpoint({
    method: 'PATCH',
    path: `${API_PREFIX}/admin/model/upstreams/:upstreamId`,
    auth: 'admin',
    params: z.object({ upstreamId: Id }),
    body: UpdateUpstreamRequest,
    response: Upstream,
    summary:
      'v3.4：修改上游账号（名称、地址、服务商、优先级、权重、并发 / 频率上限、启用、备注）；改地址会清空冷却并按「需要重新测试」处理；写审计',
  }),
  batchUpstreams: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/upstreams/batch`,
    auth: 'admin',
    body: UpstreamBatchRequest,
    response: z.object({ items: z.array(Upstream) }),
    summary: 'v3.4：批量测试 / 启用 / 停用上游账号，返回操作后的账号',
  }),
  listUpstreamModels: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/upstreams/:upstreamId/models`,
    auth: 'admin',
    params: z.object({ upstreamId: Id }),
    response: UpstreamModelList,
    summary:
      'v3.4：从该账号拉取可用模型列表（添加模型向导第 ② 步）；拉不到时 422 upstream_test_failed（details.reason），界面允许手填',
  }),
  getGatewayLimits: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/limits`,
    auth: 'admin',
    response: GatewayLimits,
    summary: 'v3.4：每用户并发 / 每分钟上限与账号健康参数',
  }),
  updateGatewayLimits: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/admin/model/limits`,
    auth: 'admin',
    body: GatewayLimits,
    response: GatewayLimits,
    summary: 'v3.4：修改每用户限流与账号健康参数（写审计）',
  }),
  modelLabels: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/model-labels`,
    auth: 'admin',
    response: z.object({ items: z.array(AdminModelLabel) }),
    summary: '按模型键显示用量历史所需的名称，含已删除模型。',
  }),
  listCatalog: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/catalog`,
    auth: 'admin',
    query: z.object({ view: z.literal('active').optional() }),
    response: z.object({ items: z.array(AdminCatalogEntry) }),
    summary: '模型目录（含停用的）',
  }),
  upsertCatalogEntry: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/admin/model/catalog/:modelKey`,
    auth: 'admin',
    params: z.object({ modelKey: z.string() }),
    body: AdminCatalogEntryWrite,
    response: AdminCatalogEntry,
    summary:
      '新增或修改模型目录条目；改指上游、停用都记审计日志。path 中的 modelKey 需 URL 编码。v1.3：保存为启用（enabled = true）时，当前生效价目表没有该模型的价格 → 422 model_unavailable（BillingChargeQueryPort.listActivePricedModelKeys，billing.md 4.1 节）',
  }),
  listModels: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/models`,
    auth: 'admin',
    query: z.object({ view: z.literal('active').optional() }),
    response: z.object({ items: z.array(AdminModel) }),
    summary:
      'v3.3：后台「模型」页：目录条目 + 倍率（输入 / 输出 / 缓存，元 / 百万 token）+ 约每条积分',
  }),
  modelPage: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/models/page`,
    auth: 'admin',
    query: AdminModelDirectoryFilter.extend({
      page: z.coerce.number().int().min(1).max(1_000_000).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(20),
      sort: z
        .enum([
          'priority',
          'priority_desc',
          'name_asc',
          'name_desc',
          'reply_asc',
          'reply_desc',
          'multiplier_asc',
          'multiplier_desc',
        ])
        .default('priority'),
    }),
    response: z.object({
      items: z.array(AdminModelPreview),
      total: z.number().int().nonnegative(),
    }),
    summary: '当前模型目录分页，已删除项仅在历史显示。',
  }),
  modelSelection: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/models/selection`,
    auth: 'admin',
    query: AdminModelDirectoryFilter,
    response: z.object({
      items: z.array(AdminModelLabel.omit({ deletedAt: true, archiveId: true })),
    }),
    summary: '明确选择全部匹配模型时读取目录键和名称。',
  }),
  modelDetail: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/model/models/:modelKey`,
    auth: 'admin',
    params: z.object({ modelKey: z.string().min(1) }),
    response: AdminModel,
    summary: '读取指定现存模型的完整配置。',
  }),
  upsertModel: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/admin/model/models/:modelKey`,
    auth: 'admin',
    params: z.object({ modelKey: z.string() }),
    body: AdminModelWrite,
    response: AdminModel,
    summary:
      'v3.3：新增或修改模型（目录 + 倍率一次保存）。倍率有变化时先自动生成并发布新价目表版本，再保存目录；path 中的 modelKey 需 URL 编码。其余规则同 upsertCatalogEntry',
  }),
  testModel: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/models/:modelKey/test`,
    auth: 'admin',
    params: z.object({ modelKey: z.string() }),
    response: AdminModelTestResult,
    summary:
      '7.11：对模型当前启用的每条线路发一条最小文本请求（「你好」、最多 8 token），逐条返回成功/错误码/耗时；不扣用户、不写用量，写审计',
  }),
  previewDeleteModels: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/models/delete-preview`,
    auth: 'admin',
    body: DeleteModelsRequest,
    response: ModelDeletionImpact,
    summary: '3.23：删除模型前预览受影响的引用（只读）；有不存在或已删除的键时 404 not_found',
  }),
  deleteModels: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/models/delete`,
    auth: 'admin',
    body: DeleteModelsRequest.extend({
      expectedRevision: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    }),
    response: ModelDeletionImpact,
    summary:
      '3.23：删除模型（软删，可批量）：删线路，清用户场景配置 / 角色设置 / 场景推荐 / 平台内部模型 / 展示倍率基准 / 折扣，发布不含它们的新价目表（历史版本保留）；历史调用记录仍显示模型名；同键可重新添加。写审计',
  }),
} as const;

// ---------- 管理后台：用量与费用（ADM-08，v1.1） ----------
// 设计见 docs/architecture/billing.md 10.1 节。数据来自 model_access.usage_records：每次调用一行，
// 结算时把 billing 返回的扣费、成本、平台吸收成本记在同一行（快照，权威仍是 billing 流水，对账第 ② 层校验）。
// 查询条件较多（多选列表），所以三个查询接口都用 POST + 请求体；它们只读，不创建任何数据。
// 任何响应都不含消息内容、提示词或模型输出。

/** 分组维度。day 按北京时间自然日（与供应商账单日一致，billing.md 第 7 节）。 */
/** v3.4：新增 hour（北京时间「YYYY-MM-DD HH」，趋势图按小时）。 */
export const AdminUsageDimension = z.enum([
  'user',
  'character',
  'model',
  'purpose',
  'upstream',
  'upstream_model',
  'day',
  'hour',
]);
export type AdminUsageDimension = z.infer<typeof AdminUsageDimension>;

export const AdminUsageCallStatus = z.enum(['succeeded', 'failed']);

/** 筛选条件（可组合，均为「且」）。时间为左闭右开区间 [from, to)，界面按北京时间换算，可精确到小时。 */
export const AdminUsageFilter = z.object({
  from: Timestamp,
  to: Timestamp,
  userIds: z.array(Id).min(1).max(50).optional(),
  characterIds: z.array(Id).min(1).max(50).optional(),
  modelKeys: z.array(ModelKey).min(1).max(50).optional(),
  purposes: z.array(ModelPurpose).min(1).optional(),
  conversationKind: z.enum(['direct', 'group']).optional(),
  billingOwner: BillingOwner.optional(),
  status: AdminUsageCallStatus.optional(),
  upstreamIds: z.array(Id).min(1).max(50).optional(),
  /** 是否有本地计量或估算的用量。与成本是否待核独立。 */
  estimated: z.boolean().optional(),
  costKnown: z.boolean().optional(),
});
export type AdminUsageFilter = z.infer<typeof AdminUsageFilter>;

/** Cache reads reported by the text provider. Ratios are fractions of 1. */
export const AdminUsageCacheReceipts = z.object({
  hitRate: z.number().min(0).max(1).nullable(),
  inputCoverage: z.number().min(0).max(1).nullable(),
  hitCalls: z.number().int().nonnegative(),
  zeroCalls: z.number().int().nonnegative(),
  missingCalls: z.number().int().nonnegative(),
  invalidCalls: z.number().int().nonnegative(),
  unrecordedCalls: z.number().int().nonnegative(),
  meanUncachedInputTokens: z.number().int().nonnegative().nullable(),
});
export type AdminUsageCacheReceipts = z.infer<typeof AdminUsageCacheReceipts>;

/** 一组调用的合计。金额为微元：charged = 用户被扣（售价），cost = 平台成本（成本价），absorbedCost = 失败调用由平台吸收的成本。 */
export const AdminUsageTotals = z.object({
  unknownCostCalls: z.number().int().nonnegative().optional(),
  uncertainCostMicros: z.number().int().nonnegative().optional(),
  calls: z.number().int().nonnegative(),
  failedCalls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  /** 3.24：缓存写入 token（5 分钟 + 1 小时；只有 Anthropic 原生协议会报告）。 */
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative(),
  /** 其中按估算得出的 token 数（上游没返回用量时），界面据此显示估算占比。 */
  estimatedTokens: z.number().int().nonnegative(),
  /** 含本地计量的多媒体调用。与 token 估算量分开汇总。 */
  estimatedCalls: z.number().int().nonnegative().optional(),
  chargedMicros: z.number().int().nonnegative(),
  costMicros: z.number().int().nonnegative(),
  absorbedCostMicros: z.number().int().nonnegative(),
  // ---- v3.4 用量监控 ----
  /** 用户扣除的积分（= chargedMicros ÷ 10,000）。 */
  chargedPoints: z.number().nonnegative().optional(),
  /** 平均耗时（毫秒，含失败调用）。 */
  avgLatencyMs: z.number().nonnegative().optional(),
  /** 失败率 0～1。 */
  failureRate: z.number().min(0).max(1).optional(),
  /** 缓存命中率 0～1 = 命中缓存的输入 token ÷（未命中 + 命中 + 缓存写入的输入 token）。 */
  cacheHitRate: z.number().min(0).max(1).optional(),
  /**
   * v3.6：理论可缓存占比 0～1 = 带「稳定开头」标记的调用里，稳定开头的估算 token ÷ 这些调用的全部输入 token
   * （个人角色场景使用共享前缀时带标记）。与 cacheHitRate 对照：命中率明显低于它，说明上游没吃到缓存（换了账号、开头被改动等）。
   */
  stablePrefixRate: z.number().min(0).max(1).optional(),
});
export type AdminUsageTotals = z.infer<typeof AdminUsageTotals>;

export const AdminUsageSummaryRequest = z.object({
  filter: AdminUsageFilter,
  /** 1～2 个分组维度，不能重复。 */
  groupBy: z
    .array(AdminUsageDimension)
    .min(1)
    .max(2)
    .refine((dims) => new Set(dims).size === dims.length, { message: '分组维度不能重复' }),
  /** key_asc：按分组键排序（趋势图用 day）；charged_desc：按用户扣费从高到低（「前 10 名」用）。 */
  sort: z.enum(['key_asc', 'charged_desc']).default('key_asc'),
  limit: z.number().int().min(1).max(1000).default(200),
  includeCacheReceipts: z.boolean().optional(),
});

const AdminUsageSummaryTotals = AdminUsageTotals.extend({
  cacheReceipts: AdminUsageCacheReceipts.optional(),
});

export const AdminUsageSummaryRow = AdminUsageSummaryTotals.extend({
  /** 与 groupBy 一一对应的键。upstream_model 返回供应商实际收到的模型名。 */
  keys: z.array(z.string()).min(1).max(2),
});

export const AdminUsageSummary = z.object({
  rows: z.array(AdminUsageSummaryRow),
  /** 整个筛选范围的合计（不受 limit 影响）。 */
  totals: AdminUsageSummaryTotals,
  /** 分组行数超过 limit 被截断。 */
  truncated: z.boolean(),
  /**
   * groupBy 含 user 时：用户 ID → 身份（昵称优先，其次登录名）。一次批量查询，不逐行查库；
   * 已注销的账号不出现在这里，界面按「已注销账号」显示。
   */
  userLabels: z.record(z.string(), AdminUserLabel).default({}),
});
export type AdminUsageSummary = z.infer<typeof AdminUsageSummary>;

/** 一次调用的明细（ADM-08 第 5 条）。没有任何内容字段。 */
export const AdminUsageRecord = z.object({
  ttsChars: z.number().int().nonnegative().optional(),
  asrSeconds: z.number().nonnegative().optional(),
  /** 已计入输出 token，其中的思考用量。 */
  reasoningTokens: z.number().int().nonnegative().optional(),
  /** 7.3：实时通话供应商分模态用量；历史未报告时缺省，不伪造为零。 */
  audioInputTokens: z.number().int().nonnegative().optional(),
  audioOutputTokens: z.number().int().nonnegative().optional(),
  costKnown: z.boolean().optional(),
  uncertainCostMicros: z.number().int().nonnegative().optional(),
  usageRecordId: Id,
  createdAt: Timestamp,
  /** 发起调用的用户；平台账户的调用为发起操作的管理员。 */
  userId: Id,
  /** 用户昵称与登录名（后台展示用，优先昵称）；账号已注销为 null。 */
  nickname: z.string().nullable().default(null),
  username: z.string().nullable().default(null),
  characterId: Id.nullable(),
  conversationKind: z.enum(['direct', 'group']).nullable(),
  /** 不认识的用途解析为 'unsupported'。 */
  purpose: tolerantEnum(ModelPurpose),
  billingOwner: BillingOwner,
  /**
   * 3.27：后台读取放宽（软删除键 `原键#deleted:<随机>`、没有厂商前缀的旧键），与模型目录同规则，
   * 见 `AdminModelKey`。`model_access.usage_records` 里有不符合公开正则的历史键，
   * 用严格的 `ModelKey` 会让整页明细一行都解析不出来。
   */
  modelKey: AdminModelKey,
  upstreamId: Id,
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  /** 3.24：缓存写入 token（5 分钟 / 1 小时）；只有 Anthropic 原生协议会报告。 */
  cacheWrite5mTokens: z.number().int().nonnegative().optional(),
  cacheWrite1hTokens: z.number().int().nonnegative().optional(),
  estimated: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  /** 首字耗时；非流式调用为 null。 */
  ttftMs: z.number().int().nonnegative().nullable(),
  status: AdminUsageCallStatus,
  /** 失败时的错误类别（网关内部错误码，不含上游原文）。 */
  errorCode: z.string().max(64).nullable(),
  retryCount: z.number().int().nonnegative(),
  chargedMicros: z.number().int().nonnegative(),
  costMicros: z.number().int().nonnegative(),
  absorbedCostMicros: z.number().int().nonnegative(),
  priceVersionId: Id.nullable(),
  /** 这次扣费动用了安全优先透支（billing.md 6.6 节）。 */
  safetyOverdraft: z.boolean(),
  /** v3.4：用户扣除的积分。 */
  chargedPoints: z.number().nonnegative().optional(),
  /** v3.4：实际调用的上游模型名。 */
  upstreamModelId: z.string().max(128).optional(),
  /** v3.6：这次请求「稳定开头」的估算 token 数；没有标记的调用为 null。 */
  stablePrefixTokens: z.number().int().nonnegative().nullable().optional(),
});
export type AdminUsageRecord = z.infer<typeof AdminUsageRecord>;

/** v3.4：用量看板概览（06-old-ui-spec 9.3）。 */
export const AdminUsageOverview = z.object({
  totals: AdminUsageTotals,
  /** 上一个等长时段的合计（「较昨日」）。 */
  previousTotals: AdminUsageTotals,
  accounts: z.object({
    total: z.number().int().nonnegative(),
    /** 启用、状态正常且不在暂停中的账号数。 */
    available: z.number().int().nonnegative(),
    /** 启用但状态异常或暂停中的账号数。 */
    abnormal: z.number().int().nonnegative(),
    disabled: z.number().int().nonnegative(),
  }),
  /** 最近 24 小时失败调用，按「账号 + 模型 + 错误类型」合并计数（最多 50 组，次数从多到少）。 */
  recentErrors: z.array(
    z.object({
      upstreamId: Id,
      /**
       * 3.43：后台只读历史，键同样放宽（软删除键 / 没有厂商前缀的旧键），与 `AdminUsageRecord` 一致，
       * 见 `AdminModelKey`。这里用严格的 `ModelKey` 会让整包概览解析失败、看板所有数字都不显示。
       * 请求体里的 `modelKeys` 筛选用 `ModelKey`（规范键 + `LEGACY_MODEL_KEY` 这一条历史键），能筛到旧键的调用记录。
       */
      modelKey: AdminModelKey,
      errorCode: z.string().max(64),
      count: z.number().int().positive(),
      lastAt: Timestamp,
    }),
  ),
});
export type AdminUsageOverview = z.infer<typeof AdminUsageOverview>;

/** 导出上限：一次最多导出的明细行数，超过时 truncated = true，请缩小筛选范围。 */
export const ADMIN_USAGE_EXPORT_MAX_ROWS = 50_000 as const;

export const ModelAccessAdminUsageEndpoints = {
  ...adminTaskEndpoints,
  usageSummary: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/usage/summary`,
    auth: 'admin',
    body: AdminUsageSummaryRequest,
    response: AdminUsageSummary,
    summary: '用量与费用汇总：按 1～2 个维度分组，筛选条件可组合（只读查询）',
  }),
  listUsageRecords: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/usage/records`,
    auth: 'admin',
    body: z.object({
      filter: AdminUsageFilter,
      cursor: z.string().optional(),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    response: cursorPage(AdminUsageRecord),
    summary: '逐次调用明细（按时间倒序，只读查询），不含任何内容',
  }),
  exportUsageRecords: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/usage/export`,
    auth: 'admin',
    body: z.object({ filter: AdminUsageFilter }),
    response: z.object({ items: z.array(AdminUsageRecord), truncated: z.boolean() }),
    summary:
      '导出明细（最多 ADMIN_USAGE_EXPORT_MAX_ROWS 行，管理后台转成 CSV）；每次导出写审计日志（ADM-08 第 6 条）',
  }),
  usageOverview: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/model/usage/overview`,
    auth: 'admin',
    body: z.object({
      from: Timestamp,
      to: Timestamp,
      upstreamIds: z.array(Id).min(1).max(50).optional(),
      modelKeys: z.array(ModelKey).min(1).max(50).optional(),
    }),
    response: AdminUsageOverview,
    summary:
      'v3.4：用量看板概览：汇总（调用、成功率、token、上游成本、用户扣除积分、平均耗时、缓存命中率）、上一时段对比、可用账号数、最近 24 小时错误（只读查询）',
  }),
} as const;
