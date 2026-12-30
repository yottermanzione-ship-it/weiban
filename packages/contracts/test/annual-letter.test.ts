import { describe, expect, it } from 'vitest';
import {
  AnnualLetter,
  AnnualLetterEligibilityReason,
  AnnualLetterEndpoints,
  AnnualLetterFailureCode,
  AnnualLetterStateResponse,
  DataSection,
  ModelPurpose,
  RecapEndpoints,
  RequestAnnualLetterBody,
} from '../src/index.js';

const ID = '01920000-0000-7000-8000-000000000001';
const ID2 = '01920000-0000-7000-8000-000000000002';
const NOW = '2026-12-27T10:00:00.000Z';

describe('年度来信契约（9.10）', () => {
  it('保持既有 RecapEndpoints 与路由完全不变，新增独立的 AnnualLetterEndpoints', () => {
    expect(Object.keys(RecapEndpoints)).toEqual(['pending', 'markSeen']);
    expect(Object.values(RecapEndpoints).map((e) => e.path)).toEqual([
      '/api/v1/me/recap/pending',
      '/api/v1/me/recap/pending/seen',
    ]);
    expect(Object.keys(AnnualLetterEndpoints)).toEqual([
      'getState',
      'request',
      'dismiss',
      'getLetter',
      'markRead',
    ]);
    expect(DataSection.options).toContain('recap');
    expect(DataSection.options).toContain('annual_letter');
    expect(ModelPurpose.options).toContain('annual_letter');
    expect(AnnualLetterFailureCode.options).toContain('evidence_revoked');
    expect(AnnualLetterFailureCode.options).toContain('attempt_limit_reached');
    expect(AnnualLetterEligibilityReason.options).toContain('registration_too_recent');
    expect(AnnualLetterEligibilityReason.options).toContain('membership_required');
  });

  it('请求体严格校验幂等编号与年份范围，拒绝未知字段', () => {
    expect(RequestAnnualLetterBody.safeParse({ clientRequestId: ID }).success).toBe(true);
    expect(RequestAnnualLetterBody.safeParse({ clientRequestId: ID, year: 2026 }).success).toBe(
      true,
    );
    expect(RequestAnnualLetterBody.safeParse({ clientRequestId: 'not-uuid' }).success).toBe(false);
    expect(RequestAnnualLetterBody.safeParse({ clientRequestId: ID, year: 2025 }).success).toBe(
      false,
    );
    expect(
      RequestAnnualLetterBody.safeParse({ clientRequestId: ID, forceFree: true }).success,
    ).toBe(false);
  });

  it('状态响应容忍未来新增的枚举值（接收端容错），正常值原样保留', () => {
    const state = AnnualLetterStateResponse.parse({
      characterId: ID,
      targetYear: 2026,
      timeZone: 'Asia/Shanghai',
      windowOpen: true,
      status: 'invited',
      eligibilityReason: 'ok',
      showInChatPrompt: true,
      invitation: {
        year: 2026,
        characterId: ID,
        characterName: '林知远',
        greeting: '这阵子攒了些想对你讲的话，想认真给你写封信，你愿意读一读吗？',
        ctaLabel: '给我写封信',
        dismissLabel: '今年不再接收',
        relationshipSpan: 'long',
        evidenceNote: '按本年度普通私聊可见记忆写成，仅在你点按后发起。',
        cost: {
          modelKey: null,
          estimatedPoints: 0,
          disclosure: '面向注册满一个自然月以上的账号免费开放，由平台承担模型开销，不扣积分。',
          billedOnlyAfterConfirm: true,
        },
      },
      currentLetter: null,
      failure: null,
      pastLetters: [],
      cost: {
        modelKey: null,
        estimatedPoints: 0,
        disclosure: '面向注册满一个自然月以上的账号免费开放，由平台承担模型开销，不扣积分。',
        billedOnlyAfterConfirm: true,
      },
    });
    expect(state.status).toBe('invited');
    expect(state.invitation?.cost.billedOnlyAfterConfirm).toBe(true);

    const future = AnnualLetterStateResponse.parse({
      ...state,
      status: 'future_state',
      eligibilityReason: 'future_reason',
      failure: {
        code: 'future_code',
        message: '未来错误',
        retryable: true,
        failedAt: NOW,
      },
    });
    expect(future.status).toBe('unsupported');
    expect(future.eligibilityReason).toBe('unsupported');
    expect(future.failure?.code).toBe('unsupported');
  });

  it('已生成来信结构合法且校验必填字段', () => {
    const letter = AnnualLetter.parse({
      letterId: ID2,
      year: 2026,
      characterId: ID,
      characterName: '林知远',
      body: '见字如晤，这一年我们聊过很多次夜里的想法……',
      windowStart: '2025-12-31T16:00:00.000Z',
      windowEnd: NOW,
      timeZone: 'Asia/Shanghai',
      cutoffNote: '记忆范围：2026-01-01 00:00 至 2026-12-27 18:00（Asia/Shanghai）。',
      relationshipSpan: 'long',
      evidenceSummary: { activeDays: 38, monthCount: 7, fragmentCount: 24 },
      chargedPoints: 1.62,
      modelKey: 'demo/chat',
      generatedAt: NOW,
      readAt: null,
    });
    expect(letter.year).toBe(2026);
    expect(letter.readAt).toBeNull();
  });
});
