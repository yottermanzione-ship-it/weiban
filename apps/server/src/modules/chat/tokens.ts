import type { DbTx } from '../../platform/index.js';

/** 契约 ChatReadPort（5.7 起每个读方法都有可选 tx，拿着事务时必须传，见 docs/backend/kernel.md「事务与端口」）。 */
export const CHAT_READ_PORT = Symbol('weiban.chat.read-port');
export const CHAT_REPLY_TRIGGER_READ_PORT = Symbol('weiban.chat.reply-trigger-read-port');
export const CHAT_PARTICIPANT_PORT = Symbol('weiban.chat.participant-port');
export const CHAT_ADMIN_PORT = Symbol('weiban.chat.admin-port');
export const CHAT_USER_PORT = Symbol('weiban.chat.user-port');
export const CHAT_NOTIFICATION_READ_PORT = Symbol('weiban.chat.notification-read-port');
export const CHAT_GROUP_READ_PORT = Symbol('weiban.chat.group-read-port');
export const CHAT_GROUP_ADMIN_PORT = Symbol('weiban.chat.group-admin-port');
/** 10-25：年度回忆用的只读聚合端口（只给数字/日期，不给正文）。 */
export const CHAT_RECAP_READ_PORT = Symbol('weiban.chat.recap-read-port');
/** 组合根将宠物归属检查绑定到 growth，避免 chat 依赖上层模块。 */
export const CHAT_PET_VISIT_READ = Symbol('weiban.chat.pet-visit-read');
export interface ChatPetVisitRead {
  getActivePetForVisit(
    userId: string,
    characterId: string,
    tx: DbTx,
  ): Promise<{ petId: string; name: string } | null>;
}
/**
 * 群聊需要的通讯录与名字查询（T-063）。chat 与 contacts / characters 同层且被它们 import，不能反向 import，
 * 由装配入口（app.module.ts）绑定实现（同 CHARACTER_CONTACT_ACCESS 的做法），chat 以可选注入使用。
 */
export const CHAT_GROUP_DIRECTORY = Symbol('weiban.chat.group-directory');
export interface ChatGroupDirectory {
  /** 角色是否在该用户通讯录中且为 active（SOC-03：只能拉通讯录里的角色）。 */
  isActiveContact(userId: string, characterId: string, tx?: unknown): Promise<boolean>;
  /** 用户看到的名字：备注优先，其次角色名；找不到为 null。 */
  displayName(userId: string, characterId: string, tx?: unknown): Promise<string | null>;
  /** 全局搜索可匹配的全部名称（本人备注 + 角色本名 + 生效微博昵称，去重）。可选，未提供时退回 displayName。 */
  searchableNames?(userId: string, characterId: string, tx?: unknown): Promise<string[]>;
}
