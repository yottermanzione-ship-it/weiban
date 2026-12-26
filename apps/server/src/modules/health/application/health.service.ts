/**
 * 经期日记的用户侧用例（HealthEndpoints）与 HealthReadPort 实现。
 * 需求：PLAY-01；设计：docs/architecture/health-data.md；实现说明：docs/backend/health.md。
 */
import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import {
  CreateCycleRequest,
  CycleRecord,
  HealthEndpoints,
  latePeriodRuns,
  type DayLog,
  type PeriodDay,
  Id,
  PredictionResult,
  UpdateAuthorizationRequest,
  UpdateCycleRequest,
  HealthSettings,
  type AuthorizationResponse,
  type ContactsReadPort,
  type HealthReadPort,
  type HealthReadScene,
  type IdentityReadPort,
  type PeriodContext,
  type Tx,
} from '@weiban/contracts';
import {
  AUDIT_LOG,
  AppError,
  CLOCK,
  DATABASE,
  asDbTx,
  parseContract,
  type AuditLog,
  type Clock,
  type Database,
  type DbTx,
} from '../../../platform/index.js';
import { CONTACTS_READ_PORT } from '../../contacts/index.js';
import { IDENTITY_READ_PORT } from '../../identity/index.js';
import {
  P37,
  PREDICTION_DISCLAIMER,
  addDays,
  currentStatus,
  effectiveEnd,
  localDate,
  overlaps,
  predict,
} from '../domain/prediction.js';
import { grants } from '../infra/db/schema.js';
import { HealthStore, type LoadedCycle } from './store.js';
import { SymptomTagService } from './symptom-tags.js';

const ALLOWED_SCENES: ReadonlySet<HealthReadScene> = new Set([
  'direct_reply',
  'proactive_direct',
  'planning',
]);

// 晚记关心与下一次正常周期使用不同的名额。删除最后一条晚记后，原周期 ID
// 仍可能作为下一次经期的锚点；拆出的晚记则沿用之前的同一名额。
function lateCareAnchor(cycle: LoadedCycle) {
  return cycle.careAnchor ?? `late:${cycle.id}`;
}

function toRecord(c: LoadedCycle): CycleRecord {
  return CycleRecord.parse({
    cycleId: c.id,
    startDate: c.startDate,
    endDate: c.endDate,
    dayLogs: c.dayLogs.map((l) => ({
      date: l.date,
      flow: l.flow,
      pain: l.pain,
      symptoms: l.symptoms,
      notes: l.notes,
    })),
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  });
}

@Injectable()
export class HealthService implements HealthReadPort {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
    @Inject(HealthStore) private readonly store: HealthStore,
    @Inject(IDENTITY_READ_PORT) private readonly identity: IdentityReadPort,
    @Inject(CONTACTS_READ_PORT) private readonly contacts: ContactsReadPort,
    @Inject(SymptomTagService) private readonly tags: SymptomTagService,
  ) {}

  /** 预测用默认值：用户自填优先，否则 P-37 的 28 / 5。 */
  private async defaults(tx: DbTx, userId: string) {
    const saved = await this.store.loadSettings(tx, userId);
    return {
      cycleDays: saved?.cycleLengthDays ?? P37.defaultCycleDays,
      periodDays: saved?.periodLengthDays ?? P37.defaultPeriodDays,
    };
  }

  /** 用户时区下的「今天」。 */
  private async today(userId: string, tx?: DbTx): Promise<string> {
    const profile = await this.identity.getProfile(userId, tx);
    return localDate(this.clock.now(), profile?.timeZone ?? 'Asia/Shanghai');
  }

  private assertNoOverlap(
    cycles: LoadedCycle[],
    selfId: string | null,
    start: string,
    end: string,
    today: string,
  ): void {
    for (const c of cycles) {
      if (c.id === selfId) continue;
      if (
        overlaps(start, end, c.startDate, effectiveEnd(c, today)) ||
        c.dayLogs.some((log) => start <= log.date && log.date <= end)
      )
        throw new AppError('conflict', '这段日期与已有的经期记录重叠');
    }
  }

  // ---------- 用户侧接口 ----------

  // 日期不能作为明文键，因此需要与旧版的整段写入共用用户粒度的事务锁。
  private async lockDiary(tx: DbTx, userId: string) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('health:diary:' || $1,0))", [
      userId,
    ]);
  }

  // 预测上限只限制推算的连续天数。旧版允许在未结束的周期里继续记单日，不推断中间的空白日。
  private locateDay(cycles: LoadedCycle[], date: string, today: string) {
    let owner: LoadedCycle | undefined;
    for (const cycle of cycles) {
      const logs = cycle.dayLogs.filter((log) => log.date === date);
      if (!logs.length && (cycle.startDate > date || effectiveEnd(cycle, today) < date)) continue;
      if (owner || logs.length > 1) return { conflict: true } as const;
      owner = cycle;
    }
    return { conflict: false, owner } as const;
  }

  private containing(cycles: LoadedCycle[], date: string, today: string) {
    const day = this.locateDay(cycles, date, today);
    if (day.conflict) throw new AppError('conflict', '这一天有多份经期记录，请先核对历史记录');
    return day.owner;
  }

  private day(cycle: LoadedCycle | undefined, date: string): PeriodDay {
    if (!cycle) return { date, revision: null, log: null, startDate: null };
    const existing = cycle.dayLogs.find((d) => d.date === date);
    const revision = createHash('sha256')
      .update(cycle.revision)
      .update(existing?.revision ?? '')
      .digest('hex');
    return {
      date,
      revision,
      startDate: this.lateRunStart(cycle, date) ?? cycle.startDate,
      log: {
        date,
        flow: existing?.flow ?? null,
        pain: existing?.pain ?? null,
        symptoms: existing?.symptoms ?? [],
        notes: existing?.notes ?? null,
      },
    };
  }

  private lateRunStart(cycle: LoadedCycle, date: string) {
    const end = effectiveEnd(cycle, date);
    if (date <= end) return undefined;
    return latePeriodRuns(cycle.dayLogs, end).find((run) =>
      run.some((log) => log.date === date),
    )?.[0]?.date;
  }

  async readDay(userId: string, input: unknown): Promise<PeriodDay> {
    const { date } = parseContract(HealthEndpoints.readDay.body!, input);
    return this.db.transaction(async (tx) => {
      const today = await this.today(userId, tx);
      if (date > today) throw new AppError('bad_request', '未来的日子还不能记录');
      return this.day(this.containing(await this.store.loadAll(tx, userId), date, today), date);
    });
  }

  private async reassign(tx: DbTx, userId: string, cycleId: string, logs: LoadedCycle['dayLogs']) {
    for (const { entryId, date, flow, pain, symptoms, notes } of logs)
      await this.store.upsertDayLog(tx, userId, entryId, {
        cycleId,
        date,
        flow,
        pain,
        symptoms,
        notes,
      });
  }

  /** 拆并周期会写入明确的结束日。将旧版超出推算范围的日记按实际日期保留，避免挂在已结束的周期之外。 */
  private async separateLateLogs(
    tx: DbTx,
    userId: string,
    cycle: LoadedCycle,
    end: string,
    adjacentTo?: string,
  ) {
    for (const run of latePeriodRuns(cycle.dayLogs, end)) {
      if (
        adjacentTo &&
        run[0]!.date !== addDays(adjacentTo, 1) &&
        run.at(-1)!.date !== addDays(adjacentTo, -1)
      )
        continue;
      const id = await this.store.insertCycle(tx, userId, {
        startDate: run[0]!.date,
        endDate: run.at(-1)!.date,
        careAnchor: lateCareAnchor(cycle),
      });
      await this.reassign(tx, userId, id, run);
    }
  }

  /** 关掉一天可以缩短或拆开原周期；其他日期的加密日记始终留在对应的那一段。 */
  private async excludeDay(
    tx: DbTx,
    userId: string,
    cycle: LoadedCycle,
    date: string,
    today: string,
  ) {
    const end = effectiveEnd(cycle, today);
    if (date > end) {
      // 只关闭明确记录过的这一天，不延长原周期，也不影响其他晚记的日期。
      const log = cycle.dayLogs.find((l) => l.date === date)!;
      await this.store.deleteEntries(tx, userId, [log.entryId]);
      await this.store.touch(tx, userId, cycle.id);
      return;
    }
    await this.separateLateLogs(tx, userId, cycle, end);
    const left = cycle.startDate < date,
      right = end > date;
    const removed = cycle.dayLogs.filter((log) => log.date === date).map((log) => log.entryId);
    if (!left && !right) removed.push(cycle.id);
    await this.store.deleteEntries(tx, userId, removed);
    if (left)
      await this.store.updateCycle(tx, userId, cycle.id, {
        startDate: cycle.startDate,
        endDate: addDays(date, -1),
        careAnchor: cycle.careAnchor,
        careReentry: cycle.careReentry,
      });
    if (right) {
      const span = {
        startDate: addDays(date, 1),
        endDate: cycle.endDate ?? (end < today ? end : null),
        careAnchor: cycle.careAnchor,
        careReentry: cycle.careReentry,
      };
      if (left) {
        const id = await this.store.insertCycle(tx, userId, span);
        await this.reassign(
          tx,
          userId,
          id,
          cycle.dayLogs.filter((log) => log.date > date && log.date <= end),
        );
      } else await this.store.updateCycle(tx, userId, cycle.id, span);
    }
  }

  private reentryAnchor(cycles: LoadedCycle[], today: string) {
    return cycles.find((cycle) => cycle.careReentry?.validOn === today)?.careReentry?.anchor;
  }

  private async includeDay(
    tx: DbTx,
    userId: string,
    cycles: LoadedCycle[],
    date: string,
    today: string,
  ) {
    // 补回空白日时，两边可能仍是旧版日记，而不是独立周期。只拆出紧邻的实际连续段。
    const left = addDays(date, -1);
    const right = addDays(date, 1);
    const adjacent = new Set<LoadedCycle>();
    for (const day of [left, right]) {
      if (day > today) continue;
      const owner = this.containing(cycles, day, today);
      if (owner && day > effectiveEnd(owner, today)) adjacent.add(owner);
    }
    for (const owner of adjacent) {
      await this.separateLateLogs(tx, userId, owner, effectiveEnd(owner, today), date);
    }
    const spans = adjacent.size ? await this.store.loadAll(tx, userId) : cycles;
    const before = spans.find((c) => c.endDate === left);
    const after = spans.find((c) => c.startDate === right);
    const restored = date === today ? this.reentryAnchor(spans, today) : undefined;
    if (!before && !after)
      return this.store.insertCycle(tx, userId, {
        startDate: date,
        // 补回当天晚记仍是明确的一天，不能让明天自动变成经期。
        endDate: date === today && !restored ? null : date,
        careAnchor: restored,
      });
    const startDate = before?.startDate ?? date;
    const id = (before ?? after)!.id;
    const end = after ? effectiveEnd(after, today) : date;
    if (after) await this.separateLateLogs(tx, userId, after, end);
    const open =
      after?.endDate === null && end === today && addDays(startDate, P37.staleOpenDays - 1) >= end;
    await this.store.updateCycle(tx, userId, id, {
      startDate,
      endDate: open ? null : end,
      careAnchor: restored ?? after?.careAnchor ?? before?.careAnchor,
      careReentry: after?.careReentry ?? before?.careReentry,
    });
    if (before && after) {
      await this.reassign(
        tx,
        userId,
        id,
        after.dayLogs.filter((log) => log.date <= end),
      );
      await this.store.deleteEntries(tx, userId, [after.id]);
    }
    return id;
  }

  async writeDay(userId: string, input: unknown): Promise<PeriodDay> {
    const { date, log, expectedRevision } = parseContract(HealthEndpoints.writeDay.body!, input);
    return this.db.transaction(async (tx) => {
      await this.lockDiary(tx, userId);
      const today = await this.today(userId, tx);
      if (date > today) throw new AppError('bad_request', '未来的日子还不能记录');
      const cycles = await this.store.loadAll(tx, userId);
      const cycle = this.containing(cycles, date, today);
      const current = this.day(cycle, date);
      const desired: DayLog | null = log ? { ...log, symptoms: [...new Set(log.symptoms)] } : null;
      // 保存回执遗失时，重复送达相同意图只回读，不重复创建或改写版本。
      if (JSON.stringify(current.log) === JSON.stringify(desired)) return current;
      if (expectedRevision !== current.revision)
        throw new AppError('conflict', '这一天的记录已变化，请重新核对');
      if (!desired) {
        if (cycle) {
          await this.excludeDay(tx, userId, cycle, date, today);
          // 关闭最后一条晚记可能删除了唯一持有锚点的周期。只在仍有历史时延续当天的配额，
          // 不保留删除的日记或建立新记录，次日及以后的正常新周期不继承。
          if (date === today && (cycle.careAnchor || date > effectiveEnd(cycle, today))) {
            const [previous] = await this.store.loadAll(tx, userId);
            if (previous)
              await this.store.updateCycle(tx, userId, previous.id, {
                startDate: previous.startDate,
                endDate: previous.endDate,
                careAnchor: previous.careAnchor,
                careReentry: { anchor: lateCareAnchor(cycle), validOn: today },
              });
          }
        }
        return this.day(undefined, date);
      }
      const existing = cycle?.dayLogs.find((d) => d.date === date);
      if (desired.symptoms.length) {
        const allowed = await this.tags.enabledNames(tx);
        for (const name of desired.symptoms)
          if (!allowed.has(name) && !existing?.symptoms.includes(name))
            throw new AppError('bad_request', '症状标签不在可选列表里');
      }
      const cycleId = cycle?.id ?? (await this.includeDay(tx, userId, cycles, date, today));
      // 推算范围之外的旧记录即使清空细节，也要留下该日的开关状态。
      if (
        desired.flow ||
        desired.pain ||
        desired.symptoms.length ||
        desired.notes ||
        (cycle && date > effectiveEnd(cycle, today))
      )
        await this.store.upsertDayLog(tx, userId, existing?.entryId ?? null, {
          ...desired,
          cycleId,
        });
      else if (existing) await this.store.deleteEntries(tx, userId, [existing.entryId]);
      if (cycle) await this.store.touch(tx, userId, cycle.id);
      const saved = (await this.store.loadAll(tx, userId)).find((c) => c.id === cycleId);
      if (!saved) throw new AppError('internal_error', '记录未能保存');
      return this.day(saved, date);
    });
  }

  async createCycle(userId: string, input: unknown): Promise<CycleRecord> {
    const body = parseContract(CreateCycleRequest, input);
    return this.db.transaction(async (tx) => {
      await this.lockDiary(tx, userId);
      const today = await this.today(userId, tx);
      if (body.startDate > today) throw new AppError('bad_request', '开始日不能晚于今天');
      const cycles = await this.store.loadAll(tx, userId);
      this.assertNoOverlap(
        cycles,
        null,
        body.startDate,
        effectiveEnd({ id: '', startDate: body.startDate, endDate: null }, today),
        today,
      );
      const id = await this.store.insertCycle(tx, userId, {
        startDate: body.startDate,
        endDate: null,
        careAnchor: body.startDate === today ? this.reentryAnchor(cycles, today) : undefined,
      });
      const created = (await this.store.loadAll(tx, userId)).find((c) => c.id === id);
      if (!created) throw new AppError('internal_error', '记录未能保存');
      return toRecord(created);
    });
  }

  async updateCycle(userId: string, cycleId: string, input: unknown): Promise<CycleRecord> {
    parseContract(Id, cycleId);
    const body = parseContract(UpdateCycleRequest, input);
    return this.db.transaction(async (tx) => {
      await this.lockDiary(tx, userId);
      const today = await this.today(userId, tx);
      const cycles = await this.store.loadAll(tx, userId);
      const cycle = cycles.find((c) => c.id === cycleId);
      if (!cycle) throw new AppError('not_found', '经期记录不存在');
      if (body.endDate !== undefined) {
        if (body.endDate < cycle.startDate)
          throw new AppError('bad_request', '结束日不能早于开始日');
        if (body.endDate > today) throw new AppError('bad_request', '结束日不能晚于今天');
        this.assertNoOverlap(cycles, cycle.id, cycle.startDate, body.endDate, today);
        await this.store.updateCycle(tx, userId, cycle.id, {
          startDate: cycle.startDate,
          endDate: body.endDate,
          careAnchor: cycle.careAnchor,
          careReentry: cycle.careReentry,
        });
        // 结束日提前后，落在范围外的日记一并删除（它们已不属于这次经期）。
        const outside = cycle.dayLogs.filter((l) => l.date > body.endDate!);
        await this.store.deleteEntries(
          tx,
          userId,
          outside.map((l) => l.entryId),
        );
        cycle.endDate = body.endDate;
        cycle.dayLogs = cycle.dayLogs.filter((l) => l.date <= body.endDate!);
      }
      if (body.dayLog) {
        const log = body.dayLog;
        if (log.date < cycle.startDate || log.date > today)
          throw new AppError('bad_request', '日记日期不在这次经期内');
        if (cycle.endDate && log.date > cycle.endDate)
          throw new AppError('bad_request', '日记日期不在这次经期内');
        const owner = this.containing(cycles, log.date, today);
        if (owner && owner.id !== cycle.id)
          throw new AppError('conflict', '这一天已属于另一份经期记录');
        const symptoms = [...new Set(log.symptoms)];
        const existing = cycle.dayLogs.find((l) => l.date === log.date);
        // 只能选管理员列表里启用中的标签；这条日记原有的旧标签（可能已停用）允许保留。
        const allowed = await this.tags.enabledNames(tx);
        for (const name of symptoms)
          if (!allowed.has(name) && !existing?.symptoms.includes(name))
            throw new AppError('bad_request', '症状标签不在可选列表里');
        await this.store.upsertDayLog(tx, userId, existing?.entryId ?? null, {
          cycleId: cycle.id,
          date: log.date,
          flow: log.flow,
          pain: log.pain,
          symptoms,
          notes: log.notes,
        });
        if (body.endDate === undefined) await this.store.touch(tx, userId, cycle.id);
      }
      const updated = (await this.store.loadAll(tx, userId)).find((c) => c.id === cycleId);
      if (!updated) throw new AppError('internal_error', '记录未能保存');
      return toRecord(updated);
    });
  }

  async deleteCycle(userId: string, cycleId: string): Promise<void> {
    parseContract(Id, cycleId);
    await this.db.transaction(async (tx) => {
      await this.lockDiary(tx, userId);
      const cycles = await this.store.loadAll(tx, userId);
      const cycle = cycles.find((c) => c.id === cycleId);
      if (!cycle) throw new AppError('not_found', '经期记录不存在');
      await this.store.deleteEntries(tx, userId, [
        ...cycle.dayLogs.map((l) => l.entryId),
        cycle.id,
      ]);
    });
  }

  async listCycles(userId: string, input: unknown) {
    const query = parseContract(HealthEndpoints.listCycles.query!, input) as {
      cursor?: string;
      limit: number;
    };
    const offset = query.cursor ? Number.parseInt(query.cursor, 10) : 0;
    if (!Number.isInteger(offset) || offset < 0) throw new AppError('bad_request', '游标不正确');
    const cycles = await this.db.transaction((tx) => this.store.loadAll(tx, userId));
    const page = cycles.slice(offset, offset + query.limit);
    const next = offset + page.length;
    return {
      items: page.map(toRecord),
      nextCursor: next < cycles.length ? String(next) : null,
    };
  }

  async getPrediction(userId: string): Promise<PredictionResult> {
    return this.db.transaction(async (tx) => {
      const today = await this.today(userId, tx);
      const cycles = await this.store.loadAll(tx, userId);
      return PredictionResult.parse({
        ...predict(cycles, today, await this.defaults(tx, userId)),
        disclaimer: PREDICTION_DISCLAIMER,
      });
    });
  }

  async getAuthorization(userId: string): Promise<AuthorizationResponse> {
    return { authorizedCharacterIds: await this.getAuthorizedCharacters(userId) };
  }

  async updateAuthorization(userId: string, input: unknown): Promise<AuthorizationResponse> {
    const body = parseContract(UpdateAuthorizationRequest, input);
    const wanted = [...new Set(body.authorizedCharacterIds)];
    return this.db.transaction(async (tx) => {
      await this.lockDiary(tx, userId);
      for (const characterId of wanted) {
        const contact = await this.contacts.getActiveContact(userId, characterId, tx);
        if (!contact || contact.status !== 'active')
          throw new AppError('bad_request', '只能授权通讯录里的角色');
      }
      const current = await tx.db
        .select({ characterId: grants.characterId })
        .from(grants)
        .where(eq(grants.userId, userId));
      const have = new Set(current.map((r) => r.characterId));
      const removed = [...have].filter((id) => !wanted.includes(id));
      const added = wanted.filter((id) => !have.has(id));
      if (removed.length)
        await tx.db
          .delete(grants)
          .where(and(eq(grants.userId, userId), inArray(grants.characterId, removed)));
      const at = this.clock.now();
      for (const characterId of added)
        await tx.db
          .insert(grants)
          .values({ userId, characterId, grantedAt: at })
          .onConflictDoNothing();
      // 审计只记「谁授权 / 撤销了哪个角色」，不记任何经期内容（health-data.md 第 6 节）。
      if (added.length || removed.length)
        await this.audit.record(
          {
            module: 'health',
            action: 'health.authorization_updated',
            actorType: 'user',
            actorId: userId,
            targetType: 'user',
            targetId: userId,
            details: { added, removed },
          },
          tx,
        );
      return { authorizedCharacterIds: wanted.sort() };
    });
  }

  // ---------- 3.0：默认值设置（P-37）与一键清空（PLAY-01 第 8 条） ----------

  async getSettings(userId: string): Promise<HealthSettings> {
    return this.db.transaction(async (tx) => {
      const saved = await this.store.loadSettings(tx, userId);
      return {
        cycleLengthDays: saved?.cycleLengthDays ?? P37.defaultCycleDays,
        periodLengthDays: saved?.periodLengthDays ?? P37.defaultPeriodDays,
        userProvided: !!saved,
      };
    });
  }

  async updateSettings(userId: string, input: unknown): Promise<HealthSettings> {
    const body = parseContract(HealthEndpoints.updateSettings.body!, input);
    if (body.periodLengthDays >= body.cycleLengthDays)
      throw new AppError('bad_request', '经期天数应小于周期长度');
    await this.db.transaction((tx) =>
      this.store.saveSettings(tx, userId, {
        cycleLengthDays: body.cycleLengthDays,
        periodLengthDays: body.periodLengthDays,
      }),
    );
    return { ...body, userProvided: true };
  }

  async clearAll(userId: string, input: unknown): Promise<void> {
    parseContract(HealthEndpoints.clearAll.body!, input);
    await this.db.transaction(async (tx) => {
      await this.lockDiary(tx, userId);
      await this.store.deleteAll(tx, userId);
      // 审计只记「清空了」，不记任何内容（health-data.md 第 6 节）。
      await this.audit.record(
        {
          module: 'health',
          action: 'health.cleared',
          actorType: 'user',
          actorId: userId,
          targetType: 'user',
          targetId: userId,
        },
        tx,
      );
    });
  }

  // ---------- HealthReadPort（只给 ai-runtime） ----------

  async getAuthorizedCharacters(userId: string): Promise<string[]> {
    parseContract(Id, userId);
    const rows = await this.db.db
      .select({ characterId: grants.characterId })
      .from(grants)
      .where(eq(grants.userId, userId))
      .orderBy(grants.grantedAt, grants.characterId);
    return rows.map((r) => r.characterId);
  }

  async getPeriodContext(
    input: {
      userId: string;
      characterId: string;
      scene: HealthReadScene;
    },
    transaction?: Tx,
  ): Promise<PeriodContext | null> {
    if (!ALLOWED_SCENES.has(input.scene)) return null;
    parseContract(Id, input.userId);
    parseContract(Id, input.characterId);
    const read = async (tx: DbTx): Promise<PeriodContext | null> => {
      // 在落消息的事务里再次核对，不能将请求生成之前的旧授权沿用到写入。
      if (transaction) await this.lockDiary(tx, input.userId);
      // 每次实时查授权（不缓存），撤销立即生效。
      const [grant] = await tx.db
        .select()
        .from(grants)
        .where(and(eq(grants.userId, input.userId), eq(grants.characterId, input.characterId)));
      if (!grant) return null;
      const cycles = await this.store.loadAll(tx, input.userId);
      if (!cycles.length) return null;
      const today = await this.today(input.userId, tx);
      // 已有数据冲突时不猜测哪份有效，也不把冲突的内容传入角色上下文。
      const day = this.locateDay(cycles, today, today);
      if (day.conflict) return null;
      const todayLog = day.owner?.dayLogs.find((log) => log.date === today);
      const lateStart = day.owner && this.lateRunStart(day.owner, today);
      const status =
        lateStart && day.owner
          ? currentStatus([{ id: day.owner.id, startDate: lateStart, endDate: today }], today)
          : currentStatus(cycles, today);
      const prediction = predict(cycles, today, await this.defaults(tx, input.userId));
      // cycleKey：以「上一次经期」为锚点的不透明哈希，不含日期。经期前提醒与该次经期中的关心
      // 落在同一个 key 下（提醒时锚点是最近一次经期；进入新经期后锚点是它的前一次）。
      const ascending = [...cycles].sort((a, b) => a.startDate.localeCompare(b.startDate));
      let anchor: string;
      const restored = day.owner && this.reentryAnchor(cycles, today);
      if (restored) {
        anchor = restored;
      } else if (day.owner && (lateStart || day.owner.careAnchor)) {
        anchor = lateCareAnchor(day.owner);
      } else if (status.current) {
        const idx = ascending.findIndex((c) => c.id === status.current!.id);
        anchor = idx > 0 ? ascending[idx - 1]!.id : 'first';
      } else {
        anchor = ascending[ascending.length - 1]!.id;
      }
      const cycleKey = createHash('sha256')
        .update(`weiban.health.cycle:${input.userId}:${anchor}`)
        .digest('base64url')
        .slice(0, 22);
      return {
        inPeriod: status.inPeriod,
        dayOfPeriod: status.dayOfPeriod,
        predictedNextStart: prediction.predictedNextStart,
        todayPain: todayLog?.pain ?? null,
        todaySymptoms: todayLog?.symptoms ?? [],
        longPeriodHint: status.inPeriod && (status.dayOfPeriod ?? 0) > P37.longPeriodDays,
        prediction: prediction.confidence,
        cycleKey,
      };
    };
    return transaction ? read(asDbTx(transaction)) : this.db.transaction(read);
  }
}
