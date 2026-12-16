import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import type {
  ContactsWritePort,
  IdentityMembershipReadPort,
  MediaReadPort,
  MediaSystemPort,
  SyncPort,
} from '@weiban/contracts';
import { TestClock } from '../../../platform/clock/clock.js';
import type { AuditLog } from '../../../platform/audit/audit-log.js';
import type { CharacterPurgeRegistry } from '../../../platform/deletion/character-purge-registry.js';
import type { UserDataRegistry } from '../../../platform/deletion/user-data-registry.js';
import type { JobQueue } from '../../../platform/jobs/job-queue.js';
import type { Logger } from '../../../platform/logging/logger.js';
import type { LinkPreviewService } from '../../media/index.js';
import { PlazaLifecycle } from './plaza-lifecycle.js';
import type { PlazaService } from './plaza.service.js';
import type { PlazaStore } from './plaza-store.js';
import { RoleRequestService } from './role-requests.service.js';

function uid(n: number): string {
  return `0199f0a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

interface FakeRequestRow {
  id: string;
  userId: string;
  roleName: string;
  status: string;
  characterId: string;
  fulfillmentAttachPending: boolean;
  addedToContacts: boolean;
  feeState: string;
  feeHoldId: string | null;
  pointsCost: number;
  adminMessage: string | null;
  updatedAt: Date;
}

describe('PlazaLifecycle 清理隔离与 RoleRequestService 自动加好友退避推进（S10）', () => {
  it('sweepFees 抛错不阻断 sweepFulfillmentDelivery；后者抛错亦被隔离', async () => {
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as unknown as Logger;
    const sweepFees = vi.fn(async () => {
      throw new Error('billing unavailable');
    });
    const sweepFulfillmentDelivery = vi.fn(async () => undefined);
    const lifecycle = new PlazaLifecycle(
      {} as PlazaStore,
      {} as PlazaService,
      {} as JobQueue,
      {} as UserDataRegistry,
      {} as CharacterPurgeRegistry,
      {} as MediaSystemPort,
      { sweepFees, sweepFulfillmentDelivery } as unknown as RoleRequestService,
      logger,
    );

    await lifecycle.sweepRoleRequestMaintenance();
    expect(sweepFees).toHaveBeenCalledTimes(1);
    expect(sweepFulfillmentDelivery).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('51 条待自动加好友中前 50 条持续失败时，首轮即推进到第 51 条成功交付，且次轮跳过退避中的失败项', async () => {
    const clock = new TestClock('2026-12-16T08:00:00.000Z');
    const dialect = new PgDialect();
    const pendingRows = new Map<string, FakeRequestRow>();
    for (let i = 1; i <= 51; i++) {
      const id = uid(i);
      pendingRows.set(id, {
        id,
        userId: uid(1000 + i),
        roleName: `角色${i}`,
        status: 'completed',
        characterId: uid(2000 + i),
        fulfillmentAttachPending: true,
        addedToContacts: false,
        feeState: 'none',
        feeHoldId: null,
        pointsCost: 0,
        adminMessage: null,
        updatedAt: clock.now(),
      });
    }

    const db = {
      db: {
        select: vi.fn(() => ({
          from: () => ({
            where: (whereClause: unknown) => ({
              orderBy: () => ({
                limit: async (n: number) => {
                  const compiled = dialect.sqlToQuery(whereClause as never);
                  // where 条件可能是 [true] 或 [true, afterId]
                  const afterId = compiled.params.length >= 2 ? String(compiled.params[1]) : null;
                  return [...pendingRows.values()]
                    .filter((r) => r.fulfillmentAttachPending && (!afterId || r.id > afterId))
                    .sort((a, b) => a.id.localeCompare(b.id))
                    .slice(0, n)
                    .map((r) => ({ ...r }));
                },
              }),
            }),
          }),
        })),
      },
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          db: {
            update: () => ({
              set: (patch: Partial<FakeRequestRow>) => ({
                where: (whereClause: unknown) => ({
                  returning: async () => {
                    const compiled = dialect.sqlToQuery(whereClause as never);
                    const id = String(compiled.params[0]);
                    const row = pendingRows.get(id);
                    if (!row || !row.fulfillmentAttachPending) return [];
                    Object.assign(row, patch);
                    return [{ ...row }];
                  },
                }),
              }),
            }),
          },
        };
        return fn(tx);
      }),
    };

    const attemptsById = new Map<string, number>();
    const failingIds = new Set(Array.from({ length: 50 }, (_, i) => uid(i + 1)));
    const contactsWrite: ContactsWritePort = {
      addForUser: vi.fn(async ({ idempotencyKey }: { idempotencyKey: string }) => {
        attemptsById.set(idempotencyKey, (attemptsById.get(idempotencyKey) ?? 0) + 1);
        if (failingIds.has(idempotencyKey)) {
          throw new Error(`persistent failure: ${idempotencyKey}`);
        }
        return { ok: true as const, value: { contactId: uid(9999) } };
      }),
    } as unknown as ContactsWritePort;

    const service = new RoleRequestService(
      { db, clock } as unknown as PlazaStore,
      { appendUpdate: vi.fn(async () => 1) } as unknown as SyncPort,
      {} as AuditLog,
      {} as MediaSystemPort,
      {} as MediaReadPort,
      undefined as unknown as LinkPreviewService,
      contactsWrite,
      {} as IdentityMembershipReadPort,
    );

    // 第 1 轮：前 50 条失败被隔离并退避，分页游标自动推进至第 51 条并成功交付
    await service.sweepFulfillmentDelivery(50);
    expect(pendingRows.get(uid(51))).toMatchObject({
      fulfillmentAttachPending: false,
      addedToContacts: true,
    });
    expect(attemptsById.get(uid(51))).toBe(1);
    expect(attemptsById.get(uid(1))).toBe(1);

    // 10 分钟后第 2 轮（处于 15 分钟退避窗口内）：新增第 52 条立即可交付，前 50 条被跳过不空转
    clock.advance(10 * 60_000);
    pendingRows.set(uid(52), {
      id: uid(52),
      userId: uid(1052),
      roleName: '角色52',
      status: 'completed',
      characterId: uid(2052),
      fulfillmentAttachPending: true,
      addedToContacts: false,
      feeState: 'none',
      feeHoldId: null,
      pointsCost: 0,
      adminMessage: null,
      updatedAt: clock.now(),
    });
    await service.sweepFulfillmentDelivery(50);
    expect(pendingRows.get(uid(52))).toMatchObject({
      fulfillmentAttachPending: false,
      addedToContacts: true,
    });
    expect(attemptsById.get(uid(1))).toBe(1);

    // 再过 6 分钟（已超过 15 分钟退避窗口），前 50 条故障解除后重新尝试并恢复成功
    failingIds.delete(uid(1));
    clock.advance(6 * 60_000);
    await service.sweepFulfillmentDelivery(50);
    expect(pendingRows.get(uid(1))).toMatchObject({
      fulfillmentAttachPending: false,
      addedToContacts: true,
    });
    expect(attemptsById.get(uid(1))).toBe(2);
  });
});
