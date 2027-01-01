/**
 * 年度来信 AI 写作服务（实现契约 AnnualLetterWriterPort，由 AppModule 绑定给 recap 模块）。
 *
 * 严格边界：
 * - prepareInvitation：只读人设与可见统计摘要，绝不调模型、绝不扣费；费用明示面向注册满一个自然月以上的账号免费开放、由平台承担（0 积分）；
 * - writeAnnualLetter：仅在用户主动点按后调用；只读取本用户本角色本年度已核验可见的普通私聊、
 *   有可见来源支撑的本年度记忆与单角色共同经历（均按早/中/晚三段分层采样）；任意边界查询异常一律保守阻断，绝不放行未核验素材；
 *   先走平台专属免费线路，技术失败时重新读取并核验素材再由平台 DeepSeek 补写。所有成品都要经过同一事实与安全检查；
 * - verifyEvidence：落盘前与历史展示前保守重检（接触版本、消息可见性、清空线、删除屏障、拦截表、记忆/经历存续）。
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, asc, eq, inArray } from 'drizzle-orm';
import {
  Id,
  type AnnualLetterCostEstimate,
  type AnnualLetterRelationshipSpan,
  type AnnualLetterVerifyEvidenceInput,
  type AnnualLetterVerifyEvidenceResult,
  type AnnualLetterWriteError,
  type AnnualLetterWriteInput,
  type AnnualLetterWriteOutput,
  type AnnualLetterWriterPort,
  type BillingQuotePort,
  type CharacterNameReadPort,
  type CharacterReadPort,
  type ChatMessageForModel,
  type ChatRecapReadPort,
  type ContactsReadPort,
  type GenerateError,
  type IdentityReadPort,
  type ModelGatewayPlatformPort,
  type ModelGatewayPort,
  type ModelQuotePort,
  type PolicyPort,
  type PortResult,
} from '@weiban/contracts';
import { z } from 'zod';
import {
  DATABASE,
  ENVELOPE_CRYPTO,
  parseContract,
  safeTimeZone,
  type Database,
  type EnvelopeCrypto,
} from '../../../platform/index.js';
import { BILLING_QUOTE_PORT } from '../../billing/index.js';
import { CHARACTER_NAME_READ_PORT } from '../../characters/index.js';
import { CHAT_RECAP_READ_PORT } from '../../chat/index.js';
import { CONTACTS_READ_PORT } from '../../contacts/index.js';
import { GROWTH_SERVICE, type GrowthService } from '../../growth/index.js';
import { IDENTITY_READ_PORT } from '../../identity/index.js';
import {
  MODEL_GATEWAY_PORT,
  MODEL_PLATFORM_GATEWAY_PORT,
  MODEL_QUOTE_PORT,
} from '../../model-access/index.js';
import { POLICY_PORT } from '../../policy/index.js';
import {
  ANNUAL_LETTER_PROMPT_VERSION,
  buildAnnualLetterEvidenceCatalog,
  buildAnnualLetterMessages,
  classifyRelationshipSpan,
  composeCharacterInvitation,
  isSensitiveForAnnualLetter,
  validateAnnualLetterOutput,
  type AnnualLetterEvidenceEpisode,
  type AnnualLetterEvidenceFragment,
  type AnnualLetterEvidenceMemory,
} from '../domain/annual-letter-guard.js';
import { MemoryPayload } from '../domain/memory.js';
import { romanceUnlocked } from '../domain/relationship-stage.js';
import { userNickname } from '../domain/user-naming.js';
import { memories, memoryStates } from '../infra/db/schema.js';
import { characterView, rolePersonaSpeechText } from './character-view.js';
import { MemoryTierService } from './memory-tier.js';
import { CompanionSettingsService } from './settings.js';
import { AI_CHARACTER_READ, supplementBlock } from './supplemented-character-read.js';

const MAX_MEMORIES_SCAN = 200;

const EpisodePayload = z.object({
  text: z.string().max(120),
  withCharacterIds: z.array(z.string()).max(10).default([]),
  sourceIds: z.array(z.string()).max(100).default([]),
});

const ArchivedEpisodes = z
  .array(
    z.object({
      id: z.string(),
      at: z.string(),
      text: z.string().max(120),
      // 旧归档未保存 withCharacterIds，必须显式保留 optional 并在消费处保守拒收缺失该字段的旧归档。
      withCharacterIds: z.array(z.string()).max(10).optional(),
      sourceIds: z.array(z.string()).max(100).default([]),
    }),
  )
  .max(1000);

interface BlockedMessagesState {
  seqs: Set<number>;
  messageIds: Set<string>;
}

function mapGenerateError(error: GenerateError): AnnualLetterWriteError {
  switch (error) {
    case 'insufficient_balance':
    case 'budget_exceeded':
      return 'insufficient_balance';
    case 'not_configured':
      return 'not_configured';
    case 'model_unavailable':
    case 'capability_missing':
    case 'model_not_allowed':
      return 'model_unavailable';
    case 'provider_unavailable':
      return 'provider_unavailable';
    case 'content_rejected':
      return 'content_rejected';
    case 'policy_denied':
      return 'policy_denied';
    default:
      return 'unknown';
  }
}

/**
 * 书信笔法与纸信格式补充提示：
 * 在不放宽任何既有事实核验、隐私边界与安全守卫的前提下，引导生成细腻、具体、可信的私人纸信，
 * 避免写成按月流水账、对话摘录或说教式总结。
 */
export function refineAnnualLetterPromptMessages(
  messages: readonly ChatMessageForModel[],
  options: {
    address: string;
    characterName: string;
    relationshipSpan: AnnualLetterRelationshipSpan;
    year: number;
  },
): ChatMessageForModel[] {
  const salutation = options.address.trim() || '你';
  const spanCue =
    options.relationshipSpan === 'short'
      ? '你们相识不久，只需从编号证据里挑一两件最近真实聊过的小事落笔，轻巧诚实，绝不装熟或拔高。'
      : '从编号证据里挑 1～3 件最有画面感、真正让你记住的小事展开，写出前后呼应与细微变化，不必面面俱到。';
  const craftAddendum = [
    '',
    '书信笔法与纸信格式（仅提升真实书信质感，不得突破上方任何事实与安全边界）：',
    `- 像真正熟悉对方的人回忆一件小事：${spanCue}`,
    '- 不要写成聊天记录摘录或按月流水账（避免「三月你说……七月你说……十二月你说……」式罗列），也不要居高临下做性格总结、打分或说教式忠告；',
    '- 语气温和克制、留有余白，不堆砌空泛祝福；收尾可以自然留一个轻巧、不施压的小话头，让对方读完想回聊天里接着说时顺手就能接上；',
    `- 纸信排版格式：body 第一行独立写称呼（如「${salutation}：」），空一行后写 3～6 个从容分段（段间空一行，不写零碎聊天气泡），最后空一行独立写落款（如「——${options.characterName}」）；`,
    `- 写的是 ${options.year} 年末的一封私人来信，仍须逐句忠于 [E1]..[En] 已核验证据，绝不补写证据外的时间、地点、物件、天气或线下同行。`,
  ].join('\n');

  return messages.map((msg, index) =>
    index === 0 && msg.role === 'system'
      ? { ...msg, content: `${msg.content}\n${craftAddendum}` }
      : msg,
  );
}

@Injectable()
export class AnnualLetterAiService implements AnnualLetterWriterPort {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(ENVELOPE_CRYPTO) private readonly crypto: EnvelopeCrypto,
    @Inject(MODEL_GATEWAY_PORT) private readonly gateway: ModelGatewayPort,
    @Inject(CHAT_RECAP_READ_PORT) private readonly chatRecap: ChatRecapReadPort,
    @Inject(CONTACTS_READ_PORT) private readonly contacts: ContactsReadPort,
    @Inject(IDENTITY_READ_PORT) private readonly identity: IdentityReadPort,
    @Inject(AI_CHARACTER_READ) private readonly characters: CharacterReadPort,
    @Inject(POLICY_PORT) private readonly policy: PolicyPort,
    @Inject(CompanionSettingsService) private readonly settings: CompanionSettingsService,
    @Inject(MemoryTierService) private readonly tiers: MemoryTierService,
    @Optional() @Inject(MODEL_QUOTE_PORT) private readonly modelQuote?: ModelQuotePort,
    @Optional() @Inject(BILLING_QUOTE_PORT) private readonly billingQuote?: BillingQuotePort,
    @Optional() @Inject(GROWTH_SERVICE) private readonly growth?: GrowthService,
    @Optional() @Inject(CHARACTER_NAME_READ_PORT) private readonly names?: CharacterNameReadPort,
    @Optional()
    @Inject(MODEL_PLATFORM_GATEWAY_PORT)
    private readonly platformGateway?: ModelGatewayPlatformPort,
  ) {
    // 保留旧可选注入参数以兼容现有装配与测试构造器签名；年度来信由平台承担，不再按用户积分报价或扣费。
    void this.gateway;
    void this.modelQuote;
    void this.billingQuote;
  }

  async prepareInvitation(input: {
    userId: string;
    characterId: string;
    year: number;
    timeZone: string;
    windowStartIso: string;
    windowEndIso: string;
  }) {
    parseContract(Id, input.userId);
    parseContract(Id, input.characterId);
    const loaded = await this.loadCharacterContext(input.userId, input.characterId);
    if (!loaded) return null;
    let barrierSeq: number;
    let evidence: Awaited<ReturnType<AnnualLetterAiService['readChatEvidence']>>;
    try {
      barrierSeq = await this.readBarrierSeqStrict(
        input.userId,
        input.characterId,
        loaded.conversationId,
      );
      evidence = await this.readChatEvidence(input.userId, input.characterId, {
        fromIso: input.windowStartIso,
        toIso: input.windowEndIso,
        timeZone: safeTimeZone(input.timeZone),
        minSeqExclusive: barrierSeq,
        summaryOnly: true,
      });
    } catch {
      return null;
    }

    const hasGroundedHistory = evidence.userMessages >= 1 && evidence.totalMessages >= 1;
    const relationshipSpan = classifyRelationshipSpan({
      activeDays: evidence.activeDays,
      monthCount: evidence.activeMonths.length,
      userMessages: evidence.userMessages,
      firstDate: evidence.firstDate,
      lastDate: evidence.lastDate,
    });
    const configured = await this.platformGateway
      ?.canWriteAnnualLetter?.(input.userId, input.characterId)
      .catch(() => false);
    const { cost, modelConfigured } = this.platformBenefitDisclosure(configured === true);
    const invitation = hasGroundedHistory
      ? composeCharacterInvitation({
          year: input.year,
          characterId: input.characterId,
          characterName: loaded.characterName,
          address: loaded.address,
          personaHints: loaded.personaHints,
          isMinor: loaded.policy.isMinor,
          relationshipSpan,
          activeMonthsCount: evidence.activeMonths.length,
          cost,
        })
      : null;
    return {
      hasGroundedHistory,
      relationshipSpan,
      evidenceSummary: {
        activeDays: evidence.activeDays,
        monthCount: evidence.activeMonths.length,
        fragmentCount: evidence.totalMessages,
      },
      invitation,
      cost,
      modelConfigured,
    };
  }

  async writeAnnualLetter(
    input: AnnualLetterWriteInput,
  ): Promise<PortResult<AnnualLetterWriteOutput, AnnualLetterWriteError>> {
    return this.composeLetter(input, true);
  }

  private async composeLetter(
    input: AnnualLetterWriteInput,
    tryFree: boolean,
  ): Promise<PortResult<AnnualLetterWriteOutput, AnnualLetterWriteError>> {
    parseContract(Id, input.userId);
    parseContract(Id, input.characterId);
    if (!this.platformGateway) {
      return {
        ok: false,
        error: 'not_configured',
        message: '平台年度来信写作通道暂未就绪，本次未产生费用，请稍后再试。',
      };
    }

    const loaded = await this.loadCharacterContext(input.userId, input.characterId);
    if (!loaded || loaded.contactEpoch !== input.contactEpoch) {
      return { ok: false, error: 'contact_inactive', message: '该角色不在当前活跃好友中' };
    }
    const timeZone = safeTimeZone(input.timeZone);

    // 安全边界查询一律保守阻断：barrierSeq / 聊天可见采样 / 拦截消息表任一失败即中止，绝不放行未核验原文。
    let barrierSeq: number;
    let chatEvidence: Awaited<ReturnType<AnnualLetterAiService['readChatEvidence']>>;
    let blocked: BlockedMessagesState;
    try {
      barrierSeq = await this.readBarrierSeqStrict(
        input.userId,
        input.characterId,
        loaded.conversationId,
      );
      [chatEvidence, blocked] = await Promise.all([
        this.readChatEvidence(input.userId, input.characterId, {
          fromIso: input.windowStartIso,
          toIso: input.windowEndIso,
          timeZone,
          minSeqExclusive: barrierSeq,
          maxFragments: 48,
          summaryOnly: false,
        }),
        this.readBlockedStateStrict(loaded.conversationId),
      ]);
    } catch {
      return {
        ok: false,
        error: 'provider_unavailable',
        message: '暂时无法完成本年度对话的安全与可见性核验，本次未发起写信，请稍后重试。',
      };
    }

    if (chatEvidence.conversationId && chatEvidence.conversationId !== loaded.conversationId) {
      return {
        ok: false,
        error: 'evidence_revoked',
        message: '会话状态已变更，本次未发起写信。',
      };
    }

    if (chatEvidence.userMessages < 1 || chatEvidence.totalMessages < 1) {
      return {
        ok: false,
        error: 'insufficient_history',
        message: '本年度与这位角色还没有足够的可见聊天记录',
      };
    }

    // 记下本次抽样中被拦截的 messageId，确保后续派生证据若引用它也被剔除。
    for (const frag of chatEvidence.fragments) {
      if (blocked.seqs.has(frag.seq)) blocked.messageIds.add(frag.messageId);
    }

    const fragments: AnnualLetterEvidenceFragment[] = chatEvidence.fragments
      .filter(
        (f) =>
          f.seq > barrierSeq &&
          !blocked.seqs.has(f.seq) &&
          !blocked.messageIds.has(f.messageId) &&
          !isSensitiveForAnnualLetter(f.text),
      )
      .map((f) => ({
        messageId: f.messageId,
        localDate: f.localDate,
        localMonth: f.localMonth,
        senderKind: f.senderKind,
        text: f.text,
      }));

    const knownVisibleMessageSeq = new Map<string, number>();
    for (const frag of chatEvidence.fragments) {
      if (
        frag.seq > barrierSeq &&
        !blocked.seqs.has(frag.seq) &&
        !blocked.messageIds.has(frag.messageId)
      ) {
        knownVisibleMessageSeq.set(frag.messageId, frag.seq);
      }
    }

    // 读取并严格核验派生证据（仅本年度、本角色、有可见非拦截来源消息的记忆与单角色共同经历；不使用无来源摘要）。
    let verifiedMemories: AnnualLetterEvidenceMemory[];
    let verifiedEpisodes: AnnualLetterEvidenceEpisode[];
    try {
      const [candidateMemories, candidateEpisodes] = await Promise.all([
        this.readCandidateMemoriesStrict(
          input.userId,
          input.characterId,
          loaded.conversationId,
          input.windowStartIso,
          input.windowEndIso,
        ),
        this.readCandidateEpisodesStrict(
          input.userId,
          input.characterId,
          input.contactEpoch,
          input.windowStartIso,
          input.windowEndIso,
        ),
      ]);

      const candidateSourceIds = new Set<string>();
      for (const mem of candidateMemories) {
        for (const id of mem.sourceMessageIds ?? []) candidateSourceIds.add(id);
      }
      for (const ep of candidateEpisodes) {
        for (const id of ep.sourceIds ?? []) candidateSourceIds.add(id);
      }

      const verifiedSourceIds = await this.verifyVisibleNonBlockedMessageIdsStrict({
        userId: input.userId,
        characterId: input.characterId,
        conversationId: loaded.conversationId,
        fromIso: input.windowStartIso,
        toIso: input.windowEndIso,
        barrierSeq,
        blocked,
        candidateIds: [...candidateSourceIds],
        knownVisibleMessageSeq,
      });

      verifiedMemories = this.sampleAcrossThreePeriods(
        candidateMemories.filter(
          (m) =>
            (m.sourceMessageIds?.length ?? 0) > 0 &&
            m.sourceMessageIds!.every((id) => verifiedSourceIds.has(id)),
        ),
        (m) => Date.parse(m.createdAt),
        24,
      );

      verifiedEpisodes = this.sampleAcrossThreePeriods(
        candidateEpisodes.filter(
          (e) =>
            (e.sourceIds?.length ?? 0) > 0 && e.sourceIds!.every((id) => verifiedSourceIds.has(id)),
        ),
        (e) => Date.parse(e.occurredAt),
        16,
      );
    } catch {
      return {
        ok: false,
        error: 'provider_unavailable',
        message: '暂时无法核验本年度记忆与经历的来源可见性，本次未发起写信，请稍后重试。',
      };
    }

    const evidenceCatalog = buildAnnualLetterEvidenceCatalog({
      fragments,
      memories: verifiedMemories,
      episodes: verifiedEpisodes,
    });

    const backingMessageIds = new Set<string>();
    const usedMemoryIds = new Set<string>();
    const usedEpisodeIds = new Set<string>();
    for (const item of evidenceCatalog) {
      for (const mid of item.backingMessageIds) backingMessageIds.add(mid);
      if (item.kind === 'memory') usedMemoryIds.add(item.sourceId);
      if (item.kind === 'episode') usedEpisodeIds.add(item.sourceId);
    }

    if (!evidenceCatalog.length || !backingMessageIds.size) {
      return {
        ok: false,
        error: 'insufficient_history',
        message: '过滤敏感与不可见记录后，本年度暂无可验证的可见对话片段',
      };
    }

    const relationshipSpan = classifyRelationshipSpan({
      activeDays: chatEvidence.activeDays,
      monthCount: chatEvidence.activeMonths.length,
      userMessages: chatEvidence.userMessages,
      firstDate: chatEvidence.firstDate,
      lastDate: chatEvidence.lastDate,
    });

    const otherCharacterNames = await this.forbiddenOtherCharacterNames(
      input.userId,
      input.characterId,
      loaded.characterName,
      fragments,
      verifiedMemories,
      verifiedEpisodes,
    );

    const messages = refineAnnualLetterPromptMessages(
      buildAnnualLetterMessages({
        year: input.year,
        characterName: loaded.characterName,
        persona: loaded.persona,
        address: loaded.address,
        isMinor: loaded.policy.isMinor,
        isRealPerson: loaded.policy.isRealPerson,
        romanceAllowed: loaded.romanceAllowed,
        relationshipSpan,
        cutoffNote: input.cutoffNote,
        activeDays: chatEvidence.activeDays,
        activeMonths: chatEvidence.activeMonths,
        firstDate: chatEvidence.firstDate,
        lastDate: chatEvidence.lastDate,
        memories: verifiedMemories,
        episodes: verifiedEpisodes,
        fragments,
        evidenceCatalog,
      }),
      {
        address: loaded.address,
        characterName: loaded.characterName,
        relationshipSpan,
        year: input.year,
      },
    );

    // 只交付完整、通过证据校验的正文。重新取材后独立补写，不转交另一供应商的半成品。
    const request: Parameters<NonNullable<ModelGatewayPlatformPort['tryFreeAnnualLetter']>>[0] = {
      userId: input.userId,
      characterId: input.characterId,
      conversationId: loaded.conversationId,
      purpose: 'annual_letter',
      modelRole: 'background',
      countAsBackground: false,
      ecologyTask: false,
      responseFormat: 'text',
      idempotencyKey: input.idempotencyKey.slice(0, 200),
      meta: {
        personaVersion: loaded.personaVersion,
        promptTemplateVersion: ANNUAL_LETTER_PROMPT_VERSION,
        conversationKind: 'direct',
        scenarioMode: loaded.scenarioMode,
      },
      messages,
    };
    const free = tryFree
      ? await this.platformGateway.tryFreeAnnualLetter?.(request).catch(() => ({
          ok: false as const,
          error: 'provider_unavailable' as const,
          message: undefined,
        }))
      : null;
    if (
      free &&
      !free.ok &&
      !['content_rejected', 'policy_denied', 'model_not_allowed'].includes(free.error)
    )
      return this.composeLetter(input, false);
    const generated = free ?? (await this.platformGateway.generatePlatformText(request));

    if (!generated.ok) {
      return {
        ok: false,
        error: mapGenerateError(generated.error),
        message: generated.message ?? '写信服务暂时繁忙，本次未扣费，请稍后重试',
      };
    }

    const checked = validateAnnualLetterOutput(generated.value.text, {
      policy: {
        isMinor: loaded.policy.isMinor,
        isRealPerson: loaded.policy.isRealPerson,
        romanceAllowed: loaded.romanceAllowed,
      },
      relationshipSpan,
      forbiddenOtherNames: otherCharacterNames,
      evidence: evidenceCatalog,
      address: loaded.address,
      characterName: loaded.characterName,
    });

    if (!checked.ok) {
      // 格式或证据不合格的初稿作废，重新取材。审核拒绝或隐私问题不能通过切换供应商绕过。
      if (
        free &&
        checked.reasons.every((reason) =>
          [
            'invalid_evidence_citation',
            'ungrounded_memory_claim',
            'ungrounded_letter',
            'ungrounded_citation',
            'short_relationship_exaggeration',
            'too_short',
          ].includes(reason),
        )
      )
        return this.composeLetter(input, false);
      return {
        ok: false,
        error: 'output_guard_rejected',
        message: '来信初稿未通过真实性与安全复核，未保存且未扣费，你可以稍后再试一次',
      };
    }

    return {
      ok: true,
      value: {
        characterName: loaded.characterName,
        body: checked.text,
        relationshipSpan,
        evidenceSummary: {
          activeDays: chatEvidence.activeDays,
          monthCount: chatEvidence.activeMonths.length,
          fragmentCount: evidenceCatalog.length,
        },
        evidenceProvenance: {
          conversationId: loaded.conversationId,
          messageIds: [...backingMessageIds],
          memoryIds: [...usedMemoryIds],
          episodeIds: [...usedEpisodeIds],
          citedRefIds: checked.citedRefIds.length ? checked.citedRefIds : checked.matchedRefIds,
        },
        modelKey: generated.value.modelKey,
        // 平台承担费用：用户实扣恒为 0。
        chargedMicros: 0,
        usageRecordId: generated.value.usageRecordId,
      },
    };
  }

  /**
   * 落盘前与历史阅读/预览前的保守证据复核：
   * 核验联系人 epoch、会话一致、所有支撑消息仍未撤回/隐藏/清空/屏蔽/进入拦截表，
   * 且所有支撑记忆与共同经历仍未删除；查询异常一律返回 error（保守阻断）。
   */
  async verifyEvidence(
    input: AnnualLetterVerifyEvidenceInput,
  ): Promise<AnnualLetterVerifyEvidenceResult> {
    try {
      parseContract(Id, input.userId);
      parseContract(Id, input.characterId);
      parseContract(Id, input.contactEpoch);
      parseContract(Id, input.conversationId);

      const contact = await this.contacts.getActiveContact(input.userId, input.characterId);
      const epoch = await this.contacts.getActiveContactEpoch(input.userId, input.characterId);
      if (
        !contact ||
        !epoch ||
        epoch.version !== input.contactEpoch ||
        contact.conversationId !== input.conversationId
      ) {
        return { status: 'revoked', reason: 'contact_or_epoch_changed' };
      }

      const uniqueMessageIds = [...new Set(input.messageIds)].filter(
        (id) => Id.safeParse(id).success,
      );
      if (!uniqueMessageIds.length) {
        return { status: 'revoked', reason: 'missing_evidence_provenance' };
      }

      const [barrierSeq, blocked] = await Promise.all([
        this.readBarrierSeqStrict(input.userId, input.characterId, input.conversationId),
        this.readBlockedStateStrict(input.conversationId),
      ]);

      for (const id of uniqueMessageIds) {
        if (blocked.messageIds.has(id)) {
          return { status: 'revoked', reason: 'message_blocked' };
        }
      }

      if (!this.chatRecap.verifyAnnualLetterMessages) {
        return { status: 'error', reason: 'chat_verifier_unavailable' };
      }
      const chatVerified = await this.chatRecap.verifyAnnualLetterMessages(
        input.userId,
        input.characterId,
        {
          conversationId: input.conversationId,
          fromIso: input.windowStartIso,
          toIso: input.windowEndIso,
          minSeqExclusive: barrierSeq,
          messageIds: uniqueMessageIds,
        },
      );
      if (chatVerified.conversationId !== input.conversationId) {
        return { status: 'revoked', reason: 'conversation_unavailable' };
      }
      const visibleSeqById = new Map(chatVerified.visible.map((v) => [v.messageId, v.seq]));
      for (const id of uniqueMessageIds) {
        const seq = visibleSeqById.get(id);
        if (seq === undefined || seq <= barrierSeq || blocked.seqs.has(seq)) {
          return { status: 'revoked', reason: 'message_revoked_or_blocked' };
        }
      }

      const uniqueMemoryIds = [...new Set(input.memoryIds)].filter(
        (id) => Id.safeParse(id).success,
      );
      if (uniqueMemoryIds.length) {
        const memRows = await this.db.db
          .select()
          .from(memories)
          .where(
            and(
              eq(memories.userId, input.userId),
              eq(memories.characterId, input.characterId),
              eq(memories.conversationId, input.conversationId),
              eq(memories.scope, 'normal'),
              inArray(memories.id, uniqueMemoryIds),
            ),
          );
        if (memRows.length !== uniqueMemoryIds.length) {
          return { status: 'revoked', reason: 'memory_deleted' };
        }
        for (const row of memRows) {
          const plain = await this.crypto.open(input.userId, `ai:memory:${row.id}`, row.ciphertext);
          try {
            const parsed = MemoryPayload.safeParse(JSON.parse(plain.toString('utf8')));
            if (!parsed.success) return { status: 'revoked', reason: 'memory_invalid' };
            if (isSensitiveForAnnualLetter(parsed.data.content)) {
              return { status: 'revoked', reason: 'memory_sensitive' };
            }
          } finally {
            plain.fill(0);
          }
        }
      }

      const uniqueEpisodeIds = [...new Set(input.episodeIds)].filter(
        (id) => Id.safeParse(id).success,
      );
      if (uniqueEpisodeIds.length) {
        const { rows: epRows } = await this.db.query<{ id: string }>(
          `SELECT id::text AS id
             FROM ai_runtime.shared_episodes
            WHERE user_id = $1::uuid
              AND character_id = $2::uuid
              AND epoch = $3::uuid
              AND scope = 'normal'
              AND deleted_at IS NULL
              AND id = ANY($4::uuid[])`,
          [input.userId, input.characterId, input.contactEpoch, uniqueEpisodeIds],
        );
        if (epRows.length !== uniqueEpisodeIds.length) {
          return { status: 'revoked', reason: 'episode_deleted' };
        }
      }

      return { status: 'valid' };
    } catch {
      return { status: 'error', reason: 'verification_query_failed' };
    }
  }

  // ---------- 内部读取与边界 ----------

  private platformBenefitDisclosure(configured: boolean): {
    cost: AnnualLetterCostEstimate;
    modelConfigured: boolean;
  } {
    return {
      modelConfigured: configured,
      cost: {
        modelKey: null,
        estimatedPoints: 0,
        disclosure: configured
          ? '注册超过一个月即可免费使用。每位好友每年一封，费用由平台承担，不扣积分。生成失败最多可再试两次。'
          : '暂时无法写信，请稍后再试。',
        billedOnlyAfterConfirm: true,
      },
    };
  }

  private async loadCharacterContext(userId: string, characterId: string) {
    const contact = await this.contacts.getActiveContact(userId, characterId);
    const epoch = await this.contacts.getActiveContactEpoch(userId, characterId);
    if (!contact?.conversationId || !epoch) return null;
    const role = await this.characters.getForRuntime(userId, characterId);
    const policy = await this.policy.getCharacterPolicy(userId, characterId);
    if (!role || !policy) return null;
    const profile = await this.identity.getProfile(userId);
    const settings = await this.settings.get(userId, characterId).catch(() => null);
    const stage = await this.growth?.relationshipStage(userId, characterId).catch(() => null);
    const view = characterView(role);
    const characterName = contact.remark?.trim() || role.profile.name;
    const persona =
      (view.card
        ? JSON.stringify({
            persona: view.card.persona,
            speech: view.card.speech,
            examples: view.card.examples.slice(0, 6),
          }).slice(0, 10000)
        : rolePersonaSpeechText(view, 10000)) + supplementBlock(role.userSupplement, 2500);
    const personaHints = view.card
      ? [
          view.card.persona.summary,
          ...(view.card.persona.personaTags ?? []),
          view.card.speech.tone ?? '',
          view.card.speech.languageNotes ?? '',
        ].join(' ')
      : rolePersonaSpeechText(view, 1200);
    const address =
      stage?.preferredTitle?.trim() || contact.addressAs?.trim() || userNickname(profile?.nickname);
    const romanceAllowed = romanceUnlocked({
      level: stage?.level ?? 1,
      romancePaused: stage?.romancePaused ?? false,
      preferredTitle: stage?.preferredTitle ?? null,
      romanceAllowed: policy.romanceAllowed && !policy.isMinor,
      explicitRomance: false,
    });
    return {
      conversationId: contact.conversationId,
      contactEpoch: epoch.version,
      characterName,
      personaVersion: role.personaVersion,
      persona,
      personaHints,
      address,
      policy,
      romanceAllowed,
      scenarioMode: settings?.scenarioMode ?? 'daily',
    };
  }

  /** 严格读取记忆删除屏障；查询异常直接上抛，由调用方保守阻断。 */
  private async readBarrierSeqStrict(
    userId: string,
    characterId: string,
    conversationId: string,
  ): Promise<number> {
    const [row] = await this.db.db
      .select({ barrierSeq: memoryStates.barrierSeq })
      .from(memoryStates)
      .where(
        and(
          eq(memoryStates.userId, userId),
          eq(memoryStates.characterId, characterId),
          eq(memoryStates.conversationId, conversationId),
        ),
      )
      .limit(1);
    return Number(row?.barrierSeq ?? 0);
  }

  /** 严格读取上游拦截消息表；查询失败直接抛出，绝不回退空集放行。 */
  private async readBlockedStateStrict(conversationId: string): Promise<BlockedMessagesState> {
    const { rows } = await this.db.query<{ seq: string | number; message_id?: string | null }>(
      `SELECT seq::text AS seq, message_id::text AS message_id
         FROM ai_runtime.model_blocked_messages
        WHERE conversation_id = $1::uuid`,
      [conversationId],
    );
    const seqs = new Set<number>();
    const messageIds = new Set<string>();
    for (const row of rows) {
      const seq = Number(row.seq);
      if (Number.isSafeInteger(seq) && seq > 0) seqs.add(seq);
      if (typeof row.message_id === 'string' && Id.safeParse(row.message_id).success) {
        messageIds.add(row.message_id);
      }
    }
    return { seqs, messageIds };
  }

  private async readChatEvidence(
    userId: string,
    characterId: string,
    input: {
      fromIso: string;
      toIso: string;
      timeZone: string;
      minSeqExclusive: number;
      maxFragments?: number;
      summaryOnly: boolean;
    },
  ) {
    if (!this.chatRecap.annualLetterEvidence) {
      return {
        conversationId: null,
        totalMessages: 0,
        userMessages: 0,
        activeDays: 0,
        firstDate: null,
        lastDate: null,
        activeMonths: [],
        fragments: [],
      };
    }
    return this.chatRecap.annualLetterEvidence(userId, characterId, input);
  }

  private async verifyVisibleNonBlockedMessageIdsStrict(input: {
    userId: string;
    characterId: string;
    conversationId: string;
    fromIso: string;
    toIso: string;
    barrierSeq: number;
    blocked: BlockedMessagesState;
    candidateIds: readonly string[];
    knownVisibleMessageSeq: ReadonlyMap<string, number>;
  }): Promise<Set<string>> {
    const validIds = [...new Set(input.candidateIds)].filter(
      (id) => Id.safeParse(id).success && !input.blocked.messageIds.has(id),
    );
    if (!validIds.length) return new Set();

    const verified = new Set<string>();
    if (this.chatRecap.verifyAnnualLetterMessages) {
      const result = await this.chatRecap.verifyAnnualLetterMessages(
        input.userId,
        input.characterId,
        {
          conversationId: input.conversationId,
          fromIso: input.fromIso,
          toIso: input.toIso,
          minSeqExclusive: input.barrierSeq,
          messageIds: validIds,
        },
      );
      if (result.conversationId !== input.conversationId) return verified;
      for (const item of result.visible) {
        if (
          item.seq > input.barrierSeq &&
          !input.blocked.seqs.has(item.seq) &&
          !input.blocked.messageIds.has(item.messageId)
        ) {
          verified.add(item.messageId);
        }
      }
      return verified;
    }

    // 兼容未实现 verifyAnnualLetterMessages 的旧测试桩：仅认可本次已核验通过且未拦截的采样片段 ID（保守阻断）。
    for (const id of validIds) {
      const seq = input.knownVisibleMessageSeq.get(id);
      if (
        seq !== undefined &&
        seq > input.barrierSeq &&
        !input.blocked.seqs.has(seq) &&
        !input.blocked.messageIds.has(id)
      ) {
        verified.add(id);
      }
    }
    return verified;
  }

  /**
   * 读取候选本年度 normal 记忆：
   * - 必须严格落在本年度窗口 [windowStartIso, windowEndIso) 内；
   * - 必须未隐藏（visibility !== 'hidden'）、非敏感、且带有非空 sourceMessageIds（随后逐条核验可见性）；
   * - 遵守记忆档位 libraryLimit，不泄露超档位隐藏记忆；
   * - 不读取无来源证明的滚动/月度模糊摘要。
   */
  private async readCandidateMemoriesStrict(
    userId: string,
    characterId: string,
    conversationId: string,
    windowStartIso: string,
    windowEndIso: string,
  ): Promise<AnnualLetterEvidenceMemory[]> {
    const tier = await this.tiers.resolve(userId);
    const limit = tier?.limits.libraryLimit ?? MAX_MEMORIES_SCAN;
    const rows = await this.db.db
      .select()
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.characterId, characterId),
          eq(memories.conversationId, conversationId),
          eq(memories.scope, 'normal'),
        ),
      )
      .orderBy(asc(memories.id))
      .limit(Math.min(MAX_MEMORIES_SCAN, Math.max(1, limit)));

    const startMs = Date.parse(windowStartIso);
    const endMs = Date.parse(windowEndIso);
    const items: AnnualLetterEvidenceMemory[] = [];
    for (const row of rows) {
      const createdMs = row.createdAt.getTime();
      if (createdMs < startMs || createdMs >= endMs) continue;
      const plain = await this.crypto
        .open(userId, `ai:memory:${row.id}`, row.ciphertext)
        .catch(() => null);
      if (!plain) continue;
      try {
        const parsed = MemoryPayload.safeParse(JSON.parse(plain.toString('utf8')));
        if (!parsed.success) continue;
        const sourceMessageIds = [...new Set(parsed.data.sourceMessageIds ?? [])].filter(
          (id) => Id.safeParse(id).success,
        );
        if (!sourceMessageIds.length) continue;
        const content = parsed.data.content.trim();
        if (!content || isSensitiveForAnnualLetter(content)) continue;
        items.push({
          memoryId: row.id,
          sourceMessageIds,
          category: parsed.data.category,
          content,
          status: parsed.data.status,
          createdAt: row.createdAt.toISOString(),
        });
      } finally {
        plain.fill(0);
      }
    }
    return items;
  }

  /**
   * 读取候选本年度单角色共同经历（含明确标注 withCharacterIds=[] 的归档）：
   * - 实时行要求 deleted_at IS NULL、epoch 匹配、scope = 'normal'、withCharacterIds.length === 0 且 sourceIds 非空；
   * - 归档行要求显式存在 withCharacterIds 且为空数组，同时 sourceIds 非空（缺字段旧归档无法证明单角色，一律剔除）。
   */
  private async readCandidateEpisodesStrict(
    userId: string,
    characterId: string,
    contactEpoch: string,
    windowStartIso: string,
    windowEndIso: string,
  ): Promise<AnnualLetterEvidenceEpisode[]> {
    const startDate = new Date(windowStartIso);
    const endDate = new Date(windowEndIso);
    const out: AnnualLetterEvidenceEpisode[] = [];

    const liveRows = (
      await this.db.query<{ id: string; ciphertext: Buffer | null; occurred_at: Date }>(
        `SELECT id::text AS id, ciphertext, occurred_at
           FROM ai_runtime.shared_episodes
          WHERE user_id = $1::uuid
            AND character_id = $2::uuid
            AND epoch = $3::uuid
            AND scope = 'normal'
            AND deleted_at IS NULL
            AND ciphertext IS NOT NULL
            AND occurred_at >= $4::timestamptz
            AND occurred_at < $5::timestamptz
          ORDER BY occurred_at ASC
          LIMIT 200`,
        [userId, characterId, contactEpoch, startDate, endDate],
      )
    ).rows;

    for (const row of liveRows) {
      if (!row.ciphertext) continue;
      const plain = await this.crypto
        .open(userId, `ai:episode:${row.id}`, row.ciphertext)
        .catch(() => null);
      if (!plain) continue;
      try {
        const parsed = EpisodePayload.safeParse(JSON.parse(plain.toString('utf8')));
        if (!parsed.success) continue;
        if (parsed.data.withCharacterIds.length > 0) continue;
        const sourceIds = [...new Set(parsed.data.sourceIds)].filter(
          (id) => Id.safeParse(id).success,
        );
        if (!sourceIds.length) continue;
        if (isSensitiveForAnnualLetter(parsed.data.text)) continue;
        out.push({
          episodeId: row.id,
          sourceIds,
          occurredAt: row.occurred_at.toISOString(),
          text: parsed.data.text,
        });
      } finally {
        plain.fill(0);
      }
    }

    const startMonth = windowStartIso.slice(0, 7);
    const endMonth = windowEndIso.slice(0, 7);
    const monthRows = (
      await this.db.query<{ id: string; ciphertext: Buffer }>(
        `SELECT id::text AS id, ciphertext
           FROM ai_runtime.shared_episode_months
          WHERE user_id = $1::uuid
            AND character_id = $2::uuid
            AND epoch = $3::uuid
            AND scope = 'normal'
            AND month >= $4
            AND month <= $5
          ORDER BY month ASC`,
        [userId, characterId, contactEpoch, startMonth, endMonth],
      )
    ).rows;

    for (const month of monthRows) {
      const plain = await this.crypto
        .open(userId, `ai:episodes-month:${month.id}`, month.ciphertext)
        .catch(() => null);
      if (!plain) continue;
      try {
        const parsed = ArchivedEpisodes.safeParse(JSON.parse(plain.toString('utf8')));
        if (!parsed.success) continue;
        for (const item of parsed.data) {
          // 缺失 withCharacterIds 的旧归档无法证明未涉及其他角色，保守拒收。
          if (!Array.isArray(item.withCharacterIds) || item.withCharacterIds.length > 0) continue;
          const atMs = Date.parse(item.at);
          if (Number.isNaN(atMs) || atMs < startDate.getTime() || atMs >= endDate.getTime())
            continue;
          const sourceIds = [...new Set(item.sourceIds)].filter((id) => Id.safeParse(id).success);
          if (!sourceIds.length) continue;
          if (isSensitiveForAnnualLetter(item.text)) continue;
          out.push({
            episodeId: item.id,
            sourceIds,
            occurredAt: item.at,
            text: item.text,
          });
        }
      } finally {
        plain.fill(0);
      }
    }

    return out;
  }

  /**
   * 按全年早 / 中 / 晚三段分层采样，保证时间跨度内的早、中、晚三个阶段均有代表，
   * 且单段不足时将余量均匀补足到其余时段，最终按时间升序返回。
   */
  private sampleAcrossThreePeriods<T>(
    items: readonly T[],
    getTimeMs: (item: T) => number,
    maxCount: number,
  ): T[] {
    const sorted = [...items]
      .map((item, idx) => {
        const raw = getTimeMs(item);
        return { item, ms: Number.isFinite(raw) ? raw : 0, idx };
      })
      .sort((a, b) => a.ms - b.ms || a.idx - b.idx);
    if (sorted.length <= maxCount) return sorted.map((entry) => entry.item);

    const minMs = sorted[0]!.ms;
    const maxMs = sorted[sorted.length - 1]!.ms;
    const span = maxMs - minMs;
    const buckets: [typeof sorted, typeof sorted, typeof sorted] = [[], [], []];
    for (const entry of sorted) {
      const seg =
        span <= 0 ? 0 : Math.min(2, Math.max(0, Math.floor((3 * (entry.ms - minMs)) / span)));
      buckets[seg]!.push(entry);
    }

    // 每段内部按两端向中间均衡排序，避免段内只取开头或只取末尾。
    const spreadOrder = (list: typeof sorted): typeof sorted => {
      const out: typeof sorted = [];
      let lo = 0;
      let hi = list.length - 1;
      while (lo <= hi) {
        out.push(list[lo]!);
        if (lo !== hi) out.push(list[hi]!);
        lo += 1;
        hi -= 1;
      }
      return out;
    };
    const ordered: [typeof sorted, typeof sorted, typeof sorted] = [
      spreadOrder(buckets[0]),
      spreadOrder(buckets[1]),
      spreadOrder(buckets[2]),
    ];
    const cursors = [0, 0, 0];
    const picked: typeof sorted = [];
    while (picked.length < maxCount) {
      let progressed = false;
      for (let seg = 0; seg < 3 && picked.length < maxCount; seg += 1) {
        const list = ordered[seg]!;
        const idx = cursors[seg]!;
        if (idx < list.length) {
          picked.push(list[idx]!);
          cursors[seg] = idx + 1;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
    picked.sort((a, b) => a.ms - b.ms || a.idx - b.idx);
    return picked.map((entry) => entry.item);
  }

  /**
   * 列出同一用户的其他活跃角色名（若从未出现在本角色已核验素材中），
   * 交给输出守卫做串角色泄露检查。
   */
  private async forbiddenOtherCharacterNames(
    userId: string,
    currentCharacterId: string,
    currentCharacterName: string,
    fragments: readonly AnnualLetterEvidenceFragment[],
    mems: readonly AnnualLetterEvidenceMemory[],
    episodes: readonly AnnualLetterEvidenceEpisode[],
  ): Promise<string[]> {
    const active = await this.contacts.listActiveContacts(userId).catch(() => []);
    const corpus = [
      ...fragments.map((f) => f.text),
      ...mems.map((m) => m.content),
      ...episodes.map((e) => e.text),
    ].join('\n');

    const forbidden = new Set<string>();
    for (const contact of active) {
      if (contact.characterId === currentCharacterId) continue;
      const candidates = new Set<string>();
      if (contact.remark?.trim()) candidates.add(contact.remark.trim());
      const display = await this.names
        ?.getDisplayName(userId, contact.characterId)
        .catch(() => null);
      if (display?.trim()) candidates.add(display.trim());
      for (const name of candidates) {
        if (name.length < 2 || name === currentCharacterName) continue;
        if (!corpus.includes(name)) forbidden.add(name);
      }
    }
    return [...forbidden];
  }
}
