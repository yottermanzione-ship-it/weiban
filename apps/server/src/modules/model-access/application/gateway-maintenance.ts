/** 回收不确定在途冻结、恢复已保存结果的结算、清除24h结果、探测临时故障上游。 */
import { isFreeGateway } from '../domain/free-route.js';
import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import type { BillingReservationPort } from '@weiban/contracts';
import { and, asc, eq, gt, inArray, lt, ne, or, type SQL } from 'drizzle-orm';
import {
  CLOCK,
  DATABASE,
  JOB_QUEUE,
  LOGGER,
  type Clock,
  type Database,
  type JobQueue,
  type Logger,
} from '../../../platform/index.js';
import { BILLING_RESERVATION_PORT } from '../../billing/index.js';
import { generationResults, upstreams } from '../infra/db/schema.js';
import {
  UPSTREAM_PROBE,
  MODEL_ACCESS_CHARGE_QUERY,
  type ChargeQuery,
  type UpstreamProbe,
} from '../tokens.js';
import { GenerationCache, type GenerationRow } from './generation-cache.js';
import { ModelGateway } from './gateway.js';
import { UpstreamService } from './upstreams.js';
import { UsageRecorder } from './usage.js';
import { ModelGatewayMedia } from './media-gateway.js';
import { WebToolsStore } from './web-tools-store.js';

const RECOVERY_BATCH_SIZE = 100;
const MAX_BATCHES_PER_RUN = 20;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 30 * 60_000;
const MAX_BACKOFF_ENTRIES = 5_000;

interface BackoffState {
  failures: number;
  retryAfterMs: number;
}

export interface RecoveryPassStats {
  scanned: number;
  recovered: number;
  failed: number;
  skipped: number;
}

@Injectable()
export class GatewayMaintenance implements OnModuleInit {
  private readonly generationBackoff = new Map<string, BackoffState>();
  private readonly mediaBackoff = new Map<string, BackoffState>();

  constructor(
    @Inject(WebToolsStore) private readonly webTools: WebToolsStore,
    @Inject(DATABASE) private readonly database: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(JOB_QUEUE) private readonly jobs: JobQueue,
    @Inject(GenerationCache) private readonly cache: GenerationCache,
    @Inject(ModelGateway) private readonly gateway: ModelGateway,
    @Inject(UpstreamService) private readonly upstreamService: UpstreamService,
    @Inject(UsageRecorder) private readonly recorder: UsageRecorder,
    @Inject(BILLING_RESERVATION_PORT) private readonly billing: BillingReservationPort,
    @Inject(UPSTREAM_PROBE) private readonly probe: UpstreamProbe,
    @Optional() @Inject(ModelGatewayMedia) private readonly mediaGateway?: ModelGatewayMedia,
    @Optional() @Inject(MODEL_ACCESS_CHARGE_QUERY) private readonly charges?: ChargeQuery,
    @Optional() @Inject(LOGGER) private readonly logger?: Logger,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.jobs.work('model_access.recover_generations', async () => {
      await this.runIsolated('recover_generations', () => this.recoverGenerations());
      await this.runIsolated('cleanup_expired_generations', () => this.cleanupExpiredGenerations());
    });
    await this.jobs.schedule('model_access.recover_generations', '* * * * *');
    await this.jobs.work('model_access.recover_media', async () => {
      await this.runIsolated('recover_media', () => this.recoverInterruptedMedia());
    });
    await this.jobs.schedule('model_access.recover_media', '* * * * *');
    await this.jobs.work('model_access.cleanup_web_tools', async () => {
      await this.runIsolated('cleanup_web_tools', () => this.cleanupWebTools());
    });
    await this.jobs.schedule('model_access.cleanup_web_tools', '* * * * *');
    await this.jobs.work('model_access.probe_upstreams', () => this.probeUpstreams());
    // v3.4：每分钟探测（账号暂停到期后尽快恢复）
    await this.jobs.schedule('model_access.probe_upstreams', '* * * * *');
  }

  /**
   * 完整维护入口（保留给集成测试与手工触发）：四个子阶段完全隔离，任何一项失败都不会阻断其余阶段。
   */
  async recover(options?: { batchSize?: number; maxBatches?: number }): Promise<void> {
    await this.runIsolated('cleanup_web_tools', () => this.cleanupWebTools());
    await this.runIsolated('recover_generations', () => this.recoverGenerations(options));
    await this.runIsolated('recover_media', () => this.recoverInterruptedMedia(options));
    await this.runIsolated('cleanup_expired_generations', () => this.cleanupExpiredGenerations());
  }

  async cleanupWebTools(): Promise<void> {
    await this.webTools.cleanup();
  }

  async cleanupExpiredGenerations(): Promise<void> {
    await this.database.db
      .delete(generationResults)
      .where(
        and(
          eq(generationResults.phase, 'complete'),
          eq(generationResults.replayBlocked, false),
          lt(generationResults.expiresAt, this.clock.now()),
        ),
      );
  }

  async recoverGenerations(options?: {
    batchSize?: number;
    maxBatches?: number;
  }): Promise<RecoveryPassStats> {
    const batchSize = Math.max(1, Math.min(options?.batchSize ?? RECOVERY_BATCH_SIZE, 500));
    const maxBatches = Math.max(1, options?.maxBatches ?? MAX_BATCHES_PER_RUN);
    const stats: RecoveryPassStats = { scanned: 0, recovered: 0, failed: 0, skipped: 0 };
    let cursor: { createdAt: Date; id: string } | undefined;

    for (let batch = 0; batch < maxBatches; batch++) {
      const conditions: SQL[] = [
        ne(generationResults.phase, 'complete'),
        or(
          and(
            eq(generationResults.phase, 'result'),
            lt(generationResults.createdAt, new Date(this.clock.nowMs() - 90000)),
          ),
          // 完整跨模型请求可占用 120 秒，未关联冻结的链占位也须等到这段时间之后。
          lt(generationResults.createdAt, new Date(this.clock.nowMs() - 150000)),
        )!,
      ];
      if (cursor) {
        conditions.push(
          or(
            gt(generationResults.createdAt, cursor.createdAt),
            and(
              eq(generationResults.createdAt, cursor.createdAt),
              gt(generationResults.id, cursor.id),
            ),
          )!,
        );
      }
      const old = await this.database.db
        .select()
        .from(generationResults)
        .where(and(...conditions))
        .orderBy(asc(generationResults.createdAt), asc(generationResults.id))
        .limit(batchSize);
      if (!old.length) break;

      for (const row of old) {
        stats.scanned++;
        if (this.isBackedOff(this.generationBackoff, row.id)) {
          stats.skipped++;
          continue;
        }
        try {
          const advanced = await this.recoverGenerationRow(row);
          this.generationBackoff.delete(row.id);
          if (advanced) stats.recovered++;
          else stats.skipped++;
        } catch (error) {
          stats.failed++;
          const backoff = this.recordBackoff(this.generationBackoff, row.id);
          this.logger?.error(
            {
              err: error,
              module: 'model_access',
              stage: 'recover_generations',
              generationId: row.id,
              phase: row.phase,
              failures: backoff.failures,
              retryInMs: backoff.retryAfterMs - this.clock.nowMs(),
            },
            '模型生成恢复单条失败，已隔离并退避',
          );
        }
      }

      if (old.length < batchSize) break;
      const last = old.at(-1)!;
      cursor = { createdAt: last.createdAt, id: last.id };
    }
    return stats;
  }

  private async recoverGenerationRow(row: GenerationRow): Promise<boolean> {
    if (row.phase === 'result') {
      const result = await this.cache.open(row);
      if (result && typeof result === 'object' && 'mediaSettlement' in result) {
        if (!this.mediaGateway) throw new Error('媒体结算恢复服务不可用');
        await this.mediaGateway.restoreMediaResult(row, result);
      } else await this.gateway.finalize(row, result);
      return true;
    }
    // 每个attempt独立恢复；不能只解冻最后一次而丢失前次供应商风险。
    const records = await this.recorder.pendingForGeneration(row.id);
    if (row.usageRecordId && !records.some((record) => record.id === row.usageRecordId)) {
      const record = await this.recorder.byId(row.usageRecordId);
      if (record?.status === 'pending') records.push(record);
    }
    const attempts = await this.recorder.attemptsForRecovery(row.id);
    const holdFor = (r: (typeof records)[number]) =>
      r.holdId ??
      (row.usageRecordId === r.id ? row.holdId : null) ??
      attempts.find((a) => a.usageRecordId === r.id)?.holdId;
    const holdIds = [
      ...new Set(
        [...records.map(holdFor), ...attempts.map((a) => a.holdId), row.holdId].filter(
          (id): id is string => !!id,
        ),
      ),
    ];
    if (holdIds.length && !this.charges?.getBillingStatesByHoldIds) return false;
    const states = new Map(
      ((await this.charges?.getBillingStatesByHoldIds?.(holdIds)) ?? []).map((s) => [s.holdId, s]),
    );
    if (
      holdIds.some((id) => {
        const state = states.get(id);
        return (
          state?.status === 'active' &&
          (!state.expiresAt || Date.parse(state.expiresAt) > this.clock.nowMs())
        );
      })
    )
      return false;
    if ((await this.cache.get(row.id))?.phase !== 'pending') return false;
    const blockReplay =
      [...states.values()].some((s) => !!s.risk?.sentAt || s.status === 'settled' || !s.risk) ||
      holdIds.some((id) => !states.has(id)) ||
      attempts.some(
        (a) => a.dispatched || a.phase === 'sent' || (!a.holdId && a.phase !== 'reserved'),
      );
    for (const record of records) {
      const holdId = holdFor(record);
      const state = holdId ? states.get(holdId) : undefined;
      if (state?.usageRecordId && state.usageRecordId !== record.id)
        throw new Error('恢复时冻结与调用不匹配');
      const reported = record.idempotencyKey.startsWith('gateway:')
        ? await this.recorder.reportedTextUsage(record.id)
        : undefined;
      let costKnown = !holdId;
      if (state?.status === 'settled' && state.settlement) {
        await this.recorder.writeSettleSnapshot(record.id, state.settlement);
        costKnown = state.settlement.costKnown === true;
      } else if (holdId && state && state.status !== 'settled') {
        const release =
          state?.release ??
          (await this.billing.release({
            holdId,
            reason: 'call_failed',
            usageRecordId: record.id,
            upstreamId: record.upstreamId,
            upstreamUsage: state?.risk?.phase === 'reserved' ? {} : reported,
          }));
        await this.recorder.writeReleaseSnapshot(record.id, release);
        costKnown = release.costKnown === true;
      }
      await this.recorder.recoverAttempts(record.id, costKnown);
      await this.recorder.finish(record.id, {
        status: 'failed',
        errorCode: 'interrupted',
        inputTokens: reported?.inputTokens ?? record.inputTokens,
        cachedInputTokens: reported?.cachedInputTokens ?? record.cachedInputTokens,
        outputTokens: reported?.outputTokens ?? record.outputTokens,
        cacheWrite5mTokens: reported?.cacheWrite5mTokens ?? record.cacheWrite5mTokens,
        cacheWrite1hTokens: reported?.cacheWrite1hTokens ?? record.cacheWrite1hTokens,
        estimated: false,
        latencyMs: 0,
        retryCount: record.retryCount,
      });
    }
    await this.cache.markInterrupted(row, blockReplay);
    return true;
  }

  async recoverInterruptedMedia(options?: {
    batchSize?: number;
    maxBatches?: number;
  }): Promise<RecoveryPassStats> {
    const batchSize = Math.max(1, Math.min(options?.batchSize ?? RECOVERY_BATCH_SIZE, 500));
    const maxBatches = Math.max(1, options?.maxBatches ?? MAX_BATCHES_PER_RUN);
    const stats: RecoveryPassStats = { scanned: 0, recovered: 0, failed: 0, skipped: 0 };
    let cursor: { createdAt: Date; id: string } | undefined;

    for (let batch = 0; batch < maxBatches; batch++) {
      // 流式调用没有generation结果缓存；也必须持久恢复中断风险与后台待核状态。
      const media = await this.recorder.interruptedMedia({ limit: batchSize, after: cursor });
      if (!media.length) break;

      const due = media.filter((record) => {
        stats.scanned++;
        if (this.isBackedOff(this.mediaBackoff, record.id)) {
          stats.skipped++;
          return false;
        }
        return true;
      });
      const holdIds = due.flatMap((record) => (record.holdId ? [record.holdId] : []));
      if (holdIds.length && !this.charges?.getBillingStatesByHoldIds) {
        throw new Error('媒体恢复需要权威冻结状态读取端口');
      }
      const states = new Map(
        (
          (holdIds.length ? await this.charges?.getBillingStatesByHoldIds?.(holdIds) : undefined) ??
          []
        ).map((state) => [state.holdId, state]),
      );

      for (const record of due) {
        try {
          const state = record.holdId ? states.get(record.holdId) : undefined;
          let known = true;
          let succeeded = false;
          if (record.holdId) {
            if (!state) {
              stats.skipped++;
              continue; // 权威关联缺失，不能编造已知零成本。
            }
            if (state.usageRecordId && state.usageRecordId !== record.id)
              throw new Error('媒体恢复冻结用量关联不一致');
            if (state.status === 'active') {
              if (state.risk?.phase === 'sent') {
                if (
                  !state.risk.sentAt ||
                  Date.parse(state.risk.sentAt) > this.clock.nowMs() - 120000
                ) {
                  stats.skipped++;
                  continue;
                }
              } else if (!state.expiresAt || Date.parse(state.expiresAt) > this.clock.nowMs()) {
                stats.skipped++;
                continue;
              }
            }
            if (state.status === 'settled' && state.settlement) {
              await this.recorder.writeSettleSnapshot(record.id, state.settlement);
              known = state.settlement.costKnown === true;
              succeeded = true;
            } else if (state.status === 'released' && state.release) {
              await this.recorder.writeReleaseSnapshot(record.id, state.release);
              known = state.release.costKnown === true;
            } else {
              const release = await this.billing.release({
                holdId: record.holdId,
                reason: 'call_failed',
                upstreamUsage: state.risk?.phase === 'reserved' ? {} : undefined,
                usageRecordId: record.id,
                upstreamId: record.upstreamId,
              });
              await this.recorder.writeReleaseSnapshot(record.id, release);
              known = release.costKnown === true;
            }
          } else {
            await this.recorder.writeReleaseSnapshot(record.id, {
              absorbedCostMicros: 0,
              costKnown: true,
            });
          }
          await this.recorder.finish(record.id, {
            status: succeeded ? 'succeeded' : 'failed',
            errorCode: succeeded ? null : 'interrupted',
            inputTokens: record.inputTokens,
            cachedInputTokens: record.cachedInputTokens,
            cacheWrite5mTokens: record.cacheWrite5mTokens,
            cacheWrite1hTokens: record.cacheWrite1hTokens,
            outputTokens: record.outputTokens,
            estimated: record.estimated,
            latencyMs: record.latencyMs,
            retryCount: record.retryCount,
          });
          await this.recorder.recoverAttempts(record.id, known);
          this.mediaBackoff.delete(record.id);
          stats.recovered++;
        } catch (error) {
          stats.failed++;
          const backoff = this.recordBackoff(this.mediaBackoff, record.id);
          this.logger?.error(
            {
              err: error,
              module: 'model_access',
              stage: 'recover_media',
              usageRecordId: record.id,
              holdId: record.holdId,
              failures: backoff.failures,
              retryInMs: backoff.retryAfterMs - this.clock.nowMs(),
            },
            '媒体恢复单条失败，已隔离并退避',
          );
        }
      }

      if (media.length < batchSize) break;
      const last = media.at(-1)!;
      cursor = { createdAt: last.createdAt, id: last.id };
    }
    return stats;
  }

  private async runIsolated(stage: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.logger?.error({ err: error, module: 'model_access', stage }, '模型维护阶段执行失败');
    }
  }

  private isBackedOff(map: Map<string, BackoffState>, id: string): boolean {
    const entry = map.get(id);
    if (!entry) return false;
    return entry.retryAfterMs > this.clock.nowMs();
  }

  private recordBackoff(map: Map<string, BackoffState>, id: string): BackoffState {
    if (map.size >= MAX_BACKOFF_ENTRIES && !map.has(id)) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    const failures = (map.get(id)?.failures ?? 0) + 1;
    const delayMs = Math.min(BASE_BACKOFF_MS * 2 ** (failures - 1), MAX_BACKOFF_MS);
    const next: BackoffState = {
      failures,
      retryAfterMs: this.clock.nowMs() + delayMs,
    };
    map.set(id, next);
    return next;
  }

  async probeUpstreams(): Promise<void> {
    const failed = await this.database.db
      .select()
      .from(upstreams)
      .where(
        and(
          inArray(upstreams.status, ['unavailable']),
          // 只自动探测临时故障；失效密钥或额度需要管理员处理。最长24h。
          ne(upstreams.status, 'active'),
        ),
      );
    for (const upstream of failed) {
      if (this.clock.nowMs() - upstream.statusChangedAt.getTime() > 86400000) continue;
      // v3.4：停用的账号不探测；暂停未到期的账号等到期再探测
      if (!upstream.enabled || upstream.kind === 'jev') continue;
      if (upstream.cooldownUntil && upstream.cooldownUntil.getTime() > this.clock.nowMs()) continue;
      try {
        const result = isFreeGateway(upstream.baseUrl)
          ? await this.upstreamService.probeDedicated(upstream.id)
          : await this.upstreamService.withApiKey(upstream.id, (apiKey) =>
              this.probe.test({
                kind: upstream.kind as Parameters<UpstreamProbe['test']>[0]['kind'],
                baseUrl: upstream.baseUrl,
                apiKey,
              }),
            );
        await this.database.db
          .update(upstreams)
          .set({ lastTestedAt: this.clock.now() })
          .where(eq(upstreams.id, upstream.id));
        if (result.ok) {
          await this.database.db
            .update(upstreams)
            .set({ cooldownUntil: null, consecutiveFailures: 0 })
            .where(eq(upstreams.id, upstream.id));
          await this.upstreamService.reportStatus(upstream.id, 'active', 'probe');
        } else if (result.reason === 'invalid_key' || result.reason === 'insufficient_balance')
          await this.upstreamService.reportStatus(
            upstream.id,
            result.reason === 'invalid_key' ? 'invalid' : 'quota_exhausted',
            'probe',
            result.reason,
          );
      } catch (error) {
        this.logger?.error(
          { err: error, module: 'model_access', stage: 'probe_upstreams', upstreamId: upstream.id },
          '上游探测单条失败，已隔离',
        );
      }
    }
  }
}
