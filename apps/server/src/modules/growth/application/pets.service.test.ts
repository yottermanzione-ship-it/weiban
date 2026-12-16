import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import type { MediaReadPort, MediaSystemPort } from '@weiban/contracts';
import type { AuditLog } from '../../../platform/audit/audit-log.js';
import { TestClock } from '../../../platform/clock/clock.js';
import type { Database, DbTx } from '../../../platform/db/database.js';
import type { Outbox } from '../../../platform/events/outbox.js';
import type { Logger } from '../../../platform/logging/logger.js';
import type { CardsService } from './cards.service.js';
import type { GrowthContext } from './context.js';
import { PetsService } from './pets.service.js';

const USER_1 = '0199f0a0-0000-7000-8000-000000003001';
const USER_2 = '0199f0a0-0000-7000-8000-000000003002';
const USER_3 = '0199f0a0-0000-7000-8000-000000003003';
const CHAR_1 = '0199f0a0-0000-7000-8000-000000003011';
const PET_1 = '0199f0a0-0000-7000-8000-000000003101';
const PET_2 = '0199f0a0-0000-7000-8000-000000003102';
const PET_3 = '0199f0a0-0000-7000-8000-000000003103';

function makePetRow(
  id: string,
  userId: string,
  stage: 'baby' | 'junior' | 'adult',
  adoptedOn: string,
) {
  return {
    id,
    userId,
    characterId: CHAR_1,
    speciesId: '0199f0a0-0000-7000-8000-000000003201',
    appearanceId: '0199f0a0-0000-7000-8000-000000003202',
    name: '小团子',
    stage,
    status: 'active',
    adoptedOn,
    intimacy: 0,
    allowMomentsShare: false,
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
    updatedAt: new Date('2026-11-01T00:00:00.000Z'),
  };
}

describe('S14：PetsService.sweepStages 异常记录结构化日志并保持单条隔离', () => {
  it('单条宠物推进或时区查询抛错时记录 error/warn 日志，不静默吞错且继续推进后续宠物', async () => {
    const rows = [
      makePetRow(PET_1, USER_1, 'baby', '2026-11-01'), // 推进事务抛错
      makePetRow(PET_2, USER_2, 'baby', '2026-11-01'), // 时区查询抛错
      makePetRow(PET_3, USER_3, 'baby', '2026-11-01'), // 正常推进
    ];
    const advancedPetIds: string[] = [];
    const errorLog = vi.fn();
    const warnLog = vi.fn();
    const logger = {
      child: vi.fn(() => ({ error: errorLog, warn: warnLog, info: vi.fn(), debug: vi.fn() })),
    } as unknown as Logger;

    let txAttempt = 0;
    const db = {
      db: {
        select: vi.fn(() => ({
          from: () => ({
            where: async () => rows,
          }),
        })),
      },
      transaction: vi.fn(async (fn: (tx: DbTx) => Promise<void>) => {
        txAttempt += 1;
        await fn({} as DbTx);
      }),
    } as unknown as Database;

    const ctx = {
      timeZone: vi.fn(async (userId: string) => {
        if (userId === USER_2) throw new Error('identity unavailable');
        return 'Asia/Shanghai';
      }),
      todayIn: vi.fn(() => '2026-12-16'),
    } as unknown as GrowthContext;

    const service = new PetsService(
      db,
      new TestClock('2026-12-16T08:00:00.000Z'),
      {} as Outbox,
      {} as AuditLog,
      {} as MediaReadPort,
      {} as MediaSystemPort,
      {} as CardsService,
      ctx,
      logger,
    );

    vi.spyOn(
      service as unknown as {
        advanceStage: (tx: DbTx, row: { id: string }, today: string) => Promise<void>;
      },
      'advanceStage',
    ).mockImplementation(async (_tx, row) => {
      if (row.id === PET_1) throw new Error('db lock timeout');
      advancedPetIds.push(row.id);
    });

    await service.sweepStages();

    // PET_1 和 PET_2 均失败，但 PET_3 仍成功推进
    expect(txAttempt).toBe(2);
    expect(advancedPetIds).toEqual([PET_3]);

    // 不再静默吞错：每条失败都有结构化 error 日志（不含宠物昵称）+ 本轮汇总 warn 日志
    expect(errorLog).toHaveBeenCalledTimes(2);
    expect(errorLog).toHaveBeenCalledWith(
      expect.objectContaining({
        petId: PET_1,
        userId: USER_1,
        characterId: CHAR_1,
        stage: 'baby',
      }),
      'growth 宠物阶段推进失败，下个小时重试',
    );
    expect(errorLog).toHaveBeenCalledWith(
      expect.objectContaining({
        petId: PET_2,
        userId: USER_2,
        characterId: CHAR_1,
        stage: 'baby',
      }),
      'growth 宠物阶段推进失败，下个小时重试',
    );
    expect(warnLog).toHaveBeenCalledWith(
      { scanned: 3, failed: 2 },
      'growth 宠物阶段扫描本轮存在失败项',
    );
  });
});
