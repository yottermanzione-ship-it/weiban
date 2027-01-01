/** 路由计费证据只来自管理员核准配置；估算器不在此充当上限。 */
import { Inject, Injectable } from '@nestjs/common';
import {
  RouteBillingBounds,
  USAGE_MISSING_ALERT_STREAK,
  type UsageQuantities,
} from '@weiban/contracts';
import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import {
  DATABASE,
  CLOCK,
  AUDIT_LOG,
  OUTBOX,
  type Database,
  type Clock,
  type AuditLog,
  type DbTx,
  type Outbox,
} from '../../../platform/index.js';
import {
  modelRoutes,
  modelCatalog,
  platformPurposeLimits,
  webToolLimits,
} from '../infra/db/schema.js';
import { localDate } from '../../../platform/time/local-time.js';
import type { RouteCandidate } from './scheduler.js';
export type VerifiedRoute = RouteCandidate & { billingBounds: RouteBillingBounds };
const PREVIEW = 'personal_voice_preview';
// 平台承担固定短句成本。所有账号和进程共用窗口，达到任一上限即停止派发。
const PREVIEW_CAP = { minute: 30, day: 1000 };
interface PreviewReservation {
  day: string;
  minute: Date;
  modelKey: string;
  ttsChars: number;
}
const previewWindows = (day: string, minute: Date) => [
  { key: PREVIEW + ':global:day', window: day, cap: PREVIEW_CAP.day },
  { key: PREVIEW + ':global:minute', window: minute.toISOString(), cap: PREVIEW_CAP.minute },
];
export function boundsEvidence(bounds: unknown) {
  return createHash('sha256').update(JSON.stringify(bounds)).digest('hex');
}
export function checkedBounds(raw: unknown, clock: Clock): RouteBillingBounds | null {
  const parsed = RouteBillingBounds.safeParse(raw);
  // 3.24：核对时间可选（后台不再填，保存时由服务器记下）；带了的不能在未来
  return parsed.success &&
    !parsed.data.pauseReason &&
    (parsed.data.checkedAt === undefined || Date.parse(parsed.data.checkedAt) <= clock.nowMs())
    ? parsed.data
    : null;
}
@Injectable()
export class BillingBoundsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
    @Inject(OUTBOX) private readonly outbox: Outbox,
  ) {}
  async get(
    modelKey: string,
    upstreamId: string,
    upstreamModelId: string,
    freeChatOnly = false,
  ): Promise<RouteBillingBounds | null> {
    const [route] = await this.db.db
      .select()
      .from(modelRoutes)
      .where(and(eq(modelRoutes.modelKey, modelKey), eq(modelRoutes.upstreamId, upstreamId)));
    const [catalog] = await this.db.db
      .select()
      .from(modelCatalog)
      .where(eq(modelCatalog.modelKey, modelKey));
    if (!catalog?.enabled || (route && !route.enabled)) return null;
    // 选路后管理员仍可能改价、换线路或移除识图，派发之前再次核对。
    if (
      freeChatOnly &&
      (!route ||
        catalog.deletedAt ||
        !catalog.scenarios.includes('chat') ||
        !catalog.capabilities.includes('vision') ||
        catalog.capabilities.includes('adult_content') ||
        Object.values(route.costRates ?? {}).some((v) => v !== 0))
    )
      return null;
    let raw: unknown = route?.upstreamModelId === upstreamModelId ? route.billingBounds : null;
    if (!route) {
      if (catalog.upstreamId === upstreamId && catalog.upstreamModelId === upstreamModelId)
        raw = catalog.billingBounds;
    }
    return checkedBounds(raw, this.clock);
  }
  async text(
    modelKey: string,
    candidates: RouteCandidate[],
    imageCount: number,
    /** null = 聊天未指定业务小额度，使用各线路核准的完整输出上限（含思考）。 */
    requested: number | null,
    /** 批 EJ：后台任务另给的思考预算；线路核验只看正文额度，计费上限另外加上思考。 */
    thinkingBudget = 0,
  ) {
    const verified: VerifiedRoute[] = [];
    for (const candidate of candidates) {
      const b = await this.get(modelKey, candidate.upstreamId, candidate.upstreamModelId);
      if (b?.text && b.text.maxOutputTokens >= (requested ?? 1) && b.text.maxImages >= imageCount)
        verified.push({ ...candidate, billingBounds: b });
    }
    if (!verified.length) return null;
    const usage: UsageQuantities = {
      inputTokens: Math.max(...verified.map((r) => r.billingBounds.text!.contextTokens)),
      outputTokens: Math.max(
        ...verified.map((r) =>
          Math.min(
            32000,
            requested === null
              ? r.billingBounds.text!.maxOutputTokens
              : Math.ceil(requested * 1.5) + Math.max(0, thinkingBudget),
            r.billingBounds.text!.maxOutputTokens,
          ),
        ),
      ),
    };
    return {
      routes: verified,
      ceiling: {
        usage,
        evidence: boundsEvidence(
          verified.map((r) => ({
            upstreamId: r.upstreamId,
            upstreamModelId: r.upstreamModelId,
            bounds: r.billingBounds,
          })),
        ),
      },
    };
  }
  /** 报价/可用性用已启用且核准的全部可能路由，不以用户消息长度经验估费。 */
  async profiles(modelKey: string): Promise<RouteBillingBounds[]> {
    const routes = await this.db.db
      .select()
      .from(modelRoutes)
      .where(eq(modelRoutes.modelKey, modelKey));
    const tuples = routes.length
      ? routes
      : await this.db.db.select().from(modelCatalog).where(eq(modelCatalog.modelKey, modelKey));
    const profiles: RouteBillingBounds[] = [];
    for (const tuple of tuples) {
      const proof = await this.get(modelKey, tuple.upstreamId, tuple.upstreamModelId);
      if (proof) profiles.push(proof);
    }
    return profiles;
  }
  /**
   * 3.26（G3-2）：记录一次上游调用有没有返回用量（取代原「用量未知 → 暂停线路」）。
   * - reported：上游报了用量，这条线路的连续缺用量计数清零；
   * - missing：成功返回但缺少完整用量，计数 +1。连续达到
   *   USAGE_MISSING_ALERT_STREAK 次时写审计、发一条管理员提醒（info，只进后台列表），本轮不再重复提醒；
   *   **不停用线路**（总经理 10-21 确认）。
   * 按目录模型、账号和上游模型名确定线路，避免同账号的其他模型累计或清除本线路的告警。
   */
  async recordUsage(
    modelKey: string,
    route: { upstreamId: string; upstreamModelId: string },
    state: 'reported' | 'local' | 'missing',
    transaction?: DbTx,
  ): Promise<void> {
    const where = and(
      eq(modelRoutes.modelKey, modelKey),
      eq(modelRoutes.upstreamId, route.upstreamId),
      eq(modelRoutes.upstreamModelId, route.upstreamModelId),
    );
    if (state !== 'missing') {
      const db = transaction?.db ?? this.db.db;
      await db
        .update(modelRoutes)
        .set({ usageMissingStreak: 0, usageMissingSince: null, usageMissingAlertedAt: null })
        .where(and(where, gt(modelRoutes.usageMissingStreak, 0)));
      return;
    }
    const run = async (tx: DbTx) => {
      const now = this.clock.now();
      const [updated] = await tx.db
        .update(modelRoutes)
        .set({
          usageMissingStreak: sql`${modelRoutes.usageMissingStreak} + 1`,
          usageMissingSince: sql`coalesce(${modelRoutes.usageMissingSince}, ${now})`,
        })
        .where(where)
        .returning({
          streak: modelRoutes.usageMissingStreak,
          alertedAt: modelRoutes.usageMissingAlertedAt,
        });
      if (!updated || updated.streak < USAGE_MISSING_ALERT_STREAK || updated.alertedAt) return;
      await tx.db.update(modelRoutes).set({ usageMissingAlertedAt: now }).where(where);
      const streak = updated.streak;
      const name =
        route.upstreamModelId.length > 60
          ? `${route.upstreamModelId.slice(0, 57)}...`
          : route.upstreamModelId;
      await this.outbox.publish(tx, 'platform.admin_alert_raised', 'model_access', {
        kind: 'upstream_usage_missing',
        severity: 'info',
        dedupeKey: `upstream_usage_missing:${route.upstreamId}:${createHash('sha256')
          .update(JSON.stringify([modelKey, route.upstreamModelId]))
          .digest('hex')
          .slice(0, 16)}`,
        summary: `线路「${name}」连续 ${streak} 次成功调用缺少完整供应商用量。可在调用明细核对本地估算。`,
        refs: { upstreamId: route.upstreamId, modelKey },
      });
      await this.audit.record(
        {
          module: 'model_access',
          action: 'billing_bounds.usage_missing_streak',
          actorType: 'system',
          targetType: 'model',
          targetId: modelKey,
          details: {
            upstreamId: route.upstreamId,
            upstreamModelId: route.upstreamModelId,
            streak,
            models: [modelKey],
          },
        },
        tx,
      );
    };
    if (transaction) await run(transaction);
    else await this.db.transaction(run);
  }

  /** 北京自然日+自然分钟窗口，用户别名/进程重启不刷新额度。仅首次逻辑请求调用，cache重放不消耗。 */
  async consumePurpose(userId: string, purpose: 'search_candidates'): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('model:platform:' || $1 || ':' || $2,0))",
        [userId, purpose],
      );
      return this.consumeUserWindow(tx, userId, purpose, this.clock.now());
    });
  }

  private async consumeUserWindow(
    tx: DbTx,
    userId: string,
    purpose: 'search_candidates' | typeof PREVIEW,
    now: Date,
  ) {
    const caps = purpose === PREVIEW ? { minute: 3, day: 10 } : { minute: 5, day: 20 };
    const day = localDate(now, 'Asia/Shanghai'),
      minute = new Date(Math.floor(now.getTime() / 60000) * 60000);
    const [old] = await tx.db
      .select()
      .from(platformPurposeLimits)
      .where(
        and(eq(platformPurposeLimits.userId, userId), eq(platformPurposeLimits.purpose, purpose)),
      );
    const count = old?.day === day ? old.count : 0,
      minuteCount = old?.minuteStarts.getTime() === minute.getTime() ? old.minuteCount : 0;
    if (count >= caps.day || minuteCount >= caps.minute) return false;
    const value = {
      userId,
      purpose,
      day,
      count: count + 1,
      minuteStarts: minute,
      minuteCount: minuteCount + 1,
    };
    await tx.db
      .insert(platformPurposeLimits)
      .values(value)
      .onConflictDoUpdate({
        target: [platformPurposeLimits.userId, platformPurposeLimits.purpose],
        set: value,
      });
    return true;
  }

  private async lockPreview(tx: DbTx) {
    await tx.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('model:personal_voice_preview:global',0))",
    );
  }

  /** 先提交平台和个人额度再发送。即使发出后进程中断，也不会漏计供应商成本。 */
  async reserveVoicePreview(
    userId: string,
    modelKey: string,
    ttsChars: number,
    authorize: (tx: DbTx) => Promise<boolean>,
  ): Promise<PreviewReservation | 'not_found' | 'rate_limited'> {
    return this.db.transaction(async (tx) => {
      if (!(await authorize(tx))) return 'not_found';
      await this.lockPreview(tx);
      const now = this.clock.now();
      const day = localDate(now, 'Asia/Shanghai');
      const minute = new Date(Math.floor(now.getTime() / 60000) * 60000);
      const windows = previewWindows(day, minute);
      const rows = await tx.db
        .select()
        .from(webToolLimits)
        .where(
          inArray(
            webToolLimits.key,
            windows.map((w) => w.key),
          ),
        );
      const changes = windows.map(({ key, window, cap }) => {
        const used = rows.find((r) => r.key === key && r.window === window)?.count ?? 0;
        return { value: { key, window, count: used + 1, updatedAt: now }, full: used >= cap };
      });
      if (changes.some((c) => c.full) || !(await this.consumeUserWindow(tx, userId, PREVIEW, now)))
        return 'rate_limited';
      for (const { value } of changes)
        await tx.db
          .insert(webToolLimits)
          .values(value)
          .onConflictDoUpdate({ target: webToolLimits.key, set: value });
      const reservation = { day, minute, modelKey, ttsChars };
      await this.previewAudit(tx, reservation, 'reserved');
      return reservation;
    });
  }

  /** 仅在确定未发起调用时退还，窗口已重置或账号已清理则不重建旧计数。 */
  async cancelVoicePreview(userId: string, reservation: PreviewReservation) {
    await this.db.transaction(async (tx) => {
      await this.lockPreview(tx);
      const { day, minute } = reservation;
      const user = platformPurposeLimits;
      await tx.db
        .update(user)
        .set({
          count: sql`greatest(0, ${user.count} - 1)`,
          minuteCount: sql`case when ${user.minuteStarts} = ${minute.toISOString()} then greatest(0, ${user.minuteCount} - 1) else ${user.minuteCount} end`,
        })
        .where(and(eq(user.userId, userId), eq(user.purpose, PREVIEW), eq(user.day, day)));
      for (const { key, window } of previewWindows(day, minute)) {
        await tx.db
          .update(webToolLimits)
          .set({ count: sql`greatest(0, ${webToolLimits.count} - 1)` })
          .where(and(eq(webToolLimits.key, key), eq(webToolLimits.window, window)));
      }
      await this.previewAudit(tx, reservation, 'cancelled');
    });
  }

  private previewAudit(
    tx: DbTx,
    reservation: PreviewReservation,
    action: 'reserved' | 'cancelled',
  ) {
    return this.audit.record(
      {
        module: 'model_access',
        action: PREVIEW + '.' + action,
        actorType: 'system',
        targetType: 'model',
        targetId: reservation.modelKey,
        details: {
          day: reservation.day,
          ttsChars: reservation.ttsChars,
          billedTo: 'platform',
          dailyLimit: PREVIEW_CAP.day,
        },
      },
      tx,
    );
  }
}

/**
 * 3.27（H1 先用后扣）：计费拒绝原因 → 网关对外错误。
 * price_missing → model_unavailable；并发已满 → provider_unavailable（暂时，稍后可重试）；
 * 异常巨额 → budget_exceeded（与后台上限同类：不调用、不扣费）。
 */
export function reserveErrorToGenerate(
  error: import('@weiban/contracts').ReserveError,
): 'model_unavailable' | 'provider_unavailable' | 'insufficient_balance' | 'budget_exceeded' {
  switch (error) {
    case 'price_missing':
      return 'model_unavailable';
    case 'concurrency_limited':
      return 'provider_unavailable';
    case 'request_too_large':
      return 'budget_exceeded';
    default:
      return error;
  }
}
