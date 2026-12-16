/**
 * 3.5：角色创建 › 申请制作（总经理 10-14 裁定 2.3；契约 RoleRequestEndpoints / RoleRequestAdminEndpoints）。
 *
 * 状态机：pending →（接单 / 填进度）in_progress →（完成）completed | （拒绝）rejected；pending 可由用户撤回 cancelled。
 * - 完成：关联一个已上架的预设角色（经 CharacterPlazaPort.getOfficialProfile 校验），默认经 ContactsWritePort 走添加流程
 *   加到该用户通讯录（幂等键 = requestId）；通讯录已满等失败时仍标记完成，addedToContacts = false，用户自己点「添加」。
 * - 每次状态变化：写 history、置 user_unseen、发 data.changed(role_requests)，并推送一条 system 通知（deepLink /role-requests/{id}）。
 *   推送失败不影响状态变化（推送在事务提交后发，失败只记日志）。
 * - 3.17（会员 v5，16 号 §6）：免费用户终身 3 次；PRO+ 每周免费次数（北京时间周一 0 点重置、不累积）；
 *   次数与价格后台可调。拒绝 / 撤回的申请不再占次数（按状态计数，即「退还次数」）。
 * - 10-25（会员 v6）：PRO+ 改为**每周 3 次**，不再「终身 3 + 每周 2」叠加（规则见 domain/role-request-quota.ts）。
 *   PRO+ 的周计数统计本周所有计入的免费申请（含升级前用掉的终身名额），所以同一自然周最多 3 次免费。
 * - 3.15：成功提交前算免费次数；免费不冻结，超额按配置价格（默认 200），与申请同事务经BillingServiceFeePort冻结（可用积分不足 → 422 insufficient_balance，
 *   不建申请）；完成时扣除（pointsCharged = pointsCost），被拒或撤回时退回。扣除 / 退回在状态变化提交后调用，
 *   失败只记日志，由每 10 分钟的清扫（PlazaLifecycle）补做，所以钱不会卡在冻结里。
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { and, asc, count, desc, eq, gt, gte, lt, inArray, sql, type SQL } from 'drizzle-orm';
import {
  CreateRoleRequest,
  FulfillRoleRequest,
  RoleRequestAdminEndpoints,
  RoleRequestConfig,
  RoleRequestStatus,
  type AdminCharacterWrite,
  type AdminRoleRequest,
  type ContactsWritePort,
  type IdentityDirectoryPort,
  type IdentityUserLabel,
  type MediaReadPort,
  type MediaSystemPort,
  type BillingServiceFeePort,
  type IdentityMembershipReadPort,
  type RoleRequestQuota,
  type PushPort,
  type RoleRequest,
  type SyncPort,
  type Tx,
  pointsToMicros,
} from '@weiban/contracts';
import { z } from 'zod';
import {
  AUDIT_LOG,
  LOGGER,
  AppError,
  asDbTx,
  newId,
  parseContract,
  type AuditLog,
  type DbTx,
  type Logger as PlatformLogger,
} from '../../../platform/index.js';
import { BILLING_SERVICE_FEE_PORT } from '../../billing/index.js';
import { CONTACTS_WRITE_PORT } from '../../contacts/index.js';
import { IDENTITY_DIRECTORY_PORT, IDENTITY_MEMBERSHIP_READ_PORT } from '../../identity/index.js';
import {
  LinkPreviewService,
  fetchAvatarMedia,
  MEDIA_READ_PORT,
  MEDIA_SYSTEM_PORT,
} from '../../media/index.js';
import { PUSH_PORT } from '../../push/index.js';
import { SYNC_PORT } from '../../realtime/index.js';
import { decodeOffset, encodeOffset } from '../domain/rules.js';
import { requestedCharacter } from '../domain/role-request-fulfillment.js';
import { computeRoleRequestQuota, quotaWeekWindow } from '../domain/role-request-quota.js';
import {
  plazaSettings,
  roleRequests,
  type RoleRequestHistoryJson,
  type RoleRequestRow,
  type RoleRequestStatusValue,
} from '../infra/db/schema.js';
import { PLAZA_CHARACTERS, type PlazaCharacters } from '../tokens.js';
import { PlazaStore } from './plaza-store.js';

const CONFIG_KEY = 'role_request_config';
const DEFAULT_CONFIG: RoleRequestConfig = {
  enabled: true,
  pointsCost: 200,
  maxOpenPerUser: 3,
  lifetimeFreeCount: 3,
  proPlusWeeklyFreeCount: 3,
};
/** 拒绝 / 撤回的申请退还免费次数：计数时只算这些状态。 */
const QUOTA_COUNTED_STATUSES: RoleRequestStatusValue[] = ['pending', 'in_progress', 'completed'];

const ListMineQuery = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
const AdminListQuery = z.object({
  status: RoleRequestStatus.optional(),
  userId: z.uuid().optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const AdminMessageBody = z.object({ message: z.string().trim().max(500).optional() });
const RequiredMessageBody = z.object({ message: z.string().trim().min(1).max(500) });
const CompleteBody = z.object({
  characterId: z.uuid(),
  message: z.string().trim().max(500).optional(),
  addToContacts: z.boolean().default(true),
});

const STATUS_TEXT: Record<RoleRequestStatusValue, string> = {
  pending: '已提交',
  in_progress: '制作中',
  completed: '已完成',
  rejected: '未通过',
  cancelled: '已撤回',
};

function avatarSourceHashOf(url: string | undefined): string | null {
  return url ? createHash('sha256').update(url).digest('hex') : null;
}

function withoutAvatarMediaId(body: AdminCharacterWrite): unknown {
  return JSON.parse(JSON.stringify({ ...body, avatar: { ...body.avatar, imageMediaId: null } }));
}

function fulfillmentRoleLabel(roleName: string, deliveredName?: string | null): string {
  const clean = deliveredName?.trim();
  return clean && clean !== roleName ? `「${roleName}」（角色：${clean}）` : `「${roleName}」`;
}

const FULFILLMENT_BACKOFF_BASE_MS = 15 * 60_000;
const FULFILLMENT_BACKOFF_MAX_MS = 6 * 3_600_000;
const FULFILLMENT_BACKOFF_MAX_ENTRIES = 5_000;
const FULFILLMENT_SWEEP_MAX_BATCHES = 20;

@Injectable()
export class RoleRequestService {
  private readonly logger = new Logger('RoleRequestService');
  private readonly fulfillmentBackoff = new Map<
    string,
    { failures: number; retryAfterMs: number }
  >();

  constructor(
    @Inject(PlazaStore) private readonly store: PlazaStore,
    @Inject(SYNC_PORT) private readonly sync: SyncPort,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
    @Inject(MEDIA_SYSTEM_PORT) private readonly media: MediaSystemPort,
    @Inject(MEDIA_READ_PORT) private readonly mediaRead: MediaReadPort,
    @Optional()
    @Inject(LinkPreviewService)
    private readonly fetcher: LinkPreviewService | undefined,
    @Inject(CONTACTS_WRITE_PORT) private readonly contactsWrite: ContactsWritePort,
    @Inject(IDENTITY_MEMBERSHIP_READ_PORT) private readonly membership: IdentityMembershipReadPort,
    @Optional() @Inject(PUSH_PORT) private readonly push?: PushPort,
    @Optional() @Inject(IDENTITY_DIRECTORY_PORT) private readonly directory?: IdentityDirectoryPort,
    @Optional() @Inject(PLAZA_CHARACTERS) private readonly characters?: PlazaCharacters,
    @Optional() @Inject(BILLING_SERVICE_FEE_PORT) private readonly fees?: BillingServiceFeePort,
    @Optional() @Inject(LOGGER) private readonly pinoLogger?: PlatformLogger,
  ) {}

  private get db() {
    return this.store.db;
  }
  private get clock() {
    return this.store.clock;
  }

  // ---------- 配置 ----------

  async getConfig(): Promise<RoleRequestConfig> {
    const [row] = await this.db.db
      .select()
      .from(plazaSettings)
      .where(eq(plazaSettings.key, CONFIG_KEY));
    const parsed = RoleRequestConfig.safeParse(row?.value);
    return parsed.success ? parsed.data : DEFAULT_CONFIG;
  }

  async updateConfig(adminId: string, input: unknown): Promise<RoleRequestConfig> {
    const body = parseContract(RoleRequestConfig, input);
    await this.db.transaction(async (tx) => {
      await tx.db
        .insert(plazaSettings)
        .values({ key: CONFIG_KEY, value: body, updatedAt: this.clock.now() })
        .onConflictDoUpdate({
          target: plazaSettings.key,
          set: { value: body, updatedAt: this.clock.now() },
        });
      await this.audit.record(
        {
          module: 'plaza',
          action: 'plaza.role_request_config_updated',
          actorType: 'admin',
          actorId: adminId,
          targetType: 'plaza_settings',
          targetId: null,
          details: { ...body },
        },
        tx,
      );
    });
    return body;
  }

  // ---------- 用户端 ----------

  async quota(userId: string, tx?: DbTx): Promise<RoleRequestQuota> {
    return (await this.quotaWithKind(userId, tx)).quota;
  }

  /** 10-25：算当前档位的免费次数（免费 = 终身，PRO+ = 本周），并给出下一次提交占哪一类（null = 收费）。 */
  private async quotaWithKind(
    userId: string,
    tx?: DbTx,
  ): Promise<{ quota: RoleRequestQuota; nextKind: 'weekly' | 'lifetime' | null }> {
    const member = await this.membership.getMembership(userId, tx);
    const config = await this.getConfig();
    const pro = member.tier === 'pro_plus';
    const window = quotaWeekWindow(new Date(member.checkedAt));
    const db = tx?.db ?? this.db.db;
    const counted = and(
      eq(roleRequests.userId, userId),
      eq(roleRequests.freeQuotaApplied, true),
      inArray(roleRequests.status, QUOTA_COUNTED_STATUSES),
    );
    const [life] = await db
      .select({ n: count() })
      .from(roleRequests)
      .where(and(counted, sql`coalesce(${roleRequests.freeQuotaKind}, 'lifetime') = 'lifetime'`));
    // 免费用户没有每周次数，不必查本周计数。
    // PRO+ 的周额度统计本周**所有**计入的免费申请，不区分 lifetime / weekly：否则「本周先用完终身的 3 次、
    // 升级 PRO+ 后再拿每周 3 次」会在同一自然周叠加成 6 次，违背「每周 3 次、不再叠加」。
    let weeklyUsed = 0;
    if (pro) {
      const [week] = await db
        .select({ n: count() })
        .from(roleRequests)
        .where(
          and(
            counted,
            gte(roleRequests.createdAt, window.start),
            lt(roleRequests.createdAt, window.end),
          ),
        );
      weeklyUsed = week?.n ?? 0;
    }
    return computeRoleRequestQuota(
      {
        tier: member.tier,
        lifetimeUsed: life?.n ?? 0,
        weeklyUsed,
        lifetimeFreeCount: config.lifetimeFreeCount,
        proPlusWeeklyFreeCount: config.proPlusWeeklyFreeCount,
        pointsCost: config.pointsCost,
        quotedAt: member.checkedAt,
      },
      window,
    );
  }
  async userConfig(userId: string) {
    return { ...(await this.getConfig()), quota: await this.quota(userId) };
  }
  async create(userId: string, input: unknown): Promise<RoleRequest> {
    const body = parseContract(CreateRoleRequest, input);
    const existing = await this.byClientId(userId, body.clientRequestId);
    if (existing) return this.toDto(existing);
    const imageIds = [...new Set(body.referenceImageIds ?? [])];
    for (const id of imageIds)
      if (!(await this.media.canUse(userId, id, ['role_request_image'])))
        throw new AppError('bad_request', '参考图无效，请重新上传');
    const row = await this.db.transaction(async (tx) => {
      await tx.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('plaza:role_request:' || $1, 0))",
        [userId],
      );
      const again = await this.byClientId(userId, body.clientRequestId, tx);
      if (again) return again;
      const config = await this.getConfig();
      if (!config.enabled) throw new AppError('forbidden', '申请制作暂未开放');
      await this.assertOpenBelowLimit(tx, userId, config.maxOpenPerUser);
      const { quota, nextKind } = await this.quotaWithKind(userId, tx),
        cost = quota.nextPointsCost;
      if (body.expectedPointsCost !== undefined ? body.expectedPointsCost !== cost : cost > 0)
        throw new AppError('conflict', '免费次数或价格已变化，请刷新并重新确认', {
          status: 409,
          details: { reason: 'price_changed', pointsCost: cost },
        });
      if (!this.fees) throw new AppError('service_unavailable', '积分服务暂不可用，请稍后再试');
      const key = `role_request:${userId}:${body.clientRequestId}`;
      const orphan = await this.fees.getByKey(userId, key, tx);
      if (orphan && orphan.status !== 'active')
        throw new AppError(
          'conflict',
          orphan.status === 'settled'
            ? '旧申请编号已有扣款，请联系管理员核对，不要重复提交'
            : '上次申请未提交成功，此编号已关闭，请换新编号后再次确认',
          {
            status: 409,
            details: { reason: 'request_id_expired', canRenew: orphan.status === 'released' },
          },
        );
      let feeHoldId: string | null = null;
      if (cost === 0 && orphan) await this.fees.release(orphan.holdId, tx);
      if (cost > 0) {
        if (orphan && orphan.amountMicros !== pointsToMicros(cost))
          throw new AppError('conflict', '旧冻结金额不匹配，请联系管理员核对', {
            status: 409,
            details: { reason: 'request_id_expired', canRenew: false },
          });
        const held = await this.fees.hold(
          {
            userId,
            kind: 'role_request',
            amountMicros: pointsToMicros(cost),
            idempotencyKey: key,
            note: `申请制作：${body.roleName}`.slice(0, 100),
          },
          tx,
        );
        if (!held.ok)
          throw new AppError('insufficient_balance', `积分不足：申请制作需要${cost}积分`, {
            details: { pointsCost: cost },
          });
        if (held.value.status !== 'active')
          throw new AppError('conflict', '旧申请编号不可复用，请联系管理员核对', {
            status: 409,
          });
        feeHoldId = held.value.holdId;
      }
      const now = new Date(quota.quotedAt);
      const history: RoleRequestHistoryJson[] = [
        { status: 'pending', message: null, at: now.toISOString(), by: 'user' },
      ];
      const [created] = await tx.db
        .insert(roleRequests)
        .values({
          id: newId(),
          userId,
          clientRequestId: body.clientRequestId,
          roleName: body.roleName,
          basis: body.basis ?? null,
          categoryId: body.categoryId ?? null,
          sourceWork: body.sourceWork ?? '',
          referenceText: body.referenceText ?? '',
          referenceMediaIds: imageIds,
          note: body.note ?? '',
          status: 'pending',
          // Q5：记录当时价格；冻结中，完成时才扣（pointsCharged 届时写入）。
          pointsCost: cost,
          freeQuotaApplied: nextKind !== null,
          freeQuotaKind: nextKind,
          pointsCharged: 0,
          feeHoldId,
          feeState: feeHoldId ? 'held' : 'none',
          history,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await this.changed(tx, userId, created!.id);
      return created!;
    });
    return this.toDto(row);
  }

  async listMine(userId: string, input: unknown) {
    const q = parseContract(ListMineQuery, input);
    const offset = decodeOffset(q.cursor);
    const rows = await this.db.db
      .select()
      .from(roleRequests)
      .where(eq(roleRequests.userId, userId))
      .orderBy(desc(roleRequests.createdAt), desc(roleRequests.id))
      .limit(q.limit + 1)
      .offset(offset);
    const page = rows.slice(0, q.limit);
    const [unseen] = await this.db.db
      .select({ n: count() })
      .from(roleRequests)
      .where(and(eq(roleRequests.userId, userId), eq(roleRequests.userUnseen, true)));
    return {
      items: await Promise.all(page.map((r) => this.toDto(r))),
      nextCursor: rows.length > q.limit ? encodeOffset(offset + q.limit) : null,
      unseenCount: unseen?.n ?? 0,
    };
  }

  async get(userId: string, requestId: string): Promise<RoleRequest> {
    const row = await this.own(userId, requestId);
    if (row.userUnseen) {
      await this.db.transaction(async (tx) => {
        await tx.db
          .update(roleRequests)
          .set({ userUnseen: false })
          .where(eq(roleRequests.id, row.id));
        await this.changed(tx, userId, row.id);
      });
      row.userUnseen = false;
    }
    return this.toDto(row);
  }

  async markAllSeen(userId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const done = await tx.db
        .update(roleRequests)
        .set({ userUnseen: false })
        .where(and(eq(roleRequests.userId, userId), eq(roleRequests.userUnseen, true)))
        .returning({ id: roleRequests.id });
      if (done.length) await this.changed(tx, userId, null);
    });
  }

  async cancel(userId: string, requestId: string): Promise<RoleRequest> {
    await this.own(userId, requestId);
    const row = await this.db.transaction(async (tx) => {
      const current = await this.lock(tx, requestId);
      if (current.status === 'cancelled') return current;
      if (current.status !== 'pending') throw new AppError('conflict', '官方已开始处理，不能撤回');
      return this.transition(tx, current, 'cancelled', null, 'user', {});
    });
    return this.toDto(await this.syncFee(row));
  }

  // ---------- 管理端 ----------

  async listWorkQueue(input: unknown) {
    const endpoint = RoleRequestAdminEndpoints.listWorkQueue;
    const q = parseContract(endpoint.query!, input);
    const rows = await this.db.db
      .select({
        requestId: roleRequests.id,
        roleName: roleRequests.roleName,
        basis: roleRequests.basis,
        categoryId: roleRequests.categoryId,
        sourceWork: roleRequests.sourceWork,
        referenceText: roleRequests.referenceText,
        note: roleRequests.note,
        status: roleRequests.status,
        userId: roleRequests.userId,
        referenceMediaIds: roleRequests.referenceMediaIds,
      })
      .from(roleRequests)
      .where(
        and(
          inArray(roleRequests.status, q.status ? [q.status] : ['pending', 'in_progress']),
          q.cursor ? gt(roleRequests.id, q.cursor) : undefined,
        ),
      )
      .orderBy(asc(roleRequests.id))
      .limit(q.limit + 1);
    const page = rows.slice(0, q.limit);
    return endpoint.response.parse({
      items: await Promise.all(
        page.map(async ({ userId, referenceMediaIds, ...item }) => ({
          ...item,
          referenceImages: await this.images({ userId, referenceMediaIds }),
        })),
      ),
      nextCursor: rows.length > q.limit ? page.at(-1)!.requestId : null,
    });
  }

  async adminList(input: unknown) {
    const q = parseContract(AdminListQuery, input);
    const offset = decodeOffset(q.cursor);
    const conds: SQL[] = [];
    if (q.status) conds.push(eq(roleRequests.status, q.status));
    if (q.userId) conds.push(eq(roleRequests.userId, q.userId));
    const order =
      q.status === 'pending'
        ? [asc(roleRequests.createdAt), asc(roleRequests.id)]
        : [desc(roleRequests.createdAt), desc(roleRequests.id)];
    const rows = await this.db.db
      .select()
      .from(roleRequests)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(...order)
      .limit(q.limit + 1)
      .offset(offset);
    const page = rows.slice(0, q.limit);
    const [pending] = await this.db.db
      .select({ n: count() })
      .from(roleRequests)
      .where(eq(roleRequests.status, 'pending'));
    const labels = await this.labels(page.map((r) => r.userId));
    return {
      items: await Promise.all(page.map((r) => this.toAdminDto(r, labels))),
      nextCursor: rows.length > q.limit ? encodeOffset(offset + q.limit) : null,
      pendingCount: pending?.n ?? 0,
    };
  }

  async adminGet(requestId: string): Promise<AdminRoleRequest> {
    const row = await this.find(requestId);
    return this.toAdminDto(row, await this.labels([row.userId]));
  }

  async accept(adminId: string, requestId: string, input: unknown): Promise<AdminRoleRequest> {
    const { message } = parseContract(AdminMessageBody, input);
    return this.adminTransition(adminId, requestId, 'accept', async (tx, current) => {
      if (current.status === 'in_progress') return current;
      if (current.status !== 'pending') throw this.closed(current);
      return this.transition(tx, current, 'in_progress', message || null, 'admin', {
        handledBy: adminId,
      });
    });
  }

  async progress(adminId: string, requestId: string, input: unknown): Promise<AdminRoleRequest> {
    const { message } = parseContract(RequiredMessageBody, input);
    return this.adminTransition(adminId, requestId, 'progress', async (tx, current) => {
      if (current.status !== 'pending' && current.status !== 'in_progress')
        throw this.closed(current);
      return this.transition(tx, current, 'in_progress', message, 'admin', {
        handledBy: adminId,
      });
    });
  }

  async complete(adminId: string, requestId: string, input: unknown): Promise<AdminRoleRequest> {
    const body = parseContract(CompleteBody, input);
    const before = await this.find(requestId);
    if (before.status === 'completed' && before.characterId === body.characterId)
      return this.adminGet(requestId);
    if (before.status !== 'pending' && before.status !== 'in_progress') throw this.closed(before);
    const official = this.characters?.getOfficialProfile;
    if (!official) throw new AppError('service_unavailable', '角色服务暂不可用');
    const found = await official.call(this.characters, before.userId, body.characterId);
    if (!found) throw new AppError('character_not_available', '该角色不存在或尚未上架');
    // 先走添加流程（有自己的事务与幂等键），再记完成；失败（例如通讯录已满）不阻止完成。
    let added = false;
    if (body.addToContacts) {
      try {
        const r = await this.contactsWrite.addForUser({
          userId: before.userId,
          characterId: body.characterId,
          idempotencyKey: before.id,
        });
        added = r.ok;
      } catch (e) {
        this.logger.warn(`申请 ${before.id} 自动添加角色失败：${String(e)}`);
      }
    }
    return this.adminTransition(adminId, requestId, 'complete', async (tx, current) => {
      if (current.status === 'completed' && current.characterId === body.characterId)
        return current;
      if (current.status !== 'pending' && current.status !== 'in_progress')
        throw this.closed(current);
      const fallback = added
        ? `「${found.profile.name}」已做好，已加到你的通讯录`
        : `「${found.profile.name}」已做好，去角色广场添加 TA 吧`;
      return this.transition(tx, current, 'completed', body.message || fallback, 'admin', {
        handledBy: adminId,
        characterId: body.characterId,
        addedToContacts: added,
      });
    });
  }

  async fulfill(adminId: string, requestId: string, input: unknown) {
    const body = parseContract(FulfillRoleRequest, input);
    const stage = this.characters?.stageRequestedPreset?.bind(this.characters);
    const publish = this.characters?.publishRequestedPreset?.bind(this.characters);
    if (!stage || !publish) throw new AppError('service_unavailable', '角色制作服务暂不可用');
    // 先在短事务中核验申请存在与状态，终态请求直接返回/拒绝，绝不白抓头像写孤儿媒体（M4）。
    const precheck = await this.db.transaction(async (tx) => {
      const [row] = await tx.db.select().from(roleRequests).where(eq(roleRequests.id, requestId));
      if (!row) throw new AppError('not_found', '申请不存在');
      return row;
    });
    if (precheck.status === 'completed' && precheck.fulfillmentRevision && precheck.characterId) {
      if (!body.character && body.expectedRevision !== precheck.fulfillmentRevision)
        throw new AppError('conflict', '申请已用另一修订完成', {
          details: { revision: precheck.fulfillmentRevision },
        });
      const addedToContacts = await this.deliverFulfilledRequest(precheck);
      return {
        requestId,
        characterId: precheck.characterId,
        revision: precheck.fulfillmentRevision,
        status: 'completed' as const,
        addedToContacts,
      };
    }
    if (precheck.status !== 'pending' && precheck.status !== 'in_progress') {
      throw this.closed(precheck);
    }

    // 头像：独立 avatarUrl 优先，没有则用微博头像；抓不到先空着进草稿，
    // publish 结构检查报 failedChecks: ['avatar']，不静默上架空头像（2026-12-15）。
    // 同稿带图重试时优先复用已有草稿的有效头像；新抓取对象若最终未绑定则在 finally 清理（M4）。
    let avatarMediaId: string | null = null;
    let newlyFetchedMediaId: string | null = null;
    let boundNewMedia = false;
    const avatarUrl = body.character
      ? (body.character.avatarUrl ?? body.character.card.data.profileExtra.weibo?.avatarUrl)
      : undefined;
    const avatarSourceHash = avatarSourceHashOf(avatarUrl);
    let deliveredName: string | null = body.character?.name ?? null;

    if (body.character) {
      // 前置分类冲突校验（M5），冲突直接 422 拒绝，不触发网络抓取。
      const normalizedWithoutAvatar = requestedCharacter(precheck, body.character, null);
      const existing = (await this.characters?.inspectRequestedPreset?.(requestId)) ?? null;
      const sameNormalizedCard =
        existing !== null &&
        isDeepStrictEqual(
          withoutAvatarMediaId(normalizedWithoutAvatar),
          withoutAvatarMediaId(existing.body),
        );
      const canReuseExistingAvatar =
        existing !== null &&
        existing.avatarMediaId !== null &&
        ((sameNormalizedCard &&
          (!avatarSourceHash ||
            !existing.avatarSourceHash ||
            existing.avatarSourceHash === avatarSourceHash)) ||
          (!sameNormalizedCard &&
            body.expectedRevision === existing.revision &&
            avatarSourceHash !== null &&
            existing.avatarSourceHash === avatarSourceHash));
      if (canReuseExistingAvatar) {
        avatarMediaId = existing.avatarMediaId;
      } else {
        const wouldConflictBeforeFetch =
          existing !== null && !sameNormalizedCard && body.expectedRevision !== existing.revision;
        if (avatarUrl && this.fetcher && !wouldConflictBeforeFetch) {
          const fetchLogger = this.pinoLogger
            ? {
                warn: (obj: Record<string, unknown>, msg: string) =>
                  this.pinoLogger!.warn(obj, msg),
              }
            : {
                warn: (obj: Record<string, unknown>, msg: string) =>
                  this.logger.warn(`${msg} ${JSON.stringify(obj)}`),
              };
          newlyFetchedMediaId = await fetchAvatarMedia(
            this.fetcher,
            this.media,
            avatarUrl,
            fetchLogger,
          );
          avatarMediaId = newlyFetchedMediaId;
        }
      }
    }

    let draft: {
      characterId: string;
      revision: number;
      completed: boolean;
      reusedAvatar?: boolean;
    };
    try {
      draft = await this.db.transaction(async (tx) => {
        const current = await this.lock(tx, requestId);
        if (current.status === 'completed' && current.fulfillmentRevision && current.characterId) {
          if (!body.character && body.expectedRevision !== current.fulfillmentRevision)
            throw new AppError('conflict', '申请已用另一修订完成', {
              details: { revision: current.fulfillmentRevision },
            });
          return {
            characterId: current.characterId,
            revision: current.fulfillmentRevision,
            completed: true,
          };
        }
        if (current.status !== 'pending' && current.status !== 'in_progress')
          throw this.closed(current);
        const staged = await stage(tx, {
          adminId,
          requestId,
          ...(body.character
            ? { body: requestedCharacter(current, body.character, avatarMediaId) }
            : {}),
          ...(body.expectedRevision === undefined
            ? {}
            : { expectedRevision: body.expectedRevision }),
          ...(avatarSourceHash ? { avatarSourceHash } : {}),
        });
        return {
          characterId: staged.characterId,
          revision: staged.revision,
          completed: false,
          reusedAvatar: staged.reusedAvatar,
        };
      });
      if (newlyFetchedMediaId && !draft.completed && !draft.reusedAvatar) {
        boundNewMedia = true;
      }
    } finally {
      if (newlyFetchedMediaId && !boundNewMedia) {
        await this.media.deleteObject(newlyFetchedMediaId).catch(() => undefined);
      }
    }
    const { characterId, revision } = draft;
    if (!deliveredName) {
      const existing = (await this.characters?.inspectRequestedPreset?.(requestId)) ?? null;
      deliveredName = existing?.body.name ?? null;
    }
    const publishInput = {
      adminId,
      requestId,
      characterId,
      revision,
      ...(!body.character ? { resume: true as const } : {}),
    };
    const publication = draft.completed
      ? { status: 'completed' as const }
      : await publish(publishInput, async (tx) => {
          const dbTx = asDbTx(tx);
          const current = await this.lock(dbTx, requestId);
          if (
            current.status === 'completed' &&
            current.characterId === characterId &&
            current.fulfillmentRevision === revision
          )
            return;
          if (current.status !== 'pending' && current.status !== 'in_progress')
            throw this.closed(current);
          await this.transition(
            dbTx,
            current,
            'completed',
            `${fulfillmentRoleLabel(current.roleName, deliveredName)}已做好`,
            'admin',
            {
              handledBy: adminId,
              characterId,
              fulfillmentRevision: revision,
              fulfillmentAttachPending: true,
            },
          );
          await this.audit.record(
            {
              module: 'plaza',
              action: 'plaza.role_request_fulfilled',
              actorType: 'admin',
              actorId: adminId,
              targetType: 'plaza_role_request',
              targetId: requestId,
              details: { characterId, revision },
            },
            dbTx,
          );
        });
    const addedToContacts =
      publication.status === 'completed'
        ? await this.deliverFulfilledRequest(await this.find(requestId), deliveredName)
        : false;
    return { requestId, characterId, revision, ...publication, addedToContacts };
  }

  /** 联系人写入用原申请编号幂等。后台清扫可恢复发布后进程中断造成的待交付。 */
  private async deliverFulfilledRequest(
    row: RoleRequestRow,
    deliveredName?: string | null,
  ): Promise<boolean> {
    const outcome = await this.deliverFulfilledRequestOutcome(row, deliveredName);
    return outcome.added;
  }

  private async deliverFulfilledRequestOutcome(
    row: RoleRequestRow,
    deliveredName?: string | null,
  ): Promise<{ added: boolean; transientFailure: boolean }> {
    const { characterId } = row;
    if (!row.fulfillmentAttachPending || !characterId) {
      return { added: row.addedToContacts, transientFailure: false };
    }
    let added: boolean;
    try {
      const result = await this.contactsWrite.addForUser({
        userId: row.userId,
        characterId,
        idempotencyKey: row.id,
        preserveDeleted: true,
      });
      added = result.ok;
    } catch (error) {
      this.logger.warn(`申请 ${row.id} 自动添加角色失败：${String(error)}`);
      return { added: false, transientFailure: true };
    }
    const cleanName =
      deliveredName ??
      (await this.characters
        ?.getOfficialProfile?.(row.userId, characterId)
        .then((found) => found?.profile.name ?? null)
        .catch(() => null));
    const label = fulfillmentRoleLabel(row.roleName, cleanName);
    const [delivered] = await this.db.transaction(async (tx) => {
      const out = await tx.db
        .update(roleRequests)
        .set({
          fulfillmentAttachPending: false,
          addedToContacts: added,
          updatedAt: this.clock.now(),
          adminMessage: added
            ? `${label}已做好，已加到你的通讯录`
            : `${label}已做好，去角色广场添加 TA 吧`,
        })
        .where(
          and(
            eq(roleRequests.id, row.id),
            eq(roleRequests.fulfillmentAttachPending, true),
            eq(roleRequests.characterId, characterId),
          ),
        )
        .returning();
      if (out.length) await this.changed(tx, row.userId, row.id);
      return out;
    });
    if (delivered) {
      await this.pushStatus(delivered);
      await this.syncFee(delivered);
    }
    return { added: delivered?.addedToContacts ?? added, transientFailure: false };
  }

  private isFulfillmentBackedOff(id: string): boolean {
    const state = this.fulfillmentBackoff.get(id);
    return !!state && state.retryAfterMs > this.clock.nowMs();
  }

  private recordFulfillmentBackoff(id: string): void {
    if (
      this.fulfillmentBackoff.size >= FULFILLMENT_BACKOFF_MAX_ENTRIES &&
      !this.fulfillmentBackoff.has(id)
    ) {
      const oldest = this.fulfillmentBackoff.keys().next().value;
      if (oldest !== undefined) this.fulfillmentBackoff.delete(oldest);
    }
    const failures = (this.fulfillmentBackoff.get(id)?.failures ?? 0) + 1;
    const delayMs = Math.min(
      FULFILLMENT_BACKOFF_BASE_MS * 2 ** (failures - 1),
      FULFILLMENT_BACKOFF_MAX_MS,
    );
    this.fulfillmentBackoff.set(id, {
      failures,
      retryAfterMs: this.clock.nowMs() + delayMs,
    });
  }

  /**
   * 按主键 id 稳定游标分批扫完待自动加好友的已完成申请，并对持续失败记录做进程内退避跳过，
   * 防止前 50 条长期失败挡住第 51+ 条新申请。
   */
  async sweepFulfillmentDelivery(
    limit = 50,
    maxBatches = FULFILLMENT_SWEEP_MAX_BATCHES,
  ): Promise<void> {
    const batchSize = Math.max(1, Math.min(limit, 200));
    const batches = Math.max(1, maxBatches);
    let afterId: string | undefined;

    for (let batch = 0; batch < batches; batch++) {
      const conditions: SQL[] = [eq(roleRequests.fulfillmentAttachPending, true)];
      if (afterId) conditions.push(gt(roleRequests.id, afterId));
      const rows = await this.db.db
        .select()
        .from(roleRequests)
        .where(and(...conditions))
        .orderBy(asc(roleRequests.id))
        .limit(batchSize);
      if (!rows.length) break;

      for (const row of rows) {
        if (this.isFulfillmentBackedOff(row.id)) continue;
        try {
          const outcome = await this.deliverFulfilledRequestOutcome(row);
          if (outcome.transientFailure) this.recordFulfillmentBackoff(row.id);
          else this.fulfillmentBackoff.delete(row.id);
        } catch (error) {
          this.recordFulfillmentBackoff(row.id);
          this.logger.warn(`申请 ${row.id} 自动加好友补送异常，已隔离并退避：${String(error)}`);
        }
      }

      if (rows.length < batchSize) break;
      afterId = rows.at(-1)!.id;
    }
  }

  async reject(adminId: string, requestId: string, input: unknown): Promise<AdminRoleRequest> {
    const { message } = parseContract(RequiredMessageBody, input);
    return this.adminTransition(adminId, requestId, 'reject', async (tx, current) => {
      if (current.status === 'rejected') return current;
      if (current.status !== 'pending' && current.status !== 'in_progress')
        throw this.closed(current);
      return this.transition(tx, current, 'rejected', message, 'admin', { handledBy: adminId });
    });
  }

  // ---------- 注销 ----------

  async purgeUser(tx: DbTx, userId: string): Promise<number> {
    const rows = await tx.db
      .delete(roleRequests)
      .where(eq(roleRequests.userId, userId))
      .returning({ id: roleRequests.id, media: roleRequests.referenceMediaIds });
    for (const r of rows) {
      await this.characters?.discardRequestedPreset?.(tx, r.id);
      for (const m of r.media) await this.media.deleteObject(m, tx as never).catch(() => undefined);
    }
    return rows.length;
  }

  async countUserData(userId: string): Promise<number> {
    const [r] = await this.db.db
      .select({ n: count() })
      .from(roleRequests)
      .where(eq(roleRequests.userId, userId));
    return r?.n ?? 0;
  }

  // ---------- 积分（Q5） ----------

  /**
   * 按申请状态结清冻结：completed → 扣除；rejected / cancelled → 退回；其余不动。幂等，失败只记日志
   * （清扫任务 sweepFees 会再试）。返回更新后的行。
   */
  async syncFee(row: RoleRequestRow): Promise<RoleRequestRow> {
    if (row.feeState !== 'held' || !row.feeHoldId || !this.fees) return row;
    const action =
      row.status === 'completed'
        ? 'settle'
        : row.status === 'rejected' || row.status === 'cancelled'
          ? 'release'
          : null;
    if (!action) return row;
    try {
      if (action === 'settle') await this.fees.settle(row.feeHoldId);
      else await this.fees.release(row.feeHoldId);
    } catch (e) {
      this.logger.warn(
        `申请 ${row.id} 积分${action === 'settle' ? '扣除' : '退回'}失败：${String(e)}`,
      );
      return row;
    }
    const [next] = await this.db.transaction(async (tx) => {
      const out = await tx.db
        .update(roleRequests)
        .set(
          action === 'settle'
            ? { feeState: 'settled', pointsCharged: row.pointsCost }
            : { feeState: 'released' },
        )
        .where(and(eq(roleRequests.id, row.id), eq(roleRequests.feeState, 'held')))
        .returning();
      if (out.length) await this.changed(tx, row.userId, row.id);
      return out;
    });
    return next ?? (await this.find(row.id));
  }

  /** 清扫：已结束但积分还冻结着的申请（扣除 / 退回调用失败、进程中途退出）。返回处理条数。 */
  async sweepFees(limit = 200): Promise<number> {
    const rows = await this.db.db
      .select()
      .from(roleRequests)
      .where(
        and(
          eq(roleRequests.feeState, 'held'),
          inArray(roleRequests.status, ['completed', 'rejected', 'cancelled']),
        ),
      )
      .orderBy(asc(roleRequests.id))
      .limit(limit);
    let n = 0;
    for (const r of rows) {
      try {
        if ((await this.syncFee(r)).feeState !== 'held') n += 1;
      } catch (error) {
        this.logger.warn(`申请 ${r.id} 积分清扫异常，已隔离：${String(error)}`);
      }
    }
    return n;
  }

  // ---------- 内部 ----------

  private async assertOpenBelowLimit(
    tx: { db: DbTx['db'] },
    userId: string,
    max: number,
  ): Promise<void> {
    const [open] = await tx.db
      .select({ n: count() })
      .from(roleRequests)
      .where(
        and(
          eq(roleRequests.userId, userId),
          inArray(roleRequests.status, ['pending', 'in_progress']),
        ),
      );
    if ((open?.n ?? 0) >= max)
      throw new AppError('conflict', `你已有 ${max} 个申请在处理中，请等处理完再提交`);
  }

  private closed(row: RoleRequestRow) {
    return new AppError('conflict', `申请已${STATUS_TEXT[row.status]}，不能再修改`);
  }

  private async byClientId(userId: string, clientRequestId: string, tx?: DbTx) {
    const [row] = await (tx ?? this.db).db
      .select()
      .from(roleRequests)
      .where(
        and(eq(roleRequests.userId, userId), eq(roleRequests.clientRequestId, clientRequestId)),
      );
    return row ?? null;
  }

  private async find(requestId: string): Promise<RoleRequestRow> {
    const [row] = await this.db.db
      .select()
      .from(roleRequests)
      .where(eq(roleRequests.id, requestId));
    if (!row) throw new AppError('not_found', '申请不存在');
    return row;
  }

  private async own(userId: string, requestId: string): Promise<RoleRequestRow> {
    const row = await this.find(requestId);
    if (row.userId !== userId) throw new AppError('not_found', '申请不存在');
    return row;
  }

  private async lock(tx: DbTx, requestId: string): Promise<RoleRequestRow> {
    const [row] = await tx.db
      .select()
      .from(roleRequests)
      .where(eq(roleRequests.id, requestId))
      .for('update');
    if (!row) throw new AppError('not_found', '申请不存在');
    return row;
  }

  private async adminTransition(
    adminId: string,
    requestId: string,
    action: string,
    run: (tx: DbTx, current: RoleRequestRow) => Promise<RoleRequestRow>,
  ): Promise<AdminRoleRequest> {
    let notify: RoleRequestRow | null = null;
    const row = await this.db.transaction(async (tx) => {
      const current = await this.lock(tx, requestId);
      const next = await run(tx, current);
      if (next !== current) {
        notify = next;
        await this.audit.record(
          {
            module: 'plaza',
            action: `plaza.role_request_${action}`,
            actorType: 'admin',
            actorId: adminId,
            targetType: 'plaza_role_request',
            targetId: requestId,
            details: { status: next.status, characterId: next.characterId },
          },
          tx,
        );
      }
      return next;
    });
    if (notify) await this.pushStatus(notify);
    const settled = await this.syncFee(row);
    return this.toAdminDto(settled, await this.labels([settled.userId]));
  }

  private async transition(
    tx: DbTx,
    current: RoleRequestRow,
    status: RoleRequestStatusValue,
    message: string | null,
    by: 'user' | 'admin',
    extra: Partial<
      Pick<
        RoleRequestRow,
        | 'handledBy'
        | 'characterId'
        | 'addedToContacts'
        | 'fulfillmentRevision'
        | 'fulfillmentAttachPending'
      >
    >,
  ): Promise<RoleRequestRow> {
    if (
      status === 'cancelled' ||
      status === 'rejected' ||
      (status === 'completed' && !extra.fulfillmentRevision)
    )
      await this.characters?.discardRequestedPreset?.(tx, current.id);
    const now = this.clock.now();
    const history = [...current.history, { status, message, at: now.toISOString(), by }].slice(-50);
    const [next] = await tx.db
      .update(roleRequests)
      .set({
        status,
        adminMessage: by === 'admin' && message ? message : current.adminMessage,
        history,
        // 用户自己撤回不需要红点。
        userUnseen: by === 'admin' ? true : current.userUnseen,
        updatedAt: now,
        ...extra,
      })
      .where(eq(roleRequests.id, current.id))
      .returning();
    await this.changed(tx, current.userId, current.id);
    return next!;
  }

  private async changed(tx: DbTx, userId: string, requestId: string | null): Promise<void> {
    await this.sync.appendUpdate(tx as unknown as Tx, userId, {
      type: 'data.changed',
      data: { section: 'role_requests', characterId: null, itemId: requestId },
    });
  }

  private async pushStatus(row: RoleRequestRow): Promise<void> {
    if (!this.push) return;
    const body =
      row.status === 'in_progress'
        ? (row.adminMessage ?? `你申请的「${row.roleName}」已开始制作`)
        : row.status === 'completed'
          ? (row.adminMessage ?? `你申请的「${row.roleName}」已做好`)
          : row.status === 'rejected'
            ? `你申请的「${row.roleName}」未通过：${row.adminMessage ?? ''}`
            : `你申请的「${row.roleName}」${STATUS_TEXT[row.status]}`;
    try {
      await this.push.send({
        userId: row.userId,
        kind: 'system',
        title: '角色制作申请',
        body: body.length > 100 ? `${body.slice(0, 99)}…` : body,
        deepLink: `/role-requests/${row.id}`,
        conversationId: null,
        dedupeKey: `role_request:${row.id}:${row.status}:${row.history.length}`,
        dedupeWindowHours: 1,
        respectsDoNotDisturb: true,
      });
    } catch (e) {
      this.logger.warn(`申请 ${row.id} 推送失败：${String(e)}`);
    }
  }

  /** 后台展示「这是谁」：一次批量取昵称 + 登录名，取不到不影响申请本身。 */
  private async labels(userIds: string[]): Promise<Record<string, IdentityUserLabel>> {
    const ids = [...new Set(userIds)];
    if (!ids.length || !this.directory) return {};
    try {
      return await this.directory.getUserLabels(ids);
    } catch {
      return {};
    }
  }

  private async images(row: Pick<RoleRequestRow, 'userId' | 'referenceMediaIds'>) {
    return Promise.all(
      row.referenceMediaIds.map(async (mediaId) => {
        try {
          return { mediaId, url: (await this.mediaRead.getMedia(row.userId, mediaId)).url };
        } catch {
          return { mediaId, url: null };
        }
      }),
    );
  }

  private async toDto(row: RoleRequestRow): Promise<RoleRequest> {
    return {
      requestId: row.id,
      roleName: row.roleName,
      basis: row.basis,
      categoryId: row.categoryId,
      sourceWork: row.sourceWork,
      referenceText: row.referenceText,
      referenceImages: await this.images(row),
      note: row.note,
      status: row.status,
      adminMessage: row.adminMessage,
      characterId: row.characterId,
      addedToContacts: row.addedToContacts,
      pointsCost: row.pointsCost,
      freeQuotaApplied: row.freeQuotaApplied,
      pointsCharged: row.pointsCharged,
      unseen: row.userUnseen,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private async toAdminDto(
    row: RoleRequestRow,
    labels: Record<string, IdentityUserLabel>,
  ): Promise<AdminRoleRequest> {
    return {
      ...(await this.toDto(row)),
      userId: row.userId,
      username: labels[row.userId]?.username ?? null,
      nickname: labels[row.userId]?.nickname ?? null,
      handledBy: row.handledBy,
      history: row.history.map((h) => ({ status: h.status, message: h.message, at: h.at })),
    };
  }
}
