import type { Tx } from './common.js';
import type { AdminUserFilter, AdminUserSummary } from '../http/admin-users.js';

export interface IdentityAdminDirectoryPort {
  matchingIds(
    filter: AdminUserFilter,
    window?: { page: number; pageSize: number; oldest: boolean; sortByActivity?: boolean },
  ): Promise<{ ids: string[]; total: number }>;
  summariesFor(ids: string[]): Promise<AdminUserSummary[]>;
}
import type { NotificationSettings, Profile } from '../http/identity.js';
import type { UserStatus } from '../http/status.js';

/** 仅供隔离体验站。核对当前绑定，不向使用方暴露手机号或索引。 */
export interface IdentityPreviewTrialPort {
  /** 有事务时在调用方连接中复验并锁住绑定，直到本次授权完成。 */
  isVerifiedTester(userId: string, tx?: Tx): Promise<boolean>;
}

/** 提供方：identity。读取用户资料与设置。 */
export interface IdentityReadPort {
  getProfile(userId: string, tx?: Tx): Promise<Profile | null>;
  getNotificationSettings(userId: string, tx?: Tx): Promise<NotificationSettings | null>;
  /** 用户最近一次打开 App 的时间（用于 P-17 长期不活跃暂停推演）。 */
  getLastActiveAt(userId: string, tx?: Tx): Promise<string | null>;
  // v1.0：isAgeConfirmed 删除（PRD v1.2 取消年龄确认）。
}

/**
 * v1.2（T-024）：账号状态。active = 正常；deleting = 已申请注销、各模块正在删除。
 * 账号不存在（已删除或从未存在）时端口返回 null。
 */
export type AccountStatus = 'active' | 'deleting';

/**
 * v1.2（T-024）：账号状态端口。提供方：identity；任何模块可用。
 * 单独成一个接口（而不是并入 IdentityReadPort），是为了新增它不影响已有实现；
 * identity 可以让同一个服务同时实现两个接口，注入令牌由后端在 identity 的 index.ts 定义。
 */
export interface IdentityAccountStatusPort {
  /**
   * 订阅 identity.user_registered 等事件、要为用户**新建**数据的模块，写入前先确认账号仍是 active，
   * 避免事件迟到（晚于注销删除）时给已删除的账号留下残留数据（例：billing 建钱包、记注册赠送，billing.md 8.3 节）。
   */
  /** 可选调用方事务：同连接读取并锁定账号行，避免并发事务耗尽连接池。 */
  getAccountStatus(userId: string, tx?: Tx): Promise<AccountStatus | null>;
  /**
   * 3.22：账号是否被管理员封禁（批 E2）。封禁账号的后台任务（角色生态、主动消息、记忆整理等）一律跳过、不扣积分；
   * 模型网关在解析模型前统一判断。可选方法：旧实现不提供时按未封禁处理。
   */
  isBanned?(userId: string, transaction?: Tx): Promise<boolean>;
}

/** 后台展示用的账号身份：昵称优先，其次登录名；都为空时调用方显示用户 ID 短码。 */
export interface IdentityUserLabel {
  nickname: string | null;
  username: string | null;
}

/**
 * v1.3（T-026）：账号目录端口。提供方：identity；任何模块可用。
 * 同 IdentityAccountStatusPort，单独成接口，新增它不影响已有实现。
 */
export interface IdentityDirectoryPort {
  /**
   * 按用户 ID 批量取用户名（登录名，管理后台展示用；一次最多 500 个 ID，超过抛异常）。
   * 返回「用户 ID → 用户名」；不存在（已删除或从未存在）的 ID 不出现在结果里，调用方按「已注销」显示。
   * 只用于管理后台的展示与「按用户名搜索」（例：billing 的 AdminAccountSummary.username，billing.md 10.1 第 5 条）；
   * 调用方**不得**把用户名存进自己的表（避免复制别的模块的数据、注销时漏删）。
   */
  getUsernames(userIds: readonly string[]): Promise<Record<string, string>>;
  /**
   * 按用户 ID 批量取「昵称 + 登录名」（管理后台展示「这是谁」用；一次最多 500 个 ID，超过抛异常）。
   * 昵称来自 identity.profiles.nickname，没有时界面退回登录名，两者都没有才显示用户 ID 短码。
   * 返回「用户 ID → 身份标签」；不存在（已删除或从未存在）的 ID 不出现在结果里，调用方按「已注销」显示。
   * 与 getUsernames 一样只用于展示，调用方**不得**存进自己的表。
   */
  getUserLabels(userIds: readonly string[]): Promise<Record<string, IdentityUserLabel>>;
  /** 当前所有管理员（role = admin、账号 active）的用户 ID。push 给管理员发提醒时用（billing.md 8.4 节）。 */
  listAdminUserIds(tx?: Tx): Promise<string[]>;
}

/** identity提供：推送等后台任务校验绑定会话，不能靠历史登录或迟到解绑事件判定。 */
export interface IdentitySessionReadPort {
  /** 只认有效普通App会话及active账号；调用方事务锁住会话/账号，注销作废不能穿过提交。 */
  isActiveAppSession(userId: string, sessionId: string, tx?: Tx): Promise<boolean>;
}

/**
 * 3.1（积压 ⑰，T-072 遗留）：通知设置写端口。提供方：identity；调用方：ai-runtime（MED-07 来电询问点「可以」时）。
 * 单独成接口，新增它不影响已有实现。只开不关：关闭全局开关只能由用户在设置页操作（PATCH /me/notification-settings）。
 * 已是开启状态时什么都不做（幂等）；账号不存在或不是 active 时返回 false。
 * 成功打开后 identity 照常发 `settings.updated(section = notifications)` 更新，多端同步。
 */
export interface IdentitySettingsWritePort {
  enableProactiveCalls(userId: string, tx?: Tx): Promise<boolean>;
}

/**
 * 3.15（总对照表 Q11）：用户「我的状态」读取端口。提供方：identity；调用方：ai-runtime（私聊回复的动态结尾）。
 * 只返回未过期的状态；没有或已过期返回 null。单独成接口，新增它不影响已有实现。
 */
export interface UserStatusReadPort {
  getUserStatus(userId: string): Promise<UserStatus | null>;
}

/** 3.15：提供方identity；按服务端Clock计算档位，可加入调用方事务。 */
export interface IdentityMembershipReadPort {
  getMembership(userId: string, tx?: Tx): Promise<import('../http/membership.js').Membership>;
  /**
   * 3.17（会员 v5，16 号文档 §3）：统一「是否 PRO+」判断。记忆分档、角色生态、
   * QQ/微信接入、申请制作周次数等各模块只调这一个，不各自读会员表。
   * 按服务端 Clock 判断有效期；账号不存在或已停用返回 false（不抛错），后台任务可直接调用。
   */
  isProPlus(userId: string, tx?: Tx): Promise<boolean>;
}

/**
 * 3.17（会员 v5）：PRO+ 开通 / 续期写端口。提供方 identity；调用方 billing（管理员开通订单，与记订单、发赠送积分同一事务）。
 * 新到期时间 = max(当前时间, 原到期时间) + months 个自然月（会员可叠加续期）。写审计并发 profile_updated(membership)。
 * 账号不存在或已停用 → 抛 not_found。
 */
export interface IdentityMembershipWritePort {
  extendProPlus(
    input: { userId: string; months: number; operatorUserId: string | null },
    tx: Tx,
  ): Promise<{ startsAt: string; endsAt: string }>;
}

/**
 * 3.18（v5 批 B）：注册时间只读端口。提供方 identity；调用方 ai-runtime（新用户前 N 天按 PRO+ 记忆）。
 * 账号不存在或不是 active 返回 null。单独成接口，新增它不影响已有实现。
 */
export interface IdentityRegistrationReadPort {
  getRegisteredAt(userId: string, tx?: Tx): Promise<string | null>;
}
