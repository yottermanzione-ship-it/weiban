/**
 * 上游登记（billing.md 3.1）：平台密钥信封加密、掩码、连通测试、更换、删除、审计；上游状态与状态事件。
 *
 * 密钥规则（security-and-privacy.md 第 3 节）：
 * - 密钥原文只出现在「登记 / 更换」请求里，先做连通测试，成功才加密保存（AAD = upstream:{id}）；
 * - 数据库只有密文和掩码；任何返回值只有掩码；日志、审计、事件里都不出现密钥；
 * - 解密只在 withApiKey() 里发生（D-L0-09 的网关发请求那一刻用），用完即弃。
 */
import { createHash } from 'node:crypto';
import { FREE_GATEWAY_BASE, isFreeGateway } from '../domain/free-route.js';
import { Inject, Injectable } from '@nestjs/common';
import type { AdminAlertFacts, Upstream, UpstreamKind, UpstreamStatus } from '@weiban/contracts';
import { and, asc, eq, gte, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import type { z } from 'zod';
import {
  APP_CONFIG,
  AUDIT_LOG,
  AppError,
  CLOCK,
  DATABASE,
  ENVELOPE_CRYPTO,
  LOGGER,
  OUTBOX,
  PLATFORM_KEY_OWNER,
  UPSTREAM_AUTH_REJECTED_ALERT,
  newId,
  type AppConfig,
  type AuditLog,
  type Clock,
  type Database,
  type DbTx,
  type EnvelopeCrypto,
  type Logger,
  type Outbox,
} from '../../../platform/index.js';
import {
  checkBaseUrl,
  formatMask,
  maskParts,
  normalizeApiKey,
  isRetiredDecisionModel,
  statusAfterTest,
  upstreamAad,
  type UpstreamTestFailure,
} from '../domain/rules.js';
import {
  modelAccessSettings,
  modelCatalog,
  modelRoutes,
  upstreamStatus,
  upstreams,
  usageRecords,
} from '../infra/db/schema.js';
import { beijingDay, beijingDayRange } from '../domain/rules.js';
import { fetchUpstreamModels } from '../infra/upstream-probe.js';
import { UPSTREAM_PROBE, type UpstreamProbe } from '../tokens.js';

type UpstreamRow = typeof upstreams.$inferSelect;
type Kind = z.infer<typeof UpstreamKind>;

function assertActiveProtocol(kind: string | undefined) {
  if (kind === 'jev') throw new AppError('bad_request', '专用决策协议已停用', { status: 422 });
}

/** 上游状态变化的来源（记在 upstream_status.source）。 */
export type StatusSource = 'created' | 'admin_test' | 'key_rotated' | 'gateway' | 'probe';

/**
 * T-20261104a：真实调用回「密钥失效」（invalid_key）后，同一上游的密钥自检结果在进程内保留多久。
 * 这段时间内同一上游再遇到 401 / 403 直接用这次的结论，不再发测试（避免同一时间很多请求一起自检）。
 */
export const KEY_SELF_CHECK_TTL_MS = 60_000;

/**
 * T-20261104f：上游「权限类拒绝」提醒发过的时间记在 model_access.settings 的这个键下（每个上游一行，值 { at }）。
 * 冷却期按它判断：进程重启、以后多进程也不会在冷却期内重复发。
 */
export const AUTH_REJECTED_ALERT_KEY_PREFIX = 'upstream_auth_rejected_alerted:';

export function toUpstream(
  row: UpstreamRow,
  extra?: { inFlight?: number; todayCalls?: number; todayCostMicros?: number },
): Upstream {
  return {
    upstreamId: row.id,
    name: row.name,
    kind: row.kind as Kind,
    baseUrl: row.baseUrl,
    maskedKey: row.secretCiphertext.length
      ? formatMask(row.displayPrefix, row.displaySuffix)
      : '未配置',
    status: row.status as UpstreamStatus,
    statusChangedAt: row.statusChangedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    provider: row.provider,
    priority: row.priority,
    weight: row.weight,
    maxConcurrency: row.maxConcurrency,
    rpmLimit: row.rpmLimit,
    enabled: row.enabled,
    note: row.note,
    cooldownUntil: row.cooldownUntil?.toISOString() ?? null,
    consecutiveFailures: row.consecutiveFailures,
    lastError: row.lastError,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    lastTestedAt: row.lastTestedAt?.toISOString() ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    ...(extra?.inFlight !== undefined ? { inFlight: extra.inFlight } : {}),
    ...(extra?.todayCalls !== undefined ? { todayCalls: extra.todayCalls } : {}),
    ...(extra?.todayCostMicros !== undefined ? { todayCostMicros: extra.todayCostMicros } : {}),
  };
}

/** v3.4：上游账号的调度参数（创建 / 修改共用）。 */
export interface UpstreamPoolFields {
  provider?: string;
  priority?: number;
  weight?: number;
  maxConcurrency?: number | null;
  rpmLimit?: number | null;
  enabled?: boolean;
  note?: string | null;
}

@Injectable()
export class UpstreamService {
  private readonly log: Logger;
  /** T-20261104a：密钥自检结果（按上游；存进行中的 Promise，同一时间的请求共用一次测试）。 */
  private readonly keyChecks = new Map<
    string,
    { at: number; ok: Promise<UpstreamTestFailure | 'no_key' | 'ok'> }
  >();
  /** T-20261104f：每个上游最近的「401 / 403 但自检通过」时刻（毫秒，进程内滑动窗口）。 */
  private readonly authRejections = new Map<string, number[]>();
  /** T-20261104f：提醒冷却到期时刻（进程内快路径；权威记录在 model_access.settings）。 */
  private readonly authAlertQuietUntil = new Map<string, number>();

  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENVELOPE_CRYPTO) private readonly crypto: EnvelopeCrypto,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
    @Inject(OUTBOX) private readonly outbox: Outbox,
    @Inject(UPSTREAM_PROBE) private readonly probe: UpstreamProbe,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: Logger,
  ) {
    this.log = logger.child({ module: 'model_access' });
  }

  /** 账号列表（v3.4 带今日调用数、今日成本；inFlight 由调用方从调度器取）。 */
  async list(inFlight?: (upstreamId: string) => number): Promise<Upstream[]> {
    const rows = await this.database.db
      .select()
      .from(upstreams)
      .orderBy(asc(upstreams.priority), asc(upstreams.createdAt), asc(upstreams.id));
    const today = await this.todayStats();
    return rows.map((row) =>
      toUpstream(row, {
        ...(inFlight ? { inFlight: inFlight(row.id) } : {}),
        todayCalls: today.get(row.id)?.calls ?? 0,
        todayCostMicros: today.get(row.id)?.cost ?? 0,
      }),
    );
  }

  /** 今天（北京时间）各账号的调用次数与成本。 */
  private async todayStats(): Promise<Map<string, { calls: number; cost: number }>> {
    const { from, to } = beijingDayRange(beijingDay(this.clock.now()));
    const rows = await this.database.db
      .select({
        upstreamId: usageRecords.upstreamId,
        calls: sql<string>`count(*)`,
        // 总成本已包含吸收额。仅失败行缺总额时回退到解冻吸收额，待核上界不算已发生成本。
        cost: sql<string>`coalesce(sum(case
          when ${usageRecords.status} = 'failed' and ${usageRecords.costMicros} = 0 then ${usageRecords.absorbedCostMicros}
          else ${usageRecords.costMicros} end), 0)`,
      })
      .from(usageRecords)
      .where(
        and(
          gte(usageRecords.createdAt, from),
          lt(usageRecords.createdAt, to),
          ne(usageRecords.status, 'pending'),
        ),
      )
      .groupBy(usageRecords.upstreamId);
    return new Map(
      rows.map((r) => [r.upstreamId, { calls: Number(r.calls), cost: Number(r.cost) }]),
    );
  }

  async create(
    adminId: string,
    input: {
      name: string;
      kind: Kind;
      baseUrl: string;
      apiKey: string;
      saveOnTestFailure?: boolean;
    } & UpstreamPoolFields,
  ): Promise<Upstream> {
    assertActiveProtocol(input.kind);
    const baseUrl = this.checkBaseUrl(input.baseUrl);
    if (isFreeGateway(baseUrl) && input.kind !== 'openai_compatible')
      throw new AppError('bad_request', '免费线路仅支持 OpenAI 兼容接口');
    const apiKey = this.checkKey(input.apiKey);
    const failure = await this.runProbe(input.kind, baseUrl, apiKey);
    if (failure && !input.saveOnTestFailure) {
      await this.audit.record({
        module: 'model_access',
        action: 'upstream.test_failed',
        actorType: 'admin',
        actorId: adminId,
        targetType: 'upstream',
        details: { stage: 'create', name: input.name, reason: failure },
      });
      throw testFailed(failure);
    }
    if (isFreeGateway(baseUrl)) throw new AppError('conflict', '请从 V1 Free 专用入口绑定');
    return this.database.transaction((tx) =>
      this.insertChecked(tx, adminId, input, baseUrl, apiKey, failure),
    );
  }

  private async insertChecked(
    tx: DbTx,
    adminId: string,
    input: { name: string; kind: Kind } & UpstreamPoolFields,
    baseUrl: string,
    apiKey: string,
    failure: UpstreamTestFailure | null,
  ) {
    const id = newId();
    const now = this.clock.now();
    const mask = maskParts(apiKey);
    const initial = statusAfterTest(failure);
    const sealed = await this.crypto.seal(PLATFORM_KEY_OWNER, upstreamAad(id), apiKey, tx);
    const [row] = await tx.db
      .insert(upstreams)
      .values({
        id,
        name: input.name,
        kind: input.kind,
        baseUrl,
        secretCiphertext: sealed,
        displayPrefix: mask.prefix,
        displaySuffix: mask.suffix,
        status: initial,
        statusChangedAt: now,
        lastTestedAt: now,
        createdAt: now,
        updatedAt: now,
        provider: input.provider ?? input.kind,
        priority: input.priority ?? 1,
        weight: input.weight ?? 100,
        maxConcurrency: input.maxConcurrency ?? null,
        rpmLimit: input.rpmLimit ?? null,
        enabled: input.enabled ?? true,
        note: input.note ?? null,
        lastError: failure,
      })
      .returning();
    await tx.db.insert(upstreamStatus).values({
      id: newId(),
      upstreamId: id,
      fromStatus: null,
      toStatus: initial,
      source: 'created',
      failure,
      changedAt: now,
    });
    await this.audit.record(
      {
        module: 'model_access',
        action: 'upstream.created',
        actorType: 'admin',
        actorId: adminId,
        targetType: 'upstream',
        targetId: id,
        details: { name: input.name, kind: input.kind, baseUrl },
      },
      tx,
    );
    return toUpstream(must(row));
  }

  /** v3.4：修改账号（不含密钥）。改地址会清空暂停与连续失败。 */
  async update(
    adminId: string,
    upstreamId: string,
    patch: UpstreamPoolFields & { name?: string; baseUrl?: string; kind?: Kind },
  ): Promise<Upstream> {
    const baseUrl = patch.baseUrl !== undefined ? this.checkBaseUrl(patch.baseUrl) : undefined;
    return this.database.transaction(async (tx) => {
      const before = await this.lock(tx, upstreamId);
      assertActiveProtocol(before.kind);
      assertActiveProtocol(patch.kind);
      if (
        isFreeGateway(before.baseUrl) !== isFreeGateway(baseUrl ?? before.baseUrl) ||
        (isFreeGateway(before.baseUrl) && (patch.kind ?? before.kind) !== 'openai_compatible')
      )
        throw new AppError('bad_request', '免费线路与外部线路的密钥不能混用，请独立登记');
      if (
        isFreeGateway(before.baseUrl) &&
        ((patch.enabled === true && !before.enabled) ||
          (patch.provider !== undefined && patch.provider !== 'freellmapi') ||
          (baseUrl !== undefined && baseUrl !== before.baseUrl))
      )
        throw new AppError('conflict', '请从 V1 Free 入口启用专用线路');
      const set: Partial<UpstreamRow> = { updatedAt: this.clock.now() };
      if (patch.name !== undefined) set.name = patch.name;
      if (baseUrl !== undefined && baseUrl !== before.baseUrl) {
        set.baseUrl = baseUrl;
        set.cooldownUntil = null;
        set.consecutiveFailures = 0;
      }
      // 3.24：改协议（例 OpenAI 兼容 → Anthropic）与改地址一样清空暂停，需要重新测试
      if (patch.kind !== undefined && patch.kind !== before.kind) {
        set.kind = patch.kind;
        set.cooldownUntil = null;
        set.consecutiveFailures = 0;
      }
      if (set.baseUrl !== undefined || set.kind !== undefined) this.forgetKeyCheck(upstreamId);
      if (patch.provider !== undefined) set.provider = patch.provider;
      if (patch.priority !== undefined) set.priority = patch.priority;
      if (patch.weight !== undefined) set.weight = patch.weight;
      if (patch.maxConcurrency !== undefined) set.maxConcurrency = patch.maxConcurrency;
      if (patch.rpmLimit !== undefined) set.rpmLimit = patch.rpmLimit;
      if (patch.enabled !== undefined) set.enabled = patch.enabled;
      if (patch.note !== undefined) set.note = patch.note;
      await tx.db.update(upstreams).set(set).where(eq(upstreams.id, upstreamId));
      await this.audit.record(
        {
          module: 'model_access',
          action: 'upstream.updated',
          actorType: 'admin',
          actorId: adminId,
          targetType: 'upstream',
          targetId: upstreamId,
          details: { ...patch, ...(baseUrl !== undefined ? { baseUrl } : {}) },
        },
        tx,
      );
      if (patch.enabled !== undefined && patch.enabled !== before.enabled)
        await this.publishModelAvailability(tx, upstreamId, patch.enabled);
      return this.getIn(tx, upstreamId);
    });
  }

  /** v3.4：批量测试 / 启用 / 停用。 */
  async batch(
    adminId: string,
    upstreamIds: string[],
    action: 'test' | 'enable' | 'disable',
  ): Promise<Upstream[]> {
    const out: Upstream[] = [];
    for (const id of [...new Set(upstreamIds)]) {
      out.push(
        action === 'test'
          ? await this.test(adminId, id)
          : await this.update(adminId, id, { enabled: action === 'enable' }),
      );
    }
    return out;
  }

  /** 仅供 setup-local-model --probe 网关失败后诊断 MiMo。会发生成请求，不用于连通检查。 */
  async diagnoseLocalModel(upstreamId: string, model: string): Promise<string> {
    const { baseUrl } = await this.get(upstreamId);
    return this.withApiKey(upstreamId, async (key) => {
      const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: '你好' }],
          max_tokens: 20,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const body = (await res.text()).replaceAll(key, '[key]').slice(0, 800);
      return `HTTP ${res.status} ${body.replaceAll(upstreamId, '[id]')}`;
    });
  }

  /** v3.4：从账号拉取可用模型列表；失败 422 upstream_test_failed。 */
  async models(upstreamId: string): Promise<{ items: Array<{ id: string }> }> {
    const row = await this.get(upstreamId);
    const result = await this.openCurrentKey(row, (apiKey) =>
      fetchUpstreamModels({ kind: row.kind, baseUrl: row.baseUrl, apiKey }),
    );
    if (!result.ok) throw testFailed(result.reason);
    return { items: result.ids.filter((id) => !isRetiredDecisionModel(id)).map((id) => ({ id })) };
  }

  /**
   * 账号可用性翻转时，对「经它路由、且没有别的正常账号」的启用模型发 model_status_changed
   * （一个模型有多个账号时，单个账号故障不算模型不可用）。
   */
  private async publishModelAvailability(tx: DbTx, upstreamId: string, isUp: boolean) {
    const routed = await tx.db
      .select({ modelKey: modelRoutes.modelKey })
      .from(modelRoutes)
      .innerJoin(modelCatalog, eq(modelCatalog.modelKey, modelRoutes.modelKey))
      .where(
        and(
          eq(modelRoutes.upstreamId, upstreamId),
          eq(modelRoutes.enabled, true),
          eq(modelCatalog.enabled, true),
        ),
      );
    const primary = await tx.db
      .select({ modelKey: modelCatalog.modelKey })
      .from(modelCatalog)
      .where(and(eq(modelCatalog.upstreamId, upstreamId), eq(modelCatalog.enabled, true)));
    const keys = [...new Set([...routed, ...primary].map((r) => r.modelKey))];
    if (keys.length === 0) return;
    const others = await tx.db
      .select({ modelKey: modelRoutes.modelKey })
      .from(modelRoutes)
      .innerJoin(upstreams, eq(upstreams.id, modelRoutes.upstreamId))
      .where(
        and(
          inArray(modelRoutes.modelKey, keys),
          ne(modelRoutes.upstreamId, upstreamId),
          eq(modelRoutes.enabled, true),
          eq(upstreams.enabled, true),
          eq(upstreams.status, 'active'),
        ),
      );
    const covered = new Set(others.map((o) => o.modelKey));
    for (const modelKey of keys) {
      if (covered.has(modelKey)) continue;
      await this.outbox.publish(tx, 'model_access.model_status_changed', 'model_access', {
        modelKey,
        available: isUp,
        reason: isUp ? 'recovered' : 'provider_unavailable',
      });
    }
  }

  /** 更换密钥：先用新密钥测试，成功才替换；失败 422，旧密钥不变。 */
  async rotateKey(adminId: string, upstreamId: string, rawKey: string): Promise<Upstream> {
    const current = await this.get(upstreamId);
    const apiKey = this.checkKey(rawKey);
    const failure = await this.runProbe(current.kind as Kind, current.baseUrl, apiKey);
    if (failure) {
      await this.audit.record({
        module: 'model_access',
        action: 'upstream.test_failed',
        actorType: 'admin',
        actorId: adminId,
        targetType: 'upstream',
        targetId: upstreamId,
        details: { stage: 'rotate_key', reason: failure },
      });
      throw testFailed(failure);
    }
    if (isFreeGateway(current.baseUrl)) throw new AppError('conflict', '请从 V1 Free 专用入口换钥');
    return this.database.transaction((tx) => this.replaceChecked(tx, adminId, upstreamId, apiKey));
  }

  private async benefitAccount(tx?: DbTx) {
    const query = (tx ?? this.database).db
      .select()
      .from(upstreams)
      .where(and(eq(upstreams.baseUrl, FREE_GATEWAY_BASE), isNull(upstreams.deletedAt)))
      .limit(2);
    const rows = await (tx ? query.for('update') : query);
    const row = rows[0];
    if (
      rows.length > 1 ||
      (row && (row.provider !== 'freellmapi' || row.kind !== 'openai_compatible'))
    )
      throw new AppError('conflict', '请先核对专用线路，现有设置已保留');
    return row;
  }

  private bindingRevision(row: UpstreamRow) {
    // 不向页面返回密钥或密文。即使同一毫秒换钥，两个版本仍然不同。
    return createHash('sha256')
      .update([row.id, row.updatedAt.toISOString(), row.status, row.enabled].join('/'))
      .update(row.secretCiphertext)
      .digest('hex');
  }

  async freeBinding(tx?: DbTx) {
    const row = await this.benefitAccount(tx);
    const configured = Boolean(row?.secretCiphertext.length);
    return {
      configured,
      verified: configured && row?.status === 'active',
      preparedRevision: row && configured && !row.enabled ? this.bindingRevision(row) : undefined,
      activeRevision: row && configured && row.enabled ? this.bindingRevision(row) : undefined,
    };
  }

  /** 预检只发 GET /models，持锁后核对同一行、同一密钥和状态再写入。 */
  async verifyFreeBinding(
    adminId: string,
    input: string | { preparedRevision: string },
    preparation?: { preparedRevision?: string },
    activeRevision?: string,
  ) {
    const prior = await this.benefitAccount();
    const previous = prior && this.bindingRevision(prior);
    const prepareOnly = preparation !== undefined;
    if (!prepareOnly && typeof input === 'string' && activeRevision !== previous)
      throw new AppError('conflict', '线路密钥已变更，请重新读取');
    if (prepareOnly && preparation.preparedRevision !== previous)
      throw new AppError('conflict', '登记信息已变更，请重新读取');
    const apiKey = typeof input === 'string' ? this.checkKey(input) : null;
    if (prepareOnly && (prior?.enabled || !apiKey))
      throw new AppError('conflict', '线路已启用，请刷新后从 V1 Free 管理');
    if (!prepareOnly && prior?.status === 'quota_exhausted')
      throw new AppError('conflict', '专用线路额度待核对，原配置已保留');
    if (
      typeof input !== 'string' &&
      (!prior || prior.enabled || input.preparedRevision !== previous)
    )
      throw new AppError('conflict', '登记信息已变更，请重新读取');
    if (!prepareOnly && apiKey && prior && !prior.enabled)
      throw new AppError('conflict', '已登记的线路需要单独确认启用');
    const failure = apiKey
      ? await this.runProbe('openai_compatible', FREE_GATEWAY_BASE, apiKey)
      : await this.testCurrentKey(prior!);
    if (failure) throw testFailed(failure);
    return async (tx: DbTx, expectedId?: string) => {
      const row = await this.benefitAccount(tx);
      if (
        (row && this.bindingRevision(row)) !== previous ||
        (!prepareOnly && row?.id !== expectedId)
      )
        throw new AppError('conflict', '专用线路刚刚变更，原配置已保留');
      if (!apiKey) {
        if (!row || row.enabled || prepareOnly) throw new AppError('conflict', '登记信息已变更');
        const now = this.clock.now();
        await tx.db
          .update(upstreams)
          .set({
            enabled: true,
            updatedAt: now,
            lastTestedAt: now,
            cooldownUntil: null,
            consecutiveFailures: 0,
            lastError: null,
          })
          .where(eq(upstreams.id, row.id));
        await this.applyStatus(tx, row, 'active', 'admin_test', null);
        this.forgetKeyCheck(row.id);
        await this.audit.record(
          {
            module: 'model_access',
            action: 'upstream.updated',
            actorType: 'admin',
            actorId: adminId,
            targetType: 'upstream',
            targetId: row.id,
            details: { enabled: true, fromPrepared: true },
          },
          tx,
        );
        return this.getIn(tx, row.id);
      }
      if (row) return this.replaceChecked(tx, adminId, row.id, apiKey);
      return this.insertChecked(
        tx,
        adminId,
        {
          name: 'FreeLLMAPI · V1 Free',
          kind: 'openai_compatible',
          provider: 'freellmapi',
          maxConcurrency: 4,
          rpmLimit: 60,
          enabled: !prepareOnly,
        },
        FREE_GATEWAY_BASE,
        apiKey,
        null,
      );
    };
  }

  private async replaceChecked(tx: DbTx, adminId: string, upstreamId: string, apiKey: string) {
    const mask = maskParts(apiKey);
    this.forgetKeyCheck(upstreamId);
    const row = await this.lock(tx, upstreamId);
    const now = this.clock.now();
    const sealed = await this.crypto.seal(PLATFORM_KEY_OWNER, upstreamAad(upstreamId), apiKey, tx);
    await tx.db
      .update(upstreams)
      .set({
        secretCiphertext: sealed,
        displayPrefix: mask.prefix,
        displaySuffix: mask.suffix,
        keyRotatedAt: now,
        lastTestedAt: now,
        updatedAt: now,
        cooldownUntil: null,
        consecutiveFailures: 0,
        lastError: null,
      })
      .where(eq(upstreams.id, upstreamId));
    await this.applyStatus(tx, row, 'active', 'key_rotated', null);
    await this.audit.record(
      {
        module: 'model_access',
        action: 'upstream.key_rotated',
        actorType: 'admin',
        actorId: adminId,
        targetType: 'upstream',
        targetId: upstreamId,
        details: {
          oldMask: formatMask(row.displayPrefix, row.displaySuffix),
          newMask: formatMask(mask.prefix, mask.suffix),
        },
      },
      tx,
    );
    return this.getIn(tx, upstreamId);
  }

  /** 管理员的真实模型测试已获得供应商输出用量；仅恢复测试所用账号的同一次额度隔离。 */
  async restoreTestedQuota(adminId: string, tested: Upstream, startedAt: number): Promise<void> {
    await this.database.transaction(async (tx) => {
      const locked = await this.lock(tx, tested.upstreamId);
      if (
        locked.status !== 'quota_exhausted' ||
        locked.statusChangedAt.toISOString() !== tested.statusChangedAt ||
        locked.baseUrl !== tested.baseUrl ||
        locked.kind !== tested.kind ||
        (locked.keyRotatedAt?.getTime() ?? 0) > startedAt
      )
        return;
      const now = this.clock.now();
      await tx.db
        .update(upstreams)
        .set({ lastTestedAt: now, cooldownUntil: null, consecutiveFailures: 0, lastError: null })
        .where(eq(upstreams.id, locked.id));
      await this.applyStatus(tx, locked, 'active', 'admin_test', null, true);
      await this.audit.record(
        {
          module: 'model_access',
          action: 'upstream.quota_verified',
          actorType: 'admin',
          actorId: adminId,
          targetType: 'upstream',
          targetId: locked.id,
          details: { evidence: 'model_test_output' },
        },
        tx,
      );
    });
  }

  /** 手动连通测试：用已保存的密钥测试并刷新状态（失败也返回 200 + 新状态）。 */
  async test(adminId: string, upstreamId: string, quotaVerified = false): Promise<Upstream> {
    const startedAt = this.clock.nowMs();
    const row = await this.get(upstreamId);
    const failure = await this.testCurrentKey(row);
    // 管理员刚测过：网关之前缓存的自检结论作废，下次遇到 401 / 403 重新自检。
    this.forgetKeyCheck(upstreamId);
    return this.database.transaction(async (tx) => {
      const locked = await this.lock(tx, upstreamId);
      if (
        locked.statusChangedAt.getTime() !== row.statusChangedAt.getTime() ||
        locked.status !== row.status ||
        locked.baseUrl !== row.baseUrl ||
        locked.kind !== row.kind ||
        (locked.keyRotatedAt?.getTime() ?? 0) > startedAt
      )
        return this.getIn(tx, upstreamId);
      await tx.db
        .update(upstreams)
        .set({
          lastTestedAt: this.clock.now(),
          // 手动测试通过 = 管理员确认恢复：清空暂停与连续失败
          ...(failure
            ? { lastError: failure }
            : { cooldownUntil: null, consecutiveFailures: 0, lastError: null }),
        })
        .where(eq(upstreams.id, upstreamId));
      const next = statusAfterTest(failure);
      // 硬隔离中的账号自检超时，不能因此降为允许自动探测的临时故障。
      if (!(
        failure &&
        next === 'unavailable' &&
        (locked.status === 'invalid' || locked.status === 'quota_exhausted')
      ))
        await this.applyStatus(
          tx,
          locked,
          next,
          'admin_test',
          failure,
          quotaVerified && row.status === 'quota_exhausted',
        );
      await this.audit.record(
        {
          module: 'model_access',
          action: 'upstream.tested',
          actorType: 'admin',
          actorId: adminId,
          targetType: 'upstream',
          targetId: upstreamId,
          details: { result: failure ?? 'ok', ...(quotaVerified ? { quotaVerified: true } : {}) },
        },
        tx,
      );
      return this.getIn(tx, upstreamId);
    });
  }

  /**
   * 删除上游（10-20 起软删）：仍被任何模型线路引用（启用或停用的路由、模型目录的主上游）时 409，
   * details 带引用它的模型键与名称，提示先换线路。删除后清空密文、停用、记删除时间；
   * 行保留，历史调用记录仍能显示账号名。已删除的账号不再出现在调度、探测、线路选择里。
   */
  async delete(adminId: string, upstreamId: string): Promise<void> {
    await this.database.transaction(async (tx) => {
      const row = await this.lock(tx, upstreamId);
      const routed = await tx.db
        .select({ modelKey: modelRoutes.modelKey })
        .from(modelRoutes)
        .where(eq(modelRoutes.upstreamId, upstreamId));
      const primary = await tx.db
        .select({ modelKey: modelCatalog.modelKey })
        .from(modelCatalog)
        // 3.23：已删除的模型（软删，线路已删）不再挡删除
        .where(and(eq(modelCatalog.upstreamId, upstreamId), isNull(modelCatalog.deletedAt)));
      const keys = [...new Set([...routed, ...primary].map((r) => r.modelKey))].sort();
      if (keys.length > 0) {
        const named = await tx.db
          .select({ modelKey: modelCatalog.modelKey, displayName: modelCatalog.displayName })
          .from(modelCatalog)
          .where(inArray(modelCatalog.modelKey, keys));
        const nameOf = new Map(named.map((n) => [n.modelKey, n.displayName]));
        const modelNames = keys.map((k) => nameOf.get(k) ?? k);
        throw new AppError(
          'conflict',
          `这些模型还在用这个上游账号：${modelNames.join('、')}。请先在「模型」里把它们换到别的线路，再删除`,
          { details: { modelKeys: keys, modelNames } },
        );
      }
      const now = this.clock.now();
      await tx.db
        .update(upstreams)
        .set({
          deletedAt: now,
          enabled: false,
          secretCiphertext: Buffer.alloc(0),
          cooldownUntil: null,
          updatedAt: now,
        })
        .where(eq(upstreams.id, upstreamId));
      await this.audit.record(
        {
          module: 'model_access',
          action: 'upstream.deleted',
          actorType: 'admin',
          actorId: adminId,
          targetType: 'upstream',
          targetId: upstreamId,
          details: { name: row.name, mask: formatMask(row.displayPrefix, row.displaySuffix) },
        },
        tx,
      );
    });
  }

  // ---------- 给网关（D-L0-09）用 ----------

  /**
   * 解密上游密钥并交给 fn 使用（只在发请求那一刻调用）。明文不缓存、不返回给调用方以外的地方；
   * fn 里不要记录密钥。上游不存在时抛 404。
   */
  async withApiKey<T>(upstreamId: string, fn: (apiKey: string) => Promise<T>): Promise<T> {
    const row = await this.get(upstreamId);
    if (isFreeGateway(row.baseUrl)) throw new AppError('forbidden', '专用线路不能交给通用模型');
    return this.openCurrentKey(row, fn);
  }

  async withFreeChatKey<T>(upstreamId: string, fn: (apiKey: string) => Promise<T>): Promise<T> {
    const row = await this.get(upstreamId);
    if (
      !isFreeGateway(row.baseUrl) ||
      !row.enabled ||
      row.status !== 'active' ||
      row.provider !== 'freellmapi' ||
      row.kind !== 'openai_compatible'
    )
      throw new AppError('forbidden', '免费线路暂不可用');
    return this.openCurrentKey(row, fn);
  }

  async probeDedicated(upstreamId: string) {
    const row = await this.get(upstreamId);
    if (!isFreeGateway(row.baseUrl) || !row.enabled || row.kind !== 'openai_compatible')
      throw new AppError('conflict', '专用线路已变更');
    return this.openCurrentKey(row, (apiKey) =>
      this.probe.test({ kind: 'openai_compatible', baseUrl: FREE_GATEWAY_BASE, apiKey }),
    );
  }
  private async testCurrentKey(row: UpstreamRow) {
    return this.openCurrentKey(row, (apiKey) =>
      this.runProbe(row.kind as Kind, row.baseUrl, apiKey),
    );
  }

  /** 仅明确配置的专用上游可为检索提供免费线路，永远不把深度求索的密钥交给聚合器。 */
  async withFreeSearchKey<T>(fn: (apiKey: string) => Promise<T>): Promise<T | null> {
    const rows = await this.database.db
      .select()
      .from(upstreams)
      .where(
        and(
          eq(upstreams.baseUrl, FREE_GATEWAY_BASE),
          eq(upstreams.provider, 'freellmapi'),
          isNull(upstreams.deletedAt),
          eq(upstreams.kind, 'openai_compatible'),
          eq(upstreams.enabled, true),
          eq(upstreams.status, 'active'),
        ),
      )
      .limit(2);
    const row = rows[0];
    if (!row || rows.length !== 1 || (row.cooldownUntil && row.cooldownUntil > this.clock.now()))
      return null;
    return this.openCurrentKey(row, fn);
  }

  private async openCurrentKey<T>(
    row: UpstreamRow,
    fn: (apiKey: string) => Promise<T>,
  ): Promise<T> {
    const upstreamId = row.id;
    assertActiveProtocol(row.kind);
    if (!row.secretCiphertext.length) throw new AppError('bad_request', '请先配置上游密钥');
    const plain = await this.crypto.open(
      PLATFORM_KEY_OWNER,
      upstreamAad(upstreamId),
      row.secretCiphertext,
    );
    try {
      return await fn(plain.toString('utf8'));
    } finally {
      plain.fill(0);
    }
  }

  /**
   * 网关 / 恢复探测报告上游状态（billing.md 3.1 第 5、6 条）。状态不变时什么都不做。
   * 返回是否发生了变化。
   * T-20261104a：网关报「密钥失效」时先确认密钥真的坏了（keyStillWorks，通常网关已先问过，这里读缓存）；
   * 密钥自检通过就不改状态。这是所有网关路径（文本、媒体、语音）把上游标 invalid 的唯一入口。
   */
  async reportStatus(
    upstreamId: string,
    status: UpstreamStatus,
    source: 'gateway' | 'probe',
    failure: string | null = null,
  ): Promise<boolean> {
    if (
      status === 'invalid' &&
      source === 'gateway' &&
      (await this.credentialCheck(upstreamId)) !== 'invalid_key'
    )
      return false;
    return this.database.transaction(async (tx) => {
      const [row] = await tx.db
        .select()
        .from(upstreams)
        .where(eq(upstreams.id, upstreamId))
        .for('update');
      if (!row || row.deletedAt) return false;
      // 在途成功、临时故障或旧探针均不能解除账号级隔离。恢复须经管理员验证。
      if (
        (row.status === 'invalid' || row.status === 'quota_exhausted') &&
        (status === 'active' || status === 'unavailable')
      )
        return false;
      return this.applyStatus(tx, row, status, source, failure);
    });
  }

  /**
   * T-20261104a（总经理 11-04：用户再触发服务商拦截，绝不能影响后台的上游账号判断）。
   * 真实调用回 invalid_key（401 / 403，正文又不是已知的安全策略格式）时，先用同一把密钥立刻做一次连通测试，
   * 与后台「测试」同一个探测（UPSTREAM_PROBE：OpenAI 兼容 `GET /models`，Anthropic `GET /v1/models`）。
   * 布尔结果只表示这次连通检查是否通过；credentialCheck 保留失败原因，显式凭证错误才标失效。
   * 同一上游的结论在进程内保留 KEY_SELF_CHECK_TTL_MS；同一时间的多个请求共用同一次测试。
   * 额度类（quota_exhausted / 402）不走这里。日志只有上游 ID 和结果类别，不含密钥和上游原文。
   */
  async keyStillWorks(upstreamId: string): Promise<boolean> {
    return (await this.credentialCheck(upstreamId)) === 'ok';
  }
  credentialCheck(upstreamId: string): Promise<UpstreamTestFailure | 'no_key' | 'ok'> {
    const now = this.clock.nowMs();
    const cached = this.keyChecks.get(upstreamId);
    if (cached && now - cached.at < KEY_SELF_CHECK_TTL_MS) return cached.ok;
    const ok = this.selfCheck(upstreamId);
    this.keyChecks.set(upstreamId, { at: now, ok });
    return ok;
  }

  /**
   * T-20261104f：网关拿到一次真实调用的 401 / 403（invalid_key，正文不是已知安全策略格式）时调用，代替直接问 keyStillWorks。
   * 返回值同 keyStillWorks（密钥自检是否通过）。通过时这次计一次「权限类拒绝」：同一上游 windowMs 内满 threshold 次，
   * 发一条管理员提醒 upstream_auth_rejected（UPSTREAM_AUTH_REJECTED_ALERT，product-params.ts），cooldownMs 内不重复发。
   * 只在网关第一次拿到上游结果的地方调（文本网关 callUpstreams、媒体网关 withTarget）；reportStatus / recordFailure
   * 是同一次失败的兜底，仍只问 keyStillWorks，不重复计数。提醒出错只记日志，不影响这次调用。
   */
  async confirmAuthRejection(upstreamId: string): Promise<boolean> {
    const ok = await this.keyStillWorks(upstreamId);
    if (ok)
      await this.noteAuthRejection(upstreamId).catch((error: unknown) =>
        this.log.warn({ err: error, upstreamId }, '上游权限类拒绝提醒写入失败'),
      );
    return ok;
  }

  /** 换密钥、手动测试、改地址或协议后，之前的自检结论作废。 */
  forgetKeyCheck(upstreamId: string): void {
    this.keyChecks.delete(upstreamId);
  }

  private async selfCheck(upstreamId: string): Promise<UpstreamTestFailure | 'no_key' | 'ok'> {
    let result: UpstreamTestFailure | 'no_key' | 'ok';
    try {
      const row = await this.get(upstreamId);
      result = (await this.testCurrentKey(row)) ?? 'ok';
    } catch {
      result = 'no_key';
    }
    this.log.warn(
      { code: 'upstream_key_self_check', upstreamId, result },
      result === 'ok' ? '上游返回 401/403，账号自检通过' : '上游返回 401/403，已记录账号自检结果',
    );
    return result;
  }

  /**
   * 计一次「401 / 403 但自检通过」，到阈值发提醒。计数在进程内（单实例部署够用，与自检缓存同口径）；
   * 冷却以 model_access.settings 里的发送时间为准，在发提醒的同一事务里条件写入（冷却期内不写、不发）。
   */
  private async noteAuthRejection(upstreamId: string): Promise<void> {
    const { threshold, windowMs, cooldownMs } = UPSTREAM_AUTH_REJECTED_ALERT;
    const now = this.clock.nowMs();
    if ((this.authAlertQuietUntil.get(upstreamId) ?? 0) > now) return;
    const hits = (this.authRejections.get(upstreamId) ?? []).filter((at) => now - at < windowMs);
    hits.push(now);
    if (hits.length < threshold) {
      this.authRejections.set(upstreamId, hits);
      return;
    }
    // 先在内存里占住冷却：同一时间到达的请求不会一起去发
    this.authRejections.delete(upstreamId);
    this.authAlertQuietUntil.set(upstreamId, now + cooldownMs);
    const count = hits.length;
    const minutes = Math.round(windowMs / 60_000);
    const outcome = await this.raiseAuthRejectedAlert(upstreamId, now, count, minutes).catch(
      (error: unknown) => {
        // 没发出去：放开内存冷却，下一轮满阈值时再试
        this.authAlertQuietUntil.delete(upstreamId);
        throw error;
      },
    );
    if (!outcome) return;
    this.authAlertQuietUntil.set(upstreamId, outcome.lastMs + cooldownMs);
    if (outcome.alerted)
      this.log.warn(
        { code: 'upstream_auth_rejected_alert', upstreamId, count, windowMinutes: minutes },
        '同一上游短时间内多次 401/403 而密钥自检通过：已发管理员提醒',
      );
  }

  /** 同一事务里：条件写入发送时间（冷却期内写不进去）→ 发件箱提醒 → 审计。返回 null = 上游已删除。 */
  private async raiseAuthRejectedAlert(
    upstreamId: string,
    now: number,
    count: number,
    minutes: number,
  ): Promise<{ alerted: boolean; lastMs: number } | null> {
    const { cooldownMs } = UPSTREAM_AUTH_REJECTED_ALERT;
    return this.database.transaction(async (tx) => {
      const [row] = await tx.db
        .select({ name: upstreams.name, deletedAt: upstreams.deletedAt })
        .from(upstreams)
        .where(eq(upstreams.id, upstreamId));
      if (!row || row.deletedAt) return null;
      const key = AUTH_REJECTED_ALERT_KEY_PREFIX + upstreamId;
      const at = new Date(now);
      const claimed = await tx.query<{ key: string }>(
        `INSERT INTO model_access.settings (key, value, updated_at) VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
           WHERE coalesce((model_access.settings.value->>'at')::timestamptz, '-infinity') <= $4
         RETURNING key`,
        [key, JSON.stringify({ at: at.toISOString() }), at, new Date(now - cooldownMs)],
      );
      if (!claimed.rowCount) {
        // 冷却期内（重启前或别的进程已发过）：不发，内存冷却对齐到那次发送
        const [previous] = await tx.db
          .select({ value: modelAccessSettings.value })
          .from(modelAccessSettings)
          .where(eq(modelAccessSettings.key, key));
        const last = Date.parse(String((previous?.value as { at?: unknown } | undefined)?.at));
        return { alerted: false, lastMs: Number.isFinite(last) ? last : now };
      }
      await this.outbox.publish(tx, 'platform.admin_alert_raised', 'model_access', {
        kind: 'upstream_auth_rejected',
        severity: 'warning',
        dedupeKey: `upstream_auth_rejected:${upstreamId}`,
        summary: upstreamAuthRejectedSummary(row.name, count, minutes),
        refs: { upstreamId },
      });
      await this.audit.record(
        {
          module: 'model_access',
          action: 'upstream.auth_rejected_alert',
          actorType: 'system',
          targetType: 'upstream',
          targetId: upstreamId,
          details: { count, windowMinutes: minutes },
        },
        tx,
      );
      return { alerted: true, lastMs: now };
    });
  }

  async get(upstreamId: string): Promise<UpstreamRow> {
    const [row] = await this.database.db
      .select()
      .from(upstreams)
      .where(eq(upstreams.id, upstreamId));
    if (!row || row.deletedAt) throw new AppError('not_found', '上游不存在');
    return row;
  }

  // ---------- 内部 ----------

  /**
   * 改上游状态（调用方已对上游行加锁）：写状态历史；可用性翻转时，对指向它的每个启用模型发
   * model_access.model_status_changed；写审计、错误日志，并发管理员提醒 platform.admin_alert_raised（billing.md 8.4）。
   */
  private async applyStatus(
    tx: DbTx,
    row: UpstreamRow,
    next: UpstreamStatus,
    source: StatusSource,
    failure: UpstreamTestFailure | string | null,
    quotaVerified = false,
  ): Promise<boolean> {
    // 列模型和换密钥都不能证明供应商账户有可用额度。
    if (
      row.status === 'quota_exhausted' &&
      next !== row.status &&
      !(next === 'active' && quotaVerified)
    )
      return false;
    if (row.status === next) return false;
    const now = this.clock.now();
    await tx.db
      .update(upstreams)
      .set({ status: next, statusChangedAt: now, updatedAt: now })
      .where(eq(upstreams.id, row.id));
    await tx.db.insert(upstreamStatus).values({
      id: newId(),
      upstreamId: row.id,
      fromStatus: row.status,
      toStatus: next,
      source,
      failure,
      changedAt: now,
    });
    const wasUp = row.status === 'active';
    const isUp = next === 'active';
    if (wasUp !== isUp && row.enabled) await this.publishModelAvailability(tx, row.id, isUp);
    await this.audit.record(
      {
        module: 'model_access',
        action: 'upstream.status_changed',
        actorType: source === 'gateway' || source === 'probe' ? 'system' : 'admin',
        targetType: 'upstream',
        targetId: row.id,
        details: { from: row.status, to: next, source, failure },
      },
      tx,
    );
    const alert = upstreamAlert(next, wasUp, row.name);
    if (alert) {
      await this.outbox.publish(tx, 'platform.admin_alert_raised', 'model_access', {
        ...alert,
        dedupeKey: `${alert.kind}:${row.id}`,
        refs: { upstreamId: row.id },
      });
    }
    if (!isUp) {
      // quota_exhausted = 总经理需要去供应商处充值（billing.md 3.1 第 5 条）
      this.log.error(
        { upstreamId: row.id, from: row.status, to: next, source, failure },
        '上游状态异常，需要管理员处理',
      );
    } else {
      this.log.info({ upstreamId: row.id, from: row.status, source }, '上游恢复可用');
    }
    return true;
  }

  private async lock(tx: DbTx, upstreamId: string): Promise<UpstreamRow> {
    const [row] = await tx.db
      .select()
      .from(upstreams)
      .where(eq(upstreams.id, upstreamId))
      .for('update');
    if (!row || row.deletedAt) throw new AppError('not_found', '上游不存在');
    return row;
  }

  private async getIn(tx: DbTx, upstreamId: string): Promise<Upstream> {
    const [row] = await tx.db.select().from(upstreams).where(eq(upstreams.id, upstreamId));
    return toUpstream(must(row));
  }

  private async runProbe(
    kind: Kind,
    baseUrl: string,
    apiKey: string,
  ): Promise<UpstreamTestFailure | null> {
    assertActiveProtocol(kind);
    const result = await this.probe.test({ kind, baseUrl, apiKey });
    return result.ok ? null : result.reason;
  }

  private checkKey(raw: string): string {
    const key = normalizeApiKey(raw);
    if (!key) throw new AppError('bad_request', '密钥去除首尾空白后应为 8～512 个字符');
    return key;
  }

  private checkBaseUrl(raw: string): string {
    const url = checkBaseUrl(raw, this.config.nodeEnv === 'production');
    if (url && new URL(url).hostname === 'free.weiban.internal' && !isFreeGateway(url))
      throw new AppError('bad_request', '请选择受保护的免费线路地址');
    if (!url) {
      throw new AppError(
        'bad_request',
        '接口地址不合法：生产环境必须是 https，且不能带账号密码、查询参数',
      );
    }
    return url;
  }
}

/**
 * 上游状态变化 → 管理员提醒（billing.md 8.4 节，契约 1.3）。载荷只有种类、级别、固定模板说明和上游 ID，
 * 上游展示名是管理员自己起的平台数据，不含用户信息和密钥。恢复只在之前异常时发（info，只进列表）。
 */
export function upstreamAlert(
  next: UpstreamStatus,
  wasUp: boolean,
  name: string,
): Pick<AdminAlertFacts, 'kind' | 'severity' | 'summary'> | null {
  const label = `上游「${name.slice(0, 40)}」`;
  switch (next) {
    case 'quota_exhausted':
      return {
        kind: 'upstream_quota_exhausted',
        severity: 'critical',
        summary: `${label}的平台余额已用完，请到供应商控制台充值`,
      };
    case 'invalid':
      return {
        kind: 'upstream_invalid',
        severity: 'critical',
        summary: `${label}的平台密钥无效或已被作废，请在管理后台更换密钥`,
      };
    case 'unavailable':
      return {
        kind: 'upstream_unavailable',
        severity: 'warning',
        summary: `${label}重试后仍不可用，相关模型暂时不能使用`,
      };
    case 'active':
      return wasUp
        ? null
        : { kind: 'upstream_recovered', severity: 'info', summary: `${label}已恢复可用` };
  }
}

/**
 * 上游「权限类拒绝」提醒的说明（契约 5.7；AdminAlertFacts.summary 最多 200 字）。
 * 只有上游展示名（管理员自己起的平台数据）、次数和时间窗，不含用户内容和密钥。
 */
export function upstreamAuthRejectedSummary(name: string, count: number, minutes: number): string {
  return `上游「${name.slice(0, 40)}」${minutes} 分钟内有 ${count} 次请求被拒（401/403），但密钥连通测试正常：多半是密钥没有所用模型的权限，或账号被服务商限制。请到供应商控制台核对该账号可用模型和权限。`.slice(
    0,
    200,
  );
}

function testFailed(reason: UpstreamTestFailure): AppError {
  return new AppError('upstream_test_failed', '连通测试失败，未保存', { details: { reason } });
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('数据库没有返回写入的行');
  return value;
}
