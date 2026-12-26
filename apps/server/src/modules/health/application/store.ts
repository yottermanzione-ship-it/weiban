/**
 * health 数据读写：整行用用户 DEK 加密（AES-256-GCM，AAD = `health:{entryId}:{userId}`，
 * docs/architecture/health-data.md 第 3 节）。日期也在密文里，计算一律「全部取出 → 解密 → 内存里算」。
 */
import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { DayLog } from '@weiban/contracts';
import {
  CLOCK,
  ENVELOPE_CRYPTO,
  newId,
  type Clock,
  type DbTx,
  type EnvelopeCrypto,
} from '../../../platform/index.js';
import { grants, periodEntries, periodSettings } from '../infra/db/schema.js';

export interface CyclePayload {
  startDate: string;
  endDate: string | null;
  /** 旧版晚记拆段后仍共用原来的关心配额，仅保存在经期密文中。 */
  careAnchor?: string;
  /** 纯配额信息，限本地当天恢复使用，不含日记内容。随已有周期一起加密。 */
  careReentry?: { anchor: string; validOn: string };
}

export interface DayLogPayload extends DayLog {
  cycleId: string;
}

export interface LoadedDayLog extends DayLogPayload {
  entryId: string;
  revision: string;
}

export interface LoadedCycle extends CyclePayload {
  id: string;
  revision: string;
  createdAt: Date;
  updatedAt: Date;
  dayLogs: LoadedDayLog[];
}

function aad(entryId: string, userId: string): string {
  return `health:${entryId}:${userId}`;
}

@Injectable()
export class HealthStore {
  constructor(
    @Inject(ENVELOPE_CRYPTO) private readonly crypto: EnvelopeCrypto,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  private async open<T>(userId: string, entryId: string, sealed: Buffer, tx: DbTx): Promise<T> {
    const buf = await this.crypto.open(userId, aad(entryId, userId), sealed, tx);
    try {
      return JSON.parse(buf.toString('utf8')) as T;
    } finally {
      buf.fill(0);
    }
  }

  private seal(userId: string, entryId: string, data: unknown, tx: DbTx): Promise<Buffer> {
    return this.crypto.seal(userId, aad(entryId, userId), JSON.stringify(data), tx);
  }

  /** 取出并解密该用户的全部经期与日记，按开始日倒序。 */
  async loadAll(tx: DbTx, userId: string): Promise<LoadedCycle[]> {
    const rows = await tx.db.select().from(periodEntries).where(eq(periodEntries.userId, userId));
    const cycles = new Map<string, LoadedCycle>();
    const logs: LoadedDayLog[] = [];
    for (const row of rows) {
      // 只对带随机数的密文取版本，既不暴露明文，也不依赖数据库时钟精度。
      const revision = createHash('sha256').update(row.payload).digest('hex');
      if (row.kind === 'cycle') {
        const data = await this.open<CyclePayload>(userId, row.id, row.payload, tx);
        cycles.set(row.id, {
          id: row.id,
          revision,
          startDate: data.startDate,
          endDate: data.endDate,
          careAnchor: data.careAnchor,
          careReentry: data.careReentry,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          dayLogs: [],
        });
      } else {
        const data = await this.open<DayLogPayload>(userId, row.id, row.payload, tx);
        logs.push({ ...data, entryId: row.id, revision });
      }
    }
    for (const log of logs) cycles.get(log.cycleId)?.dayLogs.push(log);
    const list = [...cycles.values()];
    for (const c of list) c.dayLogs.sort((a, b) => a.date.localeCompare(b.date));
    return list.sort((a, b) => b.startDate.localeCompare(a.startDate) || b.id.localeCompare(a.id));
  }

  async insertCycle(tx: DbTx, userId: string, data: CyclePayload): Promise<string> {
    const id = newId();
    const at = this.clock.now();
    await tx.db.insert(periodEntries).values({
      id,
      userId,
      kind: 'cycle',
      payload: await this.seal(userId, id, data, tx),
      createdAt: at,
      updatedAt: at,
    });
    return id;
  }

  async updateCycle(tx: DbTx, userId: string, id: string, data: CyclePayload): Promise<void> {
    await tx.db
      .update(periodEntries)
      .set({ payload: await this.seal(userId, id, data, tx), updatedAt: this.clock.now() })
      .where(and(eq(periodEntries.id, id), eq(periodEntries.userId, userId)));
  }

  /** 只刷新经期行的更新时间（改了它名下的日记时用）。 */
  async touch(tx: DbTx, userId: string, id: string): Promise<void> {
    await tx.db
      .update(periodEntries)
      .set({ updatedAt: this.clock.now() })
      .where(and(eq(periodEntries.id, id), eq(periodEntries.userId, userId)));
  }

  async upsertDayLog(
    tx: DbTx,
    userId: string,
    existingId: string | null,
    data: DayLogPayload,
  ): Promise<void> {
    const at = this.clock.now();
    if (existingId) {
      await tx.db
        .update(periodEntries)
        .set({ payload: await this.seal(userId, existingId, data, tx), updatedAt: at })
        .where(and(eq(periodEntries.id, existingId), eq(periodEntries.userId, userId)));
      return;
    }
    const id = newId();
    await tx.db.insert(periodEntries).values({
      id,
      userId,
      kind: 'day_log',
      payload: await this.seal(userId, id, data, tx),
      createdAt: at,
      updatedAt: at,
    });
  }

  async deleteEntries(tx: DbTx, userId: string, ids: string[]): Promise<void> {
    for (const id of ids)
      await tx.db
        .delete(periodEntries)
        .where(and(eq(periodEntries.id, id), eq(periodEntries.userId, userId)));
  }

  // ---------- 3.0：默认值设置（P-37），整行加密，AAD = health:settings:{userId} ----------

  async loadSettings(
    tx: DbTx,
    userId: string,
  ): Promise<{ cycleLengthDays: number; periodLengthDays: number } | null> {
    const [row] = await tx.db
      .select()
      .from(periodSettings)
      .where(eq(periodSettings.userId, userId));
    if (!row) return null;
    const buf = await this.crypto.open(userId, settingsAad(userId), row.payload, tx);
    try {
      return JSON.parse(buf.toString('utf8')) as {
        cycleLengthDays: number;
        periodLengthDays: number;
      };
    } finally {
      buf.fill(0);
    }
  }

  async saveSettings(
    tx: DbTx,
    userId: string,
    data: { cycleLengthDays: number; periodLengthDays: number },
  ): Promise<void> {
    const payload = await this.crypto.seal(userId, settingsAad(userId), JSON.stringify(data), tx);
    const at = this.clock.now();
    await tx.db
      .insert(periodSettings)
      .values({ userId, payload, updatedAt: at })
      .onConflictDoUpdate({ target: periodSettings.userId, set: { payload, updatedAt: at } });
  }

  /** 一键清空（PLAY-01 第 8 条）：物理删除全部经期、日记、设置与授权。返回删除行数。 */
  async deleteAll(tx: DbTx, userId: string): Promise<number> {
    let n = 0;
    n += (await tx.db.delete(periodEntries).where(eq(periodEntries.userId, userId))).rowCount ?? 0;
    n +=
      (await tx.db.delete(periodSettings).where(eq(periodSettings.userId, userId))).rowCount ?? 0;
    n += (await tx.db.delete(grants).where(eq(grants.userId, userId))).rowCount ?? 0;
    return n;
  }
}

function settingsAad(userId: string): string {
  return `health:settings:${userId}`;
}
