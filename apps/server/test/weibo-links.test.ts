import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import sharp from 'sharp';
import { beforeAll, afterAll, it, expect, vi } from 'vitest';
import { createImportMediaService, type MediaService } from '../src/modules/media/index.js';
import { DiskStorage } from '../src/modules/media/testing.js';
import {
  AuditLog,
  Database,
  EnvelopeCrypto,
  TestClock,
  PLATFORM_KEY_OWNER,
} from '../src/platform/index.js';
import { describeDb, requireTestDatabaseUrl, resetTestDatabase } from './support/db.js';
import { testConfig, testKekRing } from './support/fixtures.js';

describeDb('微博公开链接转换和真实媒体访问', () => {
  const clock = new TestClock('2026-12-25T01:00:00Z');
  const url = 'https://wx2.sinaimg.cn/mw2000/synthetic.jpg';
  const user = randomUUID();
  let db: Database,
    media: MediaService,
    disk: DiskStorage,
    crypto: EnvelopeCrypto,
    dir: string,
    photo: Buffer;
  let offline = false,
    altered = false;
  const fetch = vi.fn(async () =>
    offline
      ? null
      : {
          status: 200,
          contentType: 'image/jpeg',
          body: altered ? Buffer.from('mismatch') : photo,
          finalUrl: new URL(url),
        },
  );
  const after = () => new Date(clock.nowMs() + 5);
  const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const token = (link: string) => new URL(link).searchParams.get('token')!;
  beforeAll(async () => {
    await resetTestDatabase();
    dir = await mkdtemp(join(tmpdir(), 'wb-ref-test-'));
    db = new Database({ url: requireTestDatabaseUrl() });
    crypto = new EnvelopeCrypto(db, clock, testKekRing().ring);
    disk = new DiskStorage(dir);
    media = createImportMediaService({
      clock,
      crypto,
      database: db,
      audit: new AuditLog(db, clock),
      config: testConfig({ MEDIA_DISK_ROOT: dir }),
      apply: true,
      accountStatus: { getAccountStatus: async (id) => (id === user ? 'active' : null) },
    });
    photo = await sharp({
      create: { width: 1400, height: 950, channels: 3, background: '#347895' },
    })
      .jpeg()
      .toBuffer();
    media.weiboLinks.attach({ safeFetch: fetch });
  });
  afterAll(async () => {
    await db?.close();
    if (
      dir &&
      dirname(resolve(dir)) === resolve(tmpdir()) &&
      basename(dir).startsWith('wb-ref-test-')
    )
      await rm(dir, { recursive: true, force: true });
  });
  const input = () => ({
    purpose: 'weibo_material' as const,
    ownerUserId: null,
    mimeType: 'image/jpeg',
    bytes: photo,
    weiboSourceUrl: url,
    originalWeiboImageKey: hash(Buffer.from(randomUUID())),
  });
  async function legacy(owner: string | null = null, purpose = 'weibo_material') {
    const id = randomUUID(),
      main = id + '.sealed',
      thumb = randomUUID() + '.sealed';
    await disk.put(main, await crypto.seal(owner ?? PLATFORM_KEY_OWNER, 'media:' + id, photo));
    await disk.put(
      thumb,
      await crypto.seal(
        owner ?? PLATFORM_KEY_OWNER,
        'media-thumb:' + id,
        await sharp(photo).resize(160).webp().toBuffer(),
      ),
    );
    await db.query(
      `INSERT INTO media.objects(id,owner_id,purpose,mime_type,size_bytes,width,height,storage_key,thumb_storage_key,state,created_at,content_hash)
      VALUES($1,$2,$3,'image/jpeg',$4,1400,950,$5,$6,'ready',$7,$8)`,
      [id, owner, purpose, photo.length, main, thumb, clock.now(), hash(photo)],
    );
    return { id, main, thumb };
  }
  it('只落一条元数据，主图和预览沿用授权，限期后按需加载，删除不触碰本地文件', async () => {
    const packet = input();
    const [a, b] = await Promise.all([media.putObject(packet), media.putObject(packet)]);
    expect(a.mediaId).toBe(b.mediaId);
    expect(await readdir(dir)).toEqual([]);
    expect((await media.download(a.mediaId, token(a.url))).body.equals(photo)).toBe(true);
    expect((await media.download(a.mediaId, token(a.thumbnailUrl!))).mimeType).toBe('image/webp');
    clock.advance(21 * 60_000);
    await expect(media.download(a.mediaId, token(a.url))).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(fetch).not.toHaveBeenCalled();
    const fresh = await media.getMedia(user, a.mediaId);
    expect((await media.download(a.mediaId, token(fresh.url))).body.equals(photo)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    await media.deleteObject(a.mediaId);
    await expect(media.readBytes(a.mediaId)).rejects.toMatchObject({ code: 'not_found' });
    expect(await readdir(dir)).toEqual([]);
  });
  it('旧主图缩略图签名在转换和回收后仍能用，重复处理拒绝', async () => {
    const { id, main, thumb } = await legacy();
    const access = await media.getMedia(user, id);
    expect(await media.referencePublicWeibo(id, url, after(), false)).toBe(photo.length);
    expect(await readdir(dir)).toEqual(expect.arrayContaining([main, thumb]));
    await media.referencePublicWeibo(id, url, after(), true);
    expect(await media.runLifecycle()).toMatchObject({ removed: 1, failed: 0 });
    expect(await readdir(dir)).toEqual([]);
    expect((await media.download(id, token(access.url))).body.equals(photo)).toBe(true);
    expect((await media.download(id, token(access.thumbnailUrl!))).mimeType).toBe('image/webp');
    await expect(media.referencePublicWeibo(id, url, after(), true)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect((await media.getMedia(user, id)).mediaId).toBe(id);
    const copied = await media.copyRow(id, user, 'user_sticker');
    expect(copied.ownerId).toBe(user);
    expect(copied.storageKey.endsWith('.sealed')).toBe(true);
    await expect(media.getMedia(randomUUID(), copied.id)).rejects.toMatchObject({
      code: 'not_found',
    });
  });
  it('私有媒体、其他用途、未覆盖的时间和回源不一致均保留原件', async () => {
    const privateRow = await legacy(user, 'chat_image'),
      avatar = await legacy(null, 'character_avatar'),
      current = await legacy();
    const fileList = await readdir(dir);
    for (const row of [privateRow, avatar])
      await expect(media.referencePublicWeibo(row.id, url, after(), true)).rejects.toThrow();
    await expect(media.referencePublicWeibo(current.id, url, clock.now(), true)).rejects.toThrow();
    try {
      altered = true;
      await expect(media.referencePublicWeibo(current.id, url, after(), true)).rejects.toThrow();
      altered = false;
      offline = true;
      await expect(media.referencePublicWeibo(current.id, url, after(), true)).rejects.toThrow();
    } finally {
      altered = false;
      offline = false;
    }
    expect(await readdir(dir)).toEqual(fileList);
    expect((await media.readBytes(current.id)).bytes).toEqual(photo);
    await expect(media.putObject({ ...input(), ownerUserId: user })).rejects.toThrow();
    await expect(media.putObject({ ...input(), purpose: 'chat_image' })).rejects.toThrow();
    await expect(media.copyRow(privateRow.id, null, 'weibo_material')).rejects.toThrow();
  });
});
