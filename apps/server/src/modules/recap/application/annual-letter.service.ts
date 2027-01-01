/**
 * 微伴年度来信服务（2026-12）。
 *
 * 关键保证：
 * - 严格按 (userId, characterId, year) 隔离，DEK 信封加密的 AAD 绑定 (year, characterId, contactEpoch)；
 * - GET 状态严格只读：绝不触发生成、绝不调模型、绝不扣费；
 * - 拒绝（declined）是该年度该角色的终态：落库 status = 'declined' 并递增 version、清空 started_at，
 *   之后聊天页 showInChatPrompt = false，不再打扰，且任何迟到的旧生成任务都不能覆盖终态；
 * - 仅用户主动点按「一键给我写封信」后才推进生成；事务咨询锁 + request_key 持久去重保证同一请求键
 *   （含失败后重放）绝不重复执行；平台承担，技术失败退避排队，成功或拒绝后停止；
 * - 生成写回前与历史展示/预览前保守重检所有证据（撤回、隐藏、清空、删除记忆/经历、接触重置、拦截表），
 *   任意边界查询异常一律保守阻断，撤回事件同步失效受影响的来信；
 * - 写回与删除全部使用严格 CAS 条件（status='generating'、attempt_count、contact_epoch、version、started_at），
 *   仅在更新行数 > 0 时才发出同步通知；
 * - 重置角色 / 彻底删除角色 / 注销账号均彻底清理年度来信数据。
 */
import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import {
  AnnualLetter,
  AnnualLetterStateResponse,
  DismissAnnualLetterBody,
  Id,
  RequestAnnualLetterBody,
  microsToPoints,
  type AnnualLetterEvidenceProvenance,
  type AnnualLetterFailureCode,
  type AnnualLetterHistoryItem,
  type AnnualLetterRelationshipSpan,
  type AnnualLetterWriterPort,
  type ContactsReadPort,
  type IdentityAccountStatusPort,
  type IdentityReadPort,
  type IdentityRegistrationReadPort,
  type SyncPort,
  type Tx,
} from '@weiban/contracts';
import {
  AppError,
  CHARACTER_PURGE_REGISTRY,
  CLOCK,
  DATABASE,
  ENVELOPE_CRYPTO,
  EVENT_BUS,
  LOGGER,
  newId,
  parseContract,
  type CharacterPurgeRegistry,
  type Clock,
  type Database,
  type DbTx,
  type EnvelopeCrypto,
  type EventBus,
  type Logger,
} from '../../../platform/index.js';
import { CONTACTS_READ_PORT } from '../../contacts/index.js';
import {
  IDENTITY_ACCOUNT_STATUS_PORT,
  IDENTITY_READ_PORT,
  IDENTITY_REGISTRATION_READ_PORT,
} from '../../identity/index.js';
import { SYNC_PORT } from '../../realtime/index.js';
import {
  isGeneratingStale,
  isRegisteredOverOneCalendarMonth,
  mapWriteErrorToFailure,
  previewFromBody,
  resolveAnnualLetterWindow,
} from '../domain/annual-letter-rules.js';
import { RECAP_ANNUAL_LETTER_WRITER } from '../tokens.js';

interface AnnualLetterPayload {
  version: 1 | 2;
  year: number;
  characterId: string;
  characterName: string;
  body: string;
  windowStart: string;
  windowEnd: string;
  timeZone: string;
  cutoffNote: string;
  relationshipSpan: AnnualLetterRelationshipSpan;
  evidenceSummary: {
    activeDays: number;
    monthCount: number;
    fragmentCount: number;
  };
  evidenceProvenance?: AnnualLetterEvidenceProvenance;
}

interface AnnualLetterRow {
  id: string;
  user_id: string;
  character_id: string;
  year: number;
  contact_epoch: string;
  conversation_id: string | null;
  status: 'declined' | 'generating' | 'ready' | 'failed';
  attempt_count: number;
  request_key: string | null;
  request_keys: string[];
  payload_ciphertext: Buffer | null;
  usage_record_id: string | null;
  charged_micros: string | number | null;
  model_key: string | null;
  failure_code: string | null;
  failure_message: string | null;
  started_at: Date | null;
  generated_at: Date | null;
  declined_at: Date | null;
  read_at: Date | null;
  created_at: Date;
  updated_at: Date;
  version: number;
}

const SELECT_COLS = `
  id::text AS id,
  user_id::text AS user_id,
  character_id::text AS character_id,
  year,
  contact_epoch::text AS contact_epoch,
  conversation_id::text AS conversation_id,
  status,
  attempt_count,
  request_key::text AS request_key, request_keys,
  payload_ciphertext,
  usage_record_id::text AS usage_record_id,
  charged_micros,
  model_key,
  failure_code,
  failure_message,
  started_at,
  generated_at,
  declined_at,
  read_at,
  created_at,
  updated_at,
  version
`;

@Injectable()
export class AnnualLetterService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENVELOPE_CRYPTO) private readonly crypto: EnvelopeCrypto,
    @Inject(IDENTITY_READ_PORT) private readonly identity: IdentityReadPort,
    @Inject(IDENTITY_ACCOUNT_STATUS_PORT) private readonly accounts: IdentityAccountStatusPort,
    @Inject(IDENTITY_REGISTRATION_READ_PORT)
    private readonly registration: IdentityRegistrationReadPort,
    @Inject(CONTACTS_READ_PORT) private readonly contacts: ContactsReadPort,
    @Inject(LOGGER) private readonly logger: Logger,
    @Optional() @Inject(EVENT_BUS) private readonly bus?: EventBus,
    @Optional()
    @Inject(CHARACTER_PURGE_REGISTRY)
    private readonly purgeRegistry?: CharacterPurgeRegistry,
    @Optional() @Inject(SYNC_PORT) private readonly sync?: SyncPort,
    @Optional()
    @Inject(RECAP_ANNUAL_LETTER_WRITER)
    private readonly writer?: AnnualLetterWriterPort,
  ) {}

  async onModuleInit(): Promise<void> {
    this.purgeRegistry?.register({
      module: 'recap',
      purge: async (tx, characterId) => {
        await tx.query('DELETE FROM recap.annual_letters WHERE character_id = $1::uuid', [
          characterId,
        ]);
      },
    });
    this.bus?.subscribe({
      consumer: 'recap.annual_letter_contact_reset',
      eventType: 'contacts.contact_reset',
      handle: async (event, tx) => {
        await this.purgeCharacterForUser(event.payload.userId, event.payload.characterId, tx);
      },
    });
    this.bus?.subscribe({
      consumer: 'recap.annual_letter_contact_purged',
      eventType: 'contacts.contact_purged',
      handle: async (event, tx) => {
        await this.purgeCharacterForUser(event.payload.userId, event.payload.characterId, tx);
      },
    });
    this.bus?.subscribe({
      consumer: 'recap.annual_letter_message_recalled',
      eventType: 'chat.message_recalled',
      handle: async (event, tx) => {
        await this.invalidateOnMessageRecalled(
          event.payload.conversationId,
          event.payload.messageId,
          tx,
        );
      },
    });
  }

  /**
   * 收到消息撤回事件时，立即核对并失效引用该消息的已生成年度来信，确保撤回后不再展示或出现在历史预览。
   */
  async invalidateOnMessageRecalled(
    conversationId: string,
    messageId: string,
    tx?: DbTx,
  ): Promise<number> {
    parseContract(Id, conversationId);
    parseContract(Id, messageId);
    const runner = tx ?? this.db;
    const { rows } = await runner.query<AnnualLetterRow>(
      `SELECT ${SELECT_COLS}
         FROM recap.annual_letters
        WHERE conversation_id = $1::uuid
          AND status = 'ready'`,
      [conversationId],
    );
    let invalidated = 0;
    for (const row of rows) {
      let shouldDelete = false;
      if (!row.payload_ciphertext) {
        shouldDelete = true;
      } else {
        const opened = await this.openRawPayload(row.user_id, row).catch(() => null);
        if (!opened?.evidenceProvenance) {
          shouldDelete = true;
        } else if (opened.evidenceProvenance.messageIds.includes(messageId)) {
          shouldDelete = true;
        }
      }
      if (!shouldDelete) continue;
      const res = await runner.query(
        `DELETE FROM recap.annual_letters
          WHERE id = $1::uuid AND status = 'ready' AND version = $2::int`,
        [row.id, row.version],
      );
      if ((res.rowCount ?? 0) > 0) {
        invalidated += 1;
        if (tx) await this.notifyChanged(tx, row.user_id, row.character_id, row.id);
      }
    }
    return invalidated;
  }

  /**
   * 查询单个角色的年度来信状态、角色口吻邀请、费用说明与往年历史。
   * 严格只读：绝不调用生成模型、绝不扣费；所有历史预览与当前正文均经实时证据复核后才展示。
   */
  async getState(userId: string, characterId: string): Promise<AnnualLetterStateResponse> {
    parseContract(Id, userId);
    parseContract(Id, characterId);
    const now = this.clock.now();
    const [profile, registeredAtIso] = await Promise.all([
      this.identity.getProfile(userId),
      this.registration.getRegisteredAt(userId),
    ]);
    const window = resolveAnnualLetterWindow(now, profile?.timeZone, registeredAtIso);

    const { rows } = await this.db.query<AnnualLetterRow>(
      `SELECT ${SELECT_COLS}
         FROM recap.annual_letters
        WHERE user_id = $1::uuid AND character_id = $2::uuid
        ORDER BY year DESC`,
      [userId, characterId],
    );

    const pastLetters: AnnualLetterHistoryItem[] = [];
    let currentLetter: AnnualLetter | null = null;
    let currentRowInvalidated = false;
    let currentRowCheckError = false;

    for (const row of rows) {
      if (row.status !== 'ready' || !row.payload_ciphertext) continue;
      const verified = await this.openAndVerifyLetter(userId, row);
      if (verified.kind !== 'valid') {
        if (row.year === window.targetYear) {
          if (verified.kind === 'revoked') currentRowInvalidated = true;
          else currentRowCheckError = true;
        }
        continue;
      }
      pastLetters.push({
        letterId: verified.letter.letterId,
        year: verified.letter.year,
        characterId: verified.letter.characterId,
        characterName: verified.letter.characterName,
        preview: previewFromBody(verified.letter.body),
        relationshipSpan: verified.letter.relationshipSpan,
        generatedAt: verified.letter.generatedAt,
        readAt: verified.letter.readAt,
      });
      if (row.year === window.targetYear) currentLetter = verified.letter;
    }

    const currentRow = currentRowInvalidated
      ? null
      : (rows.find((row) => row.year === window.targetYear) ?? null);

    // 已经生成且通过实时证据核验的本年度来信：本人可读（即使会员之后到期或窗口关闭）。
    if (currentLetter) {
      return AnnualLetterStateResponse.parse({
        characterId,
        targetYear: window.targetYear,
        timeZone: window.timeZone,
        windowOpen: window.windowOpen,
        status: 'ready',
        eligibilityReason: 'ok',
        showInChatPrompt: currentLetter.readAt === null,
        invitation: null,
        currentLetter,
        failure: null,
        pastLetters,
        cost: null,
      });
    }

    // 已经生成但本次核验遇到暂态异常：保守隐藏正文且不诱发重复生成。
    if (currentRowCheckError) {
      return AnnualLetterStateResponse.parse({
        characterId,
        targetYear: window.targetYear,
        timeZone: window.timeZone,
        windowOpen: window.windowOpen,
        status: 'unavailable',
        eligibilityReason: 'writer_unavailable',
        showInChatPrompt: false,
        invitation: null,
        currentLetter: null,
        failure: null,
        pastLetters,
        cost: null,
      });
    }

    // 拒绝是本年度该角色的终态：不再弹出邀请、不允许重新发起写信。
    if (currentRow?.status === 'declined') {
      return AnnualLetterStateResponse.parse({
        characterId,
        targetYear: window.targetYear,
        timeZone: window.timeZone,
        windowOpen: window.windowOpen,
        status: 'declined',
        eligibilityReason: 'ok',
        showInChatPrompt: false,
        invitation: null,
        currentLetter: null,
        failure: null,
        pastLetters,
        cost: null,
      });
    }

    // 正在生成中且未超时：聊天页显示进度条，防止重复发起。
    if (currentRow?.status === 'generating' && !isGeneratingStale(currentRow.started_at, now)) {
      return AnnualLetterStateResponse.parse({
        characterId,
        targetYear: window.targetYear,
        timeZone: window.timeZone,
        windowOpen: window.windowOpen,
        status: 'generating',
        eligibilityReason: 'ok',
        showInChatPrompt: true,
        invitation: null,
        currentLetter: null,
        failure: null,
        pastLetters,
        cost: null,
      });
    }

    const contact = await this.contacts.getActiveContact(userId, characterId);
    if (!contact) {
      return AnnualLetterStateResponse.parse({
        characterId,
        targetYear: window.targetYear,
        timeZone: window.timeZone,
        windowOpen: window.windowOpen,
        status: 'unavailable',
        eligibilityReason: 'contact_inactive',
        showInChatPrompt: false,
        invitation: null,
        currentLetter: null,
        failure: null,
        pastLetters,
        cost: null,
      });
    }

    if (!window.windowOpen) {
      return AnnualLetterStateResponse.parse({
        characterId,
        targetYear: window.targetYear,
        timeZone: window.timeZone,
        windowOpen: false,
        status: 'unavailable',
        eligibilityReason: 'outside_season',
        showInChatPrompt: false,
        invitation: null,
        currentLetter: null,
        failure: null,
        pastLetters,
        cost: null,
      });
    }

    if (
      !isRegisteredOverOneCalendarMonth(registeredAtIso, now, window.timeZone) ||
      window.windowEnd.getTime() <= window.windowStart.getTime()
    ) {
      return AnnualLetterStateResponse.parse({
        characterId,
        targetYear: window.targetYear,
        timeZone: window.timeZone,
        windowOpen: true,
        status: 'unavailable',
        eligibilityReason: 'registration_too_recent',
        showInChatPrompt: false,
        invitation: null,
        currentLetter: null,
        failure: null,
        pastLetters,
        cost: null,
      });
    }

    if (!this.writer) {
      return AnnualLetterStateResponse.parse({
        characterId,
        targetYear: window.targetYear,
        timeZone: window.timeZone,
        windowOpen: true,
        status: 'unavailable',
        eligibilityReason: 'writer_unavailable',
        showInChatPrompt: false,
        invitation: null,
        currentLetter: null,
        failure: null,
        pastLetters,
        cost: null,
      });
    }

    const prepared = await this.writer.prepareInvitation({
      userId,
      characterId,
      year: window.targetYear,
      timeZone: window.timeZone,
      windowStartIso: window.windowStart.toISOString(),
      windowEndIso: window.windowEnd.toISOString(),
    });

    if (!prepared || !prepared.hasGroundedHistory || !prepared.invitation) {
      return AnnualLetterStateResponse.parse({
        characterId,
        targetYear: window.targetYear,
        timeZone: window.timeZone,
        windowOpen: true,
        status: 'unavailable',
        eligibilityReason: 'insufficient_history',
        showInChatPrompt: false,
        invitation: null,
        currentLetter: null,
        failure: null,
        pastLetters,
        cost: prepared?.cost ?? null,
      });
    }

    if (!prepared.modelConfigured) {
      return AnnualLetterStateResponse.parse({
        characterId,
        targetYear: window.targetYear,
        timeZone: window.timeZone,
        windowOpen: true,
        status: 'unavailable',
        eligibilityReason: 'model_not_configured',
        showInChatPrompt: false,
        invitation: null,
        currentLetter: null,
        failure: null,
        pastLetters,
        cost: prepared.cost,
      });
    }
    const eligibilityReason = 'ok';

    // 失败或上次生成异常超时，旧版本用尽次数的请求同样可以重试。
    if (
      currentRow?.status === 'failed' ||
      (currentRow?.status === 'generating' && isGeneratingStale(currentRow.started_at, now))
    ) {
      const legacy = currentRow.failure_code === 'attempt_limit_reached';
      const failureCode = (
        legacy ? 'provider_unavailable' : (currentRow.failure_code ?? 'unknown')
      ) as AnnualLetterFailureCode;
      const fallback = mapWriteErrorToFailure(failureCode);
      const isTimeout = currentRow.status === 'generating';
      return AnnualLetterStateResponse.parse({
        characterId,
        targetYear: window.targetYear,
        timeZone: window.timeZone,
        windowOpen: true,
        status: 'failed',
        eligibilityReason,
        showInChatPrompt: true,
        invitation: prepared.invitation,
        currentLetter: null,
        failure: {
          code: isTimeout ? 'provider_unavailable' : failureCode,
          message: legacy
            ? fallback.message
            : isTimeout
              ? '上次写信意外中断，本次未保存成品且未扣费，你可以重新发起一次。'
              : (currentRow.failure_message ?? fallback.message),
          retryable: isTimeout || fallback.retryable,
          failedAt: currentRow.updated_at.toISOString(),
        },
        pastLetters,
        cost: prepared.cost,
      });
    }

    return AnnualLetterStateResponse.parse({
      characterId,
      targetYear: window.targetYear,
      timeZone: window.timeZone,
      windowOpen: true,
      status: 'invited',
      eligibilityReason,
      showInChatPrompt: true,
      invitation: prepared.invitation,
      currentLetter: null,
      failure: null,
      pastLetters,
      cost: prepared.cost,
    });
  }

  /** 只接续已经主动请求过的行。取出时先短租，掉线可恢复，写信时不持有表锁。 */
  async retryPending(): Promise<void> {
    const now = this.clock.now();
    const { rows } = await this.db.query<
      Pick<
        AnnualLetterRow,
        'id' | 'user_id' | 'character_id' | 'year' | 'version' | 'contact_epoch' | 'conversation_id'
      >
    >(
      `WITH due AS (
         SELECT id FROM recap.annual_letters
          WHERE status IN ('failed','generating') AND request_key IS NOT NULL AND retry_at <= $1
            AND year BETWEEN $2::int-1 AND $2::int
          ORDER BY retry_at,id LIMIT 4 FOR UPDATE SKIP LOCKED
       )
       UPDATE recap.annual_letters AS l
          SET retry_at=$1::timestamptz + interval '10 minutes'
         FROM due WHERE due.id=l.id
        RETURNING l.id,l.user_id,l.character_id,l.year,l.version,l.contact_epoch,l.conversation_id`,
      [now, now.getUTCFullYear()],
    );
    // 避免把免费聊天的全部并发都占住。锁定后仍须逐封重新检查授权、会话、年份与版本。
    for (const entry of rows) {
      try {
        await this.requestLetter(
          entry.user_id,
          entry.character_id,
          { year: entry.year, clientRequestId: newId() },
          entry,
        );
      } catch (error) {
        // 撤回、过季、封禁等情况不得改用其他用户或角色的资料重试。
        if (!(error instanceof AppError))
          this.logger.warn({ year: entry.year }, '年度来信补写暂时未完成');
      }
    }
  }

  /**
   * 仅响应用户主动发起的写信请求，或继续尚未完成的请求。
   * - 同一 clientRequestId 持久去重（即使上次失败，重放同键也不会再次调用模型）；
   * - 拒绝（declined）是终态，不再重新开启；
   * - 技术故障和预算不足按退避时间重排，终态不再写作；
   * - 写回前重检证据与租约期限，严格 CAS 写回并仅在更新成功时通知。
   */
  async requestLetter(
    userId: string,
    characterId: string,
    rawBody: unknown,
    retry?: Pick<AnnualLetterRow, 'id' | 'version' | 'contact_epoch' | 'conversation_id'>,
  ): Promise<AnnualLetterStateResponse> {
    parseContract(Id, userId);
    parseContract(Id, characterId);
    const body = parseContract(RequestAnnualLetterBody, rawBody);

    const status = await this.accounts.getAccountStatus(userId);
    if (status !== 'active') throw new AppError('unauthenticated', '账号不可用');
    if (await this.accounts.isBanned?.(userId)) {
      throw new AppError('forbidden', '当前账号暂时无法发起写信');
    }

    const [profile, registeredAtIso] = await Promise.all([
      this.identity.getProfile(userId),
      this.registration.getRegisteredAt(userId),
    ]);
    const now = this.clock.now();
    const window = resolveAnnualLetterWindow(now, profile?.timeZone, registeredAtIso);

    // 若目标年度已经有写好且仍通过复核的信，幂等直接返回。
    const requestedYear = body.year ?? window.targetYear;
    const { rows: existingReady } = await this.db.query<AnnualLetterRow>(
      `SELECT ${SELECT_COLS}
         FROM recap.annual_letters
        WHERE user_id = $1::uuid AND character_id = $2::uuid AND year = $3::int AND status = 'ready'
        LIMIT 1`,
      [userId, characterId, requestedYear],
    );
    if (existingReady.length) {
      const check = await this.openAndVerifyLetter(userId, existingReady[0]!);
      if (check.kind === 'valid' || check.kind === 'error') {
        return this.getState(userId, characterId);
      }
      // 若原信因证据撤回刚被清理，则继续按正常流程重新判定窗口与资格。
    }

    if (!window.windowOpen || requestedYear !== window.targetYear) {
      throw new AppError('bad_request', '当前不在该年度来信的开放时间窗口内');
    }

    const contact = await this.contacts.getActiveContact(userId, characterId);
    const epoch = await this.contacts.getActiveContactEpoch(userId, characterId);
    if (!contact?.conversationId || !epoch) {
      throw new AppError('not_found', '该角色不在你的好友列表中');
    }

    if (
      !isRegisteredOverOneCalendarMonth(registeredAtIso, now, window.timeZone) ||
      window.windowEnd.getTime() <= window.windowStart.getTime()
    ) {
      throw new AppError('forbidden', '注册超过一个月后就能免费写年度来信', {
        details: { requirement: 'registered_over_one_calendar_month' },
      });
    }

    if (!this.writer) {
      throw new AppError('service_unavailable', '年度来信写作服务尚未就绪');
    }

    // 不能相信先前页面上的邀请。预约次数之前，重新用当前平台配置检查可写性。
    const prepared = await this.writer.prepareInvitation({
      userId,
      characterId,
      year: window.targetYear,
      timeZone: window.timeZone,
      windowStartIso: window.windowStart.toISOString(),
      windowEndIso: window.windowEnd.toISOString(),
    });
    if (!prepared?.modelConfigured || !prepared.hasGroundedHistory || !prepared.invitation)
      return this.getState(userId, characterId);

    // 第一段事务：咨询锁串行化并做幂等/终态/重试版本检查后占位 generating。
    const claim = await this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `recap:annual-letter:${userId}:${characterId}:${window.targetYear}`,
      ]);
      const { rows } = await tx.query<AnnualLetterRow>(
        `SELECT ${SELECT_COLS}
           FROM recap.annual_letters
          WHERE user_id = $1::uuid AND character_id = $2::uuid AND year = $3::int
          FOR UPDATE`,
        [userId, characterId, window.targetYear],
      );
      const current = rows[0];
      if (
        retry &&
        (!current ||
          current.id !== retry.id ||
          current.version !== retry.version ||
          current.contact_epoch !== retry.contact_epoch ||
          current.conversation_id !== retry.conversation_id ||
          epoch.version !== retry.contact_epoch ||
          contact.conversationId !== retry.conversation_id ||
          !['failed', 'generating'].includes(current.status))
      )
        return { kind: 'superseded' as const };
      if (current?.status === 'ready') {
        return { kind: 'already_ready' as const };
      }
      // 拒绝是该年度终态，不覆盖也不再重启。
      if (current?.status === 'declined') {
        return { kind: 'already_declined' as const };
      }
      // 同一 clientRequestId 持久去重：失败后重放同一请求键绝不重复触发写作。
      if (
        current &&
        (current.request_key === body.clientRequestId ||
          current.request_keys.includes(body.clientRequestId))
      ) {
        return { kind: 'idempotent_replay' as const };
      }
      if (current?.status === 'generating' && !isGeneratingStale(current.started_at, now)) {
        return { kind: 'already_generating' as const };
      }
      const attempt = (current?.attempt_count ?? 0) + 1;
      const nextVersion = (current?.version ?? 0) + 1;
      const letterId = current?.id ?? newId();
      if (current) {
        await tx.query(
          `UPDATE recap.annual_letters
              SET contact_epoch = $2::uuid,
                  conversation_id = $3::uuid,
                  status = 'generating',
                  attempt_count = $4::int,
                  request_key = $5::uuid,
                  request_keys = CASE WHEN $9::boolean THEN request_keys ELSE array_append(request_keys, $5::uuid) END,
                  retry_at = $6::timestamptz + interval '3 minutes',
                  failure_code = NULL,
                  failure_message = NULL,
                  declined_at = NULL,
                  started_at = $6::timestamptz,
                  updated_at = $6::timestamptz,
                  version = $7::int
            WHERE id = $1::uuid AND version = $8::int`,
          [
            letterId,
            epoch.version,
            contact.conversationId,
            attempt,
            body.clientRequestId,
            now,
            nextVersion,
            current.version,
            !!retry,
          ],
        );
      } else {
        await tx.query(
          `INSERT INTO recap.annual_letters
             (id, user_id, character_id, year, contact_epoch, conversation_id, status,
              attempt_count, request_key, request_keys, started_at, created_at, updated_at, version, retry_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::int, $5::uuid, $6::uuid, 'generating',
                   $7::int, $8::uuid, ARRAY[$8::uuid], $9::timestamptz, $9::timestamptz, $9::timestamptz, 1, $9::timestamptz + interval '3 minutes')`,
          [
            letterId,
            userId,
            characterId,
            window.targetYear,
            epoch.version,
            contact.conversationId,
            attempt,
            body.clientRequestId,
            now,
          ],
        );
      }
      return {
        kind: 'claimed' as const,
        letterId,
        attempt,
        contactEpoch: epoch.version,
        conversationId: contact.conversationId,
        version: nextVersion,
        startedAt: now,
      };
    });

    if (claim.kind !== 'claimed') {
      return this.getState(userId, characterId);
    }

    // 事务外调用写作器（调用模型网关时绝不占用数据库锁）。
    const idempotencyKey = `annual-letter:${userId}:${characterId}:${window.targetYear}:v${claim.attempt}:${claim.letterId}:${claim.version}`;
    let written: Awaited<ReturnType<AnnualLetterWriterPort['writeAnnualLetter']>>;
    try {
      written = await this.writer.writeAnnualLetter({
        userId,
        characterId,
        year: window.targetYear,
        timeZone: window.timeZone,
        windowStartIso: window.windowStart.toISOString(),
        windowEndIso: window.windowEnd.toISOString(),
        contactEpoch: claim.contactEpoch,
        idempotencyKey,
        cutoffNote: window.cutoffNote,
      });
    } catch (error) {
      this.logger.warn({ err: error, year: window.targetYear }, '年度来信：写作调用发生未捕获异常');
      written = {
        ok: false,
        error: 'unknown',
        message: '这次没能顺利写完，本次未扣费，你可以稍后重试。',
      };
    }

    // 第二段事务：落盘前核验租约、接触版本与证据有效性；全部写回走严格 CAS 并在更新行数 > 0 时才通知。
    const finishedAt = this.clock.now();
    if (written.ok) {
      // 租约已过期的迟到结果绝不覆盖现有状态（例如用户已在超时后拒绝或发起新尝试）。
      if (isGeneratingStale(claim.startedAt, finishedAt)) {
        return this.getState(userId, characterId);
      }

      // 落盘前再次核验接触版本与所有支撑证据未被撤回/删除/拦截。
      const liveEpoch = await this.contacts
        .getActiveContactEpoch(userId, characterId)
        .catch(() => null);
      const provenance = written.value.evidenceProvenance;
      const recheck =
        liveEpoch?.version === claim.contactEpoch &&
        provenance &&
        provenance.conversationId === claim.conversationId &&
        provenance.messageIds.length > 0
          ? await this.writer.verifyEvidence({
              userId,
              characterId,
              contactEpoch: claim.contactEpoch,
              conversationId: provenance.conversationId,
              windowStartIso: window.windowStart.toISOString(),
              windowEndIso: window.windowEnd.toISOString(),
              messageIds: provenance.messageIds,
              memoryIds: provenance.memoryIds,
              episodeIds: provenance.episodeIds,
            })
          : { status: 'revoked' as const, reason: 'epoch_or_provenance_invalid' };

      if (recheck.status !== 'valid') {
        const mapped = mapWriteErrorToFailure(
          recheck.status === 'revoked' ? 'evidence_revoked' : 'provider_unavailable',
        );
        await this.commitFailureCas(
          claim,
          mapped.code,
          mapped.message,
          finishedAt,
          userId,
          characterId,
        );
        return this.getState(userId, characterId);
      }

      const payload: AnnualLetterPayload = {
        version: 2,
        year: window.targetYear,
        characterId,
        characterName: written.value.characterName,
        body: written.value.body,
        windowStart: window.windowStart.toISOString(),
        windowEnd: window.windowEnd.toISOString(),
        timeZone: window.timeZone,
        cutoffNote: window.cutoffNote,
        relationshipSpan: written.value.relationshipSpan,
        evidenceSummary: written.value.evidenceSummary,
        evidenceProvenance: provenance,
      };
      const sealed = await this.crypto.seal(
        userId,
        this.aad(window.targetYear, characterId, claim.contactEpoch),
        JSON.stringify(payload),
      );

      await this.db.transaction(async (tx) => {
        const res = await tx.query(
          `UPDATE recap.annual_letters
              SET status = 'ready', retry_at=NULL,
                  conversation_id = $6::uuid,
                  payload_ciphertext = $7::bytea,
                  usage_record_id = $8::uuid,
                  charged_micros = $9::bigint,
                  model_key = $10::text,
                  failure_code = NULL,
                  failure_message = NULL,
                  generated_at = $11::timestamptz,
                  updated_at = $11::timestamptz,
                  version = version + 1
            WHERE id = $1::uuid
              AND status = 'generating'
              AND attempt_count = $2::int
              AND contact_epoch = $3::uuid
              AND version = $4::int
              AND started_at = $5::timestamptz`,
          [
            claim.letterId,
            claim.attempt,
            claim.contactEpoch,
            claim.version,
            claim.startedAt,
            claim.conversationId,
            sealed,
            written.value.usageRecordId || null,
            written.value.chargedMicros,
            written.value.modelKey,
            finishedAt,
          ],
        );
        if ((res.rowCount ?? 0) > 0) {
          await this.notifyChanged(tx, userId, characterId, claim.letterId);
        }
      });
    } else if (written.error === 'not_configured' || written.error === 'insufficient_balance') {
      // 预检后平台撤下配置或拒绝预算时，没有发出模型请求，释放本次名额。
      // 保留旧请求的去重信息和拒收状态；预算恢复或免费线路恢复后继续。
      const failure = mapWriteErrorToFailure(written.error);
      await this.db.transaction(async (tx) => {
        const res = await tx.query(
          `UPDATE recap.annual_letters SET status='failed', attempt_count=attempt_count-1,
           request_keys=array_remove(request_keys,request_key),failure_code=$6,failure_message=$7,
           retry_round=retry_round+1,
           retry_at=$8::timestamptz + make_interval(mins => least(180, 5*(1 << least(retry_round,6)))),
           updated_at=$8,version=version+1
           WHERE id=$1 AND status='generating' AND attempt_count=$2 AND contact_epoch=$3
             AND version=$4 AND started_at=$5`,
          [
            claim.letterId,
            claim.attempt,
            claim.contactEpoch,
            claim.version,
            claim.startedAt,
            failure.code,
            failure.message,
            finishedAt,
          ],
        );
        if (res.rowCount) await this.notifyChanged(tx, userId, characterId, claim.letterId);
      });
    } else if (written.error === 'insufficient_history') {
      if (claim.attempt === 1) {
        await this.db.query(
          `DELETE FROM recap.annual_letters
            WHERE id = $1::uuid
              AND status = 'generating'
              AND attempt_count = $2::int
              AND contact_epoch = $3::uuid
              AND version = $4::int
              AND started_at = $5::timestamptz`,
          [claim.letterId, claim.attempt, claim.contactEpoch, claim.version, claim.startedAt],
        );
      } else {
        await this.commitFailureCas(
          claim,
          'evidence_revoked',
          written.message ?? '本年度暂无可验证的可见聊天记录',
          finishedAt,
          userId,
          characterId,
        );
      }
      throw new AppError('bad_request', written.message ?? '本年度还没有足够的可见聊天记录');
    } else if (written.error === 'contact_inactive') {
      await this.db.query(
        `DELETE FROM recap.annual_letters
          WHERE id = $1::uuid
            AND status = 'generating'
            AND attempt_count = $2::int
            AND contact_epoch = $3::uuid
            AND version = $4::int
            AND started_at = $5::timestamptz`,
        [claim.letterId, claim.attempt, claim.contactEpoch, claim.version, claim.startedAt],
      );
      throw new AppError('not_found', '该角色不在你的好友列表中');
    } else {
      const mapped = mapWriteErrorToFailure(written.error);
      await this.commitFailureCas(
        claim,
        mapped.code,
        mapped.message,
        finishedAt,
        userId,
        characterId,
      );
    }

    return this.getState(userId, characterId);
  }

  /**
   * 拒绝本年度该角色的邀请（终态、幂等）：记录 declined 并推进 version、清空 started_at，
   * 使任何滞留或超时的旧生成任务彻底失效且无法回写；不会覆盖已经写好或仍在正常租约内生成的来信。
   */
  async dismissInvitation(
    userId: string,
    characterId: string,
    rawBody: unknown,
  ): Promise<AnnualLetterStateResponse> {
    parseContract(Id, userId);
    parseContract(Id, characterId);
    const body = parseContract(DismissAnnualLetterBody, rawBody ?? {});
    const [profile, registeredAtIso] = await Promise.all([
      this.identity.getProfile(userId),
      this.registration.getRegisteredAt(userId),
    ]);
    const now = this.clock.now();
    const window = resolveAnnualLetterWindow(now, profile?.timeZone, registeredAtIso);
    const year = body.year ?? window.targetYear;
    if (
      !window.windowOpen ||
      year !== window.targetYear ||
      !isRegisteredOverOneCalendarMonth(registeredAtIso, now, window.timeZone)
    ) {
      return this.getState(userId, characterId);
    }
    const contact = await this.contacts.getActiveContact(userId, characterId);
    const epoch = await this.contacts.getActiveContactEpoch(userId, characterId);
    if (!epoch) return this.getState(userId, characterId);

    await this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `recap:annual-letter:${userId}:${characterId}:${year}`,
      ]);
      const { rows } = await tx.query<AnnualLetterRow>(
        `SELECT ${SELECT_COLS}
           FROM recap.annual_letters
          WHERE user_id = $1::uuid AND character_id = $2::uuid AND year = $3::int
          FOR UPDATE`,
        [userId, characterId, year],
      );
      const current = rows[0];
      if (current?.status === 'ready' || current?.status === 'declined') return;
      if (current?.status === 'generating' && !isGeneratingStale(current.started_at, now)) return;
      if (current) {
        const res = await tx.query(
          `UPDATE recap.annual_letters
              SET status = 'declined', retry_at=NULL,
                  declined_at = $2::timestamptz,
                  started_at = NULL,
                  failure_code = NULL,
                  failure_message = NULL,
                  updated_at = $2::timestamptz,
                  version = version + 1
            WHERE id = $1::uuid AND version = $3::int`,
          [current.id, now, current.version],
        );
        if ((res.rowCount ?? 0) > 0) {
          await this.notifyChanged(tx, userId, characterId, null);
        }
      } else {
        await tx.query(
          `INSERT INTO recap.annual_letters
             (id, user_id, character_id, year, contact_epoch, conversation_id, status,
              attempt_count, declined_at, created_at, updated_at, version)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::int, $5::uuid, $6::uuid, 'declined', 0,
                   $7::timestamptz, $7::timestamptz, $7::timestamptz, 1)`,
          [newId(), userId, characterId, year, epoch.version, contact?.conversationId ?? null, now],
        );
        await this.notifyChanged(tx, userId, characterId, null);
      }
    });

    return this.getState(userId, characterId);
  }

  /** 按 ID 读取本人与该角色的年度来信正文（含往年历史，不要求当前会员有效；展示前必须通过证据复核）。 */
  async getLetter(userId: string, characterId: string, letterId: string): Promise<AnnualLetter> {
    parseContract(Id, userId);
    parseContract(Id, characterId);
    parseContract(Id, letterId);
    const { rows } = await this.db.query<AnnualLetterRow>(
      `SELECT ${SELECT_COLS}
         FROM recap.annual_letters
        WHERE id = $1::uuid
          AND user_id = $2::uuid
          AND character_id = $3::uuid
          AND status = 'ready'
        LIMIT 1`,
      [letterId, userId, characterId],
    );
    const row = rows[0];
    if (!row || !row.payload_ciphertext) {
      throw new AppError('not_found', '这封年度来信不存在或尚未生成');
    }
    const verified = await this.openAndVerifyLetter(userId, row);
    if (verified.kind === 'revoked') {
      throw new AppError('not_found', '这封年度来信所依据的记录已被撤回或删除，信件已失效');
    }
    if (verified.kind === 'error') {
      throw new AppError('service_unavailable', '暂时无法核验这封来信的记录有效性，请稍后再试');
    }
    return verified.letter;
  }

  /** 标记某封年度来信已读（幂等）。 */
  async markRead(userId: string, characterId: string, letterId: string): Promise<void> {
    parseContract(Id, userId);
    parseContract(Id, characterId);
    parseContract(Id, letterId);
    const now = this.clock.now();
    await this.db.transaction(async (tx) => {
      const result = await tx.query(
        `UPDATE recap.annual_letters
            SET read_at = $4::timestamptz, updated_at = $4::timestamptz
          WHERE id = $1::uuid
            AND user_id = $2::uuid
            AND character_id = $3::uuid
            AND status = 'ready'
            AND read_at IS NULL`,
        [letterId, userId, characterId, now],
      );
      if ((result.rowCount ?? 0) > 0) {
        await this.notifyChanged(tx, userId, characterId, letterId);
      }
    });
  }

  // ---------- 注销与重置清理 ----------

  async purgeUser(userId: string): Promise<number> {
    parseContract(Id, userId);
    const result = await this.db.query(
      'DELETE FROM recap.annual_letters WHERE user_id = $1::uuid',
      [userId],
    );
    return result.rowCount ?? 0;
  }

  async countUserData(userId: string): Promise<number> {
    parseContract(Id, userId);
    const { rows } = await this.db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM recap.annual_letters WHERE user_id = $1::uuid',
      [userId],
    );
    return rows[0]?.n ?? 0;
  }

  async purgeCharacterForUser(userId: string, characterId: string, tx?: DbTx): Promise<number> {
    parseContract(Id, userId);
    parseContract(Id, characterId);
    const runner = tx ?? this.db;
    const result = await runner.query(
      'DELETE FROM recap.annual_letters WHERE user_id = $1::uuid AND character_id = $2::uuid',
      [userId, characterId],
    );
    return result.rowCount ?? 0;
  }

  // ---------- 内部 ----------

  private async commitFailureCas(
    claim: {
      letterId: string;
      attempt: number;
      contactEpoch: string;
      version: number;
      startedAt: Date;
    },
    code: AnnualLetterFailureCode,
    message: string,
    finishedAt: Date,
    userId: string,
    characterId: string,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const res = await tx.query(
        `UPDATE recap.annual_letters
            SET status = 'failed',
                failure_code = $6::text,
                failure_message = $7::text,
                retry_round = retry_round+1,
                retry_at = CASE WHEN $6::text IN ('model_unavailable','provider_unavailable','unknown')
                  THEN $8::timestamptz + make_interval(mins => least(180,1 << least(retry_round,8)))
                  ELSE NULL END,
                updated_at = $8::timestamptz,
                version = version + 1
          WHERE id = $1::uuid
            AND status = 'generating'
            AND attempt_count = $2::int
            AND contact_epoch = $3::uuid
            AND version = $4::int
            AND started_at = $5::timestamptz`,
        [
          claim.letterId,
          claim.attempt,
          claim.contactEpoch,
          claim.version,
          claim.startedAt,
          code,
          message,
          finishedAt,
        ],
      );
      if ((res.rowCount ?? 0) > 0) {
        await this.notifyChanged(tx, userId, characterId, claim.letterId);
      }
    });
  }

  private aad(year: number, characterId: string, contactEpoch: string): string {
    return `recap:annual-letter:${year}:${characterId}:${contactEpoch}`;
  }

  private async openRawPayload(userId: string, row: AnnualLetterRow): Promise<AnnualLetterPayload> {
    const plain = await this.crypto.open(
      userId,
      this.aad(row.year, row.character_id, row.contact_epoch),
      row.payload_ciphertext!,
    );
    try {
      return JSON.parse(plain.toString('utf8')) as AnnualLetterPayload;
    } finally {
      plain.fill(0);
    }
  }

  private async openAndVerifyLetter(
    userId: string,
    row: AnnualLetterRow,
  ): Promise<{ kind: 'valid'; letter: AnnualLetter } | { kind: 'revoked' } | { kind: 'error' }> {
    let payload: AnnualLetterPayload;
    try {
      payload = await this.openRawPayload(userId, row);
    } catch {
      return { kind: 'revoked' };
    }

    const provenance = payload.evidenceProvenance;
    if (!provenance || !provenance.messageIds.length) {
      await this.deleteRevokedRow(row);
      return { kind: 'revoked' };
    }

    if (!this.writer) {
      return { kind: 'error' };
    }

    const checked = await this.writer.verifyEvidence({
      userId,
      characterId: row.character_id,
      contactEpoch: row.contact_epoch,
      conversationId: provenance.conversationId,
      windowStartIso: payload.windowStart,
      windowEndIso: payload.windowEnd,
      messageIds: provenance.messageIds,
      memoryIds: provenance.memoryIds,
      episodeIds: provenance.episodeIds,
    });

    if (checked.status === 'revoked') {
      await this.deleteRevokedRow(row);
      return { kind: 'revoked' };
    }
    if (checked.status === 'error') {
      return { kind: 'error' };
    }

    const chargedMicros =
      row.charged_micros === null || row.charged_micros === undefined
        ? null
        : Number(row.charged_micros);
    const chargedPoints =
      chargedMicros !== null && Number.isFinite(chargedMicros)
        ? Math.round(microsToPoints(chargedMicros) * 100) / 100
        : null;

    const letter = AnnualLetter.parse({
      letterId: row.id,
      year: row.year,
      characterId: row.character_id,
      characterName: payload.characterName,
      body: payload.body,
      windowStart: payload.windowStart,
      windowEnd: payload.windowEnd,
      timeZone: payload.timeZone,
      cutoffNote: payload.cutoffNote,
      relationshipSpan: payload.relationshipSpan,
      evidenceSummary: payload.evidenceSummary,
      chargedPoints,
      modelKey: row.model_key,
      generatedAt: (row.generated_at ?? row.updated_at).toISOString(),
      readAt: row.read_at ? row.read_at.toISOString() : null,
    });

    return { kind: 'valid', letter };
  }

  private async deleteRevokedRow(row: AnnualLetterRow): Promise<void> {
    await this.db
      .query(
        `DELETE FROM recap.annual_letters
          WHERE id = $1::uuid AND status = 'ready' AND version = $2::int`,
        [row.id, row.version],
      )
      .catch(() => undefined);
  }

  private async notifyChanged(
    tx: DbTx,
    userId: string,
    characterId: string,
    itemId: string | null,
  ): Promise<void> {
    if (!this.sync) return;
    try {
      await this.sync.appendUpdate(tx as unknown as Tx, userId, {
        type: 'data.changed',
        data: { section: 'annual_letter', characterId, itemId },
      });
    } catch (error) {
      this.logger.warn({ err: error }, '年度来信：推送实时更新失败');
    }
  }
}
