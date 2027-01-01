/**
 * 微伴年度来信（2026-12）：年底由熟悉的角色以第一人称给用户写一封真诚的回顾信。
 *
 * 与既有「年度回忆」统计报告（http/recap.ts、GET /me/recap/pending）并存且完全兼容：
 * - 两者均面向真实注册时间严格大于一个自然月的全部用户（不限会员、不消耗积分、不使用 BYOK）；
 * - 年度统计与写信窗口按用户个人时区取 [max(当年 1-1 00:00, 注册时刻), min(触发时刻, 次年 1-1 00:00))，
 *   绝不含注册前与次年消息；
 * - 年度来信按 (userId, characterId, year) 严格隔离，由用户主动点按「给我写封信」后才经平台通道生成；
 * - 读取状态 / 邀请预览绝不调用模型、绝不扣费；用户拒绝为本年度不可撤销终态，拒绝后不再反复打扰；
 * - 重复点击幂等，失败可显式重试（次数受限）；已生成的历史来信在窗口关闭后本人仍可随时阅读。
 */
import { z } from 'zod';
import {
  API_PREFIX,
  ClientMsgId,
  Id,
  NoContent,
  TimeZone,
  Timestamp,
  defineEndpoint,
  tolerantEnum,
} from '../common.js';

/** 年底开放窗口（按用户本人时区的当地日历）：当年 12 月 25 日起至次年 1 月 15 日止。 */
export const ANNUAL_LETTER_OPEN_MONTH = 12 as const;
export const ANNUAL_LETTER_OPEN_DAY = 25 as const;
export const ANNUAL_LETTER_GRACE_END_MONTH = 1 as const;
export const ANNUAL_LETTER_GRACE_END_DAY = 15 as const;

export const AnnualLetterStatus = z.enum([
  'invited',
  'declined',
  'generating',
  'ready',
  'failed',
  'unavailable',
]);
export type AnnualLetterStatus = z.infer<typeof AnnualLetterStatus>;

export const AnnualLetterRelationshipSpan = z.enum(['short', 'medium', 'long']);
export type AnnualLetterRelationshipSpan = z.infer<typeof AnnualLetterRelationshipSpan>;

export const AnnualLetterEligibilityReason = z.enum([
  'ok',
  'outside_season',
  'registration_too_recent',
  /** @deprecated 保留兼容旧客户端枚举解析；年度来信已面向注册满一个自然月以上的全体用户开放，不再要求会员。 */
  'membership_required',
  'insufficient_history',
  'contact_inactive',
  'model_not_configured',
  'writer_unavailable',
]);
export type AnnualLetterEligibilityReason = z.infer<typeof AnnualLetterEligibilityReason>;

export const AnnualLetterFailureCode = z.enum([
  'insufficient_balance',
  'not_configured',
  'model_unavailable',
  'provider_unavailable',
  'content_rejected',
  'output_guard_rejected',
  'evidence_revoked',
  'attempt_limit_reached',
  'policy_denied',
  'unknown',
]);
export type AnnualLetterFailureCode = z.infer<typeof AnnualLetterFailureCode>;

/** 发起前的透明费用说明；点按前绝不冻结或扣费。 */
export const AnnualLetterCostEstimate = z.object({
  /** 实际会使用的模型标识（平台内部通道时不暴露用户模型，为 null）。 */
  modelKey: z.string().max(120).nullable(),
  /** 估算消耗用户积分（由平台承担，对符合条件的用户恒为 0）；无法估算时为 null。 */
  estimatedPoints: z.number().nonnegative().nullable(),
  /** 面向用户的明确费用与次数说明（如实写明由平台承担、不扣积分、次数上限与不点不生成）。 */
  disclosure: z.string().max(240),
  /** 恒为 true：服务端仅在用户显式确认点按后才发起调用。 */
  billedOnlyAfterConfirm: z.boolean(),
});
export type AnnualLetterCostEstimate = z.infer<typeof AnnualLetterCostEstimate>;

/** 第一阶段：符合角色口吻的主动邀请（纯确定性拼装，不调付费模型、不扣费、不提前剧透正文）。 */
export const AnnualLetterInvitation = z.object({
  year: z.number().int().min(2026).max(9999),
  characterId: Id,
  characterName: z.string().min(1).max(64),
  /** 角色第一人称自然邀请语（不含产品公告、AI/提示词/记忆库术语）。 */
  greeting: z.string().min(1).max(320),
  /** 主按钮文案，默认「给我写封信」。 */
  ctaLabel: z.string().min(1).max(24),
  /** 本年度不可撤销拒绝按钮文案，文案须指明目标年度。 */
  dismissLabel: z.string().min(1).max(24),
  relationshipSpan: tolerantEnum(AnnualLetterRelationshipSpan),
  /** 简短的时间口径说明（如短关系不宣称回顾全年）。 */
  evidenceNote: z.string().max(200),
  cost: AnnualLetterCostEstimate,
});
export type AnnualLetterInvitation = z.infer<typeof AnnualLetterInvitation>;

export const AnnualLetterEvidenceSummary = z.object({
  activeDays: z.number().int().nonnegative(),
  monthCount: z.number().int().nonnegative(),
  fragmentCount: z.number().int().nonnegative(),
});
export type AnnualLetterEvidenceSummary = z.infer<typeof AnnualLetterEvidenceSummary>;

/** 已生成的完整年度来信（按用户 DEK 加密存库，仅本人读取该角色时解封）。 */
export const AnnualLetter = z.object({
  letterId: Id,
  year: z.number().int().min(2026).max(9999),
  characterId: Id,
  characterName: z.string().min(1).max(64),
  /** 完整信件正文（只含角色来信本身，不含分析过程、评分或技术说明）。 */
  body: z.string().min(1).max(6000),
  windowStart: Timestamp,
  windowEnd: Timestamp,
  timeZone: TimeZone,
  cutoffNote: z.string().max(320),
  relationshipSpan: tolerantEnum(AnnualLetterRelationshipSpan),
  evidenceSummary: AnnualLetterEvidenceSummary,
  /** 本次生成实扣积分（无计费记录或 0 元测试线路时为 null 或 0）。 */
  chargedPoints: z.number().nonnegative().nullable(),
  modelKey: z.string().max(120).nullable(),
  generatedAt: Timestamp,
  readAt: Timestamp.nullable(),
});
export type AnnualLetter = z.infer<typeof AnnualLetter>;

/** 往年/历史来信列表项（保护历史来信，换年不覆盖）。 */
export const AnnualLetterHistoryItem = z.object({
  letterId: Id,
  year: z.number().int().min(2026).max(9999),
  characterId: Id,
  characterName: z.string().min(1).max(64),
  preview: z.string().max(120),
  relationshipSpan: tolerantEnum(AnnualLetterRelationshipSpan),
  generatedAt: Timestamp,
  readAt: Timestamp.nullable(),
});
export type AnnualLetterHistoryItem = z.infer<typeof AnnualLetterHistoryItem>;

export const AnnualLetterFailure = z.object({
  code: tolerantEnum(AnnualLetterFailureCode),
  message: z.string().max(240),
  retryable: z.boolean(),
  failedAt: Timestamp,
});
export type AnnualLetterFailure = z.infer<typeof AnnualLetterFailure>;

/** 单个角色的年度来信完整状态（只读查询与触发/拒绝后均返回此结构）。 */
export const AnnualLetterStateResponse = z.object({
  characterId: Id,
  /** 按服务器时钟 + 用户时区判定的目标年度（12 月 25–31 日为当年，1 月 1–15 日为上一年）。 */
  targetYear: z.number().int().min(2026).max(9999),
  timeZone: TimeZone,
  windowOpen: z.boolean(),
  status: tolerantEnum(AnnualLetterStatus),
  eligibilityReason: tolerantEnum(AnnualLetterEligibilityReason),
  /** 聊天页顶部是否应该出现轻量入口卡：用户拒绝后或已读完后恒为 false，避免反复打扰。 */
  showInChatPrompt: z.boolean(),
  /** 邀请与费用信息；窗口开放且有资格生成时提供，供聊天页邀请或详情页主动开启使用。 */
  invitation: AnnualLetterInvitation.nullable(),
  /** 目标年度已经写好的来信；未生成或失败时为 null。 */
  currentLetter: AnnualLetter.nullable(),
  /** 最近一次失败详情（支持重试）；非失败态为 null。 */
  failure: AnnualLetterFailure.nullable(),
  /** 本用户与本角色全部已生成的历史年度来信（按年份倒序，包含当前年度及往年）。 */
  pastLetters: z.array(AnnualLetterHistoryItem),
  cost: AnnualLetterCostEstimate.nullable(),
});
export type AnnualLetterStateResponse = z.infer<typeof AnnualLetterStateResponse>;

const CharacterParams = z.object({ characterId: Id });
const LetterParams = z.object({ characterId: Id, letterId: Id });

export const RequestAnnualLetterBody = z
  .object({
    /** 客户端生成的幂等编号；重复点击须复用或由服务端按 (user, character, year) 幂等收口。 */
    clientRequestId: ClientMsgId,
    /** 可选目标年度；不传时按服务端时钟与用户时区判定。不能提前请求未到年底的年份。 */
    year: z.number().int().min(2026).max(9999).optional(),
  })
  .strict();
export type RequestAnnualLetterBody = z.infer<typeof RequestAnnualLetterBody>;

export const DismissAnnualLetterBody = z
  .object({
    year: z.number().int().min(2026).max(9999).optional(),
  })
  .strict();
export type DismissAnnualLetterBody = z.infer<typeof DismissAnnualLetterBody>;

export const AnnualLetterEndpoints = {
  getState: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/characters/:characterId/annual-letter`,
    auth: 'user',
    params: CharacterParams,
    response: AnnualLetterStateResponse,
    summary:
      '查询我与该角色的年度来信状态、符合角色口吻的邀请与历史来信。严格只读：不调用模型、不生成、不扣费',
  }),
  request: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/characters/:characterId/annual-letter/request`,
    auth: 'user',
    params: CharacterParams,
    body: RequestAnnualLetterBody,
    response: AnnualLetterStateResponse,
    summary:
      '用户主动点按「给我写封信」后发起年度来信生成（面向注册满一个自然月以上的账号，平台承担不扣积分，幂等防重，失败可有限重试）',
  }),
  dismiss: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/characters/:characterId/annual-letter/dismiss`,
    auth: 'user',
    params: CharacterParams,
    body: DismissAnnualLetterBody,
    response: AnnualLetterStateResponse,
    summary: '永久拒绝本年度该角色的写信邀请（本年度不可撤销、幂等）；之后聊天页不再反复弹出打扰',
  }),
  getLetter: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/characters/:characterId/annual-letter/:letterId`,
    auth: 'user',
    params: LetterParams,
    response: z.object({ letter: AnnualLetter }),
    summary: '按来信 ID 读取本人与该角色的年度来信正文（含往年历史，窗口关闭后仍可读）',
  }),
  markRead: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/characters/:characterId/annual-letter/:letterId/read`,
    auth: 'user',
    params: LetterParams,
    response: NoContent,
    summary: '标记某封年度来信已读（幂等）',
  }),
} as const;
