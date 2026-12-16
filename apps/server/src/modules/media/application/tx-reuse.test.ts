import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { MediaMetadata, MediaPurpose } from '@weiban/contracts';
import { TestClock } from '../../../platform/clock/clock.js';
import type { AppConfig } from '../../../platform/config/config.js';
import type { EnvelopeCrypto } from '../../../platform/crypto/envelope.js';
import type { AuditLog } from '../../../platform/audit/audit-log.js';
import { Database, type DbTx } from '../../../platform/db/database.js';
import type { JobQueue } from '../../../platform/jobs/job-queue.js';
import type { UserDataRegistry } from '../../../platform/deletion/user-data-registry.js';
import type { CharacterPurgeRegistry } from '../../../platform/deletion/character-purge-registry.js';
import type { ObjectStorage } from '../infra/storage.js';
import type { MediaAccountStatus } from '../tokens.js';
import { MediaAssetService } from './assets.js';
import { MediaService } from './media.js';

/** 用真实 Database.transaction() 构造 PgTx，使 asDbTx 校验与 Drizzle 查询全链路生效，同时隔离真实网络。 */
async function withFakePgTx(
  rows: unknown[],
  fn: (tx: DbTx, select: ReturnType<typeof vi.fn>) => Promise<void>,
): Promise<void> {
  const hostDb = new Database({ url: 'postgres://weiban:test@127.0.0.1:5432/weiban_test' });
  const fakeClient = {
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    on: vi.fn(),
    removeListener: vi.fn(),
    release: vi.fn(),
  } as unknown as pg.PoolClient;
  vi.spyOn(hostDb.pool, 'connect').mockResolvedValueOnce(fakeClient as never);
  const where = vi.fn(async () => rows);
  const innerJoin = vi.fn(() => ({ where }));
  const from = vi.fn(() => ({ where, innerJoin }));
  const select = vi.fn(() => ({ from }));
  try {
    await hostDb.transaction(async (tx) => {
      Object.defineProperty(tx, 'db', { value: { select } });
      await fn(tx, select);
    });
  } finally {
    await hostDb.close();
  }
}

function makePoisonDatabase() {
  const fail = vi.fn(() => {
    throw new Error('BUG: 事务内二次借用了业务连接池 this.database.db');
  });
  return {
    db: { select: fail, insert: fail, update: fail, delete: fail },
    query: fail,
    transaction: fail,
  } as unknown as Database;
}

describe('MediaService 与 MediaAssetService 事务连接复用（S03）', () => {
  const userId = '0199f0a0-0000-7000-8000-000000000001';
  const mediaId = '0199f0a0-0000-7000-8000-000000000010';
  const mediaId2 = '0199f0a0-0000-7000-8000-000000000011';
  const stickerId = '0199f0a0-0000-7000-8000-000000000020';

  function makeMediaService() {
    const poisonDb = makePoisonDatabase();
    const crypto = {
      seal: vi.fn(async () => {
        throw new Error('BUG: 元数据校验路径不应签发下载链接（crypto.seal）');
      }),
    } as unknown as EnvelopeCrypto;
    const service = new MediaService(
      poisonDb,
      new TestClock('2026-12-16T00:00:00.000Z'),
      crypto,
      {} as ObjectStorage,
      { media: { publicBaseUrl: 'http://localhost:3000' } } as AppConfig,
      {} as AuditLog,
      {} as UserDataRegistry,
      {} as CharacterPurgeRegistry,
      {} as JobQueue,
      {} as MediaAccountStatus,
    );
    return { service, crypto };
  }

  it('canUse / findUsable / findUsableMany 传入 tx 时只走 tx.db，不二次借连接、不签发链接', async () => {
    const { service, crypto } = makeMediaService();
    const row = {
      id: mediaId,
      ownerId: userId,
      purpose: 'chat_image',
      mimeType: 'image/png',
      sizeBytes: 12345,
      width: 640,
      height: 480,
      durationMs: null,
      state: 'ready',
      createdAt: new Date('2026-12-16T00:00:00.000Z'),
    };
    await withFakePgTx([row], async (tx, select) => {
      expect(await service.canUse(userId, mediaId, ['chat_image'], tx)).toBe(true);
      const usable = await service.findUsable(userId, mediaId, ['chat_image'], tx);
      expect(usable).toEqual<MediaMetadata>({
        mediaId,
        purpose: 'chat_image',
        mimeType: 'image/png',
        sizeBytes: 12345,
        width: 640,
        height: 480,
        durationMs: null,
      });
      expect(await service.findUsable(userId, mediaId, ['chat_voice'], tx)).toBeNull();
      expect(select).toHaveBeenCalledTimes(3);
    });

    await withFakePgTx(
      [
        row,
        {
          ...row,
          id: mediaId2,
          ownerId: null,
          purpose: 'chat_image' as MediaPurpose,
        },
      ],
      async (tx, select) => {
        const batch = await service.findUsableMany(
          userId,
          [mediaId, mediaId, mediaId2],
          ['chat_image'],
          tx,
        );
        // 平台 owner=null 的 chat_image 不是素材库用途，仍保持原 canUse 业务规则被拒绝
        expect(Object.keys(batch)).toEqual([mediaId]);
        expect(select).toHaveBeenCalledTimes(1);
      },
    );
    expect(crypto.seal).not.toHaveBeenCalled();
  });

  it('getMediaMetadata / getMediaMetadataMany 传入 tx 时只走 tx.db 且零下载链接签发', async () => {
    const { service, crypto } = makeMediaService();
    const row = {
      id: mediaId,
      ownerId: null,
      purpose: 'character_avatar',
      mimeType: 'image/webp',
      sizeBytes: 4096,
      width: 256,
      height: 256,
      durationMs: null,
      state: 'ready',
      createdAt: new Date('2026-12-16T00:00:00.000Z'),
    };
    const expected: MediaMetadata = {
      mediaId,
      purpose: 'character_avatar',
      mimeType: 'image/webp',
      sizeBytes: 4096,
      width: 256,
      height: 256,
      durationMs: null,
    };

    await withFakePgTx([row], async (tx, select) => {
      const single = await service.getMediaMetadata(userId, mediaId, tx);
      expect(single).toEqual(expected);
      expect(select).toHaveBeenCalledTimes(1);
    });

    await withFakePgTx([row], async (tx, select) => {
      const many = await service.getMediaMetadataMany(userId, [mediaId, mediaId], tx);
      expect(many[mediaId]).toEqual(expected);
      expect(select).toHaveBeenCalledTimes(1);
    });
    expect(crypto.seal).not.toHaveBeenCalled();
  });

  it('canSendSticker（user 与 library 双分支）传入 tx 时只走 tx.db，不二次借连接', async () => {
    const poisonDb = makePoisonDatabase();
    const assets = new MediaAssetService(
      poisonDb,
      new TestClock('2026-12-16T00:00:00.000Z'),
      {} as AuditLog,
      {} as MediaService,
    );

    await withFakePgTx([{ mediaId }], async (tx, select) => {
      expect(await assets.canSendSticker(userId, { stickerId, source: 'user', mediaId }, tx)).toBe(
        true,
      );
      expect(
        await assets.canSendSticker(userId, { stickerId, source: 'user', mediaId: mediaId2 }, tx),
      ).toBe(false);
      expect(select).toHaveBeenCalledTimes(2);
    });

    await withFakePgTx([{ mediaId }], async (tx, select) => {
      expect(
        await assets.canSendSticker(userId, { stickerId, source: 'library', mediaId }, tx),
      ).toBe(true);
      expect(select).toHaveBeenCalledTimes(1);
    });
  });
});
