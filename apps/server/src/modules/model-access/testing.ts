/**
 * model-access 的测试出口（R10：只给测试用，生产代码 import 会被 lint 拦截）。
 * 集成测试替换外部能力（假上游、假 policy、假价格、假计费查询）和直接调用网关用的内部服务时用这里。
 */
export { FreeChatService } from './application/free-chat.js';
export {
  UPSTREAM_PROBE,
  MODEL_PRICE_SOURCE,
  MODEL_ACCESS_CHARGE_QUERY,
  type UpstreamProbe,
  type ChargeQuery,
} from './tokens.js';
export { ChargeQueryUnavailableError } from './application/defaults.js';
export { OpenAiCompatibleProbe } from './infra/upstream-probe.js';
export { UpstreamService, KEY_SELF_CHECK_TTL_MS } from './application/upstreams.js';
export { UpstreamScheduler } from './application/scheduler.js';
export {
  PrivateBlockLimiter,
  blockLimitUntil,
  blockLimitApplies,
} from './application/private-block-limit.js';
export { ModelResolver, ModelStatusService } from './application/resolver.js';
export { TaskOutcomeService } from './application/task-outcomes.js';
export { UsageRecorder, AdminUsageService } from './application/usage.js';
export { UsageReconciliationService } from './application/reconciliation.js';
export { ModelAccessLifecycle, RECONCILE_USAGE_JOB } from './application/lifecycle.js';
export type { ModelTextPrices } from './domain/rules.js';

export { BillingBoundsService } from './application/billing-bounds.js';
export { CatalogService } from './application/catalog.js';
export {
  HOT_USAGE_TTL_MS,
  HOT_USAGE_WINDOW_MS,
  hotUsageOrderSql,
} from './application/hot-usage.js';

export { TEXT_ADAPTER, MODEL_GENERATION_POLICY, GATEWAY_RETRY_WAIT } from './tokens.js';
export { ModelGateway } from './application/gateway.js';
export { GenerationCache } from './application/generation-cache.js';
export { OpenAiTextAdapter, estimateTokens, type TextAdapter } from './infra/text-adapter.js';
export { GatewayMaintenance } from './application/gateway-maintenance.js';
export { ScenarioService } from './application/scenarios.js';
export { ModelGatewayMedia } from './application/media-gateway.js';
export { WebToolsStore } from './application/web-tools-store.js';

export { ALL_SCENARIOS, type LeaderboardSnapshot } from './application/catalog.js';
export { LeaderboardService, REFRESH_LEADERBOARD_JOB } from './application/leaderboard.js';
export { ModelsDevService, type ModelsDevFetcher } from './application/models-dev.js';
export { fetchArenaDataset, type ArenaDataset } from './infra/arena-dataset.js';
export {
  bestArenaEntries,
  bestArenaRanks,
  normalizeArenaName,
  relativeRanks,
  parseLeaderboard,
  suggestArenaNames,
  type ArenaSuggestion,
} from './domain/leaderboard.js';

// 5.6（T-20261104e）：站外候选结构化（plaza 的同名语料测试、联网候选集成测试用）。
export { structureCandidates, candidateIdFor } from './domain/web-candidates.js';
export { WebCandidateSearch } from './application/web-candidates.js';
export { applySystemMessageMode } from './domain/system-messages.js';

export { ModelAdminService } from './application/models.js';

export { ModelTestService } from './application/model-test.js';
export { AdminTaskService } from './application/admin-tasks.js';

export * as freeTransport from './infra/free-transport.js';
