/**
 * 年度来信生成端口（由 ai-runtime 实现，recap 消费，AppModule 装配）。
 *
 * 严格隔离：
 * - prepareInvitation 只读元数据、人设与报价，绝不调用上游模型、绝不扣费；
 * - writeAnnualLetter 仅在用户主动确认点击后调用，只读取同一用户同一角色本年度可见日常素材。
 */
import type {
  AnnualLetterCostEstimate,
  AnnualLetterEvidenceSummary,
  AnnualLetterFailureCode,
  AnnualLetterInvitation,
  AnnualLetterRelationshipSpan,
} from '../http/annual-letter.js';
import type { PortResult } from './common.js';

export interface AnnualLetterPrepareInput {
  userId: string;
  characterId: string;
  year: number;
  timeZone: string;
  windowStartIso: string;
  windowEndIso: string;
}

export interface AnnualLetterPreparedInvitation {
  hasGroundedHistory: boolean;
  relationshipSpan: AnnualLetterRelationshipSpan;
  evidenceSummary: AnnualLetterEvidenceSummary;
  invitation: AnnualLetterInvitation | null;
  cost: AnnualLetterCostEstimate;
  modelConfigured: boolean;
}

export interface AnnualLetterWriteInput extends AnnualLetterPrepareInput {
  contactEpoch: string;
  /** 本次尝试的幂等键（同一次重试复用，失败后新重试递增版本号）。 */
  idempotencyKey: string;
  cutoffNote: string;
}

export interface AnnualLetterEvidenceProvenance {
  conversationId: string;
  /** 本封信实际依据并经核验的聊天消息 ID（含记忆/共同经历背后的来源消息 ID）。 */
  messageIds: string[];
  /** 本封信实际依据的记忆 ID。 */
  memoryIds: string[];
  /** 本封信实际依据的共同经历 ID。 */
  episodeIds: string[];
  /** 正文实际核验通过的证据编号（如 E1、E2）。 */
  citedRefIds: string[];
}

export interface AnnualLetterWriteOutput {
  characterName: string;
  body: string;
  relationshipSpan: AnnualLetterRelationshipSpan;
  evidenceSummary: AnnualLetterEvidenceSummary;
  evidenceProvenance: AnnualLetterEvidenceProvenance;
  modelKey: string;
  chargedMicros: number;
  usageRecordId: string;
}

export interface AnnualLetterVerifyEvidenceInput {
  userId: string;
  characterId: string;
  contactEpoch: string;
  conversationId: string;
  windowStartIso: string;
  windowEndIso: string;
  messageIds: readonly string[];
  memoryIds: readonly string[];
  episodeIds: readonly string[];
}

export type AnnualLetterVerifyEvidenceResult =
  { status: 'valid' } | { status: 'revoked'; reason: string } | { status: 'error'; reason: string };

export type AnnualLetterWriteError =
  AnnualLetterFailureCode | 'contact_inactive' | 'insufficient_history';

export interface AnnualLetterWriterPort {
  /** 只读准备邀请与费用说明：严禁调用付费模型或冻结扣费。 */
  prepareInvitation(
    input: AnnualLetterPrepareInput,
  ): Promise<AnnualLetterPreparedInvitation | null>;
  /** 仅在用户显式确认点击后调用：收集本年度多时段可见片段并生成审核通过的来信正文。 */
  writeAnnualLetter(
    input: AnnualLetterWriteInput,
  ): Promise<PortResult<AnnualLetterWriteOutput, AnnualLetterWriteError>>;
  /**
   * 生成落盘前与历史阅读前的证据复核（保守阻断）：
   * 核对接触版本、聊天可见性、屏蔽/拦截记录与记忆/经历是否仍有效；查询异常返回 error。
   */
  verifyEvidence(input: AnnualLetterVerifyEvidenceInput): Promise<AnnualLetterVerifyEvidenceResult>;
}
