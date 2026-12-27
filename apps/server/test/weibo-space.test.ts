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
    const limit = legacyHeadroomBytes;
    const budget = space(limit * 0.75, limit);
    expect(await budget.report()).toMatchObject({
      legacyHeadroomBytes: limit / 4,
      trimTargetBytes: limit / 2,
    });
    // A large unconverted backlog cannot claim all the capacity.
    for (let i = 0; i < 12; i++) await legacy(null, 'weibo_material', after());
    expect((await budget.put(randomUUID(), tiny, 'image/jpeg')).state).toBe('ready');
    expect((await budget.report()).legacyHeadroomBytes).toBe(limit / 4);
    expect(await budget.legacyBatch({ before: after(), limit: 1, apply: true })).toMatchObject({
      changed: 1,
      failed: 0,
    });
    expect((await budget.report()).legacy).toBe(12);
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

  it('第二个文件写入中断时旧图照常可读，失败票据只回收未完成的新文件', async () => {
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
    expect((await space().report()).pending).toBe(0);
    expect((await media.readBytes(id)).bytes).toEqual(source);
    clock.advance(601000);
    expect(await media.recoverUploads()).toMatchObject({ removed: 0, failed: 0 });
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

  it('清单里的坏图可定位，断点继续不漏掉后面的旧图，含验证游标', async () => {
    const ordered = await Promise.all(Array.from({ length: 5 }, () => legacy()));
    ordered.sort((a, b) => a.id.localeCompare(b.id));
    for (const row of ordered.slice(0, 3)) await storage.delete(row.key);
    const opts = { before: after(), limit: 20, apply: true };
    const once = await space().legacyBatch(opts);
    expect(once).toMatchObject({ changed: 0, failed: 3, after: ordered[2]!.id });
    expect(once.failures).toEqual(ordered.slice(0, 3).map(({ id }) => ({ id, stage: 'read' })));
    expect(await space().legacyBatch({ ...opts, after: once.after })).toMatchObject({
      changed: 2,
      failed: 0,
    });
    const verify = await space().verifyBatch(3);
    expect(verify).toMatchObject({ checked: 0, failed: 3, after: ordered[2]!.id });
    expect(await space().verifyBatch(3, verify.after)).toMatchObject({ checked: 2, failed: 0 });
  });

  it('超过原回收门槛的存量只占四分之一，新增配图触及动态门槛后可回收', async () => {
    const budget = space(120 * 1024, 160 * 1024);
    await legacy();
    await legacy();
    const old = await budget.put(randomUUID(), source, 'image/jpeg');
    clock.advance(10);
    await budget.put(randomUUID(), source, 'image/jpeg');
    const report = await budget.report();
    expect(report.legacyHeadroomBytes).toBe(40 * 1024);
    expect(report.reservedBytes).toBeLessThanOrEqual(report.target);
    expect(report.reservedBytes).toBeGreaterThan(report.trimTargetBytes);
    const next = await budget.put(randomUUID(), source, 'image/jpeg');
    expect(next.width).toBe(1600);
    expect((await media.getMedia(randomUUID(), old.id)).width).toBeLessThanOrEqual(640);
    expect((await budget.report()).reservedBytes).toBeLessThanOrEqual(report.limit);
  });

  it('存量转换遇到容量上限主动回收再尝试，不误删未转换的图片', async () => {
    const budget = space(72 * 1024, 98 * 1024);
    const old = await space().put(randomUUID(), source, 'image/jpeg');
    const recent = await legacy();
    expect(await budget.legacyBatch({ before: after(), limit: 1, apply: true })).toMatchObject({
      changed: 1,
      failed: 0,
    });
    expect((await media.getMedia(randomUUID(), old.id)).width).toBeLessThanOrEqual(640);
    expect((await media.getMedia(randomUUID(), recent.id)).width).toBe(1600);
    expect(await budget.verifyBatch(10)).toMatchObject({ checked: 2, failed: 0 });
  });

  it('并发回收合并，连续坏图不会永远挡住后面的好图', async () => {
    const spaceUnderPressure = space(0);
    for (let i = 0; i < 6; i++) {
      const row = await space().put(randomUUID(), source, 'image/jpeg');
      await storage.delete(row.storageKey);
      clock.advance(1000);
    }
    const good = await space().put(randomUUID(), source, 'image/jpeg');
    const [a, b] = await Promise.all([spaceUnderPressure.trim(2), spaceUnderPressure.trim(2)]);
    expect(a).toMatchObject({ changed: 0, failed: 4 });
    expect(a.failedIds).toHaveLength(3);
    expect(b).toEqual(a);
    expect(await spaceUnderPressure.trim(2)).toMatchObject({ changed: 1, failed: 2 });
    expect((await media.getMedia(randomUUID(), good.id)).width).toBeLessThanOrEqual(640);
  });

  it('存储故障释放确定性 ID，第一次重试即可成功，清理异常不阻塞', async () => {
    const id = randomUUID();
    const put = vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('短暂写失败'));
    const del = vi.spyOn(storage, 'delete').mockRejectedValueOnce(new Error('短暂删除失败'));
    await expect(space().put(id, tiny, 'image/jpeg')).rejects.toThrow('短暂写失败');
    put.mockRestore();
    del.mockRestore();
    expect((await space().put(id, tiny, 'image/jpeg')).state).toBe('ready');
    expect(await media.runLifecycle()).toMatchObject({ removed: 1, failed: 0 });
    expect((await media.readBytes(id)).bytes).toEqual(tiny);
  });

  it('慢写超过回收期限，孤儿文件可清理，过期的写入不能变成就绪状态', async () => {
    const id = randomUUID();
    const orig = storage.put.bind(storage);
    const put = vi.spyOn(storage, 'put').mockImplementationOnce(async (key, data, durable) => {
      clock.advance(601000);
      expect(await media.recoverUploads()).toMatchObject({ removed: 1, failed: 0 });
      return orig(key, data, durable);
    });
    await expect(space().put(id, tiny, 'image/jpeg')).rejects.toThrow('staging claim expired');
    const key = put.mock.calls[0]![0];
    put.mockRestore();
    await expect(storage.get(key)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await space().report()).objects).toBe(0);
  });

  it('维护连接在读图中途丢失应拒绝整批，不能把好图误报为坏图并推进游标', async () => {
    await legacy();
    for (const mode of ['preview', 'verify'] as const) {
      const dedicated = new Database({ url: requireTestDatabaseUrl(), singleSession: true });
      const lib = new WeiboSpace(dedicated, clock, crypto, storage);
      const failure = vi.spyOn(storage, 'get').mockImplementationOnce(async () => {
        const conn = await dedicated.pool.connect();
        conn.release(true);
        throw new Error('模拟连接中断');
      });
      try {
        const run =
          mode === 'preview'
            ? lib.legacyBatch({ before: after(), limit: 10, apply: false })
            : lib.verifyBatch(10);
        await expect(run).rejects.toThrow('Maintenance session disconnected');
      } finally {
        failure.mockRestore();
        await dedicated.close();
      }
    }
    expect(await space().verifyBatch(10)).toMatchObject({ checked: 1, failed: 0 });
  });

  it('只读存储能验证图片，即使误调用写入逻辑也不会触及磁盘写删方法', async () => {
    const original = await legacy();
    const svc = createImportMediaService({
      clock,
      crypto,
      database: db,
      audit: new AuditLog(db, clock),
      config: testConfig({ MEDIA_DISK_ROOT: dir }),
      apply: false,
      readOnlyStorage: true,
    });
    const put = vi.spyOn(DiskStorage.prototype, 'put');
    const del = vi.spyOn(DiskStorage.prototype, 'delete');
    try {
      expect(await svc.weiboSpace.verifyBatch(5)).toMatchObject({ checked: 1, failed: 0 });
      await expect(svc.weiboSpace.put(randomUUID(), tiny, 'image/jpeg')).rejects.toThrow(
        'PREVIEW_STORAGE_ACCESS_REJECTED',
      );
      expect(put).not.toHaveBeenCalled();
      expect(del).not.toHaveBeenCalled();
      expect((await media.readBytes(original.id)).bytes).toEqual(source);
    } finally {
      put.mockRestore();
      del.mockRestore();
    }
    await media.runLifecycle();
  });

  it('维护连接被淘汰后禁止隐式重连，防止会话锁和只读状态静默丢失', async () => {
    const dedicated = new Database({ url: requireTestDatabaseUrl(), singleSession: true });
    try {
      await dedicated.query('SET default_transaction_read_only=on');
      expect(
        (
          await dedicated.query<{ ro: string }>(
            "select current_setting('default_transaction_read_only') ro",
          )
        ).rows[0]!.ro,
      ).toBe('on');
      const client = await dedicated.pool.connect();
      client.release(true);
      await expect(dedicated.query('SELECT 1')).rejects.toThrow('Maintenance session disconnected');
    } finally {
      await dedicated.close();
    }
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
