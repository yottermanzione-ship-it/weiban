import { and, eq, gte, lte } from 'drizzle-orm';
import type { IdentityReadPort } from '@weiban/contracts';
import type { Database, DbTx } from '../../../platform/index.js';
import { simulationStates } from '../infra/db/schema.js';

export function localParts(
  date: Date,
  timeZone: string,
): { date: string; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
  };
}

/** 免打扰时段（ACC-03）：start>end 表示跨零点，起止相同表示全天。 */
export function inDoNotDisturb(
  dnd: { enabled: boolean; start: string; end: string } | undefined,
  hour: number,
  minute: number,
): boolean {
  if (!dnd?.enabled) return false;
  const toMin = (s: string) => {
    const [h, m] = s.split(':').map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };
  const now = hour * 60 + minute;
  const start = toMin(dnd.start);
  const end = toMin(dnd.end);
  if (start === end) return true;
  return start < end ? now >= start && now < end : now >= start || now < end;
}

export const PERSONAL_REMINDER_WINDOW = 30 * 86400000;
export type ReminderStatus = 'allowed' | 'quiet' | 'inactive' | 'disabled' | 'unknown';

export function recentEnough(last: string | null, now: Date): boolean {
  if (!last) return false;
  const elapsed = now.getTime() - Date.parse(last);
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= PERSONAL_REMINDER_WINDOW;
}

// App 登录活跃或用户主动聊天、添加好友才更新这些来源。不能用角色回复、收到推送或任务执行时间续期。
export async function reminderStatus(
  identity: IdentityReadPort,
  db: Database,
  userId: string,
  timeZone: string,
  now: Date,
  tx?: DbTx,
): Promise<ReminderStatus> {
  try {
    const last = await identity.getLastActiveAt(userId, tx);
    if (!recentEnough(last, now)) {
      const [recent] = await (tx?.db ?? db.db)
        .select({ id: simulationStates.userId })
        .from(simulationStates)
        .where(
          and(
            eq(simulationStates.userId, userId),
            gte(simulationStates.lastActiveAt, new Date(now.getTime() - PERSONAL_REMINDER_WINDOW)),
            lte(simulationStates.lastActiveAt, now),
          ),
        )
        .limit(1);
      if (!recent) return 'inactive';
    }
    const preferences = await identity.getNotificationSettings(userId, tx);
    if (!preferences) return 'unknown';
    if (!preferences.proactiveMessagesEnabled) return 'disabled';
    const local = localParts(now, timeZone);
    return inDoNotDisturb(preferences.doNotDisturb, local.hour, local.minute) ? 'quiet' : 'allowed';
  } catch {
    return 'unknown';
  }
}

export function isBirthday(birthday: string | null, localDate: string) {
  return !!birthday && birthday.slice(5) === localDate.slice(5);
}
