/**
 * 我的资料（ACC-02）、全局通知与免打扰（ACC-03）、界面偏好（SVC-01 第 7 条），以及 IdentityReadPort。
 *
 * 修改规则（Q-001）：只改请求里出现的字段，没出现的保持原值，绝不补默认值。
 * 值与原来完全相同的修改不写库、不发事件（同一请求重复发送只生效一次）。
 * 有变化时在同一事务发布事件：identity.profile_updated / notification_settings_updated / preferences_updated；
 * realtime（D-L1-01）订阅后写 settings.updated，用户其他设备据此重新拉取。
 */
import { Inject, Injectable } from '@nestjs/common';
import type {
  AccountStatus,
  Tx,
  AppTheme,
  IdentityAccountStatusPort,
  IdentityDirectoryPort,
  IdentityReadPort,
  IdentitySettingsWritePort,
  IdentityUserLabel,
  NotificationSettings,
  Profile,
  UpdateProfileRequest,
  UpdateUserPreferencesRequest,
  UserPreferences,
  OnboardingGuideState,
  SyncOnboardingGuidesRequest,
  SyncOnboardingGuidesResponse,
  MediaReadPort,
  MediaSystemPort,
} from '@weiban/contracts';
import { OnboardingChapter, UpdateNotificationSettingsRequest, Username } from '@weiban/contracts';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import {
  AppError,
  AUDIT_LOG,
  type AuditLog,
  asDbTx,
  CLOCK,
  DATABASE,
  OUTBOX,
  type Clock,
  type Database,
  type DbTx,
  type Outbox,
} from '../../../platform/index.js';
import { isValidTimeZone } from '../domain/rules.js';
import { MEDIA_READ_PORT, MEDIA_SYSTEM_PORT } from '../../media/index.js';
import {
  notificationSettings,
  preferences,
  profiles,
  users,
  loginAliases,
} from '../infra/db/schema.js';

type ProfileRow = typeof profiles.$inferSelect;
type NotificationRow = typeof notificationSettings.$inferSelect;
type PreferencesRow = typeof preferences.$inferSelect;
export type UpdateNotificationSettings = z.infer<typeof UpdateNotificationSettingsRequest>;

/** 新账号的默认设置（ACC-03；主动来电默认关见 MED-07，允许拉群默认开见 SOC-06 第 4 条）。 */
export const DEFAULT_NOTIFICATION_SETTINGS = {
  proactiveMessagesEnabled: true,
  proactiveCallsEnabled: false,
  pushSoundEnabled: true,
  pushShowContent: true,
  dndEnabled: false,
  dndStart: '00:00',
  dndEnd: '08:00',
  allowCharacterGroupInvites: true,
} as const;

/** 新账号的默认主题（契约 UserPreferences：新账号为 green）。 */
export const DEFAULT_THEME: AppTheme = 'green';

export function toProfile(row: ProfileRow): Profile {
  return {
    nickname: row.nickname,
    avatarMediaId: row.avatarMediaId,
    momentsCoverMediaId: row.momentsCoverMediaId ?? null,
    birthday: row.birthday,
    gender: row.gender as Profile['gender'],
    city: row.city,
    about: row.about,
    nudgeSuffix: row.nudgeSuffix ?? null,
    timeZone: row.timeZone,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toNotificationSettings(row: NotificationRow): NotificationSettings {
  return {
    proactiveMessagesEnabled: row.proactiveMessagesEnabled,
    proactiveCallsEnabled: row.proactiveCallsEnabled,
    pushSoundEnabled: row.pushSoundEnabled,
    pushShowContent: row.pushShowContent,
    doNotDisturb: { enabled: row.dndEnabled, start: row.dndStart, end: row.dndEnd },
    allowCharacterGroupInvites: row.allowCharacterGroupInvites,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toPreferences(row: PreferencesRow): UserPreferences {
  return { theme: row.theme as AppTheme, updatedAt: row.updatedAt.toISOString() };
}

/** 契约字段名 → 本次是否真的变了。 */
function changedKeys<P extends object>(
  current: { [K in keyof P]: unknown },
  patch: P,
): Array<keyof P> {
  return (Object.keys(patch) as Array<keyof P>).filter(
    (key) =>
      patch[key] !== undefined && JSON.stringify(patch[key]) !== JSON.stringify(current[key]),
  );
}

@Injectable()
export class SettingsService
  implements
    IdentityReadPort,
    IdentityAccountStatusPort,
    IdentityDirectoryPort,
    IdentitySettingsWritePort
{
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(OUTBOX) private readonly outbox: Outbox,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(MEDIA_READ_PORT) private readonly media: MediaReadPort,
    @Inject(MEDIA_SYSTEM_PORT) private readonly mediaSystem: MediaSystemPort,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
  ) {}

  /** 注册时在同一事务写入资料、通知设置、界面偏好的默认值。 */
  async createDefaults(tx: DbTx, userId: string, timeZone: string): Promise<void> {
    const now = this.clock.now();
    await tx.db.insert(profiles).values({
      userId,
      nickname: null,
      avatarMediaId: null,
      birthday: null,
      gender: 'unspecified',
      city: null,
      about: null,
      timeZone,
      updatedAt: now,
    });
    await tx.db
      .insert(notificationSettings)
      .values({ userId, ...DEFAULT_NOTIFICATION_SETTINGS, updatedAt: now });
    await tx.db.insert(preferences).values({ userId, theme: DEFAULT_THEME, updatedAt: now });
  }

  // ---------- 资料 ----------

  private aliasValue(row: typeof users.$inferSelect) {
    return {
      username: row.currentAlias ?? row.username,
      nextChangeAt: row.aliasChangedAt
        ? new Date(row.aliasChangedAt.getTime() + 7 * 86400_000).toISOString()
        : null,
    };
  }
  async getAlias(userId: string) {
    const [row] = await this.database.db.select().from(users).where(eq(users.id, userId));
    if (!row || row.status !== 'active') throw new AppError('not_found', '账号不存在');
    return this.aliasValue(row);
  }
  async updateAlias(userId: string, username: string) {
    const parsed = Username.safeParse(username);
    if (!parsed.success) throw new AppError('bad_request', '微伴号格式不正确');
    const normalized = parsed.data.toLowerCase();
    return this.database.transaction(async (tx) => {
      const [row] = await tx.db.select().from(users).where(eq(users.id, userId)).for('update');
      if (!row || row.status !== 'active') throw new AppError('not_found', '账号不存在');
      if ((row.currentAlias ?? row.username).toLowerCase() === normalized)
        return this.aliasValue(row);
      const now = this.clock.now();
      const next = row.aliasChangedAt ? row.aliasChangedAt.getTime() + 7 * 86400_000 : 0;
      if (now.getTime() < next)
        throw new AppError('rate_limited', '每周只能修改一次微伴号', {
          status: 429,
          details: { nextChangeAt: new Date(next).toISOString() },
        });
      // Reserve original name too, including accounts introduced by an older CLI/import path.
      await tx.db
        .insert(loginAliases)
        .values({ alias: row.username.toLowerCase(), userId, createdAt: row.createdAt })
        .onConflictDoNothing();
      const [legacy] = await tx.db
        .select({ id: users.id })
        .from(users)
        .where(sql`lower(${users.username}) = ${normalized}`)
        .limit(1);
      if (legacy && legacy.id !== userId) throw new AppError('username_taken', '微伴号已被占用');
      await tx.db
        .insert(loginAliases)
        .values({ alias: normalized, userId, createdAt: now })
        .onConflictDoNothing();
      const [owner] = await tx.db
        .select()
        .from(loginAliases)
        .where(eq(loginAliases.alias, normalized));
      if (owner?.userId !== userId) throw new AppError('username_taken', '微伴号已被占用');
      const [updated] = await tx.db
        .update(users)
        .set({ currentAlias: parsed.data, aliasChangedAt: now, updatedAt: now })
        .where(eq(users.id, userId))
        .returning();
      await this.audit.record(
        {
          module: 'identity',
          action: 'alias.updated',
          actorType: 'user',
          actorId: userId,
          targetType: 'user',
          targetId: userId,
          // 记录改过哪个字段即可；账号名留在身份表，不复制到长期审计。
          details: { changedFields: ['username'] },
        },
        tx,
      );
      await this.outbox.publish(tx, 'identity.profile_updated', 'identity', {
        userId,
        changedFields: ['username'],
      });
      return this.aliasValue(updated!);
    });
  }

  async getProfile(userId: string, input?: Tx): Promise<Profile | null> {
    const [row] = await (input ? asDbTx(input).db : this.database.db)
      .select()
      .from(profiles)
      .where(eq(profiles.userId, userId));
    return row ? toProfile(row) : null;
  }

  async requireProfile(userId: string): Promise<Profile> {
    const profile = await this.getProfile(userId);
    if (!profile) throw new AppError('not_found', '账号不存在');
    return profile;
  }

  async updateProfile(userId: string, input: UpdateProfileRequest): Promise<Profile> {
    // 3.27（H1）：拍一拍后缀去掉首尾空白，空字符串按「不显示」（null）存。
    const patch: UpdateProfileRequest =
      input.nudgeSuffix === undefined
        ? input
        : { ...input, nudgeSuffix: input.nudgeSuffix?.trim() || null };
    if (patch.avatarMediaId) {
      const avatar = await this.media.getMedia(userId, patch.avatarMediaId);
      if (avatar.purpose !== 'user_avatar')
        throw new AppError('bad_request', '请使用自己的头像图片', { status: 422 });
    }
    if (patch.timeZone !== undefined && !isValidTimeZone(patch.timeZone)) {
      throw invalidTimeZone('timeZone');
    }
    return this.database.transaction(async (tx) => {
      const [row] = await tx.db
        .select()
        .from(profiles)
        .where(eq(profiles.userId, userId))
        .for('update');
      if (!row) throw new AppError('not_found', '账号不存在');
      if (
        patch.momentsCoverMediaId &&
        !(await this.mediaSystem.canUse(userId, patch.momentsCoverMediaId, ['moments_cover'], tx))
      )
        throw new AppError('bad_request', '请使用本人上传的朋友圈封面');
      const current = toProfile(row);
      const changed = changedKeys(current, patch);
      if (changed.length === 0) return current;
      const set: Partial<ProfileRow> = { updatedAt: this.clock.now() };
      for (const key of changed) Object.assign(set, { [key]: patch[key] });
      const [updated] = await tx.db
        .update(profiles)
        .set(set)
        .where(eq(profiles.userId, userId))
        .returning();
      if (changed.includes('momentsCoverMediaId') && row.momentsCoverMediaId) {
        const [used] = await tx.db
          .select({ userId: profiles.userId })
          .from(profiles)
          .where(eq(profiles.momentsCoverMediaId, row.momentsCoverMediaId))
          .limit(1);
        if (!used) await this.mediaSystem.deleteObject(row.momentsCoverMediaId, tx);
      }
      await this.outbox.publish(tx, 'identity.profile_updated', 'identity', {
        userId,
        changedFields: changed.map(String),
      });
      return toProfile(updated as ProfileRow);
    });
  }

  // ---------- 通知设置 ----------

  async getNotificationSettings(userId: string, input?: Tx): Promise<NotificationSettings | null> {
    const [row] = await (input ? asDbTx(input).db : this.database.db)
      .select()
      .from(notificationSettings)
      .where(eq(notificationSettings.userId, userId));
    return row ? toNotificationSettings(row) : null;
  }

  async requireNotificationSettings(userId: string): Promise<NotificationSettings> {
    const settings = await this.getNotificationSettings(userId);
    if (!settings) throw new AppError('not_found', '账号不存在');
    return settings;
  }

  async updateNotificationSettings(
    userId: string,
    patch: UpdateNotificationSettings,
  ): Promise<NotificationSettings> {
    return this.database.transaction(async (tx) => {
      const [row] = await tx.db
        .select()
        .from(notificationSettings)
        .where(eq(notificationSettings.userId, userId))
        .for('update');
      if (!row) throw new AppError('not_found', '账号不存在');
      const current = toNotificationSettings(row);
      const changed = changedKeys(current, patch);
      if (changed.length === 0) return current;
      const set: Partial<NotificationRow> = { updatedAt: this.clock.now() };
      for (const key of changed) {
        if (key === 'doNotDisturb' && patch.doNotDisturb) {
          set.dndEnabled = patch.doNotDisturb.enabled;
          set.dndStart = patch.doNotDisturb.start;
          set.dndEnd = patch.doNotDisturb.end;
        } else {
          Object.assign(set, { [key]: patch[key] });
        }
      }
      const [updated] = await tx.db
        .update(notificationSettings)
        .set(set)
        .where(eq(notificationSettings.userId, userId))
        .returning();
      await this.outbox.publish(tx, 'identity.notification_settings_updated', 'identity', {
        userId,
      });
      return toNotificationSettings(updated as NotificationRow);
    });
  }

  /**
   * 契约 3.1 IdentitySettingsWritePort：只开不关的全局来电开关（MED-07 来电询问点「可以」）。
   * 已开启时什么都不做；账号不存在或非 active 返回 false。打开时发 notification_settings_updated（→ settings.updated）。
   */
  async enableProactiveCalls(userId: string, transaction?: Tx): Promise<boolean> {
    const run = async (tx: DbTx): Promise<boolean> => {
      const [account] = await tx.db
        .select({ status: users.status })
        .from(users)
        .where(eq(users.id, userId))
        .for('share');
      if (!account || account.status !== 'active') return false;
      const [row] = await tx.db
        .select()
        .from(notificationSettings)
        .where(eq(notificationSettings.userId, userId))
        .for('update');
      if (!row) return false;
      if (row.proactiveCallsEnabled) return true;
      await tx.db
        .update(notificationSettings)
        .set({ proactiveCallsEnabled: true, updatedAt: this.clock.now() })
        .where(eq(notificationSettings.userId, userId));
      await this.outbox.publish(tx, 'identity.notification_settings_updated', 'identity', {
        userId,
      });
      return true;
    };
    if (transaction) return run(asDbTx(transaction));
    return this.database.transaction(run);
  }

  // ---------- 界面偏好 ----------

  async getOnboardingGuides(userId: string): Promise<OnboardingGuideState> {
    const [row] = await this.database.db
      .select({ seen: preferences.guideSeen })
      .from(preferences)
      .where(eq(preferences.userId, userId));
    if (!row) throw new AppError('not_found', '账号不存在');
    return { seen: OnboardingChapter.array().parse(row.seen) };
  }

  async syncOnboardingGuides(
    userId: string,
    input: SyncOnboardingGuidesRequest,
  ): Promise<SyncOnboardingGuidesResponse> {
    return this.database.transaction(async (tx) => {
      const [user] = await tx.db
        .select({ status: users.status })
        .from(users)
        .where(eq(users.id, userId))
        .for('update');
      if (!user || user.status !== 'active') throw new AppError('not_found', '账号不存在');
      const [row] = await tx.db
        .select({ seen: preferences.guideSeen })
        .from(preferences)
        .where(eq(preferences.userId, userId))
        .for('update');
      if (!row) throw new AppError('not_found', '账号不存在');
      const current = OnboardingChapter.array().parse(row.seen);
      const imported = [...new Set([...current, ...input.seen])];
      const claimed = !!input.claim && !imported.includes(input.claim);
      const seen = input.claim ? [...new Set([...imported, input.claim])] : imported;
      if (seen.length !== current.length) {
        await tx.db
          .update(preferences)
          .set({ guideSeen: seen, updatedAt: this.clock.now() })
          .where(eq(preferences.userId, userId));
        await this.outbox.publish(tx, 'identity.preferences_updated', 'identity', { userId });
      }
      return { seen, claimed };
    });
  }

  async getPreferences(userId: string): Promise<UserPreferences> {
    const [row] = await this.database.db
      .select()
      .from(preferences)
      .where(eq(preferences.userId, userId));
    if (!row) throw new AppError('not_found', '账号不存在');
    return toPreferences(row);
  }

  async updatePreferences(
    userId: string,
    patch: UpdateUserPreferencesRequest,
  ): Promise<UserPreferences> {
    return this.database.transaction(async (tx) => {
      const [row] = await tx.db
        .select()
        .from(preferences)
        .where(eq(preferences.userId, userId))
        .for('update');
      if (!row) throw new AppError('not_found', '账号不存在');
      const current = toPreferences(row);
      const changed = changedKeys(current, patch);
      if (changed.length === 0) return current;
      const [updated] = await tx.db
        .update(preferences)
        .set({ ...(patch.theme ? { theme: patch.theme } : {}), updatedAt: this.clock.now() })
        .where(eq(preferences.userId, userId))
        .returning();
      // realtime（D-L1-01）订阅后写 settings.updated(section = preferences)，其他设备重新拉取
      await this.outbox.publish(tx, 'identity.preferences_updated', 'identity', { userId });
      return toPreferences(updated as PreferencesRow);
    });
  }

  // ---------- IdentityReadPort ----------

  async getLastActiveAt(userId: string, tx?: Tx): Promise<string | null> {
    const [row] = await (tx ? asDbTx(tx).db : this.database.db)
      .select({ lastActiveAt: users.lastActiveAt })
      .from(users)
      .where(eq(users.id, userId));
    return row?.lastActiveAt?.toISOString() ?? null;
  }

  // ---------- IdentityAccountStatusPort（契约 1.2） ----------

  /** 账号状态：active / deleting；账号不存在（已删除或从未存在）返回 null。 */
  /** 3.22：账号是否被管理员封禁（批 E2 的 banned_at）。模型网关据此跳过封禁账号的一切用户付费调用。 */
  async isBanned(userId: string, transaction?: Tx): Promise<boolean> {
    const db = transaction ? asDbTx(transaction).db : this.database.db;
    const query = db.select({ bannedAt: users.bannedAt }).from(users).where(eq(users.id, userId));
    const [row] = await (transaction ? query.for('share') : query);
    return !!row?.bannedAt;
  }

  async getAccountStatus(userId: string, transaction?: Tx): Promise<AccountStatus | null> {
    const db = transaction ? asDbTx(transaction).db : this.database.db;
    const query = db.select({ status: users.status }).from(users).where(eq(users.id, userId));
    const [row] = await (transaction ? query.for('share') : query);
    return (row?.status as AccountStatus | undefined) ?? null;
  }

  async getUsernames(userIds: readonly string[]): Promise<Record<string, string>> {
    if (userIds.length > 500) throw new AppError('bad_request', '一次最多查询 500 个用户 ID');
    if (userIds.length === 0) return {};
    const rows = await this.database.db
      .select({
        id: users.id,
        username: sql<string>`coalesce(${users.currentAlias}, ${users.username})`,
      })
      .from(users)
      .where(inArray(users.id, [...new Set(userIds)]));
    return Object.fromEntries(rows.map((row) => [row.id, row.username]));
  }

  /** 后台展示「这是谁」：一次联表查询昵称与登录名，不逐行查库。 */
  async getUserLabels(userIds: readonly string[]): Promise<Record<string, IdentityUserLabel>> {
    if (userIds.length > 500) throw new AppError('bad_request', '一次最多查询 500 个用户 ID');
    const ids = [...new Set(userIds)];
    if (ids.length === 0) return {};
    const rows = await this.database.db
      .select({
        id: users.id,
        username: sql<string>`coalesce(${users.currentAlias}, ${users.username})`,
        nickname: profiles.nickname,
      })
      .from(users)
      .leftJoin(profiles, eq(profiles.userId, users.id))
      .where(inArray(users.id, ids));
    return Object.fromEntries(
      rows.map((row) => [
        row.id,
        { nickname: row.nickname ?? null, username: row.username } satisfies IdentityUserLabel,
      ]),
    );
  }

  async listAdminUserIds(input?: Tx): Promise<string[]> {
    const rows = await (input ? asDbTx(input).db : this.database.db)
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.role, 'admin'), eq(users.status, 'active')))
      .orderBy(asc(users.id));
    return rows.map((row) => row.id);
  }
}

export function invalidTimeZone(path: string): AppError {
  return new AppError('bad_request', '请求参数不正确', {
    details: { issues: [{ path, message: '不是有效的 IANA 时区名' }] },
  });
}
