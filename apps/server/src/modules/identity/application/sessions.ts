/**
 * 设备会话：创建、校验（平台鉴权守卫通过 SESSION_VERIFIER 调用）、列表、作废。
 *
 * - 令牌原文只在创建时返回一次；库里只存 SHA-256（ADR-0006）。
 * - 普通会话 90 天滑动续期；管理会话 12 小时，不续期。
 * - 作废 = 删除整行，并在同一事务发布 identity.session_revoked（push 删推送设备、realtime 断开连接）。
 */
import { Inject, Injectable } from '@nestjs/common';
import {
  Id,
  type AuthLevel,
  type DeviceInfo,
  type SessionKind,
  type SessionSummary,
  type IdentitySessionReadPort,
  type Tx,
} from '@weiban/contracts';
import { and, desc, eq, gt, lte, sql } from 'drizzle-orm';
import {
  AppError,
  CLOCK,
  DATABASE,
  LOGGER,
  OUTBOX,
  newId,
  asDbTx,
  parseContract,
  type AuthPrincipal,
  type Clock,
  type Database,
  type DbTx,
  type Logger,
  type Outbox,
  type SessionVerifier,
} from '../../../platform/index.js';
import {
  generateSessionToken,
  hashToken,
  sessionExpiresAt,
  shouldTouchSession,
  APP_SESSION_TTL_MS,
  SESSION_TOUCH_INTERVAL_MS,
} from '../domain/rules.js';
import { phoneBindings, sessions, users } from '../infra/db/schema.js';
import { PhoneChannel } from '../infra/phone-channel.js';
import { isValidTimeZone } from '../domain/rules.js';
import { invalidTimeZone } from './settings.js';
import { AdminApiKeyService } from './admin-api-keys.js';

export type RevokeReason = 'logout' | 'revoked' | 'expired' | 'account_deleting';

export interface CreatedSession {
  sessionId: string;
  token: string;
  kind: SessionKind;
  expiresAt: Date;
}

@Injectable()
export class SessionService implements SessionVerifier, IdentitySessionReadPort {
  private readonly log: Logger;

  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(OUTBOX) private readonly outbox: Outbox,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LOGGER) logger: Logger,
    @Inject(AdminApiKeyService) private readonly apiKeys: AdminApiKeyService,
    @Inject(PhoneChannel) private readonly phone: PhoneChannel,
  ) {
    this.log = logger.child({ module: 'identity' });
  }

  /** 在调用方事务里创建会话，返回令牌原文（只此一次）。 */
  async create(
    tx: DbTx,
    userId: string,
    kind: SessionKind,
    device: DeviceInfo,
  ): Promise<CreatedSession> {
    // 3.21：封禁中的账号不发新会话（登录、注册重试都走这里）。
    const [state] = await tx.db
      .select({ bannedAt: users.bannedAt })
      .from(users)
      .where(eq(users.id, userId))
      .for('update');
    if (state?.bannedAt) throw new AppError('forbidden', '该账号已被封禁，如有疑问请联系管理员');
    const now = this.clock.now();
    const token = generateSessionToken();
    const id = newId();
    const expiresAt = sessionExpiresAt(kind, now);
    if (device.installationId) {
      // 密码验证完成后调用，用户锁使同实例并发登录串行；绝不按 IP 或显示名猜设备。
      const previous = await tx.db
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(
            eq(sessions.userId, userId),
            eq(sessions.kind, kind),
            sql`${sessions.device}->>'platform' = ${device.platform}`,
            sql`${sessions.device}->>'installationId' = ${device.installationId}`,
          ),
        );
      for (const row of previous) await this.revoke(tx, userId, row.id, 'revoked');
    }
    await tx.db.insert(sessions).values({
      id,
      userId,
      kind,
      tokenHash: hashToken(token),
      device,
      createdAt: now,
      lastActiveAt: now,
      expiresAt,
    });
    await tx.db.update(users).set({ lastActiveAt: now }).where(eq(users.id, userId));
    return { sessionId: id, token, kind, expiresAt };
  }

  /** SessionVerifier：令牌有效则返回登录者；无效、过期、已作废、账号注销中返回 null。 */
  async verify(
    token: string,
    _level: Exclude<AuthLevel, 'none'>,
    usage?: 'http' | 'binding' | 'realtime',
  ): Promise<AuthPrincipal | null> {
    const now = this.clock.now();
    const mustBind = this.phone.requiresBinding(now) && usage !== 'binding';
    const [row] = await this.database.db
      .select({
        sessionId: sessions.id,
        userId: sessions.userId,
        kind: sessions.kind,
        lastActiveAt: sessions.lastActiveAt,
        expiresAt: sessions.expiresAt,
        role: users.role,
        phoneReady: mustBind
          ? sql<boolean>`EXISTS(SELECT 1 FROM ${phoneBindings} b WHERE b.user_id=${users.id} AND b.environment=${this.phone.access().environment})`
          : sql<boolean>`true`,
        status: users.status,
        bannedAt: users.bannedAt,
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(eq(sessions.tokenHash, hashToken(token)));
    // 不是会话令牌时，再试管理员 API key（迁移 0172）。
    if (!row) return this.apiKeys.verifyApiKey(token);
    if (row.expiresAt.getTime() <= now.getTime()) {
      await this.database.transaction((tx) =>
        this.revoke(tx, row.userId, row.sessionId, 'expired'),
      );
      return null;
    }
    if (row.status !== 'active' || row.bannedAt) return null;
    if (row.role === 'user' && !row.phoneReady) {
      // 不向实时连接签发可用身份。HTTP 不清空本地账号，以便老会话继续绑定。
      if (usage === 'http' || usage === 'realtime')
        throw new AppError('forbidden', '请先绑定手机号', {
          details: { reason: 'phone_binding_required' },
        });
      return null;
    }
    if (shouldTouchSession(row.lastActiveAt, now)) {
      await this.touch(row.sessionId, now);
    }
    return {
      userId: row.userId,
      sessionId: row.sessionId,
      role: row.role === 'admin' ? 'admin' : 'user',
      adminSession: row.kind === 'admin',
    };
  }

  private async touch(sessionId: string, now: Date) {
    // 同一分钟并发读取只续期一次。长业务事务持有用户锁时仍可续期，
    // 最近活跃时间等下次再同步，避免这一项记账阻塞所有已通过校验的请求。
    await this.database.query(
      `WITH due AS (
         SELECT id FROM identity.sessions
         WHERE id=$1 AND last_active_at <= $2 AND expires_at > $3
         FOR UPDATE SKIP LOCKED
       ), touched AS (
         UPDATE identity.sessions s
         SET last_active_at=$3, expires_at=CASE WHEN s.kind='app' THEN $4::timestamptz ELSE s.expires_at END
         FROM due WHERE s.id=due.id RETURNING s.user_id
       ), available AS (
         SELECT u.id FROM identity.users u JOIN touched t ON t.user_id=u.id
         FOR NO KEY UPDATE OF u SKIP LOCKED
       )
       UPDATE identity.users u SET last_active_at=greatest(u.last_active_at,$3)
       FROM available WHERE u.id=available.id`,
      [
        sessionId,
        new Date(now.getTime() - SESSION_TOUCH_INTERVAL_MS),
        now,
        new Date(now.getTime() + APP_SESSION_TTL_MS),
      ],
    );
  }

  async isActiveAppSession(
    userId: string,
    sessionId: string,
    input?: Tx,
    forBinding = false,
  ): Promise<boolean> {
    parseContract(Id, userId);
    parseContract(Id, sessionId);
    const runner = input ? asDbTx(input) : this.database;
    const now = this.clock.now();
    const required = !forBinding && this.phone.requiresBinding(now);
    const result = await runner.query(
      `SELECT s.id FROM identity.sessions s JOIN identity.users u ON u.id=s.user_id
       WHERE s.id=$1 AND s.user_id=$2 AND s.kind='app' AND s.expires_at>$3 AND u.status='active' AND u.banned_at IS NULL
       ${required ? "AND (u.role='admin' OR EXISTS (SELECT 1 FROM identity.phone_bindings p WHERE p.user_id=u.id AND p.environment=$4))" : ''}
       ${input ? 'FOR SHARE OF s,u' : ''}`,
      [sessionId, userId, now, ...(required ? [this.phone.access().environment] : [])],
    );
    return result.rows.length > 0;
  }

  /** 我的登录设备（不含已过期的）。 */
  async updateCurrentDevice(userId: string, sessionId: string, device: DeviceInfo): Promise<void> {
    if (!isValidTimeZone(device.timeZone)) throw invalidTimeZone('device.timeZone');
    await this.database.transaction(async (tx) => {
      // 与登录一致先锁用户，不能让迟到的旧页面重新创建已撤销会话。
      await tx.db.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
      const updated = await tx.db
        .update(sessions)
        .set({ device })
        .where(
          and(
            eq(sessions.id, sessionId),
            eq(sessions.userId, userId),
            gt(sessions.expiresAt, this.clock.now()),
          ),
        )
        .returning({ id: sessions.id });
      if (!updated.length) throw new AppError('unauthenticated', '登录已失效，请重新登录');
    });
  }

  async list(userId: string, currentSessionId: string): Promise<SessionSummary[]> {
    const now = this.clock.now();
    const rows = await this.database.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, now)))
      .orderBy(desc(sessions.lastActiveAt));
    return rows.map((row) => ({
      sessionId: row.id,
      kind: row.kind as SessionKind,
      device: row.device as DeviceInfo,
      createdAt: row.createdAt.toISOString(),
      lastActiveAt: row.lastActiveAt.toISOString(),
      current: row.id === currentSessionId,
    }));
  }

  /**
   * 作废 userId 名下的一个会话（删除行 + 发布 session_revoked），返回是否真的删除了。
   * 会话不属于该用户或已不存在时返回 false，不发事件（重复请求不产生重复事件）。
   */
  async revoke(
    tx: DbTx,
    userId: string,
    sessionId: string,
    reason: RevokeReason,
  ): Promise<boolean> {
    const deleted = await tx.db
      .delete(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
      .returning({ id: sessions.id });
    if (deleted.length === 0) return false;
    await this.outbox.publish(tx, 'identity.session_revoked', 'identity', {
      userId,
      sessionId,
      reason,
    });
    this.log.info({ userId, sessionId, reason }, '会话已作废');
    return true;
  }

  /** 作废某用户的全部会话（可只限某一类），返回作废的个数。 */
  async revokeAll(
    tx: DbTx,
    userId: string,
    reason: RevokeReason,
    kind?: SessionKind,
  ): Promise<number> {
    const rows = await tx.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        kind
          ? and(eq(sessions.userId, userId), eq(sessions.kind, kind))
          : eq(sessions.userId, userId),
      );
    let count = 0;
    for (const row of rows) {
      if (await this.revoke(tx, userId, row.id, reason)) count += 1;
    }
    return count;
  }

  /** 清扫全部已过期会话（发 session_revoked(expired)），返回清扫个数。供定时任务 / 运维调用。 */
  async sweepExpired(limit = 500): Promise<number> {
    const now = this.clock.now();
    const rows = await this.database.db
      .select({ id: sessions.id, userId: sessions.userId })
      .from(sessions)
      .where(lte(sessions.expiresAt, now))
      .limit(limit);
    let count = 0;
    for (const row of rows) {
      const done = await this.database.transaction((tx) =>
        this.revoke(tx, row.userId, row.id, 'expired'),
      );
      if (done) count += 1;
    }
    return count;
  }
}
