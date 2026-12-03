/** 回收不确定在途冻结、恢复已保存结果的结算、清除24h结果、探测临时故障上游。 */
import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import type { BillingReservationPort } from '@weiban/contracts';
import { and, eq, inArray, lt, ne, or } from 'drizzle-orm';
import {
  CLOCK,
  DATABASE,
  JOB_QUEUE,
  type Clock,
  type Database,
  type JobQueue,
} from '../../../platform/index.js';
import { BILLING_RESERVATION_PORT } from '../../billing/index.js';
import { generationResults, upstreams } from '../infra/db/schema.js';
import {
  UPSTREAM_PROBE,
  MODEL_ACCESS_CHARGE_QUERY,
  type ChargeQuery,
  type UpstreamProbe,
} from '../tokens.js';
import { GenerationCache } from './generation-cache.js';
import { ModelGateway } from './gateway.js';
import { UpstreamService } from './upstreams.js';
import { UsageRecorder } from './usage.js';
import { ModelGatewayMedia } from './media-gateway.js';
import { WebToolsStore } from './web-tools-store.js';

@Injectable()
export class GatewayMaintenance implements OnModuleInit {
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
  ) {}
  async onModuleInit(): Promise<void> {
    await this.jobs.work('model_access.recover_generations', () => this.recover());
    await this.jobs.schedule('model_access.recover_generations', '* * * * *');
    await this.jobs.work('model_access.probe_upstreams', () => this.probeUpstreams());
    // v3.4：每分钟探测（账号暂停到期后尽快恢复）
    await this.jobs.schedule('model_access.probe_upstreams', '* * * * *');
  }
  async recover(): Promise<void> {
    await this.webTools.cleanup();
    const old = await this.database.db
      .select()
      .from(generationResults)
      .where(
        and(
          ne(generationResults.phase, 'complete'),
          or(
            and(
              eq(generationResults.phase, 'result'),
              lt(generationResults.createdAt, new Date(this.clock.nowMs() - 90000)),
            ),
            // 完整跨模型请求可占用 120 秒，未关联冻结的链占位也须等到这段时间之后。
            lt(generationResults.createdAt, new Date(this.clock.nowMs() - 150000)),
          ),
        ),
      )
      .limit(100);
    for (const row of old) {
      if (row.phase === 'result') {
        const result = await this.cache.open(row);
        if (result && typeof result === 'object' && 'mediaSettlement' in result) {
          if (!this.mediaGateway) throw new Error('媒体结算恢复服务不可用');
          await this.mediaGateway.restoreMediaResult(row, result);
        } else await this.gateway.finalize(row, result);
        continue;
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
      if (holdIds.length && !this.charges?.getBillingStatesByHoldIds) continue;
      const states = new Map(
        ((await this.charges?.getBillingStatesByHoldIds?.(holdIds)) ?? []).map((s) => [
          s.holdId,
          s,
        ]),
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
        continue;
      if ((await this.cache.get(row.id))?.phase !== 'pending') continue;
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
    }
    // 流式调用没有generation结果缓存；也必须持久恢复中断风险与后台待核状态。
    const media = await this.recorder.interruptedMedia();
    if (media.length && !this.charges?.getBillingStatesByHoldIds)
      throw new Error('媒体恢复需要权威冻结状态读取端口');
    const states = new Map(
      (
        (await this.charges?.getBillingStatesByHoldIds?.(
          media.flatMap((record) => (record.holdId ? [record.holdId] : [])),
        )) ?? []
      ).map((state) => [state.holdId, state]),
    );
    for (const record of media) {
      const state = record.holdId ? states.get(record.holdId) : undefined;
      let known = true;
      let succeeded = false;
      if (record.holdId) {
        if (!state) continue; // 权威关联缺失，不能编造已知零成本。
        if (state.usageRecordId && state.usageRecordId !== record.id)
          throw new Error('媒体恢复冻结用量关联不一致');
        if (state.status === 'active') {
          if (state.risk?.phase === 'sent') {
            if (!state.risk.sentAt || Date.parse(state.risk.sentAt) > this.clock.nowMs() - 120000)
              continue;
          } else if (!state.expiresAt || Date.parse(state.expiresAt) > this.clock.nowMs()) continue;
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
      } else
        await this.recorder.writeReleaseSnapshot(record.id, {
          absorbedCostMicros: 0,
          costKnown: true,
        });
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
    }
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
      const result = await this.upstreamService.withApiKey(upstream.id, (apiKey) =>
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
    }
  }
}
