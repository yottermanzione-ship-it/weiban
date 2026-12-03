/**
 * v3.4（ADR-0032 第 4 条）：上游账号调度——借鉴 sub2api 的账号池设计（只学思路，代码自写）。
 *
 * 一次调用：
 * 1. plan()：取该模型启用的路由 → 账号启用 → 状态正常且不在暂停中的排前面（暂停到期但仍标「不可用」的账号
 *    排在最后当「试探」）→ 优先级数字小的组先用 → 组内按权重排序。
 *    排序用「加权一致性散列」（rendezvous hashing）：分数 = −ln(u) / 权重，u 由「会话 + 模型 + 账号」散列得出。
 *    同一会话稳定落在同一账号（粘性会话，利于上游缓存命中）；该账号不可用时自然落到下一个；
 *    没有会话时 u 取随机数，等价于按权重比例分流。
 * 2. acquire()：按顺序试每个账号的并发 / 每分钟上限，拿到槽位就用它；网关失败可切到下一个。
 * 3. recordSuccess / recordFailure：成功清零连续失败；可切换的失败累加，达到阈值 → 暂停（cooldown）并标「不可用」；
 *    密钥失效 / 额度耗尽直接标对应状态（T-20261104a 起密钥失效要先通过同一把密钥的连通自检确认）。
 *    恢复靠 GatewayMaintenance 的探测（连通即恢复）。
 *
 * 2026-10-30 按模型区分（两层健康）：
 * - 账号级硬失败（密钥失效 / 额度耗尽）仍按原法：整个上游账号标对应状态并暂停，因为它确实影响该账号下所有模型。
 * - 模型级软失败（供应商报错 / 限流 / 超时 / 网络错误）只记到（模型，线路）上，不再记到上游账号上。
 *   连续失败达到阈值时只冷却这一条线路，其他走同一上游的模型不受影响；成功只清零这一条线路。
 * - 线路级冷却存在进程内存里（与本调度器已有的每账号限流同法，单实例部署）；
 *   重启后清零，模型若仍坏会在 3 次失败后再次冷却；硬失败仍以数据库为准，重启不丢。
 * - 探针只测上游连通（模型列表），不证明某个模型能生成，所以探针通过不清除线路级冷却；
 *   线路冷却到期后由真实调用试探，成功才清零。
 *
 * 每用户、每账号的并发与每分钟计数放在进程内存（单实例部署；多实例需改为共享存储，ADR-0032「代价」）。
 */
import { Inject, Injectable } from '@nestjs/common';
import type { RouteCostRates, UpstreamStatus } from '@weiban/contracts';
import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { CLOCK, DATABASE, type Clock, type Database } from '../../../platform/index.js';
import { modelRoutes, upstreams } from '../infra/db/schema.js';
import { retiredDecisionModelPattern } from '../domain/rules.js';
import { GatewayLimitsService } from './limits.js';
import { UpstreamService } from './upstreams.js';

export interface RouteCandidate {
  upstreamId: string;
  upstreamModelId: string;
  costRates?: RouteCostRates | undefined;
  /** 目录路由优先级；旧目录的默认主线路没有独立路由行。 */
  routePriority?: number;
  baseUrl: string;
  /** 3.24：上游协议（契约 UpstreamKind；文本调用按它选 OpenAI 兼容或 Anthropic 原生）。 */
  kind: string;
  maxConcurrency: number | null;
  rpmLimit: number | null;
  /** 暂停到期但状态仍为「不可用」的账号（排在最后试探）。 */
  probing: boolean;
}

/** 可以换账号重试的失败类别（同一次调用内切换，不等待）。内容被拒、请求错误不切换。 */
export const FAILOVER_CATEGORIES: readonly string[] = [
  'network_error',
  'provider_error',
  'rate_limited',
  'quota_exhausted',
  'invalid_key',
  'timeout',
];

const WINDOW_MS = 60_000;

/** A cross-model reserve must be useful to the alternate without starving an otherwise viable primary. */
export function reserveAlternateTimeMs(
  total: number,
  primaryTypical: number,
  backupTypical: number,
): number {
  if (!Number.isFinite(backupTypical) || backupTypical <= 0) return 0;
  const minBackup = backupTypical + 500;
  const available = Math.floor(total - primaryTypical - 500);
  if (available < minBackup) return 0;
  return Math.min(available, Math.max(minBackup, Math.min(Math.floor(total / 3), 20000)));
}

/** 0～1 之间的确定性数（散列）。 */
function unit(key: string): number {
  const h = createHash('sha256').update(key).digest();
  return (h.readUInt32BE(0) + 1) / 4_294_967_297;
}

@Injectable()
export class UpstreamScheduler {
  private readonly accountInFlight = new Map<string, number>();
  private readonly accountRateLimits = new Map<string, number>();
  private readonly userInFlight = new Map<string, number>();
  private readonly accountHits = new Map<string, number[]>();
  private readonly durations = new Map<string, number[]>();
  /** Only locally observed successful adapter durations are samples; no provider text is retained. */
  noteDuration(model: string, route: string, purpose: string, ms: number) {
    if (!Number.isFinite(ms) || ms <= 0) return;
    const key = [model, route, purpose].join('|');
    const list = this.durations.get(key) ?? [];
    list.push(ms);
    if (list.length > 20) list.shift();
    if (!this.durations.has(key) && this.durations.size >= 4096)
      this.durations.delete(this.durations.keys().next().value!);
    this.durations.set(key, list);
  }
  usefulWindowMs(model: string, route: string, purpose: string): number {
    const samples = this.durations.get([model, route, purpose].join('|'));
    if (!samples?.length) return 8000;
    const sorted = [...samples].sort((a, b) => a - b);
    return Math.min(30000, Math.max(5000, sorted[Math.floor(sorted.length / 2)]!));
  }
  private readonly userHits = new Map<string, number[]>();
  /** 线路级失败：key = 模型|上游，值 = {连续失败数，冷却到期毫秒}。 */
  private readonly routeFailures = new Map<
    string,
    { count: number; cooldownUntil: number; rateFailures?: number }
  >();

  private routeKey(modelKey: string, upstreamId: string): string {
    return `${modelKey}|${upstreamId}`;
  }

  /** 该线路是否在冷却中（到期后自动清掉，恢复为可试探；未冷却的计数不清除）。 */
  private routeCoolingUntil(modelKey: string, upstreamId: string): number | null {
    const entry = this.routeFailures.get(this.routeKey(modelKey, upstreamId));
    if (!entry || entry.cooldownUntil === 0) return null;
    if (entry.cooldownUntil <= this.clock.nowMs()) {
      if (!entry.rateFailures || this.clock.nowMs() - entry.cooldownUntil > 300_000)
        this.routeFailures.delete(this.routeKey(modelKey, upstreamId));
      return null;
    }
    return entry.cooldownUntil;
  }

  /** Legacy primary-route fallback must respect the same per-model cooldown as route planning. */
  isRouteCooling(modelKey: string, upstreamId: string): boolean {
    return this.routeCoolingUntil(modelKey, upstreamId) !== null;
  }

  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(GatewayLimitsService) private readonly limits: GatewayLimitsService,
    @Inject(UpstreamService) private readonly upstreams: UpstreamService,
  ) {}

  /** 该模型可用的账号。个人角色调用按用户+角色粘性，其它请求按会话；没有键时按权重随机。 */
  async plan(modelKey: string, stickyKey: string | null): Promise<RouteCandidate[]> {
    const rows = await this.database.db
      .select({ route: modelRoutes, upstream: upstreams })
      .from(modelRoutes)
      .innerJoin(upstreams, eq(upstreams.id, modelRoutes.upstreamId))
      .where(
        and(
          eq(modelRoutes.modelKey, modelKey),
          eq(modelRoutes.enabled, true),
          eq(upstreams.enabled, true),
          sql`${upstreams.kind} <> 'jev' AND ${modelRoutes.upstreamModelId} !~* ${retiredDecisionModelPattern}`,
        ),
      )
      .orderBy(asc(modelRoutes.priority), asc(upstreams.priority));
    const now = this.clock.nowMs();
    const scored = rows
      .map(({ route, upstream }) => {
        const cooling = upstream.cooldownUntil !== null && upstream.cooldownUntil.getTime() > now;
        const healthy = upstream.status === 'active' && !cooling;
        const probing = upstream.status === 'unavailable' && !cooling;
        if (!healthy && !probing) return null;
        // 线路级冷却：只跳过这一条线路，不影响同一上游的其他模型。
        if (this.routeCoolingUntil(modelKey, upstream.id) !== null) return null;
        const weight = Math.max(1, route.weight) * Math.max(1, upstream.weight);
        const u = stickyKey
          ? unit(`${stickyKey}|${modelKey}|${upstream.id}`)
          : Math.random() || 1e-9;
        return {
          candidate: {
            upstreamId: upstream.id,
            upstreamModelId: route.upstreamModelId,
            costRates: route.costRates ?? undefined,
            routePriority: route.priority,
            baseUrl: upstream.baseUrl,
            kind: upstream.kind,
            maxConcurrency: upstream.maxConcurrency,
            rpmLimit: upstream.rpmLimit,
            probing,
          },
          // 路由优先级在前，账号优先级其次
          tier: [probing ? 1 : 0, route.priority, upstream.priority] as const,
          score: -Math.log(u) / weight,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    scored.sort(
      (a, b) =>
        a.tier[0] - b.tier[0] ||
        a.tier[1] - b.tier[1] ||
        a.tier[2] - b.tier[2] ||
        a.score - b.score,
    );
    return scored.map((s) => s.candidate);
  }

  // ---------- 每用户限流 ----------

  private readonly waiting = new Map<
    string,
    Array<{ interactive: boolean; wake: () => boolean }>
  >();
  /** Under contention an interactive request gets the next free slot. No quota is taken while queued. */
  async acquireUser(userId: string, interactive = true, waitMs = 0): Promise<boolean> {
    const limits = await this.limits.get();
    const take = () => {
      const n = this.userInFlight.get(userId) ?? 0;
      if (limits.perUserConcurrency !== null && n >= limits.perUserConcurrency) return false;
      if (!this.hit(this.userHits, userId, limits.perUserRpm)) return false;
      this.userInFlight.set(userId, n + 1);
      return true;
    };
    if (take()) return true;
    if (waitMs <= 0 || (this.waiting.get(userId)?.length ?? 0) >= 8) return false;
    return new Promise((resolve) => {
      const q = this.waiting.get(userId) ?? [];
      const remove = () => {
        const pos = q.indexOf(item);
        if (pos >= 0) q.splice(pos, 1);
        if (!q.length) this.waiting.delete(userId);
      };
      const timer = setTimeout(
        () => {
          remove();
          resolve(false);
        },
        Math.min(250, waitMs),
      );
      const item = {
        interactive,
        wake: () => {
          if (!take()) return false;
          clearTimeout(timer);
          remove();
          resolve(true);
          return true;
        },
      };
      q.push(item);
      this.waiting.set(userId, q);
    });
  }

  releaseUser(userId: string): void {
    const n = (this.userInFlight.get(userId) ?? 1) - 1;
    if (n <= 0) this.userInFlight.delete(userId);
    else this.userInFlight.set(userId, n);
    const queue = this.waiting.get(userId);
    (queue?.find((q) => q.interactive) ?? queue?.[0])?.wake();
  }

  // ---------- 每账号限流 ----------

  /** 占用账号槽位；超出账号并发或每分钟上限时返回 false。 */
  acquireAccount(c: RouteCandidate): boolean {
    return this.accountSlot(c, true) === null;
  }

  /** 只检查此刻的并发/RPM余量，不占用备用账号，也不消耗请求次数。 */
  canAcquireAccount(c: RouteCandidate): boolean {
    return this.accountSlot(c, false) === null;
  }

  accountUnavailableReason(c: RouteCandidate) {
    return this.accountSlot(c, false);
  }

  private accountSlot(
    c: RouteCandidate,
    take: boolean,
  ): 'account_rate_limited' | 'account_concurrency_limited' | null {
    const rateUntil = this.accountRateLimits.get(c.upstreamId);
    if (rateUntil !== undefined) {
      if (rateUntil > this.clock.nowMs()) return 'account_rate_limited';
      this.accountRateLimits.delete(c.upstreamId);
    }
    const inFlight = this.accountInFlight.get(c.upstreamId) ?? 0;
    if (c.maxConcurrency !== null && inFlight >= c.maxConcurrency)
      return 'account_concurrency_limited';
    if (!this.hit(this.accountHits, c.upstreamId, c.rpmLimit, take)) return 'account_rate_limited';
    if (take) this.accountInFlight.set(c.upstreamId, inFlight + 1);
    return null;
  }

  releaseAccount(upstreamId: string): void {
    const n = (this.accountInFlight.get(upstreamId) ?? 1) - 1;
    if (n <= 0) this.accountInFlight.delete(upstreamId);
    else this.accountInFlight.set(upstreamId, n);
  }

  inFlight(upstreamId: string): number {
    return this.accountInFlight.get(upstreamId) ?? 0;
  }

  // ---------- 健康 ----------

  async recordSuccess(
    upstreamId: string,
    modelKey?: string,
    fromDispatchedRequest = false,
  ): Promise<void> {
    if (modelKey && (!fromDispatchedRequest || !this.isRouteCooling(modelKey, upstreamId)))
      this.routeFailures.delete(this.routeKey(modelKey, upstreamId));
    const now = this.clock.now();
    const [row] = await this.database.db
      .update(upstreams)
      .set({ consecutiveFailures: 0, cooldownUntil: null, lastUsedAt: now })
      .where(
        and(eq(upstreams.id, upstreamId), inArray(upstreams.status, ['active', 'unavailable'])),
      )
      .returning({ status: upstreams.status });
    if (row && row.status !== 'active')
      await this.upstreams.reportStatus(upstreamId, 'active', 'gateway');
  }

  /**
   * 记一次失败。密钥失效 / 额度耗尽立即标对应状态并暂停整个账号；
   * 其他可切换的失败只记到（模型，线路），达到阈值只冷却这一条线路，不动上游账号。
   * 内容被拒、请求错误、空输出等不算账号故障，调用方不要传进来。
   * 未传模型时退回旧法（按账号记），调用方应一律传模型。
   * T-20261104a：密钥失效先确认（UpstreamService.keyStillWorks，同一把密钥的连通测试，结果缓存 60 秒）；
   * 账号自检成功不标密钥失效。文字路径在调用方区分权限、内容及不确定错误。
   */
  async recordFailure(
    upstreamId: string,
    category: string,
    modelKey?: string,
    retryAfterMs?: number,
    limitScope?: 'account' | 'model',
  ): Promise<void> {
    if (category === 'invalid_key' && (await this.upstreams.keyStillWorks(upstreamId))) return;
    const limits = await this.limits.get();
    const now = this.clock.nowMs();
    const until = new Date(now + limits.cooldownSeconds * 1000);
    if (category !== 'invalid_key' && category !== 'quota_exhausted' && modelKey) {
      const key = this.routeKey(modelKey, upstreamId);
      const entry = this.routeFailures.get(key) ?? { count: 0, cooldownUntil: 0 };
      entry.count += 1;
      if (category === 'rate_limited') {
        entry.rateFailures = (entry.rateFailures ?? 0) + 1;
        const delay =
          retryAfterMs ?? Math.min(60_000, 2000 * 2 ** Math.min(entry.rateFailures - 1, 5));
        entry.cooldownUntil = Math.max(entry.cooldownUntil, now + Math.max(1000, delay));
        if (limitScope === 'account')
          this.accountRateLimits.set(
            upstreamId,
            Math.max(this.accountRateLimits.get(upstreamId) ?? 0, entry.cooldownUntil),
          );
      } else if (category === 'permission_denied' || entry.count >= limits.failureThreshold)
        entry.cooldownUntil = Math.max(entry.cooldownUntil, until.getTime());
      this.routeFailures.set(key, entry);
      return;
    }
    const [row] = await this.database.db
      .update(upstreams)
      .set({
        consecutiveFailures: sql`${upstreams.consecutiveFailures} + 1`,
        lastError: category.slice(0, 64),
        lastUsedAt: new Date(now),
      })
      .where(eq(upstreams.id, upstreamId))
      .returning({ failures: upstreams.consecutiveFailures });
    if (!row) return;
    let next: UpstreamStatus | null = null;
    if (category === 'invalid_key') next = 'invalid';
    else if (category === 'quota_exhausted') next = 'quota_exhausted';
    else if (row.failures >= limits.failureThreshold) next = 'unavailable';
    if (!next) return;
    await this.database.db
      .update(upstreams)
      .set({ cooldownUntil: until })
      .where(eq(upstreams.id, upstreamId));
    await this.upstreams.reportStatus(
      upstreamId,
      next,
      'gateway',
      category === 'rate_limited' ? 'provider_error' : category,
    );
  }

  /** 滑动 1 分钟窗口计数；limit 为 null 不限。返回 false 表示已满（不记这次）。 */
  private hit(map: Map<string, number[]>, key: string, limit: number | null, take = true): boolean {
    if (limit === null) return true;
    const now = this.clock.nowMs();
    const list = (map.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
    if (list.length >= limit) {
      map.set(key, list);
      return false;
    }
    if (take) list.push(now);
    map.set(key, list);
    return true;
  }
}
