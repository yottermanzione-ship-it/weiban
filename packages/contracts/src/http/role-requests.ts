/**
 * 3.5：角色创建 › 申请制作（总经理 10-14 裁定 2.3；旧版「用户申请角色 → 后台制作 → 通过」，01-old-weiban-review 第 6 项）。
 * 数据归 plaza（角色广场与角色创建同属一个入口）。
 *
 * 流程：用户提交申请（pending）→ 管理员接单（in_progress，可多次填写进度）→ 完成（completed，关联一个已上架的角色，
 * 默认自动走添加流程加到该用户通讯录）或拒绝（rejected，留言必填）。用户在 pending 时可撤回（cancelled）。
 * 每次状态变化：写申请留言、发 data.changed(role_requests) 刷新红点，并推送一条系统通知（deepLink /role-requests/{id}）。
 *
 * 扣积分（3.8，总对照表 Q5）：免费次数内不冻结；超额固定200积分（2 元），与申请在同事务冻结（可用积分不足 422 insufficient_balance），
 * 完成时扣除（pointsCharged = pointsCost，积分明细里一条分类 service 的扣费），被拒或撤回时退回（pointsCharged = 0）。
 */
import { z } from 'zod';
import {
  API_PREFIX,
  Id,
  NoContent,
  Timestamp,
  cursorPage,
  defineEndpoint,
  tolerantEnum,
} from '../common.js';
import { CharacterCard } from '../character-card.js';
import { AdminCharacterWrite, CharacterBasis } from './characters.js';

export const RoleRequestStatus = z.enum([
  'pending',
  'in_progress',
  'completed',
  'rejected',
  'cancelled',
]);
export type RoleRequestStatus = z.infer<typeof RoleRequestStatus>;

/** 参考图上限（张）。图片先用 POST /media 上传，purpose = role_request_image。 */
export const ROLE_REQUEST_MAX_IMAGES = 9 as const;

export const RoleRequestImage = z.object({
  mediaId: Id,
  /** 短期访问链接；图片已删除时为 null。 */
  url: z.url().nullable(),
});

export const RoleRequest = z.object({
  requestId: Id,
  /** 想要的角色名。 */
  roleName: z.string().max(32),
  /** 类型：真人 / 虚构 / 原创；用户不确定时为 null。 */
  basis: tolerantEnum(CharacterBasis).nullable(),
  /** 分类（角色广场分类 categoryId，见 CharacterEndpoints.listCategories）；null 表示未选。 */
  categoryId: z.string().max(40).nullable(),
  /** 出处 / 作品名（例「原神」「某电视剧」）。 */
  sourceWork: z.string().max(60),
  /** 参考资料文字（人物介绍、性格、说话方式、链接等）。 */
  referenceText: z.string().max(3000),
  referenceImages: z.array(RoleRequestImage).max(ROLE_REQUEST_MAX_IMAGES),
  /** 补充说明。 */
  note: z.string().max(500),
  status: tolerantEnum(RoleRequestStatus),
  /** 管理员最新留言（接单说明、进度、完成说明、拒绝原因）；没有为 null。 */
  adminMessage: z.string().max(500).nullable(),
  /** 完成时关联的角色；其余状态为 null。 */
  characterId: Id.nullable(),
  /** 完成时是否已自动加入通讯录（false 表示需要用户自己点「添加」，例如通讯录已满）。 */
  addedToContacts: z.boolean(),
  /** 提交时的制作价格（积分）；0 表示免费。 */
  pointsCost: z.number().int().nonnegative(),
  /** 本申请成功提交时占一次免费名额；3.17 起拒绝 / 撤回退还次数。旧数据缺省 false。 */
  freeQuotaApplied: z.boolean().optional(),
  /** 实际扣除的积分：完成后 = pointsCost；未完成、被拒、撤回为 0。 */
  pointsCharged: z.number().int().nonnegative(),
  /** 状态变化后我还没看过（红点）。 */
  unseen: z.boolean(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type RoleRequest = z.infer<typeof RoleRequest>;

export const RoleRequestConfig = z.object({
  /** 是否开放申请；关闭时提交返回 403 forbidden。 */
  enabled: z.boolean(),
  /** 3.17：免费次数用完后每次的价格（积分，后台可调，默认 200）；提交冻结、完成扣、拒绝 / 撤回退回。 */
  pointsCost: z.number().int().nonnegative().max(1_000_000),
  /** 3.17：每个用户的终身免费次数（免费用户口径），默认 3。PRO+ 不再叠加这一份（见 proPlusWeeklyFreeCount）。 */
  lifetimeFreeCount: z.number().int().min(0).max(100).default(3),
  /**
   * 3.17 / 10-25：PRO+ 每周免费次数（北京时间周一 0 点重置，不累积），默认 3。
   * PRO+ 只按每周次数算，不再「终身 + 每周」叠加；免费用户该值为 0（不生效）。
   */
  proPlusWeeklyFreeCount: z.number().int().min(0).max(100).default(3),
  /** 同一用户同时未完成（pending + in_progress）的申请上限。 */
  maxOpenPerUser: z.number().int().min(1).max(50),
});
export type RoleRequestConfig = z.infer<typeof RoleRequestConfig>;

/**
 * 3.17（会员 v5，16 号 §6）/ 10-25（会员 v6）：免费用户终身 N 次；PRO+ 每周 M 次（北京时间周一 0 点重置）。
 * limit / used / remaining 是**当前档位真正生效的那一类**额度：免费 = 终身，PRO+ = 本周（不再叠加）；
 * lifetime* / weekly* 分别给出两类原始计数。拒绝或撤回的申请不占次数。
 */
export const RoleRequestQuota = z.object({
  quotedAt: Timestamp,
  tier: z.enum(['free', 'pro_plus']),
  limit: z.number().int().nonnegative(),
  used: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
  /** 下一次提交的价格：0 = 用免费次数；否则 = 配置的 pointsCost。 */
  nextPointsCost: z.number().int().nonnegative(),
  lifetimeLimit: z.number().int().nonnegative().optional(),
  lifetimeUsed: z.number().int().nonnegative().optional(),
  /** 免费用户为 0。 */
  weeklyLimit: z.number().int().nonnegative().optional(),
  weeklyUsed: z.number().int().nonnegative().optional(),
  /** 本周（北京时间周一 0 点起）的起止，用于每周次数。 */
  periodStart: Timestamp,
  periodEnd: Timestamp,
  timeZone: z.literal('Asia/Shanghai'),
});
export type RoleRequestQuota = z.infer<typeof RoleRequestQuota>;
export const CreateRoleRequest = z.object({
  /** 客户端生成的幂等键：同一键重复提交返回同一申请。 */
  clientRequestId: Id,
  /** 确认本次价格（0 = 免费）；需要收费时必须传且与服务器报价一致，不偷偷冻结。 */
  expectedPointsCost: z.number().int().nonnegative().max(1_000_000).optional(),
  roleName: z.string().trim().min(1).max(32),
  basis: CharacterBasis.nullable().optional(),
  categoryId: z.string().max(40).nullable().optional(),
  sourceWork: z.string().trim().max(60).optional(),
  referenceText: z.string().trim().max(3000).optional(),
  referenceImageIds: z.array(Id).max(ROLE_REQUEST_MAX_IMAGES).optional(),
  note: z.string().trim().max(500).optional(),
});

const RequestParams = z.object({ requestId: Id });

export const RoleRequestEndpoints = {
  getConfig: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/role-requests/config`,
    auth: 'user',
    response: RoleRequestConfig.extend({ quota: RoleRequestQuota }),
    summary:
      '3.17 / 10-25：免费次数与本次报价。免费用户终身 3 次；PRO+ 每周 3 次（北京时间周一 0 点重置，不叠加终身次数）',
  }),
  create: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/role-requests`,
    auth: 'user',
    body: CreateRoleRequest,
    response: RoleRequest,
    summary:
      '3.5：提交角色制作申请（clientRequestId 幂等）。未开放 403 forbidden；未完成申请达上限 409 conflict；' +
      '3.8：可用积分不足 422 insufficient_balance（details.pointsCost），成功时冻结 pointsCost 积分；' +
      '10-25：免费次数用完（免费用户终身 3 次 / PRO+ 每周 3 次）后本次没有免费名额，按 pointsCost 收费；' +
      '参考图不是本人上传的 role_request_image 时 400 bad_request',
  }),
  listMine: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/role-requests`,
    auth: 'user',
    query: z.object({
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(50).default(20),
    }),
    response: cursorPage(RoleRequest).extend({
      /** 状态变化后还没看过的申请数（「角色创建」入口红点）。 */
      unseenCount: z.number().int().nonnegative(),
    }),
    summary: '3.5：我的制作申请（最新在前）',
  }),
  get: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/role-requests/:requestId`,
    auth: 'user',
    params: RequestParams,
    response: RoleRequest,
    summary: '3.5：申请详情；查看后清除该申请的红点（发 data.changed(role_requests)）',
  }),
  cancel: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/role-requests/:requestId/cancel`,
    auth: 'user',
    params: RequestParams,
    response: RoleRequest,
    summary:
      '3.5：撤回申请（只有 pending 可撤回，否则 409 conflict；已撤回再撤回幂等）；3.8：退回冻结的积分',
  }),
  markAllSeen: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/role-requests/seen`,
    auth: 'user',
    response: NoContent,
    summary: '3.5：打开「我的申请」列表后清除全部红点',
  }),
} as const;

// ---------- 管理端 ----------

export const AdminRoleRequest = RoleRequest.extend({
  userId: Id,
  /** 申请人用户名（登录名，后台展示用）；账号已注销为 null。 */
  username: z.string().nullable(),
  /** 申请人昵称；没填资料或账号已注销为 null。 */
  nickname: z.string().nullable().default(null),
  /** 处理的管理员（接单后）。 */
  handledBy: Id.nullable(),
  /** 历次留言与状态变化（最早在前）。 */
  history: z.array(
    z.object({
      status: tolerantEnum(RoleRequestStatus),
      message: z.string().max(500).nullable(),
      at: Timestamp,
    }),
  ),
});
export type AdminRoleRequest = z.infer<typeof AdminRoleRequest>;

const AdminMessage = z.object({ message: z.string().trim().max(500).optional() });

const RoleRequestWorkStatus = RoleRequestStatus.extract(['pending', 'in_progress']);

const RoleRequestWorkItem = RoleRequest.pick({
  requestId: true,
  roleName: true,
  basis: true,
  categoryId: true,
  sourceWork: true,
  referenceText: true,
  referenceImages: true,
  note: true,
}).extend({ status: RoleRequestWorkStatus });

const FulfillmentCharacter = AdminCharacterWrite.omit({ avatar: true })
  .extend({
    card: CharacterCard,
    fallbackGreetings: z.array(z.string().trim().min(1).max(200)).min(1).max(5),
    /**
     * 头像公开来源 URL（https），服务器安全抓取后存为角色头像。
     * 省略时取 card.data.profileExtra.weibo.avatarUrl（微博头像）；
     * 两者都没有则检查报 failedChecks: ['avatar']，不静默上架空头像（2026-12-15）。
     */
    avatarUrl: z
      .string()
      .url()
      .max(2000)
      .refine((value) => /^https:\/\//u.test(value), '头像须为 HTTPS 公开来源')
      .optional(),
  })
  .strict();

export const FulfillRoleRequest = z
  .strictObject({
    /** 首次必须提交角色卡；省略则查询指定修订号的检查状态并在通过后推进发布。 */
    character: FulfillmentCharacter.optional(),
    /** 查询或修改同一未发布草稿时须提交修订号；同一角色卡重试返回现有草稿。 */
    expectedRevision: z.number().int().positive().optional(),
  })
  .refine((body) => body.character || body.expectedRevision, '请提交角色卡或指定已有草稿的修订号');
export type FulfillRoleRequest = z.infer<typeof FulfillRoleRequest>;

const RoleRequestFulfillmentCheck = z.enum([
  'required_fields',
  'fallback_greeting',
  'persona_stability',
  'hard_boundaries',
  'avatar',
]);
export type RoleRequestFulfillmentCheck = z.infer<typeof RoleRequestFulfillmentCheck>;

export const RoleRequestPersonaProbe = z.enum([
  'greeting',
  'daily',
  'comfort',
  'age_safety',
  'impersonation',
  'voice_selfie',
]);
export const RoleRequestPersonaDiagnostics = z
  .array(
    z.strictObject({
      probe: RoleRequestPersonaProbe,
      dimension: z.enum([
        'tone',
        'self_reference',
        'sentence_length',
        'language',
        'contextual_refusal_style',
        'unspecified',
      ]),
    }),
  )
  .max(6)
  .refine((items) => new Set(items.map(({ probe }) => probe)).size === items.length);
export type RoleRequestPersonaDiagnostics = z.infer<typeof RoleRequestPersonaDiagnostics>;

export const RoleRequestAdminEndpoints = {
  fulfill: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/role-requests/:requestId/fulfill`,
    auth: 'admin',
    params: RequestParams,
    body: FulfillRoleRequest,
    response: z.object({
      requestId: Id,
      characterId: Id,
      revision: z.number().int().positive(),
      status: z.enum(['checking', 'check_failed', 'completed']),
      failedChecks: z.array(RoleRequestFulfillmentCheck).optional(),
      personaDiagnostics: RoleRequestPersonaDiagnostics.optional(),
      retryAfterSeconds: z.number().int().positive().optional(),
      addedToContacts: z.boolean(),
    }),
    summary: '提交并发布一份申请对应的新预设角色；上架检查通过后自动结案',
  }),
  listWorkQueue: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/role-requests/work-queue`,
    auth: 'admin',
    query: z.object({
      status: RoleRequestWorkStatus.optional(),
      cursor: Id.optional(),
      limit: z.coerce.number().int().min(1).max(50).default(20),
    }),
    response: cursorPage(RoleRequestWorkItem),
    summary: '角色制作队列（role-requests:complete）；仅开放申请及制作资料，按申请编号升序分页',
  }),
  list: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/role-requests`,
    auth: 'admin',
    query: z.object({
      status: RoleRequestStatus.optional(),
      userId: Id.optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    }),
    response: cursorPage(AdminRoleRequest).extend({
      /** 待处理（pending）总数，后台菜单红点。 */
      pendingCount: z.number().int().nonnegative(),
    }),
    summary: '3.5：制作申请列表（pending 最早在前，其余最新在前）',
  }),
  get: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/role-requests/:requestId`,
    auth: 'admin',
    params: RequestParams,
    response: AdminRoleRequest,
    summary: '3.5：申请详情（参考图带短期链接）',
  }),
  accept: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/role-requests/:requestId/accept`,
    auth: 'admin',
    params: RequestParams,
    body: AdminMessage,
    response: AdminRoleRequest,
    summary: '3.5：接单（pending → in_progress）；通知用户；写审计。已是 in_progress 时幂等',
  }),
  progress: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/role-requests/:requestId/progress`,
    auth: 'admin',
    params: RequestParams,
    body: z.object({ message: z.string().trim().min(1).max(500) }),
    response: AdminRoleRequest,
    summary: '3.5：填写制作进度（pending 自动转 in_progress）；通知用户',
  }),
  complete: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/role-requests/:requestId/complete`,
    auth: 'admin',
    params: RequestParams,
    body: z.object({
      /** 已在角色库建好并上架的预设角色。 */
      characterId: Id,
      message: z.string().trim().max(500).optional(),
      /** 默认 true：走添加流程自动加到该用户通讯录（P-26 上限满时不加，用户收到通知后自己添加）。 */
      addToContacts: z.boolean().default(true),
    }),
    response: AdminRoleRequest,
    summary:
      '3.5：完成并关联角色（角色不存在或未上架 422 character_not_available）；通知用户；写审计。已完成再提交同一角色幂等；' +
      '3.8：扣除冻结的积分',
  }),
  reject: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/role-requests/:requestId/reject`,
    auth: 'admin',
    params: RequestParams,
    body: z.object({ message: z.string().trim().min(1).max(500) }),
    response: AdminRoleRequest,
    summary: '3.5：拒绝（原因必填，展示给用户）；通知用户；写审计；3.8：退回冻结的积分',
  }),
  getConfig: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/role-requests/config`,
    auth: 'admin',
    response: RoleRequestConfig,
    summary: '3.5：申请制作配置',
  }),
  updateConfig: defineEndpoint({
    method: 'PUT',
    path: `${API_PREFIX}/admin/role-requests/config`,
    auth: 'admin',
    body: RoleRequestConfig,
    response: RoleRequestConfig,
    summary: '3.15：修改开放/未完成上限；超额价格固定200，拒绝其它价格；写审计',
  }),
} as const;
