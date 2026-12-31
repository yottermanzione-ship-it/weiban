/**
 * identity 模块的公开出口（R1：其他模块只能 import 这里）。说明见 docs/backend/identity.md。
 *
 * - IdentityModule：在 app.module.ts 装配。
 * - IDENTITY_READ_PORT：注入后得到契约 IdentityReadPort（读资料、通知设置、最近活跃时间）。
 * - IDENTITY_ACCOUNT_STATUS_PORT：注入后得到契约 IdentityAccountStatusPort（账号状态，契约 1.2）。
 * - IdentityCommands：命令行脚本用（创建管理员、重置密码等）。
 * - hashUserId：审计日志里代替用户 ID 的哈希（注销相关审计统一用它，security-and-privacy.md 5.1）。
 * 会话校验通过平台的 SESSION_VERIFIER 提供，业务模块不需要直接用。
 */
export { IdentityModule } from './identity.module.js';
export { IDENTITY_ADMIN_DIRECTORY_PORT } from './tokens.js';
export {
  IDENTITY_PREVIEW_TRIAL_PORT,
  IDENTITY_ACCOUNT_STATUS_PORT,
  IDENTITY_DIRECTORY_PORT,
  IDENTITY_READ_PORT,
  IDENTITY_SESSION_READ_PORT,
  IDENTITY_SETTINGS_WRITE_PORT,
  IDENTITY_USER_STATUS_PORT,
} from './tokens.js';
export { IdentityCommands, CommandError } from './application/commands.js';
export {
  AdminApiKeyService,
  AdminApiKeyError,
  type CreatedAdminApiKey,
  type AdminApiKeySummary,
} from './application/admin-api-keys.js';
export { isActiveMaintenanceAdmin } from './application/maintenance-admin.js';
export { hashUserId } from './application/user-hash.js';

/**
 * 会员（3.15 / 3.17）：
 * - IDENTITY_MEMBERSHIP_READ_PORT → 契约 IdentityMembershipReadPort。**统一「是否 PRO+」用它的 isProPlus(userId, tx?)**，
 *   各模块不要自己读 identity.memberships。
 * - IDENTITY_MEMBERSHIP_WRITE_PORT → 契约 IdentityMembershipWritePort（只给 billing 的开通订单用）。
 */
export { IDENTITY_MEMBERSHIP_READ_PORT, IDENTITY_MEMBERSHIP_WRITE_PORT } from './tokens.js';
export { IDENTITY_REGISTRATION_READ_PORT } from './tokens.js';
