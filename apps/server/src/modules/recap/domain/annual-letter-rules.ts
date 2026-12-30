/**
 * 微伴年度来信的纯时间、时区与失败映射规则（2026-12）。
 * 不读真实时钟、不碰数据库：全部以传入的 now + 用户时区为唯一准绳。
 */
import {
  ANNUAL_LETTER_GRACE_END_DAY,
  ANNUAL_LETTER_GRACE_END_MONTH,
  ANNUAL_LETTER_OPEN_DAY,
  ANNUAL_LETTER_OPEN_MONTH,
  type AnnualLetterFailureCode,
  type AnnualLetterWriteError,
} from '@weiban/contracts';
import { localParts, safeTimeZone, startOfLocalDay } from '../../../platform/index.js';
import {
  isRegisteredOverOneCalendarMonth,
  oneCalendarMonthAfter,
  resolveAnnualBounds,
} from './annual-eligibility.js';

export { isRegisteredOverOneCalendarMonth, oneCalendarMonthAfter, resolveAnnualBounds };

export const ANNUAL_LETTER_MIN_YEAR = 2026;
/** 生成中租约超时（3 分钟）：若服务异常中断，超时后允许用户显式重试或放弃。 */
export const ANNUAL_LETTER_GENERATING_TIMEOUT_MS = 180_000;
/** 单用户单角色每年度允许的最大尝试次数（防止无限重试放大平台开销）。 */
export const ANNUAL_LETTER_MAX_ATTEMPTS = 3;

export interface AnnualLetterSeasonWindow {
  targetYear: number;
  timeZone: string;
  windowOpen: boolean;
  /** 记忆与对话的起始时刻（max(当年 1 月 1 日 00:00, 真实注册时刻)，含）。 */
  windowStart: Date;
  /** 记忆与对话的截止时刻（min(触发时刻, 次年 1 月 1 日 00:00)，不含）。 */
  windowEnd: Date;
  cutoffNote: string;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

function formatLocalMinute(instant: Date, timeZone: string): string {
  const p = localParts(instant, timeZone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

export function annualLetterCutoffNote(
  year: number,
  windowEnd: Date,
  timeZone: string,
  windowStart?: Date,
): string {
  const tz = safeTimeZone(timeZone);
  const yearStart = startOfLocalDay(`${year}-01-01`, tz);
  const yearEnd = startOfLocalDay(`${year + 1}-01-01`, tz);
  const startClamped = windowStart !== undefined && windowStart.getTime() > yearStart.getTime();
  const startText = startClamped ? formatLocalMinute(windowStart, tz) : `${year}-01-01 00:00`;
  if (windowEnd.getTime() >= yearEnd.getTime()) {
    return (
      `记忆范围：${startText} 至 ${year}-12-31 24:00（${tz}）${startClamped ? '，不含注册前与次年消息' : '，不含次年消息'}。` +
      '只使用你此刻仍可见的普通私聊与记忆，不含私密模式、已撤回、已删除或已清空的内容。'
    );
  }
  const endText = formatLocalMinute(windowEnd, tz);
  return (
    `记忆范围：${startText} 至 ${endText}（${tz}），${startClamped ? '不含注册前与此后消息' : '不含此后消息'}。` +
    '只使用你此刻仍可见的普通私聊与记忆，不含私密模式、已撤回、已删除或已清空的内容。'
  );
}

/**
 * 根据服务器时钟、用户时区与真实注册时刻判定当前年度来信是否处于年底开放窗口：
 * - 12 月 25 日 00:00 至 12 月 31 日 23:59：开放当年（targetYear = 当年），上界为触发当下；
 * - 1 月 1 日 00:00 至 1 月 15 日 23:59：宽限期开放上一年（targetYear = 上一年，且 >= 2026），
 *   上界严格锁定在次年 1 月 1 日 00:00（绝不混入新一年的消息）；
 * - 下界取当年 1 月 1 日 00:00 与真实注册时刻较晚者（绝无注册前证据）；
 * - 其余日期：关闭新生成（已生成的历史来信仍可随时读取）。
 */
export function resolveAnnualLetterWindow(
  now: Date,
  rawTimeZone: string | null | undefined,
  registeredAt?: Date | string | null,
): AnnualLetterSeasonWindow {
  const timeZone = safeTimeZone(rawTimeZone);
  const p = localParts(now, timeZone);

  let targetYear = Math.max(ANNUAL_LETTER_MIN_YEAR, p.year);
  let windowOpen = false;
  if (p.month === ANNUAL_LETTER_OPEN_MONTH && p.day >= ANNUAL_LETTER_OPEN_DAY) {
    targetYear = p.year;
    windowOpen = targetYear >= ANNUAL_LETTER_MIN_YEAR;
  } else if (
    p.month === ANNUAL_LETTER_GRACE_END_MONTH &&
    p.day <= ANNUAL_LETTER_GRACE_END_DAY &&
    p.year - 1 >= ANNUAL_LETTER_MIN_YEAR
  ) {
    targetYear = p.year - 1;
    windowOpen = true;
  }

  const bounds = resolveAnnualBounds({
    year: targetYear,
    rawTimeZone: timeZone,
    registeredAt,
    triggerAt: now,
  });

  return {
    targetYear,
    timeZone,
    windowOpen,
    windowStart: bounds.windowStart,
    windowEnd: bounds.windowEnd,
    cutoffNote: annualLetterCutoffNote(targetYear, bounds.windowEnd, timeZone, bounds.windowStart),
  };
}

export function isGeneratingStale(startedAt: Date | null, now: Date): boolean {
  if (!startedAt) return true;
  return now.getTime() - startedAt.getTime() >= ANNUAL_LETTER_GENERATING_TIMEOUT_MS;
}

export function mapWriteErrorToFailure(error: AnnualLetterWriteError): {
  code: AnnualLetterFailureCode;
  message: string;
  retryable: boolean;
} {
  switch (error) {
    case 'insufficient_balance':
      return {
        code: 'insufficient_balance',
        message: '当前平台写作额度繁忙，本次未扣你的积分，请稍后重试。',
        retryable: true,
      };
    case 'not_configured':
      return {
        code: 'not_configured',
        message: '年度来信平台写作通道暂未就绪，本次未扣费，请稍后重试。',
        retryable: true,
      };
    case 'model_unavailable':
      return {
        code: 'model_unavailable',
        message: '年度来信写作通道暂不可用，本次未扣费，请稍后重试。',
        retryable: true,
      };
    case 'provider_unavailable':
      return {
        code: 'provider_unavailable',
        message: '写信服务暂时繁忙或安全核验暂不可用，本次未扣费，请稍后重试。',
        retryable: true,
      };
    case 'content_rejected':
      return {
        code: 'content_rejected',
        message: '本次生成触发了安全审核，未保存且未扣费，你可以稍后重试。',
        retryable: true,
      };
    case 'output_guard_rejected':
      return {
        code: 'output_guard_rejected',
        message: '初稿未通过事实依据与安全复核，未保存此稿且未扣费，请稍后重试。',
        retryable: true,
      };
    case 'evidence_revoked':
      return {
        code: 'evidence_revoked',
        message: '本次写信所依据的对话或记忆刚发生撤回或删除，未保存此稿，你可以重新发起。',
        retryable: true,
      };
    case 'attempt_limit_reached':
      return {
        code: 'attempt_limit_reached',
        message: `本年度向该角色发起写信的重试次数已达上限（最多 ${ANNUAL_LETTER_MAX_ATTEMPTS} 次），暂不再发起。`,
        retryable: false,
      };
    case 'policy_denied':
      return {
        code: 'policy_denied',
        message: '当前角色配置不满足安全边界条件，暂无法生成此信。',
        retryable: false,
      };
    default:
      return {
        code: 'unknown',
        message: '这次没能顺利写完，本次未扣费，你可以稍后重试。',
        retryable: true,
      };
  }
}

export function previewFromBody(body: string): string {
  const lines = body
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  // 跳过称呼抬头行（如「阿澈：」），避免往年列表预览只显示一个称呼。
  const candidate =
    lines.length > 1 && lines[0]!.length <= 18 && /[:：]$/.test(lines[0]!) ? lines[1]! : lines[0]!;
  return candidate.length > 72 ? `${candidate.slice(0, 72)}…` : candidate;
}
