import { UpstreamService } from './upstreams.js';
import { FREE_GATEWAY_BASE, FREE_GATEWAY_MODEL } from '../domain/free-route.js';
import { Inject, Injectable } from '@nestjs/common';
import {
  CanonicalModelKey,
  type FreeChatOverview,
  type FreeChatSettings,
  type FreeChatStatus,
} from '@weiban/contracts';
import { AppError } from '../../../platform/index.js';
import { FreeChatPool } from '../../billing/index.js';
import { CatalogService } from './catalog.js';
import { BillingBoundsService } from './billing-bounds.js';
import { validFreeRoute, FREE_MODEL_KEY } from '../domain/free-route.js';
import { MODEL_ACCESS_POLICY, type ModelPolicy } from '../tokens.js';
import { UpstreamScheduler } from './scheduler.js';

@Injectable()
export class FreeChatService {
  constructor(
    @Inject(FreeChatPool) readonly pool: FreeChatPool,
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(BillingBoundsService) private readonly bounds: BillingBoundsService,
    @Inject(UpstreamScheduler) private readonly scheduler: UpstreamScheduler,
    @Inject(MODEL_ACCESS_POLICY) private readonly policy: ModelPolicy,
    @Inject(UpstreamService) private readonly upstreams: UpstreamService,
  ) {}

  private provisioning = false;
  async binding() {
    const { configured, verified, preparedRevision } = await this.upstreams.freeBinding();
    return { configured, verified, preparedRevision };
  }
  async prepare(actor: string, apiKey: string, preparedRevision?: string) {
    const save = await this.upstreams.verifyFreeBinding(actor, apiKey, { preparedRevision });
    await this.catalog.withCatalogWrite((tx) => save(tx));
    return this.binding();
  }
  async provision(
    actor: string,
    apiKey: string | { preparedRevision: string },
    activeRevision?: string,
  ) {
    if (this.provisioning) throw new AppError('conflict', '刚才的设置正在保存，请稍等');
    this.provisioning = true;
    try {
      const previous = (await this.pool.read()).settings;
      if (previous.modelKeys.some((k) => k !== FREE_MODEL_KEY))
        throw new AppError('conflict', '已有其他免费模型配置，已保留原设置');
      const matches = (await this.upstreams.list()).filter((u) => u.baseUrl === FREE_GATEWAY_BASE);
      const old = matches[0];
      if (
        matches.length > 1 ||
        (old &&
          (old.kind !== 'openai_compatible' ||
            old.provider !== 'freellmapi' ||
            (typeof apiKey === 'string' && !old.enabled)))
      )
        throw new AppError('conflict', '请先核对专用线路的停用状态和协议');
      const facts = (await this.catalog.fact(FREE_MODEL_KEY)).entry;
      if (
        facts &&
        (!old ||
          facts.upstreamId !== old.upstreamId ||
          facts.upstreamModelId !== FREE_GATEWAY_MODEL ||
          facts.deletedAt)
      )
        throw new AppError('conflict', '已有不同的同名模型，已保留原设置');
      const version = await this.pool.bindingVersion();
      const saveKey = await this.upstreams.verifyFreeBinding(
        actor,
        apiKey,
        undefined,
        activeRevision,
      );
      return await this.catalog.withCatalogWrite(async (tx) => {
        await this.pool.ensureBenefitPrice(actor, tx, version);
        const { rows: configs } = await tx.query<{
          upstream_id: string;
          upstream_model_id: string;
          deleted_at: Date | null;
        }>(
          'SELECT upstream_id,upstream_model_id,deleted_at FROM model_access.model_catalog WHERE model_key=$1 FOR UPDATE',
          [FREE_MODEL_KEY],
        );
        if (
          configs.some(
            (row) =>
              row.upstream_id !== old?.upstreamId ||
              row.upstream_model_id !== FREE_GATEWAY_MODEL ||
              row.deleted_at,
          )
        )
          throw new AppError('conflict', '模型目录有变化，请刷新后再试');
        const upstream = await saveKey(tx, old?.upstreamId);
        await this.catalog.provisionFreeModel(actor, upstream.upstreamId, tx);
        const { rows: routes } = await tx.query<{
          upstream_id: string;
          upstream_model_id: string;
          cost_rates: Record<string, number> | null;
        }>(
          'SELECT upstream_id,upstream_model_id,cost_rates FROM model_access.model_routes WHERE model_key=$1 AND enabled FOR SHARE',
          [FREE_MODEL_KEY],
        );
        if (
          routes.length !== 1 ||
          routes[0]!.upstream_id !== upstream.upstreamId ||
          routes[0]!.upstream_model_id !== FREE_GATEWAY_MODEL ||
          Object.values(routes[0]!.cost_rates ?? {}).some((v) => v !== 0)
        )
          throw new AppError('conflict', '专用线路或采购成本有变化，原配置已保留');
        // 换钥与启用是两件事。尊重管理员在预检期间对免费聊天做的暂停操作。
        const settings = (await this.pool.read(tx)).settings;
        if (activeRevision && !settings.modelKeys.includes(FREE_MODEL_KEY))
          throw new AppError('conflict', '免费模型已移除，请先核对设置');
        await this.pool.configure(
          actor,
          activeRevision ? settings : { enabled: true, dailyLimit: 0, modelKeys: [FREE_MODEL_KEY] },
          tx,
        );
        const saved = await this.pool.read(tx);
        const current = await this.upstreams.freeBinding(tx);
        if (!current.activeRevision) throw new AppError('conflict', '未能确认线路版本');
        return {
          ...saved,
          activeRevision: current.activeRevision,
          eligible: [{ modelKey: FREE_MODEL_KEY, displayName: 'V1 Free' }],
        };
      });
    } finally {
      this.provisioning = false;
    }
  }

  async eligible(filter?: readonly string[]): Promise<FreeChatOverview['eligible']> {
    const keys = (await this.pool.zeroPriceKeys()).filter(
      (k) => CanonicalModelKey.safeParse(k).success && (!filter || filter.includes(k)),
    );
    const [facts, routes] = await Promise.all([
      this.catalog.facts(keys),
      this.catalog.routes(keys),
    ]);
    const items = await Promise.all(
      keys.map(async (modelKey) => {
        const f = facts.get(modelKey);
        const entry = f?.entry;
        if (
          !entry?.enabled ||
          entry.deletedAt ||
          f?.upstreamStatus !== 'active' ||
          !entry.scenarios.includes('chat') ||
          !entry.capabilities.includes('vision') ||
          entry.capabilities.includes('adult_content')
        )
          return null;
        const enabled = routes.get(modelKey)?.filter((r) => r.enabled) ?? [];
        if (
          !enabled.length ||
          enabled.some((r) => Object.values(r.costRates ?? {}).some((v) => v !== 0))
        )
          return null;
        const candidates = await this.scheduler.plan(modelKey, null);
        const verified = await this.bounds.text(modelKey, candidates, 1, null, 0);
        if (
          !verified?.routes.length ||
          !verified.routes.every((route) =>
            validFreeRoute(modelKey, entry.systemMessageMode, route, route.billingBounds.text),
          )
        )
          return null;
        if (
          modelKey === FREE_MODEL_KEY &&
          (entry.scenarios.length !== 1 ||
            entry.capabilities.length !== 1 ||
            entry.defaultFor.length > 0)
        )
          return null;
        return { modelKey, displayName: entry.displayName };
      }),
    );
    return items.filter((v) => v !== null);
  }

  async overview(): Promise<FreeChatOverview> {
    const [base, eligible, binding] = await Promise.all([
      this.pool.read(),
      this.eligible(),
      this.upstreams.freeBinding(),
    ]);
    return {
      ...base,
      eligible,
      ...(binding.preparedRevision ? { preparedRevision: binding.preparedRevision } : {}),
      ...(binding.activeRevision ? { activeRevision: binding.activeRevision } : {}),
    };
  }
  async configure(adminId: string, value: FreeChatSettings) {
    if (value.modelKeys.includes(FREE_MODEL_KEY) && value.modelKeys.length !== 1)
      throw new AppError('bad_request', 'V1 Free 已在上游统一选路，请单独使用');
    // 暂停时允许保留已失效的旧键，不能趁暂停把普通收费模型划进免费池。
    const retained = value.enabled ? [] : (await this.pool.read()).settings.modelKeys;
    const check = value.modelKeys.filter((k) => !retained.includes(k));
    const eligible = check.length ? await this.eligible(check) : [];
    if (check.some((k) => !eligible.some((m) => m.modelKey === k)))
      throw new AppError(
        'bad_request',
        '请只选择当前可用、可识图且所有单价和线路成本均为零的文本聊天模型',
      );
    await this.pool.configure(adminId, value);
    return this.overview();
  }
  /** 平台写信不改变个人聊天开关或资格。配置、总额度和零价校验仍共用。 */
  async canWriteFreeLetter() {
    const { settings, used } = await this.pool.read();
    return (
      settings.enabled &&
      settings.modelKeys.length === 1 &&
      settings.modelKeys[0] === FREE_MODEL_KEY &&
      (!settings.dailyLimit || used < settings.dailyLimit) &&
      (await this.eligible([FREE_MODEL_KEY])).length === 1
    );
  }

  async ready(userId: string) {
    const { settings, resetAt, used } = await this.pool.read();
    if (settings.enabled && !(await this.pool.canUseFreeChat(userId))) {
      return { state: 'payment_required' as const, keys: [], remaining: 0, resetAt };
    }
    const unlimited = settings.dailyLimit === 0;
    const remaining = Math.max(0, settings.dailyLimit - used);
    const valid =
      settings.enabled && (unlimited || remaining > 0)
        ? await this.eligible(settings.modelKeys)
        : [];
    const keys = settings.modelKeys.filter((k) => valid.some((v) => v.modelKey === k));
    const state: FreeChatStatus['state'] = !settings.enabled
      ? 'closed'
      : !unlimited && !remaining
        ? 'exhausted'
        : keys.length
          ? 'ready'
          : 'unavailable';
    return { state, keys, remaining, resetAt, unlimited };
  }
  async status(userId: string, characterId?: string): Promise<FreeChatStatus> {
    const [{ state, remaining, resetAt, unlimited }, choice] = await Promise.all([
      this.ready(userId),
      this.pool.choice(userId, characterId),
    ]);
    const previewVerified = state === 'closed' && (await this.pool.verifiedTester(userId));
    return {
      ...choice,
      state,
      remaining,
      resetAt,
      unlimited,
      ...(previewVerified ? { previewVerified } : {}),
    };
  }
  async select(userId: string, selected: boolean, characterId?: string, inherit = false) {
    if (characterId) {
      const access = await this.policy.checkModelForCharacter({
        userId,
        characterId,
        modelHasAdultContent: false,
      });
      if (!access.allowed) throw new AppError('not_found', '角色不存在或当前不可用');
    }
    if (selected && !inherit) {
      const { state } = await this.ready(userId);
      if (state === 'payment_required')
        throw new AppError('forbidden', '累计充值或购买会员满 5 元后即可使用 V1 Free');
      if (state !== 'ready') throw new AppError('conflict', '免费池暂不可用，请稍后再试');
    }
    await this.pool.choose(userId, selected, characterId, inherit);
    return this.status(userId, characterId);
  }
}
