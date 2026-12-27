import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import sharp from 'sharp';
import { beforeAll, beforeEach, afterAll, it, expect, vi } from 'vitest';
import {
  createImportMediaService,
  WeiboStorageFull,
  type MediaService,
} from '../src/modules/media/index.js';
import { DiskStorage, WeiboSpace } from '../src/modules/media/testing.js';
import {
  AuditLog,
  Database,
  EnvelopeCrypto,
  TestClock,
  PLATFORM_KEY_OWNER,
} from '../src/platform/index.js';
import { describeDb, requireTestDatabaseUrl, resetTestDatabase } from './support/db.js';
import { testConfig, testKekRing } from './support/fixtures.js';

describeDb('公开微博图片空间（真实事务、密文文件和既有签名链接）', () => {
  const clock = new TestClock('2026-12-25T01:00:00Z');
  let db: Database, media: MediaService, storage: DiskStorage, crypto: EnvelopeCrypto, dir: string;
  let source: Buffer, thumb: Buffer, tiny: Buffer;
  const after = () => new Date(clock.nowMs() + 1);
  const space = (target = 3 * 1024 ** 3, limit = 4 * 1024 ** 3) =>
    new WeiboSpace(db, clock, crypto, storage, { target, limit });
  const token = (url: string) => new URL(url).searchParams.get('token')!;
  const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  beforeAll(async () => {
    await resetTestDatabase();
    dir = await mkdtemp(join(tmpdir(), 'wb-public-photo-'));
    db = new Database({ url: requireTestDatabaseUrl() });
    crypto = new EnvelopeCrypto(db, clock, testKekRing().ring);
    storage = new DiskStorage(dir);
    media = createImportMediaService({
      clock,
      crypto,
      database: db,
      audit: new AuditLog(db, clock),
      config: testConfig({ MEDIA_DISK_ROOT: dir }),
      apply: true,
    });
    source = await sharp({
      create: { width: 2200, height: 1650, channels: 3, background: '#306199' },
    })
      .jpeg()
      .toBuffer();
    thumb = await sharp(source).resize({ height: 360 }).webp().toBuffer();
    tiny = await sharp(source).resize({ height: 20 }).jpeg().toBuffer();
  });
  beforeEach(async () => {
    await db.query(
      "DELETE FROM media.objects WHERE purpose IN ('weibo_material','character_avatar','chat_image')",
    );
  });
  afterAll(async () => {
    await db?.close();
    if (
      dir &&
      dirname(resolve(dir)) === resolve(tmpdir()) &&
      basename(dir).startsWith('wb-public-photo-')
    )
      await rm(dir, { recursive: true, force: true });
  });

  async function legacy(owner: string | null = null, purpose = 'weibo_material', at = clock.now()) {
    const id = randomUUID(),
      key = id + '.sealed',
      mini = randomUUID() + '.sealed';
    await storage.put(key, await crypto.seal(owner ?? PLATFORM_KEY_OWNER, 'media:' + id, source));
    await storage.put(
      mini,
      await crypto.seal(owner ?? PLATFORM_KEY_OWNER, 'media-thumb:' + id, thumb),
    );
    await db.query(
      `INSERT INTO media.objects(id,owner_id,purpose,mime_type,size_bytes,width,height,storage_key,
      thumb_storage_key,state,created_at,content_hash) VALUES($1,$2,$3,'image/jpeg',$4,2200,1650,$5,$6,'ready',$7,$8)`,
      [id, owner, purpose, source.length, key, mini, at, hash(source)],
    );
    return { id, key, mini };
  }

  it('试算不写文件，转换只触碰备份前的平台公开图，旧主图和缩略图链接跨越两次切换仍可读', async () => {
    const user = randomUUID();
    const { id, key, mini } = await legacy();
    const other = [
      await legacy(null, 'character_avatar'),
      await legacy(user, 'chat_image'),
      await legacy(user),
      await legacy(null, 'weibo_material', after()),
    ];
    const original = await media.getMedia(user, id);
    const old = await storage.get(key);
    const convert = { before: after(), limit: 10, apply: false };
    const report = await space().legacyBatch(convert);
    expect(report).toMatchObject({ changed: 1, failed: 0, priorBytes: source.length });
    expect(report.nextBytes + report.thumbnailBytes).toBeLessThan(source.length);
    expect((await storage.get(key)).equals(old)).toBe(true);
    const check = async () => {
      const main = await media.download(id, token(original.url));
      const preview = await media.download(id, token(original.thumbnailUrl!));
      for (const file of [main, preview]) {
        expect(file.mimeType).toBe('image/webp');
        expect((await sharp(file.body).metadata()).format).toBe('webp');
      }
      return { main, preview };
    };
    expect(await space().legacyBatch({ ...convert, apply: true })).toEqual(report);
    for (const file of [key, mini])
      await expect(storage.get(file)).rejects.toMatchObject({ code: 'ENOENT' });
    const ready = await check();
    expect((await sharp(ready.main.body).metadata()).width).toBe(1600);
    expect(await space().legacyBatch({ ...convert, apply: true })).toMatchObject({ changed: 0 });
    expect(await space(0).trim()).toMatchObject({ changed: 1, failed: 0 });
    const archived = await check();
    expect(archived.preview.body.equals(archived.main.body)).toBe(true);
    expect((await sharp(archived.main.body).metadata()).width).toBeLessThanOrEqual(640);
    for (const row of other) {
      expect((await media.readBytes(row.id)).bytes).toEqual(source);
      expect((await storage.get(row.mini)).length).toBeGreaterThan(0);
    }
    expect(await space().verifyBatch(40)).toMatchObject({ checked: 2, failed: 0 });
  });

  it('旧图待处理时预留空间，避免新图填满预算并阻断存量转换', async () => {
    await legacy();
    const { legacyHeadroomBytes } = await space().report();
    expect(legacyHeadroomBytes).toBeGreaterThan(320 * 1024);
    const budget = space(legacyHeadroomBytes, legacyHeadroomBytes);
    await expect(budget.put(randomUUID(), tiny, 'image/jpeg')).rejects.toBeInstanceOf(
      WeiboStorageFull,
    );
    expect(await budget.legacyBatch({ before: after(), limit: 1, apply: true })).toMatchObject({
      changed: 1,
      failed: 0,
    });
    expect((await budget.report()).legacyHeadroomBytes).toBe(0);
    expect((await budget.put(randomUUID(), tiny, 'image/jpeg')).state).toBe('ready');
  });

  it('并发试改同一张图只能切换一次，回收过期票据后保留可解密的新图', async () => {
    const { id } = await legacy();
    const options = { before: after(), limit: 1, apply: true };
    const attempts = await Promise.all([
      space().legacyBatch(options),
      space().legacyBatch(options),
    ]);
    expect(attempts.reduce((n, r) => n + r.changed, 0)).toBe(1);
    clock.advance(601000);
    await media.recoverUploads();
    await media.runLifecycle();
    expect((await media.getMedia(randomUUID(), id)).mimeType).toBe('image/webp');
    expect(await space().report()).toMatchObject({ objects: 1, pending: 0 });
    expect(await space().verifyBatch(100)).toMatchObject({ checked: 1, failed: 0 });
  });

  it('并发只允许一张进入最后一个磁盘块，同一媒体号重试复用，额度不足不误删现有素材', async () => {
    const budget = space(4096, 4096);
    const run = () => budget.put(randomUUID(), tiny, 'image/jpeg');
    const results = await Promise.allSettled([run(), run(), run()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(WeiboStorageFull);
      else
        expect((await budget.put(r.value.id, tiny, 'image/jpeg')).storageKey).toBe(
          r.value.storageKey,
        );
    }
    expect(await budget.report()).toMatchObject({ reservedBytes: 4096, pending: 0, objects: 1 });
    expect(await budget.verifyBatch(5)).toMatchObject({ checked: 1, failed: 0 });
  });

  it('只能放下小缩略图时仍然写入图片，拒绝跨用途拷贝成公共微博素材', async () => {
    const budget = space(8192, 8192);
    const made = await budget.put(randomUUID(), source, 'image/jpeg');
    expect(made.width).toBeLessThanOrEqual(256);
    expect(made.thumbStorageKey).toBeNull();
    const user = randomUUID();
    const privateImage = await legacy(user, 'chat_image');
    await expect(media.copyRow(privateImage.id, null, 'weibo_material')).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(
      media.putObject({
        ownerUserId: user,
        purpose: 'weibo_material',
        bytes: source,
        mimeType: 'image/jpeg',
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect(await budget.report()).toMatchObject({ objects: 1 });
  });

  it('超目标后先处理旧图，到目标就停止，新图和跨事务读取均不受损', async () => {
    const old = await space().put(randomUUID(), source, 'image/jpeg');
    clock.advance(8 * 86_400_000);
    const fresh = await space().put(randomUUID(), source, 'image/jpeg');
    const { reservedBytes } = await space().report();
    const oldLink = await media.getMedia(randomUUID(), old.id);
    const originalGet = DiskStorage.prototype.get;
    const read = vi.spyOn(DiskStorage.prototype, 'get').mockImplementationOnce(async function (
      this: DiskStorage,
      key,
    ) {
      expect(key).toBe(old.storageKey);
      expect(await space(reservedBytes - 1).trim()).toEqual({ changed: 1, failed: 0 });
      return originalGet.call(this, key);
    });
    try {
      const file = await media.download(old.id, token(oldLink.url));
      expect((await sharp(file.body).metadata()).width).toBeLessThanOrEqual(640);
    } finally {
      read.mockRestore();
    }
    expect((await media.getMedia(randomUUID(), fresh.id)).width).toBe(1600);
    expect((await space().report()).reservedBytes).toBeLessThan(reservedBytes);
  });

  it('第二个文件写入中断时旧图照常可读，超过 10 分钟只回收未完成的新文件', async () => {
    const { id, key } = await legacy();
    const orig = storage.put.bind(storage);
    const put = vi
      .spyOn(storage, 'put')
      .mockImplementationOnce(orig)
      .mockRejectedValueOnce(new Error('模拟存储中断'));
    const result = await space().legacyBatch({ before: after(), limit: 1, apply: true });
    expect(result).toMatchObject({ changed: 0, failed: 1 });
    const pending = put.mock.calls[0]![0];
    put.mockRestore();
    expect((await space().report()).pending).toBe(1);
    expect((await media.readBytes(id)).bytes).toEqual(source);
    clock.advance(601000);
    expect(await media.recoverUploads()).toMatchObject({ removed: 1, failed: 0 });
    await expect(storage.get(pending)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await storage.get(key)).length).toBeGreaterThan(0);
    expect(await space().verifyBatch(5)).toMatchObject({ checked: 1, failed: 0 });
  });

  it('缩略图的归属不正确时拒绝替换和删除，即便误指向其他用途的主图', async () => {
    const foreign = await legacy(randomUUID(), 'chat_image');
    const original = await legacy();
    await db.query('UPDATE media.objects SET thumb_storage_key=$2 WHERE id=$1', [
      original.id,
      foreign.key,
    ]);
    const result = await space().legacyBatch({ before: after(), limit: 1, apply: true });
    expect(result).toMatchObject({ changed: 0, failed: 1 });
    expect((await media.readBytes(foreign.id)).bytes).toEqual(source);
    expect((await media.readBytes(original.id)).bytes).toEqual(source);
    expect(await space().report()).toMatchObject({ objects: 1, pending: 0, legacy: 1 });
  });

  it('读回内容不符不替换原图，删除故障可由现有生命周期任务重试且不影响新图', async () => {
    const { id, key } = await legacy();
    const get = storage.get.bind(storage);
    const read = vi
      .spyOn(storage, 'get')
      .mockImplementationOnce(get)
      .mockImplementationOnce(get)
      .mockResolvedValueOnce(Buffer.from('broken'));
    const params = { before: after(), limit: 1, apply: true };
    expect(await space().legacyBatch(params)).toMatchObject({ failed: 1, changed: 0 });
    read.mockRestore();
    expect((await media.readBytes(id)).bytes).toEqual(source);
    const remove = vi
      .spyOn(storage, 'delete')
      .mockRejectedValueOnce(new Error('模拟旧文件暂时无法清除'));
    expect(await space().legacyBatch(params)).toMatchObject({ failed: 0, changed: 1 });
    remove.mockRestore();
    expect((await storage.get(key)).length).toBeGreaterThan(0);
    expect(await media.runLifecycle()).toMatchObject({ removed: 1, failed: 0 });
    await expect(storage.get(key)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await space().verifyBatch(5)).toMatchObject({ checked: 1, failed: 0 });
  });
});
