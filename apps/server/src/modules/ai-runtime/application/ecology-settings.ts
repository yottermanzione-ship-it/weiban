/**
 * 角色生态 v1：设置与闸门（17 号 §1、§2、§6；16 号 §4）。
 *
 * - 用户设置：总开关（默认关）、活跃程度四档、关掉的动作、每个角色一个开关（没设置过 = 开）。
 * - 平台参数：决策模型（后台必须配置；未配置时生态不运行，不回退用户聊天模型）、四档次数、关掉的动作、唤醒时段。
 * - 闸门 isActive：账号正常 + PRO+（统一用 isProPlus）+ 总开关 + 未因积分不足暂停 + 角色开关 + 动作开关。
 *   所有「角色自己做、扣用户积分」的生态流程（推演、私人朋友圈、群里自己聊、经期关怀、你不在时、名场面……）都先过它。
 * - 2026-11-03 按对照表 v3：用户开关只有 6 个（domain/ecology.ts 的 ECOLOGY_SWITCHES），动作按
 *   gateKeyForRunKind 归到开关；基础层动作（朋友圈三种互动、聊天里的语音 / 图片 / 表情包 / 拍一拍 /
 *   熬夜催睡）不走这道闸门，所有人默认都有。
 * 说明见 docs/ai/ecology-v1.md。
 */
import { Inject, Injectable } from '@nestjs/common';
import { and, count, eq, gte, inArray, sql } from 'drizzle-orm';
import {
  ECOLOGY_ACTION_KEYS,
  EcologyConfig,
  Id,
  UpdateEcologySettings,
  type ContactsReadPort,
  type EcologyActionKey,
  type EcologyActivityLevel,
  type EcologyAdminOverview,
  type EcologySettings,
  type IdentityAccountStatusPort,
  type IdentityMembershipReadPort,
  type ModelGatewayMediaPort,
  type ModelQuotePort,
} from '@weiban/contracts';
import {
  AppError,
  CLOCK,
  DATABASE,
  parseContract,
  type Clock,
  type Database,
  type DbTx,
} from '../../../platform/index.js';
import { CONTACTS_READ_PORT } from '../../contacts/index.js';
import {
  IDENTITY_ACCOUNT_STATUS_PORT,
  IDENTITY_MEMBERSHIP_READ_PORT,
} from '../../identity/index.js';
import {
  CatalogService,
  MODEL_GATEWAY_MEDIA_PORT,
  MODEL_QUOTE_PORT,
} from '../../model-access/index.js';
import {
  ACTION_DEF,
  DEFAULT_ECOLOGY_CONFIG,
  ECOLOGY_SWITCHES,
  LEVEL_LABELS,
  LEVEL_ORDER,
  averageWakes,
  detectUserRequest,
  gateKeyForRunKind,
  mergeDisabledActions,
  microsToPoints,
  switchEnabled,
  type EcologySwitchDef,
} from '../domain/ecology.js';
import type { EcologyRunKind } from '../domain/ecology-counters.js';
import { BILLING_READ_PORT } from '../../billing/index.js';
import type { BillingReadPort } from '@weiban/contracts';
import {
  ecologyCharacterSettings,
  ecologyConfigTable,
  ecologyRuns,
  ecologySettings,
} from '../infra/db/ecology-schema.js';

/**
 * 决策调用的估算用量（报价用）。批 EJ：判定模型（只有 decision 计费上限）由报价口按线路核准的
 * decision.maxInputTokens、输出 0 计价，这里的数只在文字口径下生效；判定只收净化特征与候选题。
 */
const DECISION_ESTIMATE = { inputTokens: 1500, outputTokens: 0 };
const CONFIG_CACHE_MS = 30_000;

/**
 * 平台配置的容错解析：先剥离 disabledActions 里的未知 key（已删动作的存量值），再严格校验；
 * 其余配置原样保留。解析仍失败返回 null（调用方回退默认）。绝不能因存量里含已删 key
 * 就把整个平台配置丢弃（2026-11-02 生态动作清理）。
 */
export function parseEcologyConfigLenient(raw: unknown): EcologyConfig | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const disabledActions = Array.isArray(candidate.disabledActions)
    ? candidate.disabledActions.filter(
        (k): k is EcologyActionKey =>
          typeof k === 'string' && (ECOLOGY_ACTION_KEYS as readonly string[]).includes(k),
      )
    : candidate.disabledActions;
  const parsed = EcologyConfig.safeParse({ ...candidate, disabledActions });
  return parsed.success ? parsed.data : null;
}

/** 用户开关写回规则（定义在 domain/ecology.ts，这里转出供测试与旧引用使用）。 */
export { mergeDisabledActions };

type SettingsRow = typeof ecologySettings.$inferSelect;

/** 定时派发的候选集；消费时再核对会员、账号、角色和动作权限。 */
export function unpausedEcologyUsers(db: Database) {
  return db.db
    .select({ userId: ecologySettings.userId })
    .from(ecologySettings)
    .where(
      and(
        eq(ecologySettings.enabled, true),
        sql`coalesce(${ecologySettings.pausedReason}, '') = ''`,
      ),
    );
}

@Injectable()
export class EcologySettingsService {
  private cache: { at: number; config: EcologyConfig } | null = null;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(IDENTITY_ACCOUNT_STATUS_PORT) private readonly accounts: IdentityAccountStatusPort,
    @Inject(IDENTITY_MEMBERSHIP_READ_PORT) private readonly membership: IdentityMembershipReadPort,
    @Inject(CONTACTS_READ_PORT) private readonly contacts: ContactsReadPort,
    @Inject(MODEL_QUOTE_PORT) private readonly quotes: ModelQuotePort,
    @Inject(MODEL_GATEWAY_MEDIA_PORT) private readonly media: ModelGatewayMediaPort,
    @Inject(BILLING_READ_PORT) private readonly billing: BillingReadPort,
    @Inject(CatalogService) private readonly catalog: CatalogService,
  ) {}

  // =========================================================================
  // 平台参数
  // =========================================================================
  async config(): Promise<EcologyConfig> {
    const now = this.clock.nowMs();
    if (this.cache && now - this.cache.at < CONFIG_CACHE_MS) return this.cache.config;
    const [row] = await this.db.db
      .select()
      .from(ecologyConfigTable)
      .where(eq(ecologyConfigTable.id, 'default'));
    const parsed = row ? parseEcologyConfigLenient(row.config) : null;
    const config = parsed ?? DEFAULT_ECOLOGY_CONFIG;
    this.cache = { at: now, config };
    return config;
  }

  /** 决策模型是否可用（已配置、是 Jev 类判定模型、在目录中、有价格）。 */
  async decisionModelReady(probeUserId: string): Promise<boolean> {
    const config = await this.config();
    if (!config.decisionModelKey) return false;
    if ((await this.decisionProblem(config.decisionModelKey)) !== null) return false;
    return (await this.quoteDecision(probeUserId, config.decisionModelKey)) !== null;
  }

  /**
   * 批 EJ：决策模型必须是能做原生判定的 Jev 类模型（线路核准了 billingBounds.decision）。
   * 返回 null = 可用；否则返回给后台看的原因。网关不提供该检查时按不可用处理（不放行文字模型）。
   */
  async decisionProblem(modelKey: string): Promise<string | null> {
    const status = await this.media.decisionModelStatus?.(modelKey).catch(() => null);
    if (!status) return '无法确认该模型的判定能力';
    if (status.ready) return null;
    switch (status.reason) {
      case 'not_decision_model':
        return '不是判定模型（Jev 类）：线路没有核准的「决策」计费上限';
      case 'model_not_allowed':
        return '是成人内容模型，不能做生态判定';
      case 'provider_unavailable':
        return '上游暂时不可用';
      default:
        return '不在模型目录或已下架';
    }
  }

  private async quoteDecision(userId: string, modelKey: string): Promise<number | null> {
    const quote = await this.quotes
      .quote({
        userId,
        purpose: 'behavior_planning',
        modelKeyOverride: modelKey,
        estimate: DECISION_ESTIMATE,
      })
      .catch(() => null);
    return quote?.ok ? quote.value.amountMicros : null;
  }

  async adminOverview(adminUserId: string): Promise<EcologyAdminOverview> {
    const config = await this.config();
    const problem = config.decisionModelKey
      ? await this.decisionProblem(config.decisionModelKey)
      : null;
    const ready =
      !!config.decisionModelKey &&
      problem === null &&
      (await this.quoteDecision(adminUserId, config.decisionModelKey)) !== null;
    const warnings: string[] = [];
    if (!config.decisionModelKey)
      warnings.push(
        '未配置决策模型：角色生态暂停，不会运行（不会改用用户的聊天模型）。请选择 Jev 类判定模型。',
      );
    else if (problem)
      warnings.push(`决策模型 ${config.decisionModelKey} ${problem}：角色生态暂停。`);
    else if (!ready) warnings.push(`决策模型 ${config.decisionModelKey} 没有价格：角色生态暂停。`);
    const since = new Date(this.clock.nowMs() - 86400_000);
    const [enabled] = await this.db.db
      .select({ n: count() })
      .from(ecologySettings)
      .where(eq(ecologySettings.enabled, true));
    const [runs] = await this.db.db
      .select({
        n: count(),
        actions: sql<number>`count(*) FILTER (WHERE ${ecologyRuns.status} = 'done')`,
        micros: sql<string>`COALESCE(SUM(${ecologyRuns.chargedMicros}), 0)`,
      })
      .from(ecologyRuns)
      .where(gte(ecologyRuns.createdAt, since));
    return {
      config,
      decisionModelReady: ready,
      warnings,
      last24h: {
        enabledUsers: Number(enabled?.n ?? 0),
        runs: Number(runs?.n ?? 0),
        actions: Number(runs?.actions ?? 0),
        points: microsToPoints(Number(runs?.micros ?? 0)),
      },
    };
  }

  async usesDecisionModel(keys: readonly string[]) {
    const [row] = await this.db.db
      .select({ model: sql<string | null>`${ecologyConfigTable.config}->>'decisionModelKey'` })
      .from(ecologyConfigTable)
      .where(eq(ecologyConfigTable.id, 'default'));
    return !!row?.model && keys.includes(row.model);
  }
  async clearDeletedDecision(tx: DbTx, keys: readonly string[], operator: string) {
    const touched = await tx.db
      .update(ecologyConfigTable)
      .set({
        config: sql`jsonb_set(${ecologyConfigTable.config},'{decisionModelKey}','null'::jsonb)`,
        updatedBy: operator,
        updatedAt: this.clock.now(),
      })
      .where(
        and(
          eq(ecologyConfigTable.id, 'default'),
          sql`${ecologyConfigTable.config}->>'decisionModelKey' IN (${sql.join(
            keys.map((key) => sql`${key}`),
            sql`,`,
          )})`,
        ),
      )
      .returning({ id: ecologyConfigTable.id });
    if (touched.length) this.cache = null;
    return touched.length > 0;
  }
  async updateConfig(adminUserId: string, input: EcologyConfig): Promise<EcologyAdminOverview> {
    const config = parseContract(EcologyConfig, input);
    let revision: string | null = null;
    if (config.decisionModelKey) {
      revision = await this.catalog.enabledRevision(config.decisionModelKey);
      if (revision === null) throw new AppError('bad_request', '决策模型不在模型目录或已下架');
      const problem = await this.decisionProblem(config.decisionModelKey);
      if (problem) throw new AppError('bad_request', `决策模型${problem}`);
      const amount = await this.quoteDecision(adminUserId, config.decisionModelKey);
      if (amount === null)
        throw new AppError('bad_request', '决策模型不在模型目录、已下架或没有价格');
    }
    await this.catalog.withCatalogWrite(async (tx) => {
      if (config.decisionModelKey)
        await this.catalog.assertRevision(tx, config.decisionModelKey, revision);
      const now = this.clock.now();
      await tx.db
        .insert(ecologyConfigTable)
        .values({ id: 'default', config, updatedBy: adminUserId, updatedAt: now })
        .onConflictDoUpdate({
          target: ecologyConfigTable.id,
          set: {
            config: sql`${ecologyConfigTable.config} || excluded.config`,
            updatedBy: adminUserId,
            updatedAt: now,
          },
        });
    });
    this.cache = null;
    return this.adminOverview(adminUserId);
  }

  // =========================================================================
  // 用户设置
  // =========================================================================
  async row(userId: string, tx?: DbTx): Promise<SettingsRow | null> {
    const [row] = await (tx?.db ?? this.db.db)
      .select()
      .from(ecologySettings)
      .where(eq(ecologySettings.userId, userId));
    return row ?? null;
  }

  /** 没有单独设置的好友默认参与。一次取出本次好友集合中明确关闭的角色。 */
  async disabledCharacterIds(
    userId: string,
    characterIds: string[],
    tx?: DbTx,
  ): Promise<Set<string>> {
    if (!characterIds.length) return new Set();
    const rows = await (tx?.db ?? this.db.db)
      .select({ characterId: ecologyCharacterSettings.characterId })
      .from(ecologyCharacterSettings)
      .where(
        and(
          eq(ecologyCharacterSettings.userId, userId),
          inArray(ecologyCharacterSettings.characterId, characterIds),
          eq(ecologyCharacterSettings.enabled, false),
        ),
      );
    return new Set(rows.map((row) => row.characterId));
  }

  async characterEnabled(userId: string, characterId: string, tx?: DbTx): Promise<boolean> {
    return !(await this.disabledCharacterIds(userId, [characterId], tx)).has(characterId);
  }

  /**
   * 平台能否执行某个运行 kind（不看用户开关）；返回 null = 可以，否则是给用户看的原因。
   * 内部 kind（greeting / care_anniversary）没有自己的定义，按它所属开关（message）的定义查。
   * 后台把整个开关关掉（例 disabledActions 含 private_moments）时，开关下的动作都不可用。
   */
  async actionAvailable(key: EcologyRunKind, config?: EcologyConfig): Promise<string | null> {
    const gate = gateKeyForRunKind(key);
    const def =
      ACTION_DEF.get(key as EcologyActionKey) ?? (gate ? ACTION_DEF.get(gate) : undefined);
    if (!def) return '即将上线';
    if (def.mode === 'reserved') return def.reservedReason ?? '即将上线';
    const platformOff = (config ?? (await this.config())).disabledActions;
    if (platformOff.includes(key as EcologyActionKey) || (gate && platformOff.includes(gate)))
      return '平台暂未开放';
    if (def.needs && !(await this.media.isServiceEnabled(def.needs).catch(() => false)))
      return def.needs === 'speech_synthesis' ? '平台未开通语音合成' : '平台未开通联网搜索';
    return null;
  }

  /**
   * 开关能否使用（设置页置灰用）：开关下只要有一个动作平台能执行就可用；都不能时返回第一个原因。
   * 私人朋友圈的日常发布可以独立于搜索服务运行。
   */
  async switchAvailable(sw: EcologySwitchDef, config?: EcologyConfig): Promise<string | null> {
    const cfg = config ?? (await this.config());
    if (cfg.disabledActions.includes(sw.key)) return '平台暂未开放';
    const reasons: Array<string | null> = [];
    for (const kind of sw.covers)
      if (ACTION_DEF.has(kind as EcologyActionKey))
        reasons.push(await this.actionAvailable(kind, cfg));
    if (reasons.some((r) => r === null)) return null;
    return reasons[0] ?? '即将上线';
  }

  /**
   * 生态闸门：这个用户（+ 角色 + 动作）现在能不能由角色自己行动。
   * 不检查决策模型（旧流程用各自的模型；决策模型只管生态唤醒）。
   * 动作按所属开关查用户设置（weibo_sync → private_moments、care_follow_up → message …）；
   * 基础层动作不属于任何开关，传进来一律返回 false——基础层不该来问生态闸门。
   */
  async isActive(
    userId: string,
    characterId?: string | null,
    action?: EcologyRunKind,
    tx?: DbTx,
  ): Promise<boolean> {
    try {
      const row = await this.row(userId, tx);
      if (!row?.enabled || row.pausedReason) return false;
      if ((await this.accounts.getAccountStatus(userId, tx)) !== 'active') return false;
      // 3.22（批 E2 遗留）：封禁账号的生态全部跳过，不扣积分（网关处也会再拦一次）。
      if (await this.accounts.isBanned?.(userId, tx)) return false;
      if (!(await this.membership.isProPlus(userId, tx))) return false;
      if (characterId && !(await this.characterEnabled(userId, characterId, tx))) return false;
      if (action) {
        const gate = gateKeyForRunKind(action);
        if (!gate || !switchEnabled(row.disabledActions, gate)) return false;
        if (await this.actionAvailable(action)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** 开着生态的用户（循环用；会员与暂停在单个用户处理时再判断）。 */
  async enabledUserIds(): Promise<string[]> {
    const rows = await this.db.db
      .select({ userId: ecologySettings.userId })
      .from(ecologySettings)
      .where(eq(ecologySettings.enabled, true));
    return rows.map((r) => r.userId);
  }

  async get(userId: string): Promise<EcologySettings> {
    parseContract(Id, userId);
    const [row, config, eligible] = await Promise.all([
      this.row(userId),
      this.config(),
      this.membership.isProPlus(userId),
    ]);
    const contacts = await this.contacts.listActiveContacts(userId).catch(() => []);
    const ids = contacts.map((c) => c.characterId);
    const disabledCharacters = await this.disabledCharacterIds(userId, ids);
    const characters = ids.map((characterId) => ({
      characterId,
      enabled: !disabledCharacters.has(characterId),
    }));
    // 对照表 v3：只返回 6 个开关（基础层不展示；care_absence / care_follow_up 归主动消息）。
    const disabled = row?.disabledActions ?? [];
    const actions = [];
    for (const sw of ECOLOGY_SWITCHES) {
      const reason = await this.switchAvailable(sw, config);
      actions.push({
        key: sw.key,
        group: sw.group,
        label: sw.label,
        available: reason === null,
        unavailableReason: reason,
        enabled: switchEnabled(disabled, sw.key),
      });
    }
    const perWake = await this.estimatePerWakeMicros(userId, config);
    const levels = LEVEL_ORDER.map((level) => {
      const range = config.levels[level];
      return {
        level,
        label: LEVEL_LABELS[level],
        minPerDay: range.min,
        maxPerDay: range.max,
        pointsPerCharacterPerDay:
          perWake === null
            ? null
            : Math.round(microsToPoints(perWake * averageWakes(range)) * 10) / 10,
      };
    });
    const level = (row?.activityLevel ?? 'often') as EcologyActivityLevel;
    const activeCharacters = characters.filter((c) => c.enabled).length;
    const perCharacter = levels.find((l) => l.level === level)?.pointsPerCharacterPerDay ?? null;
    return {
      enabled: !!row?.enabled,
      activityLevel: level,
      actions,
      levels,
      characters,
      eligible,
      runnable: !!config.decisionModelKey && perWake !== null,
      pausedReason: row?.pausedReason === 'insufficient_balance' ? 'insufficient_balance' : null,
      introSeen: !!row?.introSeen,
      estimatedPointsPerDay:
        perCharacter === null ? null : Math.round(perCharacter * activeCharacters * 10) / 10,
      updatedAt: row?.updatedAt.toISOString() ?? null,
    };
  }

  /**
   * 每次唤醒的估算花费：最近 7 天全平台生态唤醒的平均实扣（样本 ≥ 20），否则按决策模型报价 × 2.5
   * （决策一次 + 一部分唤醒会真正执行动作）。决策模型不可用返回 null。
   */
  private async estimatePerWakeMicros(
    userId: string,
    config: EcologyConfig,
  ): Promise<number | null> {
    if (!config.decisionModelKey) return null;
    if ((await this.decisionProblem(config.decisionModelKey)) !== null) return null;
    const decision = await this.quoteDecision(userId, config.decisionModelKey);
    if (decision === null) return null;
    const [avg] = await this.db.db
      .select({
        n: count(),
        avg: sql<string>`COALESCE(AVG(${ecologyRuns.chargedMicros}), 0)`,
      })
      .from(ecologyRuns)
      .where(
        and(
          eq(ecologyRuns.origin, 'ecology'),
          inArray(ecologyRuns.status, ['done', 'idle']),
          gte(ecologyRuns.createdAt, new Date(this.clock.nowMs() - 7 * 86400_000)),
        ),
      );
    if (Number(avg?.n ?? 0) >= 20) return Number(avg?.avg ?? 0);
    return Math.round(decision * 2.5);
  }

  async update(userId: string, input: unknown): Promise<EcologySettings> {
    parseContract(Id, userId);
    const body = parseContract(UpdateEcologySettings, input);
    if (body.enabled === true && !(await this.membership.isProPlus(userId)))
      throw new AppError('forbidden', '角色生态是 PRO+ 会员专属');
    const now = this.clock.now();
    await this.db.transaction(async (tx) => {
      await tx.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('ecology-settings:' || $1,0))",
        [userId],
      );
      if ((await this.accounts.getAccountStatus(userId, tx)) !== 'active')
        throw new AppError('unauthenticated', '账号不可用');
      const current = await this.row(userId, tx);
      const values = {
        enabled: body.enabled ?? current?.enabled ?? false,
        activityLevel: body.activityLevel ?? current?.activityLevel ?? 'often',
        disabledActions: mergeDisabledActions(current?.disabledActions ?? [], body.actions ?? []),
        introSeen: body.introSeen ?? current?.introSeen ?? false,
        // 用户重新打开总开关时清掉暂停（充值后也会自动清）。
        ...(body.enabled === true ? { pausedReason: null, pausedAt: null } : {}),
        updatedAt: now,
      };
      await tx.db
        .insert(ecologySettings)
        .values({ userId, ...values })
        .onConflictDoUpdate({ target: ecologySettings.userId, set: values });
    });
    return this.get(userId);
  }

  async setCharacter(userId: string, characterId: string, enabled: boolean) {
    parseContract(Id, userId);
    parseContract(Id, characterId);
    if (!(await this.contacts.getActiveContact(userId, characterId)))
      throw new AppError('not_found', '好友不存在');
    const now = this.clock.now();
    await this.db.transaction(async (tx) => {
      await tx.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('ecology-settings:' || $1,0))",
        [userId],
      );
      if (!(await this.contacts.getActiveContactEpoch(userId, characterId, tx)))
        throw new AppError('not_found', '好友不存在');
      await tx.db
        .insert(ecologyCharacterSettings)
        .values({ userId, characterId, enabled, updatedAt: now })
        .onConflictDoUpdate({
          target: [ecologyCharacterSettings.userId, ecologyCharacterSettings.characterId],
          set: { enabled, updatedAt: now },
        });
    });
    return { characterId, enabled };
  }

  /**
   * 用户在聊天里让角色做的动作（17 号 §7）现在能不能执行：PRO+、平台可执行、积分没有不足。
   * 不看生态开关（用户主动要求的不受开关限制）。
   */
  async canExecuteRequest(userId: string, action: EcologyActionKey): Promise<boolean> {
    if (!(await this.membership.isProPlus(userId).catch(() => false))) return false;
    if (await this.actionAvailable(action)) return false;
    const spend = await this.billing.getSpendStatus(userId).catch(() => null);
    return !!spend && !spend.insufficient;
  }

  /**
   * 私聊回复动态结尾的一段（reply-context 调用）：说到做到。识别到用户让角色做某个动作时，
   * 告诉模型系统会不会真的执行，避免「嘴上答应」。
   */
  async replyHint(userId: string, userText: string): Promise<string> {
    const base =
      '说到做到：不要说自己已经发了朋友圈、改了签名、拍了拍对方，除非下面写明系统会去做；你不会主动给对方打电话，也不要说「一会儿打给你」。';
    const action = detectUserRequest(userText);
    if (!action) return base;
    const label = ACTION_DEF.get(action)?.label ?? '这件事';
    return (await this.canExecuteRequest(userId, action))
      ? `${base}\n对方让你「${label}」：系统会在你回复后真的去做，你可以自然地答应（例如「好，我去发」），不要编造具体内容。`
      : `${base}\n对方让你「${label}」：这个现在做不到，不要答应、也不要假装做了，用自然的说法带过（例如「下次吧」）。`;
  }

  /** 积分不足：静默暂停（下次打开 App 的一次提示由 billing 记录，16 号 §8）。 */
  async pause(userId: string, reason: 'insufficient_balance'): Promise<void> {
    const now = this.clock.now();
    await this.db.db
      .update(ecologySettings)
      .set({ pausedReason: reason, pausedAt: now })
      .where(eq(ecologySettings.userId, userId));
  }

  /** 充值后恢复（billing.balance_restored）。订阅者拿着事务时传 tx，写入同一事务（kernel.md「事务与端口」）。 */
  async resume(userId: string, tx?: DbTx): Promise<void> {
    await (tx?.db ?? this.db.db)
      .update(ecologySettings)
      .set({ pausedReason: null, pausedAt: null })
      .where(eq(ecologySettings.userId, userId));
  }
}
