import { describe, expect, it, vi } from 'vitest';
import { TestClock } from '../../../platform/clock/clock.js';
import type { AppConfig } from '../../../platform/config/config.js';
import type { EnvelopeCrypto } from '../../../platform/crypto/envelope.js';
import type { AuditLog } from '../../../platform/audit/audit-log.js';
import type { Database } from '../../../platform/db/database.js';
import type { JobQueue } from '../../../platform/jobs/job-queue.js';
import type { Logger } from '../../../platform/logging/logger.js';
import type { UserDataRegistry } from '../../../platform/deletion/user-data-registry.js';
import type { CharacterPurgeRegistry } from '../../../platform/deletion/character-purge-registry.js';
import type { ObjectStorage } from '../infra/storage.js';
import type { MediaAccountStatus } from '../tokens.js';
import { MediaService } from './media.js';

function makeRow(id: string, state: 'pending' | 'deleting', storageKey: string) {
  return {
    id,
    ownerId: null,
    purpose: 'chat_image',
    mimeType: 'image/webp',
    sizeBytes: 128,
    width: 10,
    height: 10,
    storageKey,
    thumbStorageKey: null,
    state,
    durationMs: null,
    transcriptStatus: null,
    transcriptCiphertext: null,
    contentHash: null,
    expiresAt: state === 'deleting' ? new Date('2026-12-16T00:00:00.000Z') : null,
    createdAt: new Date('2026-12-15T23:00:00.000Z'),
  };
}

function makeHarness(rows: ReturnType<typeof makeRow>[], failStorageKey: string) {
  const deletedRows: string[] = [];
  const deletedKeys: string[] = [];
  const warn = vi.fn();
  const logger = {
    child: vi.fn(() => ({ warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() })),
    warn,
  } as unknown as Logger;

  const database = {
    db: {
      select: vi.fn(() => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => rows,
            }),
          }),
        }),
      })),
      update: vi.fn(() => ({
        set: () => ({
          where: async () => undefined,
        }),
      })),
      delete: vi.fn(() => ({
        where: async () => {
          deletedRows.push('deleted');
        },
      })),
    },
  } as unknown as Database;

  const storage = {
    delete: vi.fn(async (key: string) => {
      if (key === failStorageKey) throw new Error('storage timeout');
      deletedKeys.push(key);
    }),
  } as unknown as ObjectStorage;

  const service = new MediaService(
    database,
    new TestClock('2026-12-16T01:00:00.000Z'),
    {} as EnvelopeCrypto,
    storage,
    { media: { publicBaseUrl: 'http://localhost:3000' } } as AppConfig,
    {} as AuditLog,
    {} as UserDataRegistry,
    {} as CharacterPurgeRegistry,
    {} as JobQueue,
    {} as MediaAccountStatus,
    null,
    logger,
  );

  return { service, storage, deletedKeys, deletedRows, warn };
}

describe('S13：MediaService.recoverUploads 与 runLifecycle 逐行异常隔离', () => {
  it('recoverUploads 单条坏对象抛错时记录告警计数，不阻断后续对象清扫', async () => {
    const rows = [
      makeRow('0199f0a0-0000-7000-8000-000000000101', 'pending', 'ok-1.sealed'),
      makeRow('0199f0a0-0000-7000-8000-000000000102', 'pending', 'bad-2.sealed'),
      makeRow('0199f0a0-0000-7000-8000-000000000103', 'pending', 'ok-3.sealed'),
    ];
    const h = makeHarness(rows, 'bad-2.sealed');

    const summary = await h.service.recoverUploads();

    expect(summary).toEqual({ scanned: 3, removed: 2, failed: 1 });
    expect(h.deletedKeys).toEqual(['ok-1.sealed', 'ok-3.sealed']);
    expect(h.deletedRows).toHaveLength(2);
    expect(h.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaId: '0199f0a0-0000-7000-8000-000000000102',
        state: 'pending',
        purpose: 'chat_image',
      }),
      '媒体上传回收失败，保留待后续重试',
    );
    expect(h.warn).toHaveBeenCalledWith(
      { scanned: 3, removed: 2, failed: 1 },
      '媒体上传回收本轮存在失败项',
    );
  });

  it('runLifecycle 单条删除失败时记录结构化告警并继续清理其余过期对象', async () => {
    const rows = [
      makeRow('0199f0a0-0000-7000-8000-000000000201', 'deleting', 'bad-1.sealed'),
      makeRow('0199f0a0-0000-7000-8000-000000000202', 'deleting', 'ok-2.sealed'),
      makeRow('0199f0a0-0000-7000-8000-000000000203', 'deleting', 'ok-3.sealed'),
    ];
    const h = makeHarness(rows, 'bad-1.sealed');

    const summary = await h.service.runLifecycle();

    expect(summary).toEqual({ scanned: 3, removed: 2, failed: 1 });
    expect(h.deletedKeys).toEqual(['ok-2.sealed', 'ok-3.sealed']);
    expect(h.deletedRows).toHaveLength(2);
    expect(h.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaId: '0199f0a0-0000-7000-8000-000000000201',
        state: 'deleting',
      }),
      '媒体生命周期清理失败，保留待后续重试',
    );
    expect(h.warn).toHaveBeenCalledWith(
      { scanned: 3, removed: 2, failed: 1 },
      '媒体生命周期清理本轮存在失败项',
    );
  });
});
