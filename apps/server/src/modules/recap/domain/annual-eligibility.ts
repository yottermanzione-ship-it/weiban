/**
 * 年度总结（年度回忆与年度来信）共用的资格与年度时间窗口纯规则（2026-12-28）。
 *
 * 规则：
 * - 面向所有用户（不限会员、不消耗积分），但仅开放给按真实注册时间和个人时区
 *   严格大于一个自然月的账号（跨月月底截到月底，刚好满月仍不满足）；
 * - 目标年度窗口下界取「当年 1 月 1 日 00:00」和「真实注册时刻」的较晚者（绝无注册前证据）；
 * - 上界取「触发时刻」和「次年 1 月 1 日 00:00」的较早者（次年宽限期绝不带入下一年）。
 */
import { addCalendarMonthsLocal, safeTimeZone, startOfLocalDay } from '../../../platform/index.js';

export function parseRegisteredAt(value: Date | string | null | undefined): Date | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** 计算注册时刻在用户个人时区下满一个自然月的边界时刻（跨月月底截到目标月月底）。 */
export function oneCalendarMonthAfter(
  registeredAt: Date,
  rawTimeZone: string | null | undefined,
): Date {
  return addCalendarMonthsLocal(registeredAt, 1, safeTimeZone(rawTimeZone));
}

/**
 * 服务端权威资格判定：按真实注册时间和用户个人时区，严格大于一个自然月才满足；
 * 缺失或非法注册时间保守返回 false；刚好满月（now === 满月时刻）仍不满足。
 */
export function isRegisteredOverOneCalendarMonth(
  registeredAt: Date | string | null | undefined,
  now: Date,
  rawTimeZone: string | null | undefined,
): boolean {
  const reg = parseRegisteredAt(registeredAt);
  if (!reg) return false;
  const threshold = oneCalendarMonthAfter(reg, rawTimeZone);
  return now.getTime() > threshold.getTime();
}

export interface AnnualWindowBounds {
  timeZone: string;
  yearStart: Date;
  nextYearStart: Date;
  /** 含：max(当年 1 月 1 日 00:00, 真实注册时刻)。 */
  windowStart: Date;
  /** 不含：min(触发时刻, 次年 1 月 1 日 00:00)，且不早于 windowStart。 */
  windowEnd: Date;
  clampedToRegistration: boolean;
  clampedToYearEnd: boolean;
}

/**
 * 统一年度窗口口径（年度回忆与年度来信共用）：
 * - 下界取「目标年 1 月 1 日 00:00」和「真实注册时刻」的较晚者，绝不含注册前证据；
 * - 上界取「触发时刻」和「次年 1 月 1 日 00:00」的较早者，次年宽限期绝不带入下一年；
 * - 若注册时刻已不早于上界，返回空窗口（windowEnd = windowStart）。
 */
export function resolveAnnualBounds(input: {
  year: number;
  rawTimeZone: string | null | undefined;
  registeredAt?: Date | string | null;
  triggerAt: Date;
}): AnnualWindowBounds {
  const timeZone = safeTimeZone(input.rawTimeZone);
  const yearStart = startOfLocalDay(`${input.year}-01-01`, timeZone);
  const nextYearStart = startOfLocalDay(`${input.year + 1}-01-01`, timeZone);
  const reg = parseRegisteredAt(input.registeredAt);
  const clampedToRegistration = reg !== null && reg.getTime() > yearStart.getTime();
  const windowStart = clampedToRegistration ? reg : yearStart;
  const clampedToYearEnd = input.triggerAt.getTime() >= nextYearStart.getTime();
  const rawEnd = clampedToYearEnd ? nextYearStart : input.triggerAt;
  const windowEnd = rawEnd.getTime() < windowStart.getTime() ? windowStart : rawEnd;
  return {
    timeZone,
    yearStart,
    nextYearStart,
    windowStart,
    windowEnd,
    clampedToRegistration,
    clampedToYearEnd,
  };
}
