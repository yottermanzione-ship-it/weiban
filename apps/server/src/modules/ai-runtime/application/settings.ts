import { Inject, Injectable, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { and, eq, inArray, isNull, isNotNull, or } from 'drizzle-orm';
import {
  Id,
  UpdateCompanionSettingsRequest,
  type IdentityAccountStatusPort,
  type ContactsReadPort,
  type CompanionSettings,
  type SyncPort,
  type PolicyPort,
  type CharacterReadPort,
  type ChatAdminPort,
  type AdultModelReadPort,
  type ScenarioMode,
  type MediaAssetReadPort,
  type ModelGatewayMediaPort,
} from '@weiban/contracts';
import { MEDIA_ASSET_READ_PORT, PersonalVoiceStore } from '../../media/index.js';
import {
  AppError,
  CLOCK,
  DATABASE,
  newId,
  parseContract,
  type Clock,
  type Database,
  type DbTx,
} from '../../../platform/index.js';
import { IDENTITY_ACCOUNT_STATUS_PORT } from '../../identity/index.js';
import { CONTACTS_READ_PORT } from '../../contacts/index.js';
import { SYNC_PORT } from '../../realtime/index.js';
import { POLICY_PORT } from '../../policy/index.js';
import { CHARACTER_READ_PORT } from '../../characters/index.js';
import { CHAT_ADMIN_PORT, stickerSettings, writeStickerOptions } from '../../chat/index.js';
import { ADULT_MODEL_READ_PORT, MODEL_GATEWAY_MEDIA_PORT } from '../../model-access/index.js';
import { INITIAL_MODES, modeOption, SELECTABLE_MODES } from '../domain/persona.js';
import { ReplyPlanStore } from './plan-store.js';
import { invalidateReplyPlans } from './invalidate.js';
import { companionSettings } from '../infra/db/schema.js';
import { PrivateDigestService } from './private-digest.js';
import { characterView, roleAdminAllowlist } from './character-view.js';
import { ScenarioCatalog } from './scenario-catalog.js';
@Injectable()
export class CompanionSettingsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(IDENTITY_ACCOUNT_STATUS_PORT) private readonly accounts: IdentityAccountStatusPort,
    @Inject(CONTACTS_READ_PORT) private readonly contacts: ContactsReadPort,
    @Inject(SYNC_PORT) private readonly sync: SyncPort,
    @Inject(POLICY_PORT) private readonly policy: PolicyPort,
    @Inject(CHARACTER_READ_PORT) private readonly characters: CharacterReadPort,
    @Inject(CHAT_ADMIN_PORT) private readonly chat: ChatAdminPort,
    @Inject(ADULT_MODEL_READ_PORT) private readonly adultModels: AdultModelReadPort,
    @Inject(ReplyPlanStore) private readonly plans: ReplyPlanStore,
    @Inject(MEDIA_ASSET_READ_PORT) private readonly assets: MediaAssetReadPort,
    /** H2：切出私密模式时登记「干净整理」（测试里可不注入）。 */
    @Optional() @Inject(PrivateDigestService) private readonly digests?: PrivateDigestService,
    @Optional() @Inject(ScenarioCatalog) private readonly catalog?: ScenarioCatalog,
    @Optional() @Inject(PersonalVoiceStore) private readonly samples?: PersonalVoiceStore,
    @Optional()
    @Inject(MODEL_GATEWAY_MEDIA_PORT)
    private readonly mediaGateway?: ModelGatewayMediaPort,
  ) {}
  private async guard(userId: string, characterId: string | null): Promise<void> {
    parseContract(Id, userId);
    if (characterId !== null) {
      parseContract(Id, characterId);
      if (!(await this.contacts.getActiveContact(userId, characterId)))
        throw new AppError('not_found', '好友不存在');
    }
  }
  private async lock(tx: DbTx, userId: string): Promise<void> {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('ai_runtime:user:' || $1,0))", [
      userId,
    ]);
    if ((await this.accounts.getAccountStatus(userId, tx)) !== 'active')
      throw new AppError('unauthenticated', '账号已失效');
  }
  /** 生成期间可能关掉主动消息，写入前在现有事务里读取，避免嵌套事务抢同一把用户锁。 */
  async reminderEnabled(tx: DbTx, userId: string, characterId: string): Promise<boolean> {
    await this.lock(tx, userId);
    if (!(await this.contacts.getActiveContact(userId, characterId, tx))) return false;
    return (await this.load(tx, userId, characterId)).proactiveMessages === true;
  }
  /** 排程和发布之间也可以关掉 TA 的日常。 */
  async dailyLifeEnabled(tx: DbTx, userId: string, characterId: string): Promise<boolean> {
    await this.lock(tx, userId);
    return (await this.load(tx, userId, characterId)).dailyLife === true;
  }
  private async load(
    tx: DbTx,
    userId: string,
    characterId: string | null,
  ): Promise<CompanionSettings & { inheritsDefaults: boolean }> {
    const query = (id: string | null) =>
      tx.db
        .select()
        .from(companionSettings)
        .where(
          and(
            eq(companionSettings.userId, userId),
            id === null
              ? isNull(companionSettings.characterId)
              : eq(companionSettings.characterId, id),
          ),
        );
    const [specific] = await query(characterId);
    const row = specific ?? (characterId !== null ? (await query(null))[0] : undefined);
    // 老版本允许跨角色选择，失效的偏好在读取时回落默认，避免给当前角色带出别人的声音。
    const voiceId =
      row?.voiceId &&
      ((await this.assets.getVoice(row.voiceId, characterId, tx))?.enabled ||
        (characterId &&
          (await this.samples?.info(userId, characterId, tx))?.voiceId === row.voiceId))
        ? row.voiceId
        : null;
    return {
      instantReply: false,
      splitBubbles: row?.splitBubbles ?? true,
      memoryMode: row?.memoryMode ?? 'model_window',
      personaFit: row?.personaFit ?? 3,
      actionNarration: row?.actionNarration ?? false,
      // 没有设置行 = 新账号默认：情景预设「自动」（docs/refactor/02 第 5.3 节，2026-10-13 AI 实现后启用）。
      scenarioMode: (row?.scenarioMode ?? 'auto') as ScenarioMode,
      scenarioPresetId: row?.scenarioPresetId ?? null,
      proactiveMessages: row?.proactiveMessages ?? true,
      proactiveFrequency: (row?.proactiveFrequency ?? 'medium') as 'low' | 'medium' | 'high',
      proactiveCalls: row?.proactiveCalls ?? false,
      dailyLife: row?.dailyLife ?? true,
      voiceId,
      updatedAt: (row?.updatedAt ?? this.clock.now()).toISOString(),
      inheritsDefaults: characterId !== null && !specific,
    };
  }
  async listModes(userId: string, characterId: string) {
    await this.guard(userId, characterId);
    const role = await this.characters.getForRuntime(userId, characterId);
    if (!role) throw new AppError('not_found', '角色不存在');
    const catalogModes = await this.catalog?.list();
    const candidates = catalogModes ?? SELECTABLE_MODES;
    const allowed = await this.policy.listAllowedScenarioModes({
      userId,
      characterId,
      candidates,
      adminAllowlist: roleAdminAllowlist(characterView(role)),
    });
    if (this.catalog && catalogModes)
      return this.catalog.options(
        catalogModes.filter((mode) => allowed.some((m) => m.modeId === mode.modeId)),
      );
    return {
      items: SELECTABLE_MODES.filter((mode) => allowed.some((m) => m.modeId === mode.modeId)).map(
        modeOption,
      ),
      customItems: [],
    };
  }

  async scenarioPrompt(
    settings: CompanionSettings,
    scope: 'normal' | 'adult',
  ): Promise<string | null> {
    return this.catalog?.prompt(settings, scope) ?? null;
  }
  async get(
    userId: string,
    characterId: string | null,
  ): Promise<CompanionSettings & { inheritsDefaults: boolean }> {
    await this.guard(userId, characterId);
    const allowed = characterId ? await this.listModes(userId, characterId) : null;
    const adult = characterId
      ? await this.adultModels.getAdultModelStatus(userId, characterId)
      : null;
    return this.db.transaction(async (tx) => {
      await this.lock(tx, userId);
      const contact = characterId
        ? await this.contacts.getActiveContact(userId, characterId, tx)
        : null;
      if (characterId && !(await this.contacts.getActiveContactEpoch(userId, characterId, tx)))
        throw new AppError('not_found', '好友不存在');
      const value = await this.load(tx, userId, characterId);
      Object.assign(value, await stickerSettings(tx, { userId, characterId }));
      const mode = value.scenarioMode ?? 'daily';
      const adultModelUnavailable = mode === 'adult' && !!adult && !adult.available;
      const preset = value.scenarioPresetId
        ? allowed?.customItems?.find((m) => m.presetId === value.scenarioPresetId && m.id === mode)
        : undefined;
      const modeAllowed = value.scenarioPresetId
        ? !!preset
        : (allowed?.items.some((m) => m.id === mode) ?? false);
      if (preset) value.scenarioPresetName = preset.name;
      // 只有「角色不再允许该模式」才自动回落。私密模型没配置 / 暂不可用时保留私密范围：
      // 若静默改成 daily，之后的敏感输入会落进 normal，所以改为提示用户自己切换。
      if (characterId && (mode !== 'daily' || value.scenarioPresetId) && !modeAllowed) {
        const reason = mode === 'adult' ? 'adult_mode_unavailable' : 'scenario_mode_unavailable';
        // 同一用户、同一角色、同一原因只登记 / 提示一次；幂等键不能带会随写入变化的 updatedAt。
        const fallbackKey = `mode-unavailable:${createHash('sha256')
          .update(
            [userId, characterId, reason, value.scenarioPresetId ?? mode, value.updatedAt].join(
              ':',
            ),
          )
          .digest('hex')}`;
        value.scenarioMode = 'daily';
        value.scenarioPresetId = null;
        delete value.scenarioPresetName;
        if (!value.inheritsDefaults)
          await tx.db
            .update(companionSettings)
            .set({ scenarioMode: 'daily', scenarioPresetId: null, updatedAt: this.clock.now() })
            .where(
              and(
                eq(companionSettings.userId, userId),
                eq(companionSettings.characterId, characterId),
              ),
            );
        if (contact?.conversationId) {
          // H2：私密模型不可用导致的自动切回也算一次切出（同一个回落键只登记一次）。
          if (mode === 'adult' && characterId)
            await this.digests?.enqueue(tx, {
              userId,
              characterId,
              conversationId: contact.conversationId,
              eventKey: fallbackKey,
            });
          await this.chat.setContentScope(
            { conversationId: contact.conversationId, scope: 'normal' },
            tx,
          );
          if (!value.inheritsDefaults)
            await this.chat.postSystemMessage(tx, {
              conversationId: contact.conversationId,
              code: 'scenario_mode_changed',
              params: {
                mode: 'daily',
                reason,
              },
              idempotencyKey: fallbackKey,
            });
        }
        // An ineligible inherited default is an effective fallback, not a persisted setting change.
        // Invalidating here would cancel the very reply whose context is being built on every retry.
        if (!value.inheritsDefaults)
          await invalidateReplyPlans(tx, this.plans, userId, characterId);
      } else if (
        characterId &&
        mode === 'adult' &&
        adultModelUnavailable &&
        !value.inheritsDefaults
      ) {
        // 平台固定私密模型没配置 / 暂不可用：保留私密设置与消息范围，只提示一次，让用户主动切换。
        if (contact?.conversationId)
          await this.chat.postSystemMessage(tx, {
            conversationId: contact.conversationId,
            code: 'scenario_mode_unavailable',
            params: { mode: 'adult', reason: 'adult_model_unavailable' },
            idempotencyKey: `private-model-unavailable:${userId}:${characterId}`,
          });
      }
      return value;
    });
  }
  async characterVoices(userId: string, characterId: string) {
    await this.guard(userId, characterId);
    const { items, dedicatedVoiceId } = await this.assets.listUserVoices(userId, characterId);
    return { items, dedicatedVoiceId: dedicatedVoiceId ?? null };
  }

  private async personalState(userId: string, characterId: string) {
    if (!this.samples || !(await this.samples.ready())) return 'unavailable' as const;
    return (
      (await this.mediaGateway
        ?.personalVoiceAvailable?.(userId, characterId)
        .catch(() => 'unavailable' as const)) ?? 'unavailable'
    );
  }
  async personalVoice(userId: string, characterId: string) {
    await this.guard(userId, characterId);
    const [sample, state] = await Promise.all([
      this.samples?.info(userId, characterId),
      this.personalState(userId, characterId),
    ]);
    return { sample: sample ?? null, state };
  }
  async addPersonalVoice(userId: string, characterId: string, consent: string, bytes?: Buffer) {
    if (!bytes?.length || consent !== 'adult_consent_v1')
      throw new AppError('bad_request', '请确认录音授权并选择文件');
    const samples = this.samples;
    const epoch = await this.contacts.getActiveContactEpoch(userId, characterId);
    if (!epoch) throw new AppError('not_found', '好友不存在');
    if (!samples || (await this.personalState(userId, characterId)) === 'unavailable')
      throw new AppError('service_unavailable', '专属音色暂不可用');
    if (await samples.info(userId, characterId))
      throw new AppError('conflict', '请先删除原有专属音色');
    const encoded = await samples.encode(bytes);
    return this.db.transaction(async (tx) => {
      await this.lock(tx, userId);
      const current = await this.contacts.getActiveContactEpoch(userId, characterId, tx);
      if (current?.version !== epoch.version)
        throw new AppError('conflict', '好友状态有变化，请重新打开');
      const saved = await samples.add(tx, userId, characterId, encoded);
      await this.sync.appendUpdate(tx, userId, {
        type: 'settings.updated',
        data: { section: 'companion', characterId },
      });
      return saved;
    });
  }
  async previewPersonalVoice(userId: string, characterId: string, voiceId: string) {
    const epoch = await this.contacts.getActiveContactEpoch(userId, characterId);
    if (!epoch || (await this.samples?.info(userId, characterId))?.voiceId !== voiceId)
      throw new AppError('not_found', '录音不存在或已删除');
    const result = await this.mediaGateway
      ?.previewPersonalVoice?.({
        userId,
        characterId,
        voiceId,
        checkContact: async (tx) =>
          (await this.contacts.getActiveContactEpoch(userId, characterId, tx))?.version ===
          epoch.version,
      })
      .catch(() => null);
    if (!result?.ok) {
      if (result?.error === 'rate_limited')
        throw new AppError('rate_limited', '试听次数过多，请稍后再试');
      if (result?.error === 'not_found') throw new AppError('not_found', '录音不存在或已删除');
      throw new AppError('service_unavailable', 'MIMO 试听暂不可用，请稍后再试');
    }
    // 请求已发出时不能撤回，但删除、换录音或好友关系变化后，不再交付迟到的试听。
    if (
      (await this.contacts.getActiveContactEpoch(userId, characterId))?.version !== epoch.version ||
      (await this.samples?.info(userId, characterId))?.voiceId !== voiceId
    )
      throw new AppError('not_found', '录音不存在或已删除');
    return result.value;
  }
  async removePersonalVoice(userId: string, characterId: string, voiceId: string) {
    const samples = this.samples;
    if (!samples) throw new AppError('service_unavailable', '暂时无法删除，请稍后再试');
    await this.db.transaction(async (tx) => {
      await this.lock(tx, userId);
      const existing = await samples.info(userId, characterId, tx);
      if (!existing) return;
      if (existing.voiceId !== voiceId)
        throw new AppError('conflict', '音色已更换，请刷新后再操作');
      await samples.remove(tx, userId, characterId, voiceId);
      const changed = await tx.db
        .update(companionSettings)
        .set({ voiceId: null, updatedAt: this.clock.now() })
        .where(
          and(
            eq(companionSettings.userId, userId),
            eq(companionSettings.characterId, characterId),
            eq(companionSettings.voiceId, voiceId),
          ),
        )
        .returning({ id: companionSettings.id });
      if (changed.length) await invalidateReplyPlans(tx, this.plans, userId, characterId);
      await this.sync.appendUpdate(tx, userId, {
        type: 'settings.updated',
        data: { section: 'companion', characterId },
      });
    });
  }
  async purgePersonalVoice(tx: DbTx, userId: string, characterId: string) {
    await this.samples?.remove(tx, userId, characterId);
  }
  async update(
    userId: string,
    characterId: string | null,
    input: unknown,
  ): Promise<CompanionSettings & { inheritsDefaults: boolean }> {
    const patch = parseContract(UpdateCompanionSettingsRequest, input);
    if (patch.memoryMode && !characterId)
      throw new AppError('bad_request', '请在单个角色的聊天信息中选择记忆方式');
    // Older forms post their whole settings response. The account switch is read-only here,
    // and its accompanying frequency snapshot may predate feedback received in chat.
    if (characterId && patch.aiStickersEnabled !== undefined) {
      if (
        patch.instantReply === false &&
        patch.splitBubbles !== undefined &&
        patch.scenarioMode !== undefined
      )
        delete patch.aiStickerFrequency;
      if (Object.keys(patch).length > 1) delete patch.aiStickersEnabled;
    }
    delete patch.instantReply;
    const stickerPatch = {
      aiStickersEnabled: patch.aiStickersEnabled,
      aiStickerFrequency: patch.aiStickerFrequency,
    };
    const hasStickerPatch = Object.values(stickerPatch).some((value) => value !== undefined);
    delete patch.aiStickersEnabled;
    delete patch.aiStickerFrequency;
    await this.guard(userId, characterId);
    const allowed =
      characterId && (patch.scenarioMode || patch.scenarioPresetId)
        ? await this.listModes(userId, characterId)
        : null;
    const selectedPreset = patch.scenarioPresetId
      ? allowed?.customItems?.find((mode) => mode.presetId === patch.scenarioPresetId)
      : undefined;
    if (patch.scenarioPresetId) {
      if (!characterId || !selectedPreset) throw new AppError('bad_request', '该情景预设不可用');
      patch.scenarioMode = selectedPreset.id;
    }
    // 3.27（H1）：「情侣暧昧」不再可选（全局默认也不行）。
    if (patch.scenarioMode === 'romance')
      throw new AppError('bad_request', '情侣暧昧已改为随好感度阶段自动解锁');
    if (patch.scenarioMode === 'adult') {
      if (!characterId) throw new AppError('bad_request', '成人模式只能为单独角色开启');
      const decision = await this.policy.checkScenarioMode({
        userId,
        characterId,
        mode: INITIAL_MODES.find((m) => m.modeId === 'adult')!,
      });
      if (!decision.allowed) throw new AppError('adult_mode_not_eligible', '该角色不能开启此模式');
      const adult = await this.adultModels.getAdultModelStatus(userId, characterId);
      if (!adult.available) throw new AppError('adult_model_missing', '请先选择可用的成人模式模型');
    }
    if (
      patch.scenarioMode &&
      allowed &&
      !selectedPreset &&
      !allowed.items.some((m) => m.id === patch.scenarioMode)
    )
      throw new AppError('bad_request', '该角色不允许此模式');
    const personalSelection = !!(
      characterId &&
      patch.voiceId &&
      (await this.samples?.info(userId, characterId))?.voiceId === patch.voiceId
    );
    // 目录和模型读取在事务外完成，实际合成时仍要在最终授权点再次验证。
    if (
      personalSelection &&
      characterId &&
      (await this.personalState(userId, characterId)) !== 'ready'
    )
      throw new AppError('bad_request', 'MIMO 自定义音色暂不可用，请稍后再试');
    const activeContacts =
      characterId || !Object.keys(patch).length
        ? []
        : await this.contacts.listActiveContacts(userId);
    return this.db.transaction(async (tx) => {
      await this.lock(tx, userId);
      if (characterId && !(await this.contacts.getActiveContactEpoch(userId, characterId, tx)))
        throw new AppError('not_found', '好友不存在');
      const old = await this.load(tx, userId, characterId);
      if (patch.voiceId !== undefined) {
        const own =
          characterId && (await this.samples?.select(tx, userId, characterId, patch.voiceId));
        if (!!own !== personalSelection) throw new AppError('conflict', '音色已经变更，请重新选择');
        if (
          patch.voiceId &&
          !own &&
          !(await this.assets.getVoice(patch.voiceId, characterId, tx))?.enabled
        )
          throw new AppError('bad_request', '该音色不可用，请重新选择');
      }
      const scope = { userId, characterId };
      if (!Object.keys(patch).length) {
        if (hasStickerPatch) {
          await writeStickerOptions(tx, scope, stickerPatch);
          await this.sync.appendUpdate(tx, userId, {
            type: 'settings.updated',
            data: { section: 'companion', characterId },
          });
        }
        return { ...old, ...(await stickerSettings(tx, scope)) };
      }
      const values = {
        userId,
        characterId,
        instantReply: false,
        splitBubbles: patch.splitBubbles ?? old.splitBubbles,
        memoryMode: patch.memoryMode ?? old.memoryMode ?? 'model_window',
        personaFit: patch.personaFit ?? old.personaFit ?? 3,
        actionNarration: patch.actionNarration ?? old.actionNarration ?? false,
        scenarioMode: patch.scenarioMode ?? old.scenarioMode ?? 'auto',
        scenarioPresetId:
          patch.scenarioPresetId !== undefined
            ? patch.scenarioPresetId
            : patch.scenarioMode !== undefined
              ? null
              : (old.scenarioPresetId ?? null),
        proactiveMessages: patch.proactiveMessages ?? old.proactiveMessages ?? true,
        proactiveFrequency: patch.proactiveFrequency ?? old.proactiveFrequency ?? 'medium',
        proactiveCalls: patch.proactiveCalls ?? old.proactiveCalls ?? false,
        dailyLife: patch.dailyLife ?? old.dailyLife ?? true,
        voiceId: patch.voiceId === undefined ? (old.voiceId ?? null) : patch.voiceId,
        updatedAt: this.clock.now(),
      };
      if (
        characterId &&
        (values.scenarioMode !== old.scenarioMode ||
          values.scenarioPresetId !== old.scenarioPresetId)
      ) {
        const contact = await this.contacts.getActiveContact(userId, characterId, tx);
        if (!contact?.conversationId) throw new AppError('not_found', '会话不存在');
        const switchId = newId();
        // H2（总经理 10-21 C14）：切出私密模式（切到自动或任何非私密模式）→ 登记一次「干净整理」，
        // 以这次切换为准（switchId），异步由私密模型生成，不阻塞切换。
        if (old.scenarioMode === 'adult' && values.scenarioMode !== 'adult')
          await this.digests?.enqueue(tx, {
            userId,
            characterId,
            conversationId: contact.conversationId,
            eventKey: `mode:${switchId}`,
          });
        const result = await this.chat.setContentScope(
          {
            conversationId: contact.conversationId,
            scope: values.scenarioMode === 'adult' ? 'adult' : 'normal',
          },
          tx,
        );
        if (!result.ok) throw new AppError(result.error, '模式切换失败');
        await this.chat.postSystemMessage(tx, {
          conversationId: contact.conversationId,
          code: 'scenario_mode_changed',
          params: {
            mode: values.scenarioMode,
            ...(selectedPreset ? { modeName: selectedPreset.name } : {}),
          },
          idempotencyKey: `mode:${userId}:${characterId}:${switchId}`,
        });
      }
      await tx.db
        .insert(companionSettings)
        .values({ id: newId(), ...values })
        .onConflictDoUpdate({
          target: [companionSettings.userId, companionSettings.characterId],
          set: values,
        });
      if (
        characterId &&
        old.memoryMode === 'recent_summary' &&
        values.memoryMode !== old.memoryMode
      ) {
        // Keep the last adopted summary for a later switch back, stop any outstanding paid catch-up.
        await tx.query(
          `UPDATE ai_runtime.chat_summary_states s SET target_seq=s.covered_seq, free_scan_seq=NULL, lease_id=NULL,
             lease_until=NULL, prepared_ciphertext=NULL, attempts=0, retry_after=NULL, last_failure=NULL
           FROM ai_runtime.memory_states p WHERE s.parent_id=p.id AND p.user_id=$1
             AND p.character_id=$2 AND s.memory_mode='recent_summary'`,
          [userId, characterId],
        );
      }
      if (characterId) await invalidateReplyPlans(tx, this.plans, userId, characterId);
      else {
        for (const contact of activeContacts)
          await invalidateReplyPlans(tx, this.plans, userId, contact.characterId);
      }
      if (hasStickerPatch) await writeStickerOptions(tx, scope, stickerPatch);
      await this.sync.appendUpdate(tx, userId, {
        type: 'settings.updated',
        data: { section: 'companion', characterId },
      });
      return {
        ...values,
        ...(await stickerSettings(tx, scope)),
        ...(selectedPreset ? { scenarioPresetName: selectedPreset.name } : {}),
        updatedAt: values.updatedAt.toISOString(),
        inheritsDefaults: false,
      };
    });
  }

  /**
   * T-090 / SAFE-03 第 5 条：characters.character_classification_changed。
   * 资格变为「否」的成人模式（以及不再允许恋爱的恋爱模式）立即切回日常、内容范围改回 normal，并写系统提示。
   * ownerUserId 非空（自定义角色）只影响创建者；预设角色影响所有在该模式下的用户。
   */
  async onClassificationChanged(
    tx: DbTx,
    p: {
      characterId: string;
      ownerUserId: string | null;
      adultModeEligible: boolean;
      romanceAllowed: boolean;
    },
  ): Promise<void> {
    const modes: string[] = [];
    if (!p.adultModeEligible) modes.push('adult');
    if (!p.romanceAllowed) modes.push('romance');
    if (!modes.length) return;
    const rows = await tx.db
      .select()
      .from(companionSettings)
      .where(
        and(
          eq(companionSettings.characterId, p.characterId),
          or(
            inArray(companionSettings.scenarioMode, modes),
            isNotNull(companionSettings.scenarioPresetId),
          ),
          p.ownerUserId ? eq(companionSettings.userId, p.ownerUserId) : undefined,
        ),
      );
    const now = this.clock.now();
    const catalog = await this.catalog?.list(tx);
    for (const row of rows) {
      if (row.scenarioPresetId && !modes.includes(row.scenarioMode)) {
        const mode = catalog?.find((m) => m.modeId === row.scenarioPresetId);
        if (
          mode &&
          (!mode.containsAdultContent || p.adultModeEligible) &&
          (!mode.containsRomance || p.romanceAllowed)
        )
          continue;
      }
      await tx.db
        .update(companionSettings)
        .set({ scenarioMode: 'daily', scenarioPresetId: null, updatedAt: now })
        .where(eq(companionSettings.id, row.id));
      const contact = await this.contacts.getActiveContact(row.userId, p.characterId, tx);
      if (contact?.conversationId) {
        const reason =
          row.scenarioMode === 'adult' ? 'adult_mode_unavailable' : 'scenario_mode_unavailable';
        // H2 干净整理：资格收紧切回日常也算一次切出（旧缺口：两版代码里这里都没有登记）。
        // 登记放在改范围、发系统提示之前，和另外两处切出登记一样，toSeq 取切换前最后一条消息。
        // 幂等键取设置行本次变更前的 updatedAt：同一事件重投只登记一次，资格恢复后再次收紧则键不同。
        if (row.scenarioMode === 'adult')
          await this.digests?.enqueue(tx, {
            userId: row.userId,
            characterId: p.characterId,
            conversationId: contact.conversationId,
            eventKey: `classification:${row.id}:${row.updatedAt.getTime()}:${reason}`,
          });
        await this.chat.setContentScope(
          { conversationId: contact.conversationId, scope: 'normal' },
          tx,
        );
        await this.chat.postSystemMessage(tx, {
          conversationId: contact.conversationId,
          code: 'scenario_mode_changed',
          params: {
            mode: 'daily',
            reason,
          },
          idempotencyKey: `classification:${row.userId}:${p.characterId}:${now.getTime()}`,
        });
      }
      await invalidateReplyPlans(tx, this.plans, row.userId, p.characterId);
      await this.sync.appendUpdate(tx, row.userId, {
        type: 'settings.updated',
        data: { section: 'companion', characterId: p.characterId },
      });
    }
  }
}
