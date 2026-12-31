/** identity 对外提供的注入令牌（从 index.ts 导出）。 */

/** 契约 IdentityReadPort 的实现：读资料、通知设置、最近活跃时间。 */
export const IDENTITY_READ_PORT = Symbol('weiban.identity.read-port');

/** 管理端按 ID 查询用户名及当前管理员。 */
export const IDENTITY_DIRECTORY_PORT = Symbol('weiban.identity.directory-port');

/**
 * 契约 IdentityAccountStatusPort（1.2）的实现：账号是否 active / deleting / 不存在。
 * 订阅注册等事件、要为用户新建数据的模块，写入前先确认账号仍是 active（billing.md 8.3）。
 */
export const IDENTITY_ACCOUNT_STATUS_PORT = Symbol('weiban.identity.account-status-port');

export const IDENTITY_SESSION_READ_PORT = Symbol('weiban.identity.session-read-port');

/** 契约 3.1 IdentitySettingsWritePort：只开不关的全局来电开关（调用方 ai-runtime）。 */
export const IDENTITY_SETTINGS_WRITE_PORT = Symbol('weiban.identity.settings-write-port');

/** 契约 3.15 UserStatusReadPort：我的状态（调用方 ai-runtime）。 */
export const IDENTITY_USER_STATUS_PORT = Symbol('weiban.identity.user-status-port');

export const IDENTITY_MEMBERSHIP_READ_PORT = Symbol('identity.membership.read');
/** 3.17：PRO+ 开通 / 续期写端口（契约 IdentityMembershipWritePort），调用方 billing。 */
export const IDENTITY_MEMBERSHIP_WRITE_PORT = Symbol('identity.membership.write');

/** 契约 3.18 IdentityRegistrationReadPort：注册时间（调用方 ai-runtime，v5 批 B）。 */
export const IDENTITY_REGISTRATION_READ_PORT = Symbol('weiban.identity.registration-read-port');
export const IDENTITY_PREVIEW_TRIAL_PORT = Symbol('weiban.identity.preview-trial');
export const IDENTITY_ADMIN_DIRECTORY_PORT = Symbol('identity.admin_directory');
