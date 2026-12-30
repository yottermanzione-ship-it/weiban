import { describe, expect, it } from 'vitest';
import {
  ANNUAL_LETTER_GENERATING_TIMEOUT_MS,
  ANNUAL_LETTER_MAX_ATTEMPTS,
  annualLetterCutoffNote,
  isGeneratingStale,
  isRegisteredOverOneCalendarMonth,
  mapWriteErrorToFailure,
  oneCalendarMonthAfter,
  previewFromBody,
  resolveAnnualLetterWindow,
} from './annual-letter-rules.js';

describe('年度来信时间窗口与时区规则', () => {
  it('按用户时区判定 12 月 25 日 00:00 开放：同一 UTC 时刻上海已开、洛杉矶未开', () => {
    // 2026-12-24 23:30 UTC = 上海 2026-12-25 07:30（开放）；洛杉矶 2026-12-24 15:30（未开放）
    const instant = new Date('2026-12-24T23:30:00.000Z');
    const shanghai = resolveAnnualLetterWindow(instant, 'Asia/Shanghai');
    expect(shanghai.windowOpen).toBe(true);
    expect(shanghai.targetYear).toBe(2026);
    expect(shanghai.timeZone).toBe('Asia/Shanghai');
    expect(shanghai.windowStart.toISOString()).toBe('2025-12-31T16:00:00.000Z');
    expect(shanghai.windowEnd.toISOString()).toBe(instant.toISOString());
    expect(shanghai.cutoffNote).toContain('2026-12-25 07:30');
    expect(shanghai.cutoffNote).toContain('不含此后消息');

    const la = resolveAnnualLetterWindow(instant, 'America/Los_Angeles');
    expect(la.windowOpen).toBe(false);
    expect(la.targetYear).toBe(2026);
    expect(la.timeZone).toBe('America/Los_Angeles');
  });

  it('跨年宽限期（1 月 1–15 日）指向前一年，且截止时刻严锁在当年 1 月 1 日 00:00 不混入新年消息', () => {
    // 上海 2027-01-03 10:00
    const jan3 = new Date('2027-01-03T02:00:00.000Z');
    const grace = resolveAnnualLetterWindow(jan3, 'Asia/Shanghai');
    expect(grace.windowOpen).toBe(true);
    expect(grace.targetYear).toBe(2026);
    expect(grace.windowStart.toISOString()).toBe('2025-12-31T16:00:00.000Z');
    // 严格截在 2027-01-01 00:00+08:00 (= 2026-12-31T16:00:00Z)，不含 2027 年消息
    expect(grace.windowEnd.toISOString()).toBe('2026-12-31T16:00:00.000Z');
    expect(grace.cutoffNote).toContain('2026-12-31 24:00');

    // 1 月 15 日 23:59 仍开放，1 月 16 日 00:00 关闭
    const jan15 = new Date('2027-01-15T15:59:00.000Z');
    expect(resolveAnnualLetterWindow(jan15, 'Asia/Shanghai').windowOpen).toBe(true);
    const jan16 = new Date('2027-01-15T16:00:00.000Z');
    const closed = resolveAnnualLetterWindow(jan16, 'Asia/Shanghai');
    expect(closed.windowOpen).toBe(false);
    expect(closed.targetYear).toBe(2027);
  });

  it('平时（如 6 月）和非法时区都能安全处理（非法时区回退 Asia/Shanghai）', () => {
    const june = resolveAnnualLetterWindow(new Date('2026-06-15T04:00:00.000Z'), 'Mars/Olympus');
    expect(june.timeZone).toBe('Asia/Shanghai');
    expect(june.windowOpen).toBe(false);
    expect(june.targetYear).toBe(2026);
  });

  it('严格大于一个自然月判定：刚好满月仍不满足、月底截断（平年/闰年/30天月）与跨时区/夏令时准确', () => {
    // 普通跨月：2026-11-28 10:30:15.250+08:00 满月时刻为 2026-12-28 10:30:15.250+08:00
    const regNormal = new Date('2026-11-28T10:30:15.250+08:00');
    const exactNormal = new Date('2026-12-28T10:30:15.250+08:00');
    expect(oneCalendarMonthAfter(regNormal, 'Asia/Shanghai').toISOString()).toBe(
      exactNormal.toISOString(),
    );
    expect(isRegisteredOverOneCalendarMonth(regNormal, exactNormal, 'Asia/Shanghai')).toBe(false);
    expect(
      isRegisteredOverOneCalendarMonth(
        regNormal,
        new Date(exactNormal.getTime() + 1),
        'Asia/Shanghai',
      ),
    ).toBe(true);

    // 平年 1 月 31 日 → 2 月 28 日截断
    const regJan31 = new Date('2026-01-31T12:00:00+08:00');
    const exactFeb28 = new Date('2026-02-28T12:00:00+08:00');
    expect(oneCalendarMonthAfter(regJan31, 'Asia/Shanghai').toISOString()).toBe(
      exactFeb28.toISOString(),
    );
    expect(isRegisteredOverOneCalendarMonth(regJan31, exactFeb28, 'Asia/Shanghai')).toBe(false);
    expect(
      isRegisteredOverOneCalendarMonth(
        regJan31,
        new Date('2026-02-28T12:00:00.001+08:00'),
        'Asia/Shanghai',
      ),
    ).toBe(true);

    // 闰年 1 月 31 日 → 2 月 29 日截断
    const regLeap = new Date('2028-01-31T12:00:00+08:00');
    const exactFeb29 = new Date('2028-02-29T12:00:00+08:00');
    expect(oneCalendarMonthAfter(regLeap, 'Asia/Shanghai').toISOString()).toBe(
      exactFeb29.toISOString(),
    );
    expect(
      isRegisteredOverOneCalendarMonth(
        regLeap,
        new Date('2028-02-28T23:59:59+08:00'),
        'Asia/Shanghai',
      ),
    ).toBe(false);
    expect(isRegisteredOverOneCalendarMonth(regLeap, exactFeb29, 'Asia/Shanghai')).toBe(false);
    expect(
      isRegisteredOverOneCalendarMonth(
        regLeap,
        new Date('2028-02-29T12:00:01+08:00'),
        'Asia/Shanghai',
      ),
    ).toBe(true);

    // 3 月 31 日 → 4 月 30 日截断；12 月 31 日 → 次年 1 月 31 日
    expect(
      oneCalendarMonthAfter(new Date('2026-03-31T23:30:00+08:00'), 'Asia/Shanghai').toISOString(),
    ).toBe(new Date('2026-04-30T23:30:00+08:00').toISOString());
    expect(
      oneCalendarMonthAfter(new Date('2026-12-31T08:00:00+08:00'), 'Asia/Shanghai').toISOString(),
    ).toBe(new Date('2027-01-31T08:00:00+08:00').toISOString());

    // 同一 UTC 注册时刻在不同个人时区下跨月不同：
    // 2026-11-30T20:00:00Z = 纽约 11-30 15:00（+1月 = 12-30 15:00 EST = 12-30T20:00Z）
    //                      = 上海 12-01 04:00（+1月 = 01-01 04:00+08 = 12-31T20:00Z）
    const crossTzReg = new Date('2026-11-30T20:00:00.000Z');
    const checkUtc = new Date('2026-12-31T00:00:00.000Z');
    expect(isRegisteredOverOneCalendarMonth(crossTzReg, checkUtc, 'America/New_York')).toBe(true);
    expect(isRegisteredOverOneCalendarMonth(crossTzReg, checkUtc, 'Asia/Shanghai')).toBe(false);

    // 夏令时春拨跳空（纽约 2026-03-08 02:30 不存在 → 落在 03:30 EDT = 07:30Z，绝不提前放行）
    const dstReg = new Date('2026-02-08T07:30:00.000Z'); // NY 02:30 EST
    const dstExact = oneCalendarMonthAfter(dstReg, 'America/New_York');
    expect(dstExact.toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(
      isRegisteredOverOneCalendarMonth(
        dstReg,
        new Date('2026-03-08T07:00:00.000Z'),
        'America/New_York',
      ),
    ).toBe(false);
    expect(
      isRegisteredOverOneCalendarMonth(
        dstReg,
        new Date('2026-03-08T07:30:01.000Z'),
        'America/New_York',
      ),
    ).toBe(true);

    // 缺失或非法注册时间保守拒绝
    expect(isRegisteredOverOneCalendarMonth(null, exactNormal, 'Asia/Shanghai')).toBe(false);
    expect(isRegisteredOverOneCalendarMonth('invalid-date', exactNormal, 'Asia/Shanghai')).toBe(
      false,
    );
  });

  it('2026 窗口下界取 1 月 1 日与注册时刻较晚者，上界取触发时刻与次年 1 月 1 日较早者', () => {
    const trigger = new Date('2026-12-28T10:00:00+08:00');
    const preYearReg = new Date('2025-09-01T00:00:00+08:00');
    const wOld = resolveAnnualLetterWindow(trigger, 'Asia/Shanghai', preYearReg);
    expect(wOld.windowStart.toISOString()).toBe('2025-12-31T16:00:00.000Z');
    expect(wOld.windowEnd.toISOString()).toBe(trigger.toISOString());

    const midYearReg = new Date('2026-06-15T14:30:00+08:00');
    const wMid = resolveAnnualLetterWindow(trigger, 'Asia/Shanghai', midYearReg);
    expect(wMid.windowStart.toISOString()).toBe(midYearReg.toISOString());
    expect(wMid.windowEnd.toISOString()).toBe(trigger.toISOString());
    expect(wMid.cutoffNote).toContain('2026-06-15 14:30');
    expect(wMid.cutoffNote).toContain('不含注册前');

    // 次年宽限期（2027-01-05）上界严锁在 2027-01-01 00:00+08，绝不带入 2027 消息
    const graceTrigger = new Date('2027-01-05T10:00:00+08:00');
    const wGrace = resolveAnnualLetterWindow(graceTrigger, 'Asia/Shanghai', midYearReg);
    expect(wGrace.targetYear).toBe(2026);
    expect(wGrace.windowStart.toISOString()).toBe(midYearReg.toISOString());
    expect(wGrace.windowEnd.toISOString()).toBe('2026-12-31T16:00:00.000Z');
    expect(wGrace.cutoffNote).toContain('2026-06-15 14:30');
    expect(wGrace.cutoffNote).toContain('2026-12-31 24:00');
    expect(wGrace.cutoffNote).toContain('不含注册前与次年消息');
  });

  it('生成中租约超时判定、失败映射与预览截取', () => {
    const start = new Date('2026-12-27T10:00:00.000Z');
    expect(isGeneratingStale(null, start)).toBe(true);
    expect(
      isGeneratingStale(start, new Date(start.getTime() + ANNUAL_LETTER_GENERATING_TIMEOUT_MS - 1)),
    ).toBe(false);
    expect(
      isGeneratingStale(start, new Date(start.getTime() + ANNUAL_LETTER_GENERATING_TIMEOUT_MS)),
    ).toBe(true);

    expect(ANNUAL_LETTER_MAX_ATTEMPTS).toBe(3);
    expect(mapWriteErrorToFailure('insufficient_balance')).toMatchObject({
      code: 'insufficient_balance',
      retryable: true,
    });
    expect(mapWriteErrorToFailure('evidence_revoked')).toMatchObject({
      code: 'evidence_revoked',
      retryable: true,
    });
    expect(mapWriteErrorToFailure('attempt_limit_reached')).toMatchObject({
      code: 'attempt_limit_reached',
      retryable: false,
    });
    expect(mapWriteErrorToFailure('policy_denied')).toMatchObject({
      code: 'policy_denied',
      retryable: false,
    });
    expect(annualLetterCutoffNote(2026, start, 'Asia/Shanghai')).toContain('私密模式');
    expect(previewFromBody('\n\n第一行很短\n第二行')).toBe('第一行很短');
    expect(previewFromBody('阿澈：\n\n三月初你在旧书店聊起胶片机。')).toBe(
      '三月初你在旧书店聊起胶片机。',
    );
    expect(previewFromBody('字'.repeat(80))).toHaveLength(73);
  });
});
