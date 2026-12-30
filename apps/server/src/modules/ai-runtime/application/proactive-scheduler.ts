/**
 * T-053 主动消息调度器（D-L3-03，SIM-05～SIM-10）。
 *
 * 职责：决定「能不能发」（理由、上限、时段、开关、去重、正在聊天延后、未回复不再发），
 * 能发时才让聊天模型按人设写文字，并与 proactive 模块的发送账本同一事务写入消息。
 * 说明见 docs/ai/proactive-scheduler.md。
 *
 * 参数（PRD 5.1 节原文，唯一定义处在 PRD；这里只是代码里的取值）：
 * - P-03 每角色每天 3 次；P-04 全部角色合计每天 8 次（由 proactive 端口事务强制）。
 * - P-05 数据不足时 09:00–23:00（用户时区）；P-06 看最近 14 天、至少 5 天有聊天记录才启用。
 * - P-07 话题去重 7 天；P-08 久未联系 72 小时、每次缺席最多 1 条。
 * - P-09 用户 5 分钟内在任一会话发过消息则延后；最长延后 60 分钟，超时放弃。
 * - P-33 余额保留线 1 元（cost-estimate.md 6.2）。
 */
import {
  backgroundRetry,
  BACKGROUND_FRESHNESS_MS,
  retrySuffix,
} from '../domain/background-retry.js';
import { nextLocalMidnight } from '../../../platform/index.js';
import { ecologyRunSummary } from '../domain/ecology.js';
import { ROMANCE_TITLE_STAGE } from '../domain/relationship-stage.js';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { userNickname, userNamingContext } from '../domain/user-naming.js';
import { AdultBoundaryService } from './adult-boundary.js';
import type { PetForRuntime, PetReadPort } from '@weiban/contracts';
import { petContextBlock, petVisitText } from '../domain/pets.js';
import { AI_CHARACTER_READ } from './supplemented-character-read.js';
import { RECENT_CHAT_KEEP } from '../domain/recent-chat-window.js';
import { BrainContextService, brainMessages, brainTail } from './brain.js';
import { SharedEpisodesService } from './shared-episodes.js';
import { and, asc, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import {
  Id,
  type BillingReadPort,
  type CharacterReadPort,
  type ChatParticipantPort,
  type ChatReadPort,
  type Contact,
  type ContactsReadPort,
  type DailyEventPort,
  type GenerateTextInput,
  type HolidayEventPort,
  type IdentityAccountStatusPort,
  type IdentityReadPort,
  type MessageContent,
  type ModelGatewayPort,
  MODEL_TASK_OUTCOME_PORT,
  type ModelTaskOutcomePort,
  type MediaReadPort,
  type PolicyPort,
  type ProactiveMessagePort,
} from '@weiban/contracts';
import {
  AUDIT_LOG,
  CLOCK,
  DATABASE,
  JOB_QUEUE,
  LOGGER,
  newId,
  type AuditLog,
  type Clock,
  type Database,
  type DbTx,
  type JobQueue,
  type Logger,
} from '../../../platform/index.js';
import { BILLING_READ_PORT } from '../../billing/index.js';
import { CHAT_PARTICIPANT_PORT, CHAT_READ_PORT } from '../../chat/index.js';
import { CONTACTS_READ_PORT } from '../../contacts/index.js';
import {
  GROWTH_PET_ALBUM,
  GROWTH_PET_READ_PORT,
  GROWTH_PET_VISIT_READ_PORT,
  GROWTH_SERVICE,
  type GrowthPetVisitReadPort,
  type GrowthService,
} from '../../growth/index.js';
import { IDENTITY_ACCOUNT_STATUS_PORT, IDENTITY_READ_PORT } from '../../identity/index.js';
import { MODEL_GATEWAY_PORT } from '../../model-access/index.js';
import { MEDIA_READ_PORT } from '../../media/index.js';
import { POLICY_PORT } from '../../policy/index.js';
import {
  DAILY_EVENT_PORT,
  HOLIDAY_EVENT_PORT,
  PROACTIVE_MESSAGE_PORT,
} from '../../proactive/index.js';
import {
  looksLikeMetaReasoning,
  metaReasoningRetryInput,
  outputAllowed,
  splitReply,
  takeAfterFinalMarker,
} from '../domain/reply-rules.js';
import { takeStickerMarker } from '../domain/sticker-marker.js';
import { takePhotoMarker } from '../domain/photo-marker.js';
import {
  pendingAnniversaryLetters,
  petProposals,
  proactivePlans,
  simulationStates,
  userChatActivity,
} from '../infra/db/schema.js';
import { CompanionSettingsService } from './settings.js';
import { MemoryService } from './memory.js';
import { SimulationService } from './simulation.js';
import { MediaAiService } from './media-ai.js';
import { CharacterImageService } from './character-image.js';
import { CallSchedulerService } from './call-scheduler.js';
import { QuietStateService } from './quiet-state.js';
import { PlannerService } from './planner.js';
import { PlayContinuityStore } from './play-continuity.js';
import { EcologySettingsService, unpausedEcologyUsers } from './ecology-settings.js';
import { characterView, roleDefaultVoiceId } from './character-view.js';
import { readableMessageText } from './content-text.js';
import { withoutBlocked } from './model-blocked-messages.js';
import { healthPrivate } from '../domain/memory.js';
import { modelFailureReason } from '../domain/model-failure.js';
import { modelTaskKey } from '../../../platform/index.js';
import type { EcologyActionKey } from '@weiban/contracts';

/**
 * T-090：其他服务（经期关怀等）经调度器登记的计划，到发送时由登记方自己生成并发送（内容现取，不存进计划）。
 * 调度器负责开关、免打扰、活跃时段、P-09 延后、P-45 静默、话题去重、频率与 P-03/P-04 预检；
 * 处理器必须在同一事务里 recordSent（键用 proactive:{planId}）。
 */
export interface ProactivePlanHandlerInput {
  planId: string;
  userId: string;
  characterId: string;
  sourceRef: string;
  localDate: string;
  perCharacterLimit: number;
}
export type ProactivePlanHandler = (
  input: ProactivePlanHandlerInput,
) => Promise<{ ok: true; messageId: string } | { ok: false; reason: string }>;

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------
export const P03_PER_CHARACTER_DAILY = 3;
export const P04_TOTAL_DAILY = 8;
export const P05_DEFAULT_WINDOW = { startHour: 9, endHour: 23 };
export const P06_LEARNING = { lookbackDays: 14, minDays: 5 };
export const P07_TOPIC_DEDUPE_DAYS = 7;
export const P08_ABSENCE_MS = 72 * 3600_000;
export const P09_DEFER = { busyWindowMs: 5 * 60_000, maxDeferMs: 60 * 60_000 };
export const P33_BALANCE_FLOOR_MICROS = 1_000_000;
/** CHAT-13 第 2 条：少 = 1；适中 = P-03；多 = P-03 + 2。 */
export const FREQUENCY_LIMIT = {
  low: 1,
  medium: P03_PER_CHARACTER_DAILY,
  high: P03_PER_CHARACTER_DAILY + 2,
} as const;
/** 每角色每天最多分享几件日常事件（SIM-06），仍受频率档位约束。 */
const DAILY_EVENT_SHARES_MAX = 2;
const GENERATING_STALE_MS = 10 * 60_000;
const PLAN_RETENTION_DAYS = 30;
const ACTIVITY_RETENTION_DAYS = P06_LEARNING.lookbackDays + 2;

export const PROACTIVE_TICK_JOB = 'ai.proactive_tick';
export const PROACTIVE_USER_JOB = 'ai.proactive_user';
export const PROACTIVE_CLEANUP_JOB = 'ai.proactive_cleanup';

export type ProactiveReason =
  | 'daily_event'
  | 'follow_up'
  | 'absence'
  | 'holiday'
  | 'anniversary'
  | 'public_feed'
  | 'safety_follow_up'
  | 'interactive_play'
  /** T-071 MED-05：主动分享作品链接（计入 P-03 / P-04）；sourceRef = work:{workLinkId}:{周}。 */
  | 'share_work'
  /** v5 角色生态：生态唤醒挑中的聊天类动作（sourceRef = ecology:{runId}），不进旧账本。 */
  | 'ecology';

/**
 * 生态 v1：聊天类动作的附加形式。
 * T-20261103g：生态的「发表情包」「分享图片」动作早已不是候选（#44），点名形式 'sticker' / 'photo' 的分支
 * 走不到，已删除；表情包、照片现在由写这条消息的模型自己决定（extra = null 时走 planExtras）。
 */
export interface EcologySendExtras {
  extra: 'voice' | 'link' | null;
  /** 早安 / 晚安：放开「不说早安晚安套话」。 */
  greeting?: boolean;
  /** Only the ordinary, single-action message may be resumed without replaying its wake. */
  retryableMessage?: boolean;
  fromLongMemory?: boolean;
  petVisit?: { petId: string; localDate: string; contactEpoch: string | null };
}

/** 已发生实扣后记录失败：仅用于内部把费用带回生态结果，不再次扣款。 */
export class ProactiveChargeError extends Error {
  constructor(
    reason: string,
    readonly chargedMicros: number,
    cause: unknown,
  ) {
    super(reason, { cause });
  }
}

export type SendOutcome =
  | { ok: true; chargedMicros: number; messageId: string | null }
  | { ok: false; reason: string; chargedMicros?: number };

/** 经期关怀计划来源前缀（同 health-care CARE_PLAN_PREFIX；不 import 以免循环）。 */
const CARE_SOURCE_PREFIX = 'care:';
/** v5 起规则候选（节日、跟进、久未联系、日常分享……）改由生态快照提供，旧排期停用。 */
const LEGACY_RULE_CANDIDATES = false;

export interface ProactiveRequest {
  userId: string;
  characterId: string;
  reason: ProactiveReason;
  /** 来源唯一标识（事件 ID、约定 ID 等）；同一来源对同一角色只会发一次。 */
  sourceRef: string;
  /** 话题键（P-07 去重）；默认同 sourceRef。 */
  topicKey?: string;
  /** 给聊天模型的素材说明。 */
  brief: string;
  isHoliday?: boolean;
  priority?: number;
  /** 最早发送时间；默认立即。 */
  dueAt?: Date;
}

type Plan = typeof proactivePlans.$inferSelect;

/** growth 内部令牌 GROWTH_PET_ALBUM 的形状（T-077）。 */
interface PetAlbum {
  addCharacterPhoto(input: {
    userId: string;
    characterId: string;
    mediaId: string;
    messageId: string | null;
  }): Promise<void>;
}

/** 领养提议的来源前缀（sourceRef = pet_proposal:{characterId}）。 */
export const PET_PROPOSAL_SOURCE = 'pet_proposal:';
const PET_VISIT_SOURCE = 'ecology:pet_visit:';

/**
 * T-096 玩法（PLAY-04 / PLAY-05）经调度器登记、由 PlayAiService 处理的计划来源前缀：
 * - play_wish_propose:{characterId}:{周一日期}：心愿提议（每角色每周 1 次）；
 * - play_wish_follow:{itemId}：「我们那件事做了吗」（每项 1 次）；
 * - play_letter_anniv:{anniversaryId}:{日期}：纪念日主动寄信（代替纪念日文字消息，计入 P-03）。
 */
export const PLAY_WISH_PROPOSE_SOURCE = 'play_wish_propose:';
export const PLAY_WISH_FOLLOW_SOURCE = 'play_wish_follow:';
export const PLAY_LETTER_ANNIV_SOURCE = 'play_letter_anniv:';

/**
 * 旧计划对应的生态门控动作（2026-11-02 生态动作清理后）：
 * - 经期关怀计划（care:…）：care_period 已并入 message，改按总开关 + 角色开关 + message 开关门控；
 * - 纪念日寄信计划（play_letter_anniv:…）：play_letter 生态开关已删，寄信本体（Play）不动，
 *   改按总开关 + 角色开关 + message 开关门控；
 * - 心愿计划（play_wish_propose: / play_wish_follow:…）：心愿清单已去掉，生态里不再有对应的
 *   门控动作，返回 null，调用方按 ecology_off 丢弃到期计划（不送达、不崩溃）；
 * - 其余计划：按 message 门控（现行语义不变）。
 */
export function planActionForSourceRef(sourceRef: string): EcologyActionKey | null {
  if (sourceRef.startsWith(PET_VISIT_SOURCE)) return 'play_pet';
  if (sourceRef.startsWith(CARE_SOURCE_PREFIX)) return 'message';
  if (
    sourceRef.startsWith(PLAY_WISH_PROPOSE_SOURCE) ||
    sourceRef.startsWith(PLAY_WISH_FOLLOW_SOURCE)
  )
    return null;
  if (sourceRef.startsWith(PLAY_LETTER_ANNIV_SOURCE)) return 'message';
  return 'message';
}

interface UserContext {
  userId: string;
  timeZone: string;
  localDate: string;
  localHour: number;
  nickname: string | null;
  birthday: string | null;
}

// ---------------------------------------------------------------------------
// 时区工具
// ---------------------------------------------------------------------------
import {
  inDoNotDisturb,
  localParts,
  isBirthday,
  reminderStatus,
  type ReminderStatus,
} from './personal-reminders.js';
export { inDoNotDisturb, localParts };

function shiftDate(localDate: string, days: number): string {
  const d = new Date(`${localDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 稳定伪随机（0–1）：同一输入每次相同，用来让发送时间分散、又不因重跑漂移。 */
function stableRandom(...keys: string[]): number {
  let h = 2166136261;
  for (const ch of keys.join('|')) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100000;
}

/**
 * P-06 活跃时段：最近 14 天里至少 5 天有聊天才启用；某小时在 ≥20% 的活跃天出现过即算活跃，
 * 并向前后各扩 1 小时（「8 点开始活跃，8 点后可以发醒了吗」）。数据不足返回 null（用 P-05）。
 */
export function learnActiveHours(rows: { localDate: string; hour: number }[]): Set<number> | null {
  const days = new Set(rows.map((r) => r.localDate));
  if (days.size < P06_LEARNING.minDays) return null;
  const perHour = new Map<number, Set<string>>();
  for (const r of rows) {
    const s = perHour.get(r.hour) ?? new Set<string>();
    s.add(r.localDate);
    perHour.set(r.hour, s);
  }
  const threshold = Math.max(1, Math.ceil(days.size * 0.2));
  const hours = new Set<number>();
  for (const [hour, d] of perHour)
    if (d.size >= threshold) for (const h of [hour - 1, hour, hour + 1]) hours.add((h + 24) % 24);
  return hours.size ? hours : null;
}

// ---------------------------------------------------------------------------
// 主服务
// ---------------------------------------------------------------------------
@Injectable()
export class ProactiveSchedulerService {
  constructor(
    @Inject(AdultBoundaryService) private readonly adultBoundary: AdultBoundaryService,
    @Inject(PlayContinuityStore) private readonly continuity: PlayContinuityStore,
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(JOB_QUEUE) private readonly jobs: JobQueue,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
    @Inject(PROACTIVE_MESSAGE_PORT) private readonly quota: ProactiveMessagePort,
    @Inject(HOLIDAY_EVENT_PORT) private readonly holidays: HolidayEventPort,
    @Inject(DAILY_EVENT_PORT) private readonly published: DailyEventPort,
    @Inject(IDENTITY_READ_PORT) private readonly identity: IdentityReadPort,
    @Inject(IDENTITY_ACCOUNT_STATUS_PORT) private readonly accounts: IdentityAccountStatusPort,
    @Inject(CONTACTS_READ_PORT) private readonly contacts: ContactsReadPort,
    @Inject(AI_CHARACTER_READ) private readonly characters: CharacterReadPort,
    @Inject(POLICY_PORT) private readonly policy: PolicyPort,
    @Inject(CHAT_READ_PORT) private readonly chat: ChatReadPort,
    @Inject(CHAT_PARTICIPANT_PORT) private readonly writer: ChatParticipantPort,
    @Inject(MODEL_GATEWAY_PORT) private readonly gateway: ModelGatewayPort,
    @Inject(BILLING_READ_PORT) private readonly billing: BillingReadPort,
    @Inject(GROWTH_SERVICE) private readonly growth: GrowthService,
    @Inject(CompanionSettingsService) private readonly settings: CompanionSettingsService,
    @Inject(MemoryService) private readonly memory: MemoryService,
    @Inject(BrainContextService) private readonly brain: BrainContextService,
    @Inject(SharedEpisodesService) private readonly episodes: SharedEpisodesService,
    @Inject(SimulationService) private readonly simulation: SimulationService,
    @Inject(MediaAiService) private readonly mediaAi: MediaAiService,
    @Inject(CharacterImageService) private readonly images: CharacterImageService,
    @Inject(CallSchedulerService) private readonly calls: CallSchedulerService,
    @Inject(QuietStateService) private readonly quiet: QuietStateService,
    @Inject(PlannerService) private readonly planner: PlannerService,
    @Inject(MEDIA_READ_PORT) private readonly mediaRead: MediaReadPort,
    @Inject(EcologySettingsService) private readonly ecology: EcologySettingsService,
    /** T-082 PLAY-02：宠物读取（推演一致、提议领养、宠物照片）与角色照片进相册。 */
    @Optional() @Inject(GROWTH_PET_READ_PORT) private readonly pets?: PetReadPort,
    @Optional() @Inject(GROWTH_PET_ALBUM) private readonly album?: PetAlbum,
    @Optional() @Inject(LOGGER) private readonly logger?: Logger,
    @Optional()
    @Inject(MODEL_TASK_OUTCOME_PORT)
    private readonly taskOutcomes?: ModelTaskOutcomePort,
    @Inject(GROWTH_PET_VISIT_READ_PORT) private readonly petVisits?: GrowthPetVisitReadPort,
  ) {}

  checkEcologyMessage?: (userId: string, characterId: string, runId: string) => Promise<boolean>;

  private readonly handlers: Array<{ prefix: string; handle: ProactivePlanHandler }> = [];

  /** T-090：登记某类计划（按 sourceRef 前缀）的发送处理器（lifecycle 启动时调用）。 */
  registerPlanHandler(prefix: string, handle: ProactivePlanHandler): void {
    if (!this.handlers.some((h) => h.prefix === prefix)) this.handlers.push({ prefix, handle });
  }

  /**
   * T-090 proactive_slot：在规则版时刻附近给出 2～3 个候选时段 + 今天不发，由决策层挑一次（同一来源每天只问一次）。
   * 返回要发的小时；null = 今天不发。
   */
  private async slotFor(
    ctx: UserContext,
    characterId: string,
    sourceRef: string,
    ruleHour: number,
    reasonKind: string,
  ): Promise<number | null> {
    const { startHour, endHour } = P05_DEFAULT_WINDOW;
    const clamp = (h: number) => Math.max(startHour, Math.min(endHour - 1, h));
    const hours = [...new Set([clamp(ruleHour), clamp(ruleHour - 2), clamp(ruleHour + 3)])];
    const options = [...hours.map((h) => `h${h}`), 'skip_today'];
    const d = await this.planner.decide({
      userId: ctx.userId,
      characterId,
      decisionType: 'proactive_slot',
      options,
      ruleChoice: `h${clamp(ruleHour)}`,
      ruleReason: '规则版时段',
      conservative: `h${clamp(ruleHour)}`,
      question:
        '角色想主动找用户分享一件事。挑一个最自然的时段（hN 表示用户当地 N 点之后），或今天不发（skip_today）。',
      features: {
        localHour: ctx.localHour,
        reasonKind,
        candidateCount: hours.length,
      },
      path: 'proactive',
      idempotencyKey: `slot:${ctx.localDate}:${characterId}:${sourceRef}`,
      decisionKey: `slot:${ctx.localDate}:${characterId}:${sourceRef}`,
    });
    if (d.choice === 'skip_today') return null;
    const h = Number(d.choice.slice(1));
    return Number.isFinite(h) ? h : clamp(ruleHour);
  }

  // -------------------------------------------------------------------------
  // v5 角色生态：执行聊天类动作（消息、早晚安、关心、语音、作品链接、心愿提议；表情包、照片由形式判断决定）
  // -------------------------------------------------------------------------
  async findPetVisitTarget(
    userId: string,
    characterId: string,
    timeZone: string,
    localDate: string,
  ): Promise<string | null> {
    const pet = await this.petVisits?.getActivePetForVisit(userId, characterId);
    if (!pet) return null;
    const [attempted] = await this.db.db
      .select({ id: proactivePlans.id })
      .from(proactivePlans)
      .where(
        and(
          eq(proactivePlans.userId, userId),
          eq(proactivePlans.characterId, characterId),
          eq(proactivePlans.sourceRef, PET_VISIT_SOURCE + localDate),
        ),
      )
      .limit(1);
    if (attempted || !(await this.petVisitAllowed(userId, characterId, timeZone, localDate)))
      return null;
    return pet.petId;
  }

  private async petVisitAllowed(
    userId: string,
    characterId: string,
    timeZone: string,
    localDate: string,
    tx?: DbTx,
  ): Promise<boolean> {
    const now = this.clock.now();
    const local = localParts(now, timeZone);
    const { wakeWindow } = await this.ecology.config();
    if (
      local.date !== localDate ||
      local.hour < wakeWindow.startHour ||
      local.hour >= wakeWindow.endHour ||
      !(await this.ecology.isActive(userId, characterId, 'play_pet', tx))
    )
      return false;
    const notifications = await this.identity.getNotificationSettings(userId, tx);
    if (
      notifications?.proactiveMessagesEnabled === false ||
      inDoNotDisturb(notifications?.doNotDisturb, local.hour, local.minute)
    )
      return false;
    const quiet = await this.quiet.getQuietState(userId);
    if (quiet.inconvenientUntil || quiet.focusUntil) return false;
    return !(await this.recentUserActivity(userId, now, tx));
  }

  private async recentUserActivity(userId: string, now: Date, tx?: DbTx): Promise<boolean> {
    const [busy] = await (tx?.db ?? this.db.db)
      .select({ at: userChatActivity.lastAt })
      .from(userChatActivity)
      .where(
        and(
          eq(userChatActivity.userId, userId),
          gte(userChatActivity.lastAt, new Date(now.getTime() - P09_DEFER.busyWindowMs)),
        ),
      )
      .limit(1);
    return !!busy;
  }

  /**
   * 立即发一条生态主动消息（不走规则排期、不进旧的主动消息账本）。复用 send() 的生成、守卫、发送事务；
   * sourceRef 以已登记前缀开头时（例 play_wish_propose:）交给登记方处理。返回本次扣费（微元）。
   */
  async sendEcology(input: {
    userId: string;
    characterId: string;
    runId: string;
    brief: string;
    extras: EcologySendExtras;
    sourceRef?: string;
    /** 3.29：同一来源（如 weibo:updateId）只发一次；不改变 sourceRef/reason。 */
    dedupeKey?: string;
  }): Promise<SendOutcome> {
    const profile = await this.identity.getProfile(input.userId);
    if (!profile) return { ok: false, reason: 'no_profile' };
    const now = this.clock.now();
    const local = localParts(now, profile.timeZone);
    const ctx: UserContext = {
      userId: input.userId,
      timeZone: profile.timeZone,
      localDate: local.date,
      localHour: local.hour,
      nickname: profile.nickname,
      birthday: profile.birthday,
    };
    const contact = await this.contacts.getActiveContact(input.userId, input.characterId);
    if (!contact?.conversationId) return { ok: false, reason: 'contact_inactive' };
    const visit = input.extras.petVisit;
    if (
      visit &&
      !(await this.petVisitAllowed(input.userId, input.characterId, ctx.timeZone, visit.localDate))
    )
      return { ok: false, reason: 'pet_visit_unavailable' };
    // 每个角色每个当地日期至多认领一次；同一轮重试也使用同一条计划和去重键。
    const sourceRef = visit
      ? PET_VISIT_SOURCE + visit.localDate
      : (input.sourceRef ?? `ecology:${input.runId}`).slice(0, 200);
    // 同一张微博图片/同一个来源只排一次；不影响 sourceRef 的既有语义。
    const topicKey = visit ? sourceRef : (input.dedupeKey ?? sourceRef).slice(0, 200);
    const [plan] = await this.db.db
      .insert(proactivePlans)
      .values({
        id: newId(),
        userId: input.userId,
        characterId: input.characterId,
        reason: input.sourceRef && !visit ? 'interactive_play' : 'ecology',
        sourceRef,
        topicKey,
        brief: input.brief.slice(0, 2000),
        localDate: local.date,
        isHoliday: false,
        priority: 0,
        status: 'generating',
        dueAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();
    if (!plan) return { ok: false, reason: 'duplicate' };
    return this.send(ctx, plan, contact, input.extras);
  }

  /** 拍一拍（不调模型、不扣费）。 */
  async sendNudge(userId: string, characterId: string, runId: string): Promise<SendOutcome> {
    const contact = await this.contacts.getActiveContact(userId, characterId);
    if (!contact?.conversationId) return { ok: false, reason: 'contact_inactive' };
    const conversation = await this.chat.getConversation(contact.conversationId);
    const me = conversation?.participants.find(
      (p) => p.kind === 'character' && p.refId === characterId,
    );
    const user = conversation?.participants.find((p) => p.kind === 'user' && p.refId === userId);
    if (!conversation || !me || !user) return { ok: false, reason: 'context_unavailable' };
    const posted = await this.db.transaction((tx) =>
      this.writer.postMessage(
        {
          conversationId: conversation.conversationId,
          senderParticipantId: me.participantId,
          content: { type: 'nudge', targetParticipantId: user.participantId },
          idempotencyKey: `eco:${runId}:nudge`,
          expectedScope: conversation.contentScope,
        },
        tx,
      ),
    );
    return posted.ok
      ? { ok: true, chargedMicros: 0, messageId: posted.value.messageId }
      : { ok: false, reason: `post_failed:${posted.error}` };
  }

  private async listPets(userId: string, characterId: string): Promise<PetForRuntime[]> {
    return (await this.pets?.listPetsForCharacter(userId, characterId).catch(() => [])) ?? [];
  }

  // -------------------------------------------------------------------------
  // 活动记录（lifecycle 在 chat.message_created 用户消息时调用，任一会话）
  // -------------------------------------------------------------------------
  async recordUserActivity(tx: DbTx, userId: string, at: Date): Promise<void> {
    const profile = await this.identity.getProfile(userId, tx);
    const tz = profile?.timeZone ?? 'Asia/Shanghai';
    const local = localParts(at, tz);
    await tx.db
      .insert(userChatActivity)
      .values({ userId, localDate: local.date, hour: local.hour, lastAt: at })
      .onConflictDoUpdate({
        target: [userChatActivity.userId, userChatActivity.localDate, userChatActivity.hour],
        set: { lastAt: sql`GREATEST(${userChatActivity.lastAt}, ${at})` },
      });
  }

  // -------------------------------------------------------------------------
  // 其他服务（健康关怀、玩法等）请求一条主动消息：只登记计划，发不发仍由调度规则决定。
  // -------------------------------------------------------------------------
  async request(input: ProactiveRequest, tx?: DbTx): Promise<boolean> {
    if (!tx) return this.db.transaction((inner) => this.request(input, inner));
    if ((await this.accounts.getAccountStatus(input.userId, tx)) !== 'active') return false;
    const profile = await this.identity.getProfile(input.userId);
    const tz = profile?.timeZone ?? 'Asia/Shanghai';
    const now = this.clock.now();
    const due = input.dueAt ?? now;
    const row = {
      id: newId(),
      userId: input.userId,
      characterId: input.characterId,
      reason: input.reason,
      sourceRef: input.sourceRef.slice(0, 200),
      topicKey: (input.topicKey ?? input.sourceRef).slice(0, 200),
      brief: input.brief.slice(0, 2000),
      localDate: localParts(due, tz).date,
      isHoliday: !!input.isHoliday,
      priority: input.priority ?? 0,
      status: 'planned',
      dueAt: due,
      createdAt: now,
      updatedAt: now,
    };
    const db = tx?.db ?? this.db.db;
    const inserted = await db.insert(proactivePlans).values(row).onConflictDoNothing().returning();
    if (inserted[0]?.sourceRef.startsWith(PLAY_LETTER_ANNIV_SOURCE)) {
      await this.continuity.keepLetter(inserted[0], tx);
    }
    return inserted.length > 0;
  }

  // -------------------------------------------------------------------------
  // 定时入口
  // -------------------------------------------------------------------------
  /** 每十分钟为可能产生候选、已有计划需处理或有周年信待恢复的用户派发。 */
  async tick(): Promise<void> {
    // 已关闭生态的用户也要处理旧计划、平台安全关怀和待寄周年信。
    const withWork = unpausedEcologyUsers(this.db)
      .unionAll(
        this.db.db
          .select({ userId: proactivePlans.userId })
          .from(proactivePlans)
          .where(eq(proactivePlans.status, 'planned')),
      )
      .unionAll(
        this.db.db
          .select({ userId: pendingAnniversaryLetters.userId })
          .from(pendingAnniversaryLetters),
      );
    const rows = await this.db.db
      .selectDistinct({ userId: simulationStates.userId })
      .from(simulationStates)
      .where(LEGACY_RULE_CANDIDATES ? undefined : inArray(simulationStates.userId, withWork))
      .union(
        this.db.db
          .select({ userId: proactivePlans.userId })
          .from(proactivePlans)
          .where(
            and(
              eq(proactivePlans.status, 'planned'),
              sql`${proactivePlans.retryReason} IS NOT NULL AND ${proactivePlans.dueAt} <= ${this.clock.now()}`,
            ),
          ),
      );
    const slot = Math.floor(this.clock.nowMs() / (10 * 60_000));
    for (const { userId } of rows)
      await this.jobs.send(
        PROACTIVE_USER_JOB,
        { userId },
        { singletonKey: `proactive:${userId}:${slot}`, retryLimit: 1 },
      );
  }

  async cleanup(): Promise<void> {
    const now = this.clock.nowMs();
    await this.expireRetries();
    await this.db.db
      .delete(proactivePlans)
      .where(lt(proactivePlans.createdAt, new Date(now - PLAN_RETENTION_DAYS * 86400_000)));
    await this.db.db
      .delete(userChatActivity)
      .where(lt(userChatActivity.lastAt, new Date(now - ACTIVITY_RETENTION_DAYS * 86400_000)));
    // 生成中途崩溃遗留的计划：放弃，不补发。
    await this.dropWhere(
      and(
        eq(proactivePlans.status, 'generating'),
        lt(proactivePlans.updatedAt, new Date(now - GENERATING_STALE_MS)),
      ),
      'stale_generation',
    );
  }

  /** 用户级调度：产生候选、按规则筛选、每次最多发出一条。 */
  async runForUser(userId: string): Promise<void> {
    if ((await this.accounts.getAccountStatus(userId)) !== 'active') return;
    const profile = await this.identity.getProfile(userId);
    if (!profile) return;
    const now = this.clock.now();
    const local = localParts(now, profile.timeZone);
    const ctx: UserContext = {
      userId,
      timeZone: profile.timeZone,
      localDate: local.date,
      localHour: local.hour,
      nickname: profile.nickname,
      birthday: profile.birthday,
    };
    // 隔天的计划直接放弃，不排到第二天（SIM-05 第 4 条）。
    await this.expireRetries(userId);
    await this.dropWhere(
      and(
        eq(proactivePlans.userId, userId),
        eq(proactivePlans.status, 'planned'),
        sql`${proactivePlans.localDate} <> ${ctx.localDate}`,
      ),
      'expired_day',
    );
    // v5 角色生态（17 号）：角色自己发起、扣用户积分的主动行为只在生态开着时发生；旧的「主动消息」全局开关
    // 与免打扰不再适用（17 号 §3）。生态关闭时当天计划全部放弃，平台承担的安全关怀跟进除外。
    if (!(await this.ecology.isActive(userId))) {
      // A balance pause may lift within the original window. Explicit disable still cancels.
      const balancePause =
        (await this.ecology.row(userId))?.pausedReason === 'insufficient_balance';
      await this.dropWhere(
        and(
          eq(proactivePlans.userId, userId),
          eq(proactivePlans.status, 'planned'),
          sql`${proactivePlans.reason} <> 'safety_follow_up'`,
          balancePause ? sql`${proactivePlans.retryReason} IS NULL` : undefined,
        ),
        'ecology_off',
      );
    }
    // 活跃时段（P-05/P-06）。不在时段内：计划保留，等进入时段（同一天）。
    if (!(await this.inActiveWindow(ctx))) return;

    const contacts = await this.contacts.listActiveContacts(userId);
    const reminders = await reminderStatus(this.identity, this.db, userId, ctx.timeZone, now);
    if (reminders === 'allowed') {
      await this.continuity.restoreLetters(
        userId,
        ctx.localDate,
        contacts.map((c) => c.characterId),
      );
      if (isBirthday(ctx.birthday, ctx.localDate)) await this.planBirthday(ctx, contacts);
    }
    await this.collectCandidates(ctx, contacts);
    await this.processDue(ctx, contacts, reminders);
    // v5（17 号 §4.7，总经理 10-19）：角色不再主动打电话。原 T-072 主动来电（MED-07 / PRD P-10）
    // 的 this.calls.consider 不再调度；代码保留在 call-scheduler.ts。用户主动打给角色不受影响。
    void this.calls;
  }

  /** 旧计划对应的生态动作（计划仍由登记方现取内容发送，开关按动作走）。 */
  private planAction(plan: Plan): EcologyActionKey | null {
    return planActionForSourceRef(plan.sourceRef);
  }

  /** 只恢复生日的明确触发。每个合规好友独立候选，仍由同一用户的频率、预算及去重控制。 */
  private async planBirthday(ctx: UserContext, contacts: Contact[]) {
    if (!(await this.ecology.isActive(ctx.userId, null, 'message'))) return;
    const sourceRef = 'birthday:' + ctx.localDate;
    const generated = await this.db.db
      .select({ id: proactivePlans.characterId })
      .from(proactivePlans)
      .where(and(eq(proactivePlans.userId, ctx.userId), eq(proactivePlans.sourceRef, sourceRef)));
    const seen = new Set(generated.map((p) => p.id));
    for (const { characterId, conversationId } of contacts) {
      if (!conversationId || seen.has(characterId)) continue;
      if (!(await this.ecology.isActive(ctx.userId, characterId, 'message'))) continue;
      const settings = await this.settings.get(ctx.userId, characterId).catch(() => null);
      if (!settings?.proactiveMessages) continue;
      await this.request({
        userId: ctx.userId,
        characterId,
        reason: 'anniversary',
        sourceRef,
        brief: '今天是对方的生日，按你们平时的相处方式送一句真诚的生日祝福。',
        isHoliday: true,
        priority: 100,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 候选：节日纪念日 / 生日、约定跟进、久未联系、日常事件分享
  // -------------------------------------------------------------------------
  private async collectCandidates(ctx: UserContext, contacts: Contact[]): Promise<void> {
    const now = this.clock.now();
    const nowMs = now.getTime();
    // 生日与纪念信各自独立排期。其余主动行为仍由生态决策模型选择，这里只把推演事件发布到时间线。
    for (const contact of contacts) {
      if (!contact.conversationId) continue;
      if (!(await this.ecology.isActive(ctx.userId, contact.characterId))) continue;
      const events = await this.todayEvents(ctx, contact.characterId).catch(() => []);
      await this.publishEvents(ctx, contact.characterId, events);
    }
    if (LEGACY_RULE_CANDIDATES) await this.collectRuleCandidates(ctx, contacts, now, nowMs);
  }

  /** v5 起停用（LEGACY_RULE_CANDIDATES = false）；保留代码便于对照与回退。 */
  private async collectRuleCandidates(
    ctx: UserContext,
    contacts: Contact[],
    now: Date,
    nowMs: number,
  ): Promise<void> {
    void now;
    const holidaysToday = await this.holidays
      .getUpcomingForUser(ctx.userId, 1)
      .then((list) => list.filter((h) => h.daysAhead === 0))
      .catch(() => []);
    const birthdayToday = !!ctx.birthday && ctx.birthday.slice(5) === ctx.localDate.slice(5);
    for (const contact of contacts) {
      const characterId = contact.characterId;
      if (!contact.conversationId) continue;
      const familiarity = await this.growth
        .getFamiliarity(ctx.userId, characterId)
        .then((f) => f.level)
        .catch(() => 1);
      const settings = await this.settings.get(ctx.userId, characterId).catch(() => null);
      if (!settings || !settings.proactiveMessages) continue;
      // 3.27（H1）：恋爱节日只随好感度阶段（恋人阶段起、没暂停亲密表达）；关系类型与「情侣暧昧」预设已删除。
      const stage = await this.growth.relationshipStage(ctx.userId, characterId).catch(() => null);
      const romanticOk = !!stage && stage.level >= ROMANCE_TITLE_STAGE && !stage.romancePaused;

      // 节日（SIM-09）：当天尽早；按熟悉度排序（priority）；恋爱节日只对恋人/恋爱模式。
      for (const h of holidaysToday) {
        if (h.romantic && !romanticOk) continue;
        await this.request({
          userId: ctx.userId,
          characterId,
          reason: 'holiday',
          sourceRef: `holiday:${h.holidayId}:${ctx.localDate}`,
          topicKey: `holiday:${h.holidayId}:${ctx.localDate}`,
          brief: `今天是${h.name}，给对方送上节日祝福${h.romantic ? '（可以用恋人的口吻）' : '（用朋友口吻，不用恋爱口吻）'}。`,
          isHoliday: true,
          priority: 100 + familiarity,
        });
      }
      if (birthdayToday)
        await this.request({
          userId: ctx.userId,
          characterId,
          reason: 'anniversary',
          sourceRef: `birthday:${ctx.localDate}`,
          brief: '今天是对方的生日，真诚地祝对方生日快乐。',
          isHoliday: true,
          priority: 100 + familiarity,
        });
      // 认识天数 / 自定义纪念日（GRW-04）。
      try {
        const known = await this.growth.getDaysKnown(ctx.userId, characterId);
        for (const a of known.anniversaries)
          if (
            a.nextOccurrence === ctx.localDate ||
            (a.kind === 'custom' && a.date === ctx.localDate)
          )
            await this.request({
              userId: ctx.userId,
              characterId,
              reason: 'anniversary',
              // T-096 PLAY-05 第 7 条：纪念日改为主动寄一封信（PlayAiService 处理；与 growth.anniversary_reached 同一来源键，不会重复）。
              sourceRef: `${PLAY_LETTER_ANNIV_SOURCE}${a.id}:${ctx.localDate}`,
              brief: `今天是你们的纪念日「${a.label}」（认识第 ${known.daysKnown} 天），自然地提起并表达心意。`,
              isHoliday: true,
              priority: 100 + familiarity,
            });
      } catch {
        // 纪念日读取失败不影响其他理由。
      }

      // 约定跟进（SIM-07）：到期当天或次日，仍是「当前」状态（用户说过结果后记忆会转为过去）。
      try {
        const list =
          settings.memoryMode === 'recent_summary'
            ? { items: [] }
            : await this.memory.list(ctx.userId, characterId, { limit: 100 });
        for (const m of list.items) {
          if (m.category !== 'commitment' || m.status !== 'current' || !m.dueAt) continue;
          const due = Date.parse(m.dueAt);
          if (due > nowMs || nowMs - due > 36 * 3600_000) continue;
          await this.request({
            userId: ctx.userId,
            characterId,
            reason: 'follow_up',
            sourceRef: `followup:${m.memoryId}`,
            brief: `对方之前提过：「${m.content}」，时间已经到了。自然地问问结果怎么样。`,
            priority: 50,
            dueAt: new Date(nowMs + stableRandom(m.memoryId) * 60 * 60_000),
          });
        }
      } catch {
        // 记忆不可读时跳过跟进。
      }

      // 久未联系（SIM-08）：超过 P-08 没给该角色发消息；每次缺席最多 1 条（以缺席起点做来源键）。
      const [state] = await this.db.db
        .select()
        .from(simulationStates)
        .where(
          and(
            eq(simulationStates.userId, ctx.userId),
            eq(simulationStates.characterId, characterId),
          ),
        );
      if (state && nowMs - state.lastActiveAt.getTime() >= P08_ABSENCE_MS)
        await this.request({
          userId: ctx.userId,
          characterId,
          reason: 'absence',
          sourceRef: `absence:${state.lastActiveAt.getTime()}`,
          topicKey: 'absence',
          brief:
            '对方已经好几天没来找你聊天了。按你的性格问候一句（傲娇可以小小埋怨，温柔则关心）。不要让对方愧疚，不说「我一直在等你」「你是不是不要我了」，不追问，不威胁。',
          priority: 30,
          dueAt: new Date(nowMs + stableRandom(ctx.userId, characterId, 'absence') * 90 * 60_000),
        });

      // T-071 MED-05：每周最多一次主动分享自己的作品（只来自作品链接库），时间稳定随机。
      try {
        const week = Math.floor(nowMs / (7 * 86_400_000));
        const works = await this.mediaAi.listShareableWorks(characterId);
        if (works.length && stableRandom(ctx.userId, characterId, `work:${week}`) < 0.5) {
          const pick =
            works[Math.floor(stableRandom(characterId, `pick:${week}`) * works.length)] ??
            works[0]!;
          const targetHour = 10 + stableRandom(ctx.userId, characterId, `wh:${week}`) * 11;
          if (ctx.localHour >= Math.floor(targetHour))
            await this.request({
              userId: ctx.userId,
              characterId,
              reason: 'share_work',
              sourceRef: `work:${pick.workLinkId}:${week}`,
              topicKey: `work:${pick.workLinkId}`,
              brief: `你想把自己的作品《${pick.title}》分享给对方。用一两句话自然地说为什么想分享，不要贴网址（链接卡片会单独发出），不夸大、不编造作品信息。`,
              priority: 5,
            });
        }
      } catch {
        // 作品链接库不可读时跳过。
      }

      // T-082 PLAY-02 第 2 条：L2 及以上、还没有宠物的角色提议一次领养（附「去看看」），理由「互动玩法」，计入 P-03/P-04。
      try {
        await this.considerPetProposal(ctx, characterId, nowMs);
      } catch {
        // 宠物模块不可读时跳过。
      }

      // 日常事件分享（SIM-06）：从当天事件里挑，时间按稳定随机分散在当天，避免固定时刻。
      const events = await this.todayEvents(ctx, characterId);
      await this.publishEvents(ctx, characterId, events);
      const shareable = events.filter((e) => e.kind !== 'rest');
      const shares = Math.min(DAILY_EVENT_SHARES_MAX, shareable.length);
      for (let i = 0; i < shares; i++) {
        const pick =
          shareable[
            Math.floor(stableRandom(ctx.localDate, characterId, String(i)) * shareable.length)
          ];
        if (!pick) continue;
        // 目标时刻：规则版为当天窗口里的稳定随机点；T-090 起由决策层在附近时段里挑（或今天不发）。
        const ruleHour = Math.floor(9 + stableRandom(ctx.userId, pick.id) * 13);
        if (ctx.localHour < Math.min(ruleHour, ruleHour - 2)) continue;
        const targetHour = await this.slotFor(
          ctx,
          characterId,
          `event:${pick.id}`,
          ruleHour,
          'daily_event',
        );
        if (targetHour === null || ctx.localHour < targetHour) continue;
        await this.request({
          userId: ctx.userId,
          characterId,
          reason: 'daily_event',
          sourceRef: `event:${pick.id}`,
          topicKey: `event:${pick.kind}:${pick.summary.slice(0, 12)}`,
          brief: `你今天经历的一件事：「${pick.summary}」${pick.detail ? `（${pick.detail}）` : ''}。像朋友发微信那样碎片化地分享，别写成汇报。`,
          priority: 10,
        });
      }
    }
  }

  /** PLAY-02 第 2 条：每用户每角色只提议一次（pet_proposals 永久记录），拒绝或忽略后不再提。 */
  private async considerPetProposal(ctx: UserContext, characterId: string, nowMs: number) {
    if (!this.pets) return;
    const [done] = await this.db.db
      .select({ at: petProposals.proposedAt })
      .from(petProposals)
      .where(and(eq(petProposals.userId, ctx.userId), eq(petProposals.characterId, characterId)));
    if (done) return;
    const level = await this.growth
      .getFamiliarity(ctx.userId, characterId)
      .then((f) => f.level)
      .catch(() => 1);
    if (level < 2) return;
    if ((await this.listPets(ctx.userId, characterId)).length) return;
    // 不是一到 L2 就提：每天约 15% 的机会，时间在当天稳定随机。
    const day = Math.floor(nowMs / 86_400_000);
    if (stableRandom(ctx.userId, characterId, `pet:${day}`) >= 0.15) return;
    const targetHour = 11 + stableRandom(ctx.userId, characterId, `peth:${day}`) * 10;
    if (ctx.localHour < Math.floor(targetHour)) return;
    await this.request({
      userId: ctx.userId,
      characterId,
      reason: 'interactive_play',
      sourceRef: `${PET_PROPOSAL_SOURCE}${characterId}`,
      topicKey: 'pet_proposal',
      brief:
        '你最近有点想养只小动物，想问问对方要不要和你一起领养一只（会有一个「去看看」按钮单独发出）。用你的性格随口提一句，轻松、不强求，对方不想也没关系；不要描述按钮。',
      priority: 4,
    });
  }

  private async todayEvents(ctx: UserContext, characterId: string) {
    const utcDate = this.clock.now().toISOString().slice(0, 10);
    const dates = [...new Set([ctx.localDate, utcDate])];
    const all = [];
    for (const d of dates)
      all.push(...(await this.simulation.getDailyEvents(ctx.userId, characterId, d)));
    return all;
  }

  /** ADR-0023：用来源事件 UUID 把推演事件发布到 proactive 日报（时间线读取的发布记录），重投幂等。 */
  private async publishEvents(
    ctx: UserContext,
    characterId: string,
    events: Awaited<ReturnType<SimulationService['getDailyEvents']>>,
  ): Promise<void> {
    if (!events.length) return;
    try {
      await this.published.createBatch(
        events.slice(0, 50).map((e) => ({
          eventId: e.id,
          userId: ctx.userId,
          characterId,
          eventDate: e.eventDate,
          summary: e.summary.slice(0, 500),
          ...(e.moodAfter ? { moodEffect: e.moodAfter } : {}),
          source: 'simulation' as const,
        })),
      );
    } catch {
      // 冲突或联系人失效：不影响主动消息调度。
    }
  }

  // -------------------------------------------------------------------------
  // 筛选与发送
  // -------------------------------------------------------------------------
  private async processDue(
    ctx: UserContext,
    contacts: Contact[],
    reminders: ReminderStatus,
  ): Promise<void> {
    const now = this.clock.now();
    const due = await this.db.db
      .select()
      .from(proactivePlans)
      .where(
        and(
          eq(proactivePlans.userId, ctx.userId),
          eq(proactivePlans.status, 'planned'),
          eq(proactivePlans.localDate, ctx.localDate),
          lt(proactivePlans.dueAt, new Date(now.getTime() + 1)),
        ),
      )
      .orderBy(
        desc(proactivePlans.isHoliday),
        desc(proactivePlans.priority),
        asc(proactivePlans.dueAt),
      );
    if (!due.length) return;

    // P-09：用户 5 分钟内在任一会话发过消息 → 延后；从第一次延后起超过 60 分钟放弃。
    if (await this.recentUserActivity(ctx.userId, now)) {
      for (const plan of due) {
        if (!plan.deferredSince)
          await this.db.db
            .update(proactivePlans)
            .set({ deferredSince: now, updatedAt: now })
            .where(eq(proactivePlans.id, plan.id));
        else if (now.getTime() - plan.deferredSince.getTime() > P09_DEFER.maxDeferMs)
          await this.drop(plan, 'chat_defer_timeout');
      }
      return;
    }
    for (const plan of due)
      if (plan.deferredSince && now.getTime() - plan.deferredSince.getTime() > P09_DEFER.maxDeferMs)
        await this.drop(plan, 'chat_defer_timeout');
    // T-090 / behavior-planning.md 6.2：P-45「不方便」静默期间主动消息延后到静默结束之后（安全关怀跟进例外）。
    const quietUntil = await this.quiet.getInconvenientUntil(ctx.userId).catch(() => null);
    // T-096 PLAY-06 第 3 条：用户正在专注 → 所有角色的主动消息按 P-09 同样延后（最长 60 分钟，超时放弃）；安全关怀跟进例外。
    const focusUntil = await this.quiet.getFocusUntil(ctx.userId).catch(() => null);
    if (focusUntil) {
      for (const plan of due) {
        if (plan.reason === 'safety_follow_up') continue;
        if (!plan.deferredSince)
          await this.db.db
            .update(proactivePlans)
            .set({ deferredSince: now, updatedAt: now })
            .where(eq(proactivePlans.id, plan.id));
        else if (now.getTime() - plan.deferredSince.getTime() > P09_DEFER.maxDeferMs)
          await this.drop(plan, 'focus_defer_timeout');
      }
    }

    // 余额保留线 P-33 与后台预算（SIM-05 第 9 条）；安全关怀跟进例外。
    const spend = await this.billing.getSpendStatus(ctx.userId).catch(() => null);
    const budgetOk = !!spend; // 金额/日预算统一由本次已核上限冻结判断。

    for (const plan of due) {
      if (plan.deferredSince && now.getTime() - plan.deferredSince.getTime() > P09_DEFER.maxDeferMs)
        continue;
      if ((quietUntil || focusUntil) && plan.reason !== 'safety_follow_up') continue;
      const personal =
        plan.reason === 'anniversary' || plan.sourceRef.startsWith(CARE_SOURCE_PREFIX);
      if (personal) {
        if (reminders === 'quiet' || reminders === 'unknown') continue;
        if (
          reminders !== 'allowed' ||
          (plan.sourceRef.startsWith('birthday:') &&
            (!isBirthday(ctx.birthday, ctx.localDate) ||
              plan.sourceRef !== 'birthday:' + ctx.localDate))
        ) {
          await this.drop(plan, 'reminder_inactive');
          continue;
        }
      }
      const contact = contacts.find((c) => c.characterId === plan.characterId);
      if (!contact?.conversationId) {
        await this.drop(plan, 'contact_inactive');
        continue;
      }
      if (plan.retryReason && plan.reason !== 'safety_follow_up') {
        if (!(await this.ecology.isActive(ctx.userId, plan.characterId, 'message'))) {
          // Resume is event-driven when the ecology is paused solely for funds.
          if ((await this.ecology.row(ctx.userId))?.pausedReason === 'insufficient_balance')
            continue;
          await this.drop(plan, 'ecology_off');
          continue;
        }
        if (!spend) continue;
        if (spend.insufficient && plan.retryEpoch) {
          if (!(await this.deferPlan(plan, 'insufficient_balance', plan.retryEpoch, ctx.timeZone)))
            await this.drop(plan, 'model_insufficient_balance');
          continue;
        }
        if (
          plan.reason === 'ecology' &&
          !(await this.checkEcologyMessage?.(
            ctx.userId,
            plan.characterId,
            plan.sourceRef.slice('ecology:'.length),
          ))
        ) {
          await this.drop(plan, 'action_no_longer_suitable');
          continue;
        }
      }
      if (!budgetOk && plan.reason !== 'safety_follow_up') {
        await this.drop(plan, 'budget');
        continue;
      }
      const settings = await this.settings.get(ctx.userId, plan.characterId).catch(() => null);
      if (!settings || (personal && !settings.proactiveMessages)) {
        await this.drop(plan, 'character_off');
        continue;
      }
      // v5：旧计划（经期关怀、纪念日寄信）按生态的角色开关 + 动作开关放行；安全关怀跟进平台承担，不受影响。
      // 门控动作为 null（心愿计划：已删动作、无门控可查）时同样按 ecology_off 丢弃，不崩溃、不送达。
      const gateAction = this.planAction(plan);
      if (
        plan.reason !== 'safety_follow_up' &&
        (gateAction === null ||
          !(await this.ecology.isActive(ctx.userId, plan.characterId, gateAction)))
      ) {
        await this.drop(plan, 'ecology_off');
        continue;
      }
      if (await this.topicRecentlyUsed(plan)) {
        await this.drop(plan, 'duplicate_topic');
        continue;
      }
      const freq = FREQUENCY_LIMIT[settings.proactiveFrequency ?? 'medium'];
      const sentToday = await this.quota.getDailyCount(ctx.userId, plan.characterId, ctx.localDate);
      if (sentToday >= freq) {
        await this.drop(plan, 'frequency_limit');
        continue;
      }
      const allowed = await this.quota
        .canSendProactive(ctx.userId, plan.characterId, ctx.localDate, freq, plan.isHoliday)
        .catch(() => false);
      if (!allowed) {
        const pending = await this.quota.hasPendingProactive(ctx.userId, plan.characterId);
        await this.drop(plan, pending && !plan.isHoliday ? 'awaiting_reply' : 'daily_limit');
        continue;
      }
      // 每次调度最多发一条，下一条至少隔一个调度周期，避免多角色同时刷屏。
      await this.send(ctx, plan, contact);
      return;
    }
  }

  /** T-090 reply_form（发图时机）：分享日常事件时配不配图；规则版约三分之一。 */
  private async wantEventPhoto(ctx: UserContext, plan: Plan): Promise<boolean> {
    const rule = stableRandom(plan.id, 'photo') < 0.35;
    const d = await this.planner.decide({
      userId: ctx.userId,
      characterId: plan.characterId,
      decisionType: 'reply_form',
      options: ['text', 'keep_image'],
      ruleChoice: rule ? 'keep_image' : 'text',
      ruleReason: rule ? '规则版配图' : '规则版只发文字',
      conservative: 'text',
      question:
        '角色主动分享一件日常小事，要不要配一张素材库图片（keep_image）还是只发文字（text）？不得声称是自己刚拍的照片。',
      features: { localHour: ctx.localHour, reasonKind: plan.reason },
      path: 'proactive',
      idempotencyKey: `photo:${plan.id}`,
      decisionKey: `photo:${plan.id}`,
    });
    return d.choice === 'keep_image';
  }

  private async topicRecentlyUsed(plan: Plan): Promise<boolean> {
    if (plan.isHoliday) return false;
    const since = new Date(this.clock.nowMs() - P07_TOPIC_DEDUPE_DAYS * 86400_000);
    const [row] = await this.db.db
      .select({ id: proactivePlans.id })
      .from(proactivePlans)
      .where(
        and(
          eq(proactivePlans.userId, plan.userId),
          eq(proactivePlans.characterId, plan.characterId),
          eq(proactivePlans.topicKey, plan.topicKey),
          eq(proactivePlans.status, 'sent'),
          gte(proactivePlans.updatedAt, since),
        ),
      )
      .limit(1);
    return !!row;
  }

  private async send(
    ctx: UserContext,
    plan: Plan,
    contact: Contact,
    eco?: EcologySendExtras,
  ): Promise<SendOutcome> {
    // 认领：planned → generating（并发调度只有一个能拿到）。生态计划插入时已是 generating。
    if (plan.status === 'planned') {
      const claimed = await this.db.db
        .update(proactivePlans)
        .set({ status: 'generating', updatedAt: this.clock.now() })
        .where(
          and(
            eq(proactivePlans.id, plan.id),
            eq(proactivePlans.status, 'planned'),
            eq(proactivePlans.retryCount, plan.retryCount),
            sql`${proactivePlans.dueAt} <= ${this.clock.now()}`,
          ),
        )
        .returning();
      if (!claimed.length) return { ok: false, reason: 'not_claimed' };
      plan = claimed[0]!;
    }
    if (plan.sourceRef.startsWith(PET_VISIT_SOURCE) && !eco?.petVisit)
      return this.fail(plan, 'pet_visit_context_unavailable');
    if (plan.reason === 'anniversary' || plan.sourceRef.startsWith(CARE_SOURCE_PREFIX)) {
      const now = this.clock.now();
      if (
        localParts(now, ctx.timeZone).date !== ctx.localDate ||
        (await reminderStatus(this.identity, this.db, ctx.userId, ctx.timeZone, now)) !== 'allowed'
      )
        return this.fail(plan, 'reminder_inactive');
    }
    if (plan.reason === 'ecology' && plan.retryCount > 0 && !eco?.petVisit)
      eco = { extra: null, retryableMessage: true };
    // T-090：登记方自己发送的计划（如经期关怀，内容现取）。
    const handler = this.handlers.find((h) => plan.sourceRef.startsWith(h.prefix));
    if (handler) {
      const settingsForLimit = await this.settings
        .get(ctx.userId, plan.characterId)
        .catch(() => null);
      const result = await handler
        .handle({
          planId: plan.id,
          userId: ctx.userId,
          characterId: plan.characterId,
          sourceRef: plan.sourceRef,
          localDate: plan.localDate,
          perCharacterLimit: FREQUENCY_LIMIT[settingsForLimit?.proactiveFrequency ?? 'medium'],
        })
        .catch(() => ({ ok: false as const, reason: 'handler_error' }));
      if (result.ok)
        await this.db.db
          .update(proactivePlans)
          .set({
            status: 'sent',
            outcome: 'sent',
            messageId: result.messageId,
            updatedAt: this.clock.now(),
          })
          .where(eq(proactivePlans.id, plan.id));
      else return this.fail(plan, result.reason.slice(0, 60));
      // 登记方自己发送，费用记在其消息上，这里拿不到金额。
      return { ok: true, chargedMicros: 0, messageId: result.messageId };
    }
    const epoch = await this.contacts.getActiveContactEpoch(ctx.userId, plan.characterId);
    const role = await this.characters.getForRuntime(ctx.userId, plan.characterId);
    const policy = await this.policy.getCharacterPolicy(ctx.userId, plan.characterId);
    const conversation = await this.chat.getConversation(contact.conversationId!);
    const participant = conversation?.participants.find(
      (p) => p.kind === 'character' && p.refId === plan.characterId,
    );
    const settings = await this.settings.get(ctx.userId, plan.characterId).catch(() => null);
    if (plan.retryEpoch && epoch?.version !== plan.retryEpoch)
      return this.fail(plan, 'relationship_changed');
    if (!epoch || !role || !policy || !conversation || !participant || !settings) {
      return this.fail(plan, 'context_unavailable');
    }
    const petVisit = eco?.petVisit;
    const visitPet = petVisit
      ? await this.petVisits?.getActivePetForVisit(ctx.userId, plan.characterId)
      : null;
    if (
      petVisit &&
      (conversation.contentScope !== 'normal' ||
        (petVisit.contactEpoch && petVisit.contactEpoch !== epoch.version) ||
        visitPet?.petId !== petVisit.petId)
    )
      return this.fail(plan, 'pet_visit_unavailable');
    const short = settings.memoryMode === 'recent_summary';
    if (short && (plan.reason === 'follow_up' || eco?.fromLongMemory))
      return this.fail(plan, 'memory_mode_changed');
    // T-20261103j：被上游安全策略拦过的消息不交给模型。
    const history = await withoutBlocked(
      this.db,
      conversation.conversationId,
      await this.chat.readMessages({
        conversationId: conversation.conversationId,
        scopes:
          conversation.contentScope === 'adult' && policy.adultModeEligible
            ? ['normal', 'adult']
            : ['normal'],
        limit: 20,
      }),
    );
    const toTurns = (list: typeof history, floors?: Record<'normal' | 'adult', number>) =>
      list
        .filter(
          (m) =>
            (!floors || m.seq > floors[m.scope]) &&
            m.senderKind !== 'system' &&
            m.status === 'normal' &&
            (m.content?.type === 'text' ||
              (m.content?.type === 'action_card' && m.content.cardKind === 'pet_visit')),
        )
        .map((m) => ({
          role: (m.senderKind === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
          content: readableMessageText(m).slice(0, 500),
        }));
    const recent = toTurns(history);
    const recentNormalOnly = toTurns(history.filter((m) => m.scope === 'normal'));
    const level = await this.growth
      .getFamiliarity(ctx.userId, plan.characterId)
      .then((f) => f.level)
      .catch(() => 1);
    const address = userNickname(ctx.nickname);
    // T-082：宠物现取（改名立即生效）；提议领养只在还没有宠物、也没提过时发。
    const petList = petVisit ? [] : await this.listPets(ctx.userId, plan.characterId);
    const petBlock = short ? null : petContextBlock(petList);
    const isPetProposal = plan.sourceRef.startsWith(PET_PROPOSAL_SOURCE);
    if (isPetProposal) {
      const [done] = await this.db.db
        .select({ at: petProposals.proposedAt })
        .from(petProposals)
        .where(
          and(eq(petProposals.userId, ctx.userId), eq(petProposals.characterId, plan.characterId)),
        );
      if (done || petList.length) {
        return this.fail(plan, 'pet_proposal_not_needed');
      }
    }
    // H2（总经理 10-21 C14）：私密模式里的安全关怀跟进也由私密模型生成（加关怀要求），私密内容不出私密范围；
    // 私密模型调不通时，退回平台关怀模型，但只给日常范围的聊天（不带私密原文）。
    // H3（13 号 §6）：关怀跟进一律平台付费（不扣用户积分、余额 ≤ 0 也照常）；私密范围经平台端口用私密模型（契约 3.29）。
    const care = plan.reason === 'safety_follow_up';
    const adult = conversation.contentScope === 'adult' && policy.adultModeEligible;
    const normalBrain = await this.brain.build(
      ctx.userId,
      plan.characterId,
      'normal',
      recentNormalOnly.map((m) => m.content).join('\n'),
      {
        conversationStyle: !care,
        deferDate: !care,
        publicTopic: !care && conversation.contentScope === 'normal' ? '' : undefined,
      },
    );
    const privateBrain = adult
      ? await this.brain.build(
          ctx.userId,
          plan.characterId,
          'adult',
          recent.map((m) => m.content).join('\n'),
          { conversationStyle: !care, deferDate: !care },
        )
      : null;
    if (!normalBrain || (adult && !privateBrain)) return this.fail(plan, 'brain_unavailable');
    const sentTurns = (privateModel: boolean) => {
      const brain = privateModel ? privateBrain : normalBrain;
      const allowed = privateModel ? history : history.filter((m) => m.scope === 'normal');
      return brain?.recentFloors
        ? toTurns(allowed, brain.recentFloors).slice(-RECENT_CHAT_KEEP)
        : toTurns(allowed);
    };
    const careNote = care
      ? '这次是安全关怀跟进：完全不涉及亲密或成人内容，温和地问候对方现在好不好、是否安全，建议联系身边信任的人或拨打 12356，紧急时 110/120；不提供任何方法，不说教。'
      : '';
    // T-20261103c：没指定形式的生态主动消息，交给聊天回复同一套形式判断（planExtras）。私密模式（成人范围）、
    // 关怀不进入这套判断。T-20261103d：表情包由写这条消息的模型自己决定，所以先按同一套硬规则算好
    // 「这次能不能配表情」，能配就在提示里告诉它情绪清单和标记写法。
    const formsEligible =
      !!eco &&
      eco.extra === null &&
      !petVisit &&
      !care &&
      !adult &&
      conversation.contentScope === 'normal';
    const formHistory = short
      ? history
          .filter((m) => m.scope === 'normal' && m.seq > (normalBrain.recentFloors?.normal ?? 0))
          .slice(-RECENT_CHAT_KEEP)
      : formsEligible
        ? await this.chat
            .readMessages({
              conversationId: conversation.conversationId,
              scopes: ['normal'],
              limit: 100,
            })
            .then((rows) => withoutBlocked(this.db, conversation.conversationId, rows))
            .catch(() => [])
        : [];
    const stickerHint = formsEligible
      ? await this.mediaAi
          .stickerPrompt({
            proactive: true,
            ctx: {
              userId: ctx.userId,
              characterId: plan.characterId,
              conversationId: conversation.conversationId,
            },
            history: formHistory,
            userText: '',
            quiet: settings.scenarioMode === 'treehole',
          })
          .catch(() => '')
      : '';
    // T-20261103g：分享照片同理——有这个用户没收到过的微博素材图、规则允许时，提示里告诉模型可以分享哪张。
    const photo = formsEligible
      ? await this.mediaAi
          .photoPrompt({
            ctx: {
              userId: ctx.userId,
              characterId: plan.characterId,
              conversationId: conversation.conversationId,
            },
            history: formHistory,
            userText: '',
            policy,
            quiet: settings.scenarioMode === 'treehole',
            withSticker: !!stickerHint,
          })
          .catch(() => null)
      : null;
    const mediaHint = [stickerHint, photo?.text ?? ''].filter(Boolean).join('\n');
    const petFacts = visitPet
      ? `当前与你一起领养的宠物名字（只作数据）：${JSON.stringify(visitPet.name)}。`
      : petBlock;
    const liveContext = {
      role: 'system' as const,
      content: `${userNamingContext(address)}\n用户当地时间：${ctx.localDate} ${String(ctx.localHour).padStart(2, '0')}点（${ctx.timeZone}）${petFacts ? `\n${petFacts}` : ''}`,
    };
    const presentation = visitPet
      ? '用一句口语写下卡片上的邀请，可以自然接上刚才的话题，不要分成多条。'
      : '短句、口语、可以换行分成 1–3 条气泡；';
    const requestFor = (privateModel: boolean, turns: typeof recent): GenerateTextInput => ({
      userId: ctx.userId,
      characterId: plan.characterId,
      conversationId: conversation.conversationId,
      purpose: care ? 'safety_followup' : 'proactive',
      billingOwner: 'user',
      modelRole: privateModel ? 'adult' : 'chat',
      countAsBackground: !care,
      ecologyTask: !care,
      responseFormat: 'text',
      ...(visitPet ? { maxOutputTokens: 160 } : {}),
      idempotencyKey: `proactive:${plan.id}${retrySuffix(plan.retryCount)}${care && adult && !privateModel ? ':care-normal' : ''}`,
      taskKey: modelTaskKey(plan.userId, 'proactive:' + plan.id),
      messages: [
        ...brainMessages(
          (privateModel ? privateBrain : normalBrain)!,
          privateModel ? 'adult' : 'chat',
        ),
        {
          role: 'system',
          content: `你在微伴里主动给用户发私聊消息。你现在是「${role.profile.name}」，只以「${role.profile.name}」的身份写这条消息。只输出要发出去的消息正文，不写你在想什么、判断什么、计划什么。不写分析或身份推断。用聊天纯文本，${presentation}不输出JSON或括号动作；不编造真人公开声明；儿童不得恋爱或性化。真人=${policy.isRealPerson}，儿童=${policy.isMinor}，允许恋爱=${policy.romanceAllowed}。${eco && level >= 3 ? '「在干嘛」「想你了」这类没有具体内容的话可以偶尔说，但别总这样。' : '不要用「在干嘛」「想你了」这类没有内容的开场。'}${eco?.greeting ? '这次是早安或晚安：结合今天的具体情况说，别用套话。' : '不说早安晚安套话。'}不做情感操纵：不制造愧疚、不说一直在等、不追问、不威胁。`,
        },
        ...(care ? [liveContext] : []),
        ...turns,
        ...(!care ? [liveContext] : []),
        ...brainTail((privateModel ? privateBrain : normalBrain)!),
        {
          role: 'user',
          content: `【系统提示，不是用户说的话】现在由你主动发起一次聊天。这次的理由：${care && adult && !privateModel ? '确认对方当前是否平安，不复述先前私密谈话。' : plan.brief}${
            careNote
              ? `
${careNote}`
              : ''
          }${mediaHint && !privateModel ? `\n${mediaHint}` : ''}`,
        },
      ],
      meta: {
        stablePrefixChars: (privateModel ? privateBrain : normalBrain)!.prefix.length,
        promptTemplateVersion: care ? 'brain-v3-platform:proactive' : 'brain-v4-platform:proactive',
        conversationKind: 'direct',
        scenarioMode: privateModel
          ? 'adult'
          : settings.scenarioMode === 'adult'
            ? 'daily'
            : (settings.scenarioMode ?? 'daily'),
      },
    });
    let request = requestFor(adult, sentTurns(adult));
    let result = await this.adultBoundary.generate(request, adult);
    let adultUsed = adult;
    if (
      !result.ok &&
      care &&
      adult &&
      ['not_configured', 'model_unavailable', 'provider_unavailable'].includes(result.error) &&
      result.message !== 'interrupted'
    ) {
      adultUsed = false;
      request = requestFor(false, sentTurns(false));
      result = await this.adultBoundary.generate(request, adultUsed);
    }
    if (!result.ok) {
      const reason = modelFailureReason(result);
      if (
        (!eco || eco.retryableMessage) &&
        !petVisit &&
        !care &&
        (await this.deferPlan(plan, reason, epoch.version, ctx.timeZone))
      )
        return { ok: false, reason: 'deferred_' + reason, chargedMicros: 0 };
      return this.fail(plan, 'model_' + reason);
    }
    // 先剥掉形式标记再检查完整正文，不能让思考文本进入拆条或语音合成。
    const prepare = (text: string) => {
      const photo = takePhotoMarker(takeAfterFinalMarker(text));
      return { ...takeStickerMarker(photo.text), photo: photo.photo };
    };
    let marked = prepare(result.value.text);
    let textCharged = result.value.chargedMicros;
    if (looksLikeMetaReasoning(marked.text)) {
      this.logger?.warn({
        code: 'ai_meta_reasoning_blocked',
        conversationKind: 'proactive',
        characterId: plan.characterId,
      });
      if (petVisit) return this.fail(plan, 'output_guard', textCharged);
      result = await this.adultBoundary.generate(metaReasoningRetryInput(request), adultUsed);
      if (!result.ok) return this.fail(plan, `model_${modelFailureReason(result)}`, textCharged);
      textCharged += result.value.chargedMicros;
      marked = prepare(result.value.text);
      if (looksLikeMetaReasoning(marked.text)) return this.fail(plan, 'output_guard', textCharged);
    }
    // v3.3（积分制）：这条主动消息消耗的积分记在第一个气泡上（Message.pointsCost）。
    const charge = {
      usageRecordId: result.value.usageRecordId,
      chargedMicros: textCharged,
    };
    const bubbles = splitReply(marked.text, settings.splitBubbles).slice(0, 3);
    const visitText = visitPet ? petVisitText(marked.text, visitPet.name) : null;
    if (petVisit && (!visitText || !outputAllowed(visitText, policy, false)))
      return this.fail(plan, 'output_guard', textCharged);
    // 关怀跟进的输出按日常范围检查（不放行成人用词）。
    if (
      !petVisit &&
      (!bubbles.length || !bubbles.every((b) => outputAllowed(b, policy, adultUsed && !care)))
    ) {
      return this.fail(plan, 'output_guard');
    }
    // 生态 v1：点名形式的语音 / 作品链接（动作工具，docs/ai/ecology-v1.md §5）；表情包、照片见下面的形式判断。
    let charged = charge.chargedMicros;
    let voice: MessageContent | null = null;
    let link: MessageContent | null = null;
    /** 形式判断附带的内容（表情包、照片等），跟在文字 / 语音后面发。 */
    let formExtras: MessageContent[] = [];
    // T-20261103c（对照表 v3：语音、表情包是基础层）：没指定形式的生态主动消息，交给聊天回复同一套形式判断
    // （media-ai planExtras：语音占比 / 间隔 / 长度与决策层斟酌；表情包由模型标记的情绪决定、按完整标签选图与配额），
    // 不另定概率。用户在聊天里说过不要的形式不发（suppressedForms，按最近的用户原话算）；私密模式（成人范围）与
    // 聊天回复一样不进入这套判断，只发文字、不发语音。决策层与语音合成按后台消耗计费，语音费用并进本次总费用。
    if (formsEligible) {
      const planned = await this.mediaAi
        .planExtras({
          ctx: {
            userId: ctx.userId,
            characterId: plan.characterId,
            conversationId: conversation.conversationId,
            defaultVoiceId: roleDefaultVoiceId(role, characterView(role)),
          },
          triggerId: `proactive:${plan.id}`,
          bubbles,
          userText: '',
          history: formHistory,
          voiceId: settings.voiceId ?? null,
          quiet: settings.scenarioMode === 'treehole',
          sensitive: healthPrivate(bubbles.join('\n')),
          path: 'proactive',
          stickerMood: marked.mood,
          photo: marked.photo ? (photo?.offer ?? null) : null,
          onMediaCharged: (micros) => {
            charged += micros;
          },
        })
        .catch(() => null);
      if (planned) {
        voice = planned.find((c) => c.type === 'voice') ?? null;
        formExtras = planned.filter((c) => c.type !== 'text' && c.type !== 'voice');
      }
    }
    // H2：私密模式只开放文字与图片，角色不发语音。
    if (eco?.extra === 'voice' && conversation.contentScope === 'adult')
      return this.fail(plan, 'voice_private_mode');
    if (eco?.extra === 'voice') {
      const v = await this.mediaAi
        .synthesizeForEcology({
          userId: ctx.userId,
          characterId: plan.characterId,
          conversationId: conversation.conversationId,
          text: bubbles.join('\n'),
          voiceId: settings.voiceId ?? null,
          idempotencyKey: `eco:${plan.id}`,
        })
        .catch(() => null);
      if (!v) return this.fail(plan, 'voice_unavailable');
      voice = v.content;
      charged += v.chargedMicros;
    } else if (eco?.extra === 'link') {
      link = await this.mediaAi.pickWorkLink(plan.characterId, plan.brief).catch(() => null);
      if (!link) return this.fail(plan, 'no_link');
    }
    // T-071 MED-05：作品分享附链接卡片；链接不可访问就不发这条主动消息（不得分享打不开的链接）。
    if (plan.reason === 'share_work') {
      const workLinkId = plan.sourceRef.split(':')[1] ?? '';
      link = await this.mediaAi.pickWorkLink(plan.characterId, '', workLinkId).catch(() => null);
      if (!link) {
        return this.fail(plan, 'link_unreachable');
      }
    }
    // T-072 MED-02：分享日常事件时约三分之一配一张 TA 视角的图（与事件一致；生成失败用素材库，没有就只发文字）。
    // T-082 PLAY-02 第 5、7 条：和宠物有关的日常事件，约一半附宠物照片（真人角色照片里不出现人物；
    // 生成失败用图鉴预设图），发出后放进相册。
    const pet =
      plan.reason === 'daily_event'
        ? petList.find((p) => p.status === 'active' && plan.brief.includes(p.name))
        : undefined;
    let petPhoto = false;
    let photoMessageId: string | null = null;
    /** T-20261103g：发出的素材照片那条消息（事务提交后存档）。 */
    const sharedPhoto = { messageId: null as string | null };
    if (pet && stableRandom(plan.id, 'petphoto') < 0.5) {
      const scene = /「(.+?)」/u.exec(plan.brief)?.[1] ?? plan.brief.slice(0, 200);
      const image = await this.images
        .generate({
          userId: ctx.userId,
          characterId: plan.characterId,
          conversationId: conversation.conversationId,
          scene: `${pet.speciesName}${pet.appearanceName ? `（${pet.appearanceName}）` : ''}「${pet.name}」：${scene}`,
          use: 'pet',
          idempotencyKey: `proactive:${plan.id}`,
          countAsBackground: true,
        })
        .catch(() => null);
      link = image
        ? {
            type: 'image',
            mediaId: image.mediaId,
            width: image.width,
            height: image.height,
            sizeBytes: image.sizeBytes,
          }
        : {
            type: 'image',
            mediaId: pet.presetImageMediaId,
            width: null,
            height: null,
            sizeBytes: (await this.mediaRead.getMedia(ctx.userId, pet.presetImageMediaId))
              .sizeBytes,
          };
      petPhoto = true;
    } else if (plan.reason === 'daily_event' && (await this.wantEventPhoto(ctx, plan))) {
      const scene = /「(.+?)」/u.exec(plan.brief)?.[1] ?? plan.brief.slice(0, 200);
      const image = await this.images
        .generate({
          userId: ctx.userId,
          characterId: plan.characterId,
          conversationId: conversation.conversationId,
          scene,
          use: 'chat',
          idempotencyKey: `proactive:${plan.id}`,
          countAsBackground: true,
        })
        .catch(() => null);
      if (image)
        link = {
          type: 'image',
          mediaId: image.mediaId,
          width: image.width,
          height: image.height,
          sizeBytes: image.sizeBytes,
        };
    }
    // 首条消息展示本次实际总费用（文字及已结算搜索/语音），不是再次向网关扣款。
    charge.chargedMicros = charged;
    try {
      const sent = await this.db.transaction(async (tx) => {
        await tx.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('ai_runtime:user:' || $1,0))",
          [ctx.userId],
        );
        if ((await this.accounts.getAccountStatus(ctx.userId, tx)) !== 'active') return null;
        const current = await this.contacts.getActiveContactEpoch(ctx.userId, plan.characterId, tx);
        if (current?.version !== epoch.version) return null;
        if (
          normalBrain.activitySources &&
          !(await this.brain.activityCurrent(plan.characterId, normalBrain.activitySources, tx))
        )
          return null;
        if (
          normalBrain.weiboSources &&
          !(await this.brain.weiboCurrent(
            ctx.userId,
            plan.characterId,
            normalBrain.weiboSources,
            tx,
          ))
        )
          return null;
        if (plan.sourceRef.startsWith('birthday:')) {
          const profile = await this.identity.getProfile(ctx.userId, tx);
          const now = this.clock.now();
          if (
            !profile ||
            localParts(now, profile.timeZone).date !== ctx.localDate ||
            !isBirthday(profile.birthday, ctx.localDate) ||
            !(await this.settings.reminderEnabled(tx, ctx.userId, plan.characterId)) ||
            (await reminderStatus(
              this.identity,
              this.db,
              ctx.userId,
              profile.timeZone,
              now,
              tx,
            )) !== 'allowed' ||
            !(await this.ecology.isActive(ctx.userId, plan.characterId, 'message', tx))
          )
            return null;
        }
        if (
          petVisit &&
          !(await this.petVisitAllowed(
            ctx.userId,
            plan.characterId,
            ctx.timeZone,
            petVisit.localDate,
            tx,
          ))
        )
          throw new Error('pet_visit_unavailable');
        // 生态动作不进旧的主动消息账本（P-03/P-04 与「未回复不再发」改由生态快照约束）。
        if (!eco)
          await this.quota.recordSent(
            ctx.userId,
            plan.characterId,
            plan.localDate,
            `proactive:${plan.id}`,
            plan.reason,
            tx,
            plan.isHoliday,
            FREQUENCY_LIMIT[settings.proactiveFrequency ?? 'medium'],
          );
        let firstId: string | null = null;
        if (voice) {
          const posted = await this.writer.postMessage(
            {
              conversationId: conversation.conversationId,
              senderParticipantId: participant.participantId,
              content: voice,
              idempotencyKey: `proactive:${plan.id}:voice`,
              expectedScope: conversation.contentScope,
              ...(charge.chargedMicros > 0 ? { charge } : {}),
            },
            tx,
          );
          if (!posted.ok) throw new Error(`post_failed:${posted.error}`);
          firstId = posted.value.messageId;
        }
        if (visitPet && visitText) {
          const posted = await this.writer.postMessage(
            {
              conversationId: conversation.conversationId,
              senderParticipantId: participant.participantId,
              content: {
                type: 'action_card',
                cardKind: 'pet_visit',
                text: visitText,
                actions: [{ actionId: 'visit', label: '去看看', style: 'primary' }],
                ref: { kind: 'pet', id: visitPet.petId },
              },
              idempotencyKey: `proactive:${plan.id}:pet_visit`,
              expectedScope: 'normal',
              expectedPetName: visitPet.name,
              ...(charge.chargedMicros > 0 ? { charge } : {}),
            },
            tx,
          );
          if (!posted.ok) throw new Error(`post_failed:${posted.error}`);
          firstId = posted.value.messageId;
        }
        for (let i = 0; i < (voice || visitPet ? 0 : bubbles.length); i++) {
          const posted = await this.writer.postMessage(
            {
              conversationId: conversation.conversationId,
              senderParticipantId: participant.participantId,
              content: { type: 'text', text: bubbles[i]! },
              idempotencyKey: `proactive:${plan.id}:${i}`,
              expectedScope: conversation.contentScope,
              ...(i === 0 && charge.chargedMicros > 0 ? { charge } : {}),
            },
            tx,
          );
          if (!posted.ok) throw new Error(`post_failed:${posted.error}`);
          firstId ??= posted.value.messageId;
        }
        for (let j = 0; j < formExtras.length; j++) {
          const posted = await this.writer.postMessage(
            {
              conversationId: conversation.conversationId,
              senderParticipantId: participant.participantId,
              content: formExtras[j]!,
              idempotencyKey: `proactive:${plan.id}:form:${j}`,
              expectedScope: conversation.contentScope,
            },
            tx,
          );
          if (!posted.ok && posted.error === 'ai_sticker_skipped') continue;
          if (!posted.ok) throw new Error(`post_failed:${posted.error}`);
          const extra = formExtras[j]!;
          if (extra.type === 'image' && extra.mediaId === photo?.offer.mediaId)
            sharedPhoto.messageId = posted.value.messageId;
        }
        if (link) {
          const posted = await this.writer.postMessage(
            {
              conversationId: conversation.conversationId,
              senderParticipantId: participant.participantId,
              content: link,
              idempotencyKey: `proactive:${plan.id}:link`,
              expectedScope: conversation.contentScope,
            },
            tx,
          );
          if (!posted.ok) throw new Error(`post_failed:${posted.error}`);
          if (petPhoto) photoMessageId = posted.value.messageId;
        }
        if (firstId)
          await this.episodes.record(tx, {
            userId: ctx.userId,
            characterId: plan.characterId,
            kind: 'proactive',
            sourceType: 'proactive',
            sourceId: plan.id,
            text: '我主动给你发了消息。',
            scope: adultUsed ? 'adult' : 'normal',
            epoch: epoch.version,
          });
        if (isPetProposal) {
          const posted = await this.writer.postMessage(
            {
              conversationId: conversation.conversationId,
              senderParticipantId: participant.participantId,
              content: {
                type: 'action_card',
                cardKind: 'pet_proposal',
                text: '要不要一起养一只？',
                actions: [{ actionId: 'go', label: '去看看', style: 'primary' }],
                ref: { kind: 'pet_proposal', id: plan.characterId },
              },
              idempotencyKey: `proactive:${plan.id}:pet_proposal`,
              expectedScope: conversation.contentScope,
            },
            tx,
          );
          if (!posted.ok) throw new Error(`post_failed:${posted.error}`);
          await tx.db
            .insert(petProposals)
            .values({
              userId: ctx.userId,
              characterId: plan.characterId,
              proposedAt: this.clock.now(),
              messageId: posted.value.messageId,
            })
            .onConflictDoNothing();
        }
        await tx.db
          .update(proactivePlans)
          .set({ status: 'sent', outcome: 'sent', messageId: firstId, updatedAt: this.clock.now() })
          .where(eq(proactivePlans.id, plan.id));
        if (eco?.retryableMessage && plan.retryCount && plan.sourceRef.startsWith('ecology:'))
          await tx.query(
            "UPDATE ai_runtime.ecology_runs SET status='done',outcome='sent_after_deferral',action_summary=$4,charged_micros=charged_micros+$5 WHERE id=$1 AND user_id=$2 AND character_id=$3 AND action_key='message' AND status='failed'",
            [
              plan.sourceRef.slice(8),
              plan.userId,
              plan.characterId,
              ecologyRunSummary('message'),
              charged,
            ],
          );
        await this.taskOutcomes?.record(
          {
            taskKey: modelTaskKey(plan.userId, 'proactive:' + plan.id),
            userId: plan.userId,
            purpose: care ? 'safety_followup' : 'proactive',
            reason: 'proactive_sent',
            state: 'delivered',
            usageRecordId: Id.safeParse(charge.usageRecordId).success ? charge.usageRecordId : null,
          },
          tx,
        );
        await this.audit.record(
          {
            module: 'ai_runtime',
            action: 'proactive.sent',
            actorType: 'system',
            actorId: ctx.userId,
            targetType: 'character',
            targetId: plan.characterId,
            details: { planId: plan.id, reason: plan.reason, sourceRef: plan.sourceRef },
          },
          tx,
        );
        return firstId;
      });
      if (!sent) return this.fail(plan, 'relationship_changed', charged);
      // T-20261103g：分享的素材照片存档（之后上下文看得到是哪条微博的图，这个用户不会再收到同一张）。
      if (sharedPhoto.messageId && photo)
        await this.mediaAi.rememberPhoto({
          userId: ctx.userId,
          conversationId: conversation.conversationId,
          messageId: sharedPhoto.messageId,
          offer: photo.offer,
        });
      if (petPhoto && link?.type === 'image')
        await this.album
          ?.addCharacterPhoto({
            userId: ctx.userId,
            characterId: plan.characterId,
            mediaId: link.mediaId,
            messageId: photoMessageId,
          })
          .catch(() => undefined);
      return { ok: true, chargedMicros: charged, messageId: sent };
    } catch (error) {
      return this.fail(
        plan,
        `send_rejected:${error instanceof Error ? error.message : 'unknown'}`.slice(0, 200),
        charged,
      );
    }
  }

  private async fail(plan: Plan, reason: string, chargedMicros = 0): Promise<SendOutcome> {
    try {
      await this.drop(plan, reason);
    } catch (error) {
      throw new ProactiveChargeError(reason, chargedMicros, error);
    }
    return { ok: false, reason, chargedMicros };
  }

  private async inActiveWindow(ctx: UserContext): Promise<boolean> {
    const since = shiftDate(ctx.localDate, -P06_LEARNING.lookbackDays);
    const rows = await this.db.db
      .select({ localDate: userChatActivity.localDate, hour: userChatActivity.hour })
      .from(userChatActivity)
      .where(
        and(
          eq(userChatActivity.userId, ctx.userId),
          gte(userChatActivity.localDate, since),
          lt(userChatActivity.localDate, ctx.localDate),
        ),
      );
    const learned = learnActiveHours(rows);
    if (learned) return learned.has(ctx.localHour);
    return (
      ctx.localHour >= P05_DEFAULT_WINDOW.startHour && ctx.localHour < P05_DEFAULT_WINDOW.endHour
    );
  }

  private async drop(plan: Plan, outcome: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const changed = await tx.db
        .update(proactivePlans)
        .set({ status: 'dropped', outcome, updatedAt: this.clock.now() })
        .where(
          and(
            eq(proactivePlans.id, plan.id),
            eq(proactivePlans.status, plan.status),
            eq(proactivePlans.retryCount, plan.retryCount),
          ),
        )
        .returning({ id: proactivePlans.id });
      if (
        changed.length &&
        (outcome.startsWith('model_') ||
          outcome === 'output_guard' ||
          outcome === 'relationship_changed' ||
          !!plan.retryReason)
      ) {
        const code = outcome.replace(/^model_/, '');
        const blocked = [
          'budget_exceeded',
          'insufficient_balance',
          'request_too_large',
          'content_rejected',
          'policy_denied',
          'model_not_allowed',
          'not_configured',
        ].includes(code);
        await this.taskOutcomes?.record(
          {
            taskKey: modelTaskKey(plan.userId, 'proactive:' + plan.id),
            userId: plan.userId,
            purpose: plan.reason === 'safety_follow_up' ? 'safety_followup' : 'proactive',
            state:
              plan.retryReason && !outcome.startsWith('model_') && outcome !== 'output_guard'
                ? 'cancelled'
                : blocked
                  ? 'blocked'
                  : outcome === 'output_guard'
                    ? 'filtered'
                    : outcome === 'relationship_changed'
                      ? 'cancelled'
                      : 'failed',
            reason: /^[a-z][a-z0-9_]{0,79}$/.test(code) ? code : 'provider_unavailable',
          },
          tx,
        );
      }
    });
  }

  private async deferPlan(plan: Plan, reason: string, epoch: string, timeZone: string) {
    const now = this.clock.now();
    const until =
      plan.retryUntil ??
      new Date(
        Math.min(
          nextLocalMidnight(now, timeZone).getTime(),
          now.getTime() + BACKGROUND_FRESHNESS_MS,
        ),
      );
    const count = plan.status === 'generating' ? plan.retryCount : Math.max(0, plan.retryCount - 1);
    const retry = backgroundRetry(reason, count, now, until);
    if (!retry) return false;
    return this.db.transaction(async (tx) => {
      const changed = await tx.db
        .update(proactivePlans)
        .set({
          status: 'planned',
          outcome: 'model_' + reason,
          retryCount: count + 1,
          retryReason: reason,
          retryUntil: until,
          retryEpoch: epoch,
          dueAt: retry.retryAt ?? until,
          updatedAt: now,
        })
        .where(
          and(
            eq(proactivePlans.id, plan.id),
            eq(proactivePlans.status, plan.status),
            eq(proactivePlans.retryCount, plan.retryCount),
          ),
        )
        .returning({ id: proactivePlans.id });
      if (!changed.length) return false;
      await this.taskOutcomes?.record(
        {
          taskKey: modelTaskKey(plan.userId, 'proactive:' + plan.id),
          userId: plan.userId,
          purpose: 'proactive',
          state: 'deferred',
          reason,
          retryAt: retry.retryAt?.toISOString(),
        },
        tx,
      );
      return true;
    });
  }

  private async expireRetries(userId?: string) {
    const due = await this.db.db
      .select()
      .from(proactivePlans)
      .where(
        and(
          eq(proactivePlans.status, 'planned'),
          sql`${proactivePlans.retryUntil} <= ${this.clock.now()}`,
          userId ? eq(proactivePlans.userId, userId) : undefined,
        ),
      )
      .limit(200);
    for (const plan of due) await this.drop(plan, 'expired');
  }

  private async dropWhere(where: ReturnType<typeof and>, outcome: string): Promise<void> {
    const pending = await this.db.db
      .select()
      .from(proactivePlans)
      .where(and(where, sql`${proactivePlans.retryReason} IS NOT NULL`));
    for (const plan of pending) await this.drop(plan, outcome);
    await this.db.db
      .update(proactivePlans)
      .set({ status: 'dropped', outcome, updatedAt: this.clock.now() })
      .where(and(where, sql`${proactivePlans.retryReason} IS NULL`));
  }

  // -------------------------------------------------------------------------
  // 清理（联系人彻底删除、账号注销）
  // -------------------------------------------------------------------------
  async purgePair(tx: DbTx, userId: string, characterId: string): Promise<void> {
    await tx.query(
      'DELETE FROM ai_runtime.pending_anniversary_letters WHERE user_id=$1 AND character_id=$2',
      [userId, characterId],
    );
    await tx.query(
      'DELETE FROM ai_runtime.character_self_reports WHERE user_id=$1 AND character_id=$2',
      [userId, characterId],
    );
    // v5 角色生态：运行记录与碎碎念、状态签名、角色开关。
    for (const table of ['ecology_runs', 'ecology_profiles', 'ecology_character_settings'])
      await tx.query(`DELETE FROM ai_runtime.${table} WHERE user_id=$1 AND character_id=$2`, [
        userId,
        characterId,
      ]);
    await tx.db
      .delete(proactivePlans)
      .where(and(eq(proactivePlans.userId, userId), eq(proactivePlans.characterId, characterId)));
  }
}
