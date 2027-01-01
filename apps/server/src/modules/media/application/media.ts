import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { v5 as uuidV5 } from 'uuid';
import sharp from 'sharp';
import { and, asc, count, eq, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm';
import {
  MEDIA_LIMITS,
  MEDIA_LINK_TTL_MS,
  MediaPurpose as MediaPurposeSchema,
  type MediaMetadata,
  type MediaObject,
  type MediaAvatarReadPort,
  type MediaPurpose,
  type MediaSystemPort,
  type MediaTranscriptPort,
  type MediaTranscript,
  type Tx,
  type UserDataOwner,
} from '@weiban/contracts';
import {
  APP_CONFIG,
  AUDIT_LOG,
  CHARACTER_PURGE_REGISTRY,
  CLOCK,
  JOB_QUEUE,
  DATABASE,
  ENVELOPE_CRYPTO,
  LOGGER,
  PLATFORM_KEY_OWNER,
  USER_DATA_REGISTRY,
  AppError,
  asDbTx,
  newId,
  type AppConfig,
  type AuditLog,
  type CharacterPurgeRegistry,
  type Clock,
  type JobQueue,
  type Database,
  type DbTx,
  type EnvelopeCrypto,
  type Logger,
  type UserDataRegistry,
} from '../../../platform/index.js';
import { objects, userStickers, userStickerPacks, personalVoices } from '../infra/db/schema.js';
import {
  MEDIA_STORAGE,
  MEDIA_SYNC,
  MEDIA_ACCOUNT_STATUS,
  type MediaAccountStatus,
  type MediaStorageAudit,
  type MediaSync,
} from '../tokens.js';
import type { ObjectStorage } from '../infra/storage.js';
import { isBuiltinKey, renderBuiltinSvg } from './builtin-art.js';
import { WeiboLinks, isWeiboReference } from './weibo-links.js';
import { stickerImportId } from './sticker-import-id.js';
type Row = typeof objects.$inferSelect;

/** 素材库用途：所有者为空（平台），所有登录用户可读，只能管理员上传。 */
const LIBRARY_PURPOSES: ReadonlySet<string> = new Set([
  'character_avatar',
  'sticker_library',
  'voice_sample',
  'card_template',
  'pet_art',
  'plaza_avatar',
]);
/** 音频用途；其余都是图片。 */
const AUDIO_PURPOSES: ReadonlySet<string> = new Set([
  'chat_voice',
  'generated_voice',
  'voice_sample',
]);
/** 缩略图短边（契约 MediaObject.thumbnailUrl 注释）。 */
const THUMB_SHORT_SIDE = 360;
/** 素材音频（试听、关怀兜底、角色语音）最长 5 分钟。 */
const LONG_AUDIO_MAX_MS = 5 * 60_000;
const LONG_AUDIO_MAX_BYTES = MEDIA_LIMITS.imageMaxBytes;

const IMAGE_FORMAT_MIME: Record<string, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
};

export function isAudioPurpose(purpose: string): boolean {
  return AUDIO_PURPOSES.has(purpose);
}

/** 按文件头判断音频格式；返回规范的 MIME，认不出为 null。 */
export function sniffAudioMime(bytes: Buffer): string | null {
  if (bytes.length < 12) return null;
  const ascii = (start: number, end: number) => bytes.subarray(start, end).toString('latin1');
  if (ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
    return 'audio/webm';
  if (ascii(4, 8) === 'ftyp') return 'audio/mp4';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
  if (ascii(0, 3) === 'ID3') return 'audio/mpeg';
  if (bytes[0] === 0xff && (bytes[1]! & 0xf6) === 0xf0) return 'audio/aac';
  if (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) return 'audio/mpeg';
  return null;
}

interface Processed {
  body: Buffer;
  mimeType: string;
  width: number | null;
  height: number | null;
  thumb: Buffer | null;
  durationMs: number | null;
}

@Injectable()
export class MediaService
  implements UserDataOwner, OnModuleInit, MediaAvatarReadPort, MediaSystemPort, MediaTranscriptPort
{
  readonly module = 'media';
  readonly weiboLinks: WeiboLinks;
  private readonly log: Logger | null;
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENVELOPE_CRYPTO) private readonly crypto: EnvelopeCrypto,
    @Inject(MEDIA_STORAGE) private readonly storage: ObjectStorage,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
    @Inject(USER_DATA_REGISTRY) private readonly registry: UserDataRegistry,
    @Inject(CHARACTER_PURGE_REGISTRY) private readonly purgeRegistry: CharacterPurgeRegistry,
    @Inject(JOB_QUEUE) private readonly jobs: JobQueue,
    @Inject(MEDIA_ACCOUNT_STATUS) private readonly accounts: MediaAccountStatus,
    @Optional() @Inject(MEDIA_SYNC) private readonly sync: MediaSync | null = null,
    @Optional() @Inject(LOGGER) logger: Logger | null = null,
  ) {
    this.weiboLinks = new WeiboLinks(clock);
    this.log = logger?.child({ module: 'media' }) ?? null;
  }
  async onModuleInit(): Promise<void> {
    this.registry.register(this);
    this.purgeRegistry.register({
      module: 'media',
      purge: (tx, characterId) => this.purgeCharacter(tx, characterId),
    });
    await this.jobs.work('media.recover_uploads', async () => {
      this.weiboLinks.sweep();
      await this.recoverUploads();
    });
    await this.jobs.schedule('media.recover_uploads', '*/10 * * * *');
    await this.jobs.work('media.lifecycle', async () => {
      await this.runLifecycle();
    });
    await this.jobs.schedule('media.lifecycle', '17 * * * *');
  }

  // ---------- 生命周期 ----------

  /** 后台彻底删除角色：从素材库「指定角色」的表情包数组里移除该角色（无外键，JSONB 映射）。 */
  private async purgeCharacter(tx: DbTx, characterId: string): Promise<void> {
    await tx.db.delete(personalVoices).where(eq(personalVoices.characterId, characterId));
    await tx.query(
      `UPDATE media.sticker_packs
          SET character_ids = character_ids - $1::text
        WHERE jsonb_exists(character_ids, $1)`,
      [characterId],
    );
  }

  /** 回收超过 10 分钟仍是 pending 的上传（上传中途崩溃）。单行失败不阻断后续对象清扫。 */
  async recoverUploads(): Promise<{ scanned: number; removed: number; failed: number }> {
    const pending = await this.database.db
      .select()
      .from(objects)
      .where(
        and(
          eq(objects.state, 'pending'),
          lt(objects.createdAt, new Date(this.clock.nowMs() - 600000)),
        ),
      )
      .orderBy(asc(objects.createdAt), asc(objects.id))
      .limit(100);
    return this.removeBatch(pending, '媒体上传回收');
  }

  /**
   * 对象生命周期（每小时）：
   * 1. 过期对象（expires_at 已到）物理删除；
   * 2. 删除中途失败的对象（state = deleting）重试删除，保证存储里不留孤儿文件。
   */
  async runLifecycle(): Promise<{ scanned: number; removed: number; failed: number }> {
    const now = this.clock.now();
    const rows = await this.database.db
      .select()
      .from(objects)
      .where(
        or(
          and(isNotNull(objects.expiresAt), lt(objects.expiresAt, now)),
          eq(objects.state, 'deleting'),
        ),
      )
      .orderBy(asc(objects.createdAt), asc(objects.id))
      .limit(200);
    return this.removeBatch(rows, '媒体生命周期清理');
  }

  private async removeBatch(rows: Row[], operation: string) {
    let removed = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        await this.removeRow(row);
        removed += 1;
      } catch (error) {
        failed += 1;
        // 存储暂时不可用：记录告警并保留记录，下次重试。
        this.log?.warn(
          {
            errorType: error instanceof Error ? error.name : 'unknown',
            mediaId: row.id,
            state: row.state,
            purpose: row.purpose,
          },
          `${operation}失败，保留待后续重试`,
        );
      }
    }
    if (failed > 0) {
      this.log?.warn({ scanned: rows.length, removed, failed }, `${operation}本轮存在失败项`);
    }
    return { scanned: rows.length, removed, failed };
  }

  private async removeRow(row: Row): Promise<void> {
    if (row.ownerId === null && row.purpose === 'weibo_material') {
      const claimed = await this.database.db
        .update(objects)
        .set({ state: 'deleting' })
        .where(
          and(
            eq(objects.id, row.id),
            eq(objects.storageKey, row.storageKey),
            row.thumbStorageKey === null
              ? isNull(objects.thumbStorageKey)
              : eq(objects.thumbStorageKey, row.thumbStorageKey),
            eq(objects.state, row.state),
            isNull(objects.ownerId),
            eq(objects.purpose, 'weibo_material'),
          ),
        )
        .returning({ id: objects.id });
      if (!claimed.length) return;
    } else
      await this.database.db
        .update(objects)
        .set({ state: 'deleting' })
        .where(eq(objects.id, row.id));
    if (!isBuiltinKey(row.storageKey) && !isWeiboReference(row.storageKey))
      await this.storage.delete(row.storageKey);
    if (row.thumbStorageKey) await this.storage.delete(row.thumbStorageKey);
    await this.database.db.delete(objects).where(eq(objects.id, row.id));
  }

  // ---------- 上传 ----------

  async upload(
    userId: string,
    purpose: MediaPurpose,
    file: { buffer: Buffer; mimetype: string },
    options: { admin?: boolean; durationMs?: number | null } = {},
  ): Promise<MediaObject> {
    const admin = options.admin ?? false;
    if (LIBRARY_PURPOSES.has(purpose) && !admin)
      throw new AppError('forbidden', '此用途需要管理员权限');
    if (!file?.buffer?.length) throw new AppError('bad_request', '没有收到文件');
    const processed = isAudioPurpose(purpose)
      ? this.processAudio(purpose, file, options.durationMs ?? null)
      : await this.processImage(file.buffer, file.mimetype);
    const ownerId = LIBRARY_PURPOSES.has(purpose) ? null : userId;
    const row = await this.store({
      ownerId,
      purpose,
      processed,
      transcriptStatus: purpose === 'chat_voice' ? 'pending' : null,
    });
    if (admin)
      await this.audit.record({
        module: 'media',
        action: 'asset.uploaded',
        actorType: 'admin',
        actorId: userId,
        targetType: 'media',
        targetId: row.id,
        details: { purpose, mimeType: row.mimeType, sizeBytes: row.sizeBytes },
      });
    return this.toMedia(row, userId);
  }

  /** Maintenance-only preview: exactly the upload decoder, without DB/storage/crypto writes. */
  async inspectLibraryImage(file: { buffer: Buffer; mimetype: string }): Promise<{
    mediaId: string;
    contentHash: string;
  }> {
    const processed = await this.processImage(file.buffer, file.mimetype);
    try {
      const contentHash = createHash('sha256').update(processed.body).digest('hex');
      return { mediaId: stickerImportId('media', contentHash), contentHash };
    } finally {
      processed.body.fill(0);
      processed.thumb?.fill(0);
    }
  }

  /** Called only by the controlled importer after active-admin and review checks. */
  async importLibraryImage(
    adminId: string,
    file: { buffer: Buffer; mimetype: string },
    provenance: Record<string, unknown>,
  ): Promise<{ mediaId: string; created: boolean }> {
    const processed = await this.processImage(file.buffer, file.mimetype);
    try {
      const contentHash = createHash('sha256').update(processed.body).digest('hex');
      const id = stickerImportId('media', contentHash);
      const [existing] = await this.database.db.select().from(objects).where(eq(objects.id, id));
      if (existing) {
        if (
          existing.state !== 'ready' ||
          existing.ownerId !== null ||
          existing.purpose !== 'sticker_library' ||
          existing.contentHash !== contentHash
        )
          throw new AppError('conflict', '导入媒体ID已有非就绪或不匹配记录；保留进度，先人工核查');
        return { mediaId: id, created: false };
      }
      // Also reuse pre-existing platform library images with the same decoded bytes.
      const [same] = await this.database.db
        .select()
        .from(objects)
        .where(
          and(
            eq(objects.purpose, 'sticker_library'),
            eq(objects.state, 'ready'),
            isNull(objects.ownerId),
            eq(objects.contentHash, contentHash),
          ),
        );
      if (same?.ownerId === null) return { mediaId: same.id, created: false };
      const row = await this.store({
        id,
        ownerId: null,
        purpose: 'sticker_library',
        processed,
        transcriptStatus: null,
        importAudit: { adminId, provenance },
      });
      return { mediaId: row.id, created: true };
    } finally {
      processed.body.fill(0);
      processed.thumb?.fill(0);
    }
  }

  private processAudio(
    purpose: string,
    file: { buffer: Buffer; mimetype: string },
    durationMs: number | null,
  ): Processed {
    const declared = (file.mimetype ?? '').split(';')[0]!.trim().toLowerCase();
    if (!(MEDIA_LIMITS.voiceMimeTypes as readonly string[]).includes(declared))
      throw new AppError('bad_request', '语音格式不支持');
    const sniffed = sniffAudioMime(file.buffer);
    if (!sniffed) throw new AppError('bad_request', '语音文件无法识别');
    const isChat = purpose === 'chat_voice';
    const maxBytes = isChat ? MEDIA_LIMITS.voiceMaxBytes : LONG_AUDIO_MAX_BYTES;
    const maxMs = isChat ? MEDIA_LIMITS.voiceMaxDurationMs : LONG_AUDIO_MAX_MS;
    if (file.buffer.length > maxBytes) throw new AppError('bad_request', '语音文件过大');
    if (durationMs === null && isChat) throw new AppError('bad_request', '缺少语音时长');
    if (
      durationMs !== null &&
      (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > maxMs)
    )
      throw new AppError('bad_request', '语音时长不符合要求');
    return {
      body: Buffer.from(file.buffer),
      mimeType: sniffed,
      width: null,
      height: null,
      thumb: null,
      durationMs,
    };
  }

  /** 解码后重编码：去掉 EXIF/GPS、尾部附加数据，统一 WebP；同时生成短边 360px 的缩略图。 */
  private async processImage(buffer: Buffer, declaredMime: string): Promise<Processed> {
    if (
      buffer.length > MEDIA_LIMITS.imageMaxBytes ||
      !(MEDIA_LIMITS.imageMimeTypes as readonly string[]).includes(declaredMime)
    )
      throw new AppError('bad_request', '图片格式或大小不符合要求');
    try {
      const image = sharp(buffer, { animated: true, limitInputPixels: 40000000, failOn: 'error' });
      const meta = await image.metadata();
      const mime = IMAGE_FORMAT_MIME[meta.format ?? ''];
      if (
        !mime ||
        mime !== declaredMime ||
        !meta.width ||
        !meta.height ||
        meta.width * meta.height > 40000000
      )
        throw new Error('unsupported image');
      const encoded = await image
        .clone()
        .rotate()
        .webp({ quality: 85 })
        .toBuffer({ resolveWithObject: true });
      if (encoded.data.length > MEDIA_LIMITS.imageMaxBytes) throw new Error('image too large');
      const width = encoded.info.width;
      const height = encoded.info.pageHeight ?? encoded.info.height;
      let thumb: Buffer | null = null;
      if (Math.min(width, height) > THUMB_SHORT_SIDE) {
        thumb = await sharp(encoded.data, { animated: true })
          .resize(
            width <= height
              ? { width: THUMB_SHORT_SIDE, withoutEnlargement: true }
              : { height: THUMB_SHORT_SIDE, withoutEnlargement: true },
          )
          .webp({ quality: 75 })
          .toBuffer();
      }
      return { body: encoded.data, mimeType: 'image/webp', width, height, thumb, durationMs: null };
    } catch {
      throw new AppError('bad_request', '图片无法解码或像素过大');
    }
  }

  /** 先登记 pending，写入加密对象（含缩略图），最后置 ready；失败清理。 */
  private async store(input: {
    /** Internal import identity only; never accepted from an HTTP request. */
    id?: string;
    importAudit?: { adminId: string; provenance: Record<string, unknown> };
    ownerId: string | null;
    purpose: string;
    processed: Processed;
    transcriptStatus: string | null;
    expiresAt?: Date | null;
  }): Promise<Row> {
    if (input.purpose === 'weibo_material')
      throw new AppError('bad_request', '微博素材只允许使用公开图片链接');
    const { processed } = input;
    const id = input.id ?? newId();
    const storageKey = `${id}.sealed`;
    const thumbStorageKey = processed.thumb ? `${newId()}.sealed` : null;
    const keyOwner = input.ownerId ?? PLATFORM_KEY_OWNER;
    const contentHash = createHash('sha256').update(processed.body).digest('hex');
    const [row] = await this.database.db
      .insert(objects)
      .values({
        id,
        ownerId: input.ownerId,
        purpose: input.purpose,
        mimeType: processed.mimeType,
        sizeBytes: processed.body.length,
        width: processed.width,
        height: processed.height,
        storageKey,
        thumbStorageKey,
        durationMs: processed.durationMs,
        transcriptStatus: input.transcriptStatus,
        contentHash,
        expiresAt: input.expiresAt ?? null,
        state: 'pending',
        createdAt: this.clock.now(),
      })
      .returning();
    if (!row) throw new Error('媒体元数据写入失败');
    try {
      return await this.database.transaction(async (tx) => {
        // pending保留在事务外，进程中断后仍能按元数据回收对象；用户状态行锁
        // 则覆盖DEK生成、文件写入和ready提交，注销不能在中间销毁再重建密钥。
        if (input.ownerId && (await this.accounts.getAccountStatus(input.ownerId, tx)) !== 'active')
          throw new AppError('unauthenticated', '账号已失效');
        await this.storage.put(
          storageKey,
          await this.crypto.seal(keyOwner, `media:${id}`, processed.body, tx),
        );
        if (thumbStorageKey && processed.thumb)
          await this.storage.put(
            thumbStorageKey,
            await this.crypto.seal(keyOwner, `media-thumb:${id}`, processed.thumb, tx),
          );
        const [ready] = await tx.db
          .update(objects)
          .set({ state: 'ready' })
          .where(and(eq(objects.id, id), eq(objects.state, 'pending')))
          .returning();
        if (!ready) {
          await this.storage.delete(storageKey);
          if (thumbStorageKey) await this.storage.delete(thumbStorageKey);
          throw new AppError('not_found', '媒体已删除');
        }
        if (input.importAudit)
          await this.audit.record(
            {
              module: 'media',
              action: 'asset.uploaded',
              actorType: 'admin',
              actorId: input.importAudit.adminId,
              targetType: 'media',
              targetId: id,
              details: {
                purpose: input.purpose,
                mimeType: ready.mimeType,
                sizeBytes: ready.sizeBytes,
                import: input.importAudit.provenance,
              },
            },
            tx,
          );
        return ready;
      });
    } catch (error) {
      await this.storage.delete(storageKey).catch(() => undefined);
      if (thumbStorageKey) await this.storage.delete(thumbStorageKey).catch(() => undefined);
      await this.database.db.delete(objects).where(eq(objects.id, id));
      if (error instanceof AppError) throw error;
      throw new AppError('service_unavailable', '媒体存储暂时不可用');
    } finally {
      processed.body.fill(0);
      processed.thumb?.fill(0);
    }
  }

  // ---------- 读取与访问链接 ----------

  async getMedia(userId: string, mediaId: string, tx?: Tx): Promise<MediaObject> {
    const dbTx = tx ? asDbTx(tx) : undefined;
    const row = await this.get(mediaId, dbTx);
    if (row.ownerId !== null && row.ownerId !== userId)
      throw new AppError('not_found', '找不到媒体');
    return this.toMedia(row, userId, dbTx);
  }

  async getMediaMetadata(userId: string, mediaId: string, tx?: Tx): Promise<MediaMetadata> {
    const dbTx = tx ? asDbTx(tx) : undefined;
    const row = await this.get(mediaId, dbTx);
    if (row.ownerId !== null && row.ownerId !== userId)
      throw new AppError('not_found', '找不到媒体');
    return this.toMetadata(row);
  }

  async getMediaMetadataMany(
    userId: string,
    mediaIds: readonly string[],
    tx?: Tx,
  ): Promise<Record<string, MediaMetadata>> {
    const unique = [...new Set(mediaIds)];
    if (!unique.length) return {};
    const db = (tx ? asDbTx(tx) : this.database).db;
    const rows = await db
      .select()
      .from(objects)
      .where(
        and(
          inArray(objects.id, unique),
          eq(objects.state, 'ready'),
          or(isNull(objects.ownerId), eq(objects.ownerId, userId)),
        ),
      );
    return Object.fromEntries(rows.map((row) => [row.id, this.toMetadata(row)]));
  }

  private toMetadata(row: Row): MediaMetadata {
    const purpose = MediaPurposeSchema.safeParse(row.purpose);
    return {
      mediaId: row.id,
      purpose: (purpose.success ? purpose.data : 'chat_image') as MediaPurpose,
      mimeType: row.mimeType,
      sizeBytes: row.sizeBytes,
      width: row.width,
      height: row.height,
      durationMs: row.durationMs,
    };
  }

  /** 内部：读一行 ready 的元数据（不检查归属）。 */
  async findReady(id: string, tx?: DbTx): Promise<Row | null> {
    const [row] = await (tx ?? this.database).db
      .select()
      .from(objects)
      .where(and(eq(objects.id, id), eq(objects.state, 'ready')));
    return row ?? null;
  }

  private async get(id: string, tx?: DbTx): Promise<Row> {
    const row = await this.findReady(id, tx);
    if (!row) throw new AppError('not_found', '找不到媒体');
    return row;
  }

  private async linkFor(row: Row, userId: string, variant: 'o' | 't', expires: Date, tx?: DbTx) {
    const token = (
      await this.crypto.seal(
        PLATFORM_KEY_OWNER,
        `media-link:${row.id}`,
        JSON.stringify({ userId, expiresAt: expires.getTime(), v: variant }),
        tx,
      )
    ).toString('base64url');
    return this.signedContentUrl(row.id, token, expires.getTime());
  }
  private signedContentUrl(id: string, token: string, expiresAt: number) {
    const url = new URL(`/api/v1/media/${id}/content`, this.config.media.publicBaseUrl);
    url.searchParams.set('token', token);
    // Only the sealed grant authorizes a download. The fragment never leaves the client.
    url.hash = 'expires=' + expiresAt;
    return url.toString();
  }

  async characterAvatarUrls(
    userId: string,
    ids: readonly string[],
  ): Promise<Record<string, string>> {
    const links = await this.avatarLinks(userId, ids, true);
    return Object.fromEntries(Object.entries(links).map(([id, link]) => [id, link.url]));
  }

  /** 资料卡沿用 getMedia 的原图和归属规则，调用方按角色类型校验用途。 */
  async profileAvatarLinks(userId: string, ids: readonly string[]) {
    return this.avatarLinks(userId, ids, false);
  }

  private async avatarLinks(
    userId: string,
    ids: readonly string[],
    directory: boolean,
  ): Promise<Record<string, { mediaId: string; purpose: string; url: string }>> {
    if (!ids.length) return {};
    const rows = await this.database.db
      .select({ id: objects.id, purpose: objects.purpose, thumb: objects.thumbStorageKey })
      .from(objects)
      .where(
        and(
          inArray(objects.id, [...new Set(ids)]),
          eq(objects.state, 'ready'),
          directory ? eq(objects.purpose, 'character_avatar') : undefined,
          or(isNull(objects.ownerId), eq(objects.ownerId, userId)),
        ),
      );
    const expiresAt = this.clock.nowMs() + MEDIA_LINK_TTL_MS;
    const sealed = await this.crypto.sealMany(
      PLATFORM_KEY_OWNER,
      rows.map((row) => ({
        aad: 'media-link:' + row.id,
        plaintext: JSON.stringify({ userId, expiresAt, v: directory && row.thumb ? 't' : 'o' }),
      })),
    );
    return Object.fromEntries(
      rows.map((row, i) => [
        row.id,
        {
          mediaId: row.id,
          purpose: row.purpose,
          url: this.signedContentUrl(row.id, sealed[i]!.toString('base64url'), expiresAt),
        },
      ]),
    );
  }

  async toMedia(row: Row, userId: string, tx?: DbTx): Promise<MediaObject> {
    const expires = new Date(this.clock.nowMs() + MEDIA_LINK_TTL_MS);
    const url = await this.linkFor(row, userId, 'o', expires, tx);
    const hasPreview =
      row.mimeType.startsWith('image/') ||
      (row.mimeType === 'video/mp4' && Boolean(row.thumbStorageKey));
    const thumbnailUrl = !hasPreview
      ? null
      : row.thumbStorageKey || isWeiboReference(row.storageKey)
        ? await this.linkFor(row, userId, 't', expires, tx)
        : url;
    const purpose = MediaPurposeSchema.safeParse(row.purpose);
    return {
      mediaId: row.id,
      purpose: (purpose.success ? purpose.data : 'chat_image') as MediaPurpose,
      mimeType: row.mimeType,
      sizeBytes: row.sizeBytes,
      width: row.width,
      height: row.height,
      url,
      urlExpiresAt: expires.toISOString(),
      createdAt: row.createdAt.toISOString(),
      thumbnailUrl,
      durationMs: row.durationMs,
    };
  }

  /** 给某用户取一个媒体的访问链接（素材库或本人的）；内部模块用，不存在返回 null。 */
  async urlFor(userId: string, mediaId: string): Promise<string | null> {
    const row = await this.findReady(mediaId);
    if (!row || (row.ownerId !== null && row.ownerId !== userId)) return null;
    return this.linkFor(row, userId, 'o', new Date(this.clock.nowMs() + MEDIA_LINK_TTL_MS));
  }

  private async authorizeDownload(mediaId: string, token: string) {
    if (!token || token.length > 1000 || !/^[A-Za-z0-9_-]+$/.test(token))
      throw new AppError('forbidden', '访问链接无效');
    let grant: { userId: string; expiresAt: number; v?: 'o' | 't' };
    try {
      const plain = await this.crypto.open(
        PLATFORM_KEY_OWNER,
        `media-link:${mediaId}`,
        Buffer.from(token, 'base64url'),
      );
      try {
        grant = JSON.parse(plain.toString('utf8')) as typeof grant;
      } finally {
        plain.fill(0);
      }
      if (!Number.isFinite(grant.expiresAt) || grant.expiresAt <= this.clock.nowMs())
        throw new Error('expired');
    } catch {
      throw new AppError('forbidden', '访问链接已过期或无效');
    }
    const row = await this.get(mediaId);
    if (row.ownerId !== null && row.ownerId !== grant.userId)
      throw new AppError('not_found', '找不到媒体');
    return { row, grant };
  }

  /** Opted-in shell clients must prove access to the same ready public media first. */
  async publicWeiboSource(mediaId: string, token: string) {
    const { row, grant } = await this.authorizeDownload(mediaId, token);
    if (
      row.ownerId !== null ||
      row.purpose !== 'weibo_material' ||
      row.expiresAt ||
      !isWeiboReference(row.storageKey) ||
      grant.v !== 'o'
    )
      throw new AppError('not_found', '找不到公开配图');
    return { ...this.weiboLinks.publicSource(row), variant: grant.v };
  }

  /**
   * @param accept 请求的 Accept 头。内置素材平时给 SVG；客户端只要位图时
   * （Accept 有 image/webp 或 image/png 但没有 image/svg+xml，例如安卓）现场转 WebP / PNG。
   */
  async download(
    mediaId: string,
    token: string,
    accept?: string,
  ): Promise<{ body: Buffer; mimeType: string; cacheKey?: string }> {
    const { row, grant } = await this.authorizeDownload(mediaId, token);
    if (isBuiltinKey(row.storageKey)) {
      const body = renderBuiltinSvg(row.storageKey);
      if (!body) throw new AppError('not_found', '找不到媒体');
      const want = builtinFormat(accept);
      if (want === 'webp')
        return { body: await sharp(body).webp().toBuffer(), mimeType: 'image/webp' };
      if (want === 'png')
        return { body: await sharp(body).png().toBuffer(), mimeType: 'image/png' };
      return { body, mimeType: row.mimeType };
    }
    if (isWeiboReference(row.storageKey)) return this.weiboLinks.read(row, grant.v === 't');
    const thumb = grant.v === 't' && row.thumbStorageKey;
    try {
      const cipher = await this.storage.get(thumb ? row.thumbStorageKey! : row.storageKey);
      return {
        body: await this.crypto.open(
          row.ownerId ?? PLATFORM_KEY_OWNER,
          thumb ? `media-thumb:${row.id}` : `media:${row.id}`,
          cipher,
        ),
        mimeType: thumb ? 'image/webp' : row.mimeType,
        ...(!thumb && row.mimeType === 'audio/ogg'
          ? { cacheKey: `${row.id}:${row.storageKey}:${row.contentHash ?? ''}` }
          : {}),
      };
    } catch {
      // A signed grant may have crossed a verified old-file -> reference switch.
      if (row.ownerId === null && row.purpose === 'weibo_material') {
        const again = await this.get(mediaId);
        if (isWeiboReference(again.storageKey)) return this.weiboLinks.read(again, grant.v === 't');
      }
      throw new AppError('not_found', '找不到媒体');
    }
  }

  // ---------- MediaSystemPort ----------

  /** Only for the offline operator. Never passed an address by a viewer.
   * Verify both local ciphertexts, the exact remote bytes and the receipt's
   * position. File I/O stays outside the transaction. The replacement and
   * the cleanup ticket commit together, leaving all post references intact. */
  async referencePublicWeibo(id: string, url: string, before: Date, apply: boolean) {
    const old = await this.get(id);
    if (
      old.ownerId !== null ||
      old.purpose !== 'weibo_material' ||
      old.storageKey !== old.id + '.sealed' ||
      old.createdAt >= before ||
      !old.contentHash ||
      old.expiresAt ||
      !old.mimeType.startsWith('image/')
    )
      throw new AppError('conflict', '不属于本次公开配图清单');
    const bytes = await this.crypto.open(
      PLATFORM_KEY_OWNER,
      'media:' + id,
      await this.storage.get(old.storageKey),
    );
    try {
      if (
        bytes.length !== old.sizeBytes ||
        createHash('sha256').update(bytes).digest('hex') !== old.contentHash
      )
        throw new AppError('conflict', '旧图校验失败');
    } finally {
      bytes.fill(0);
    }
    if (old.thumbStorageKey) {
      const thumb = await this.crypto.open(
        PLATFORM_KEY_OWNER,
        'media-thumb:' + id,
        await this.storage.get(old.thumbStorageKey),
      );
      thumb.fill(0);
    }
    const remote = await this.weiboLinks.probe(url, old.contentHash);
    const info = await this.weiboLinks.prepare(id, url, remote.body, remote.mime);
    if (!apply) return old.sizeBytes;
    await this.database.transaction(async (tx) => {
      const [row] = await tx.db
        .update(objects)
        .set(info)
        .where(
          and(
            eq(objects.id, id),
            eq(objects.storageKey, old.storageKey),
            isNull(objects.ownerId),
            eq(objects.purpose, 'weibo_material'),
            eq(objects.state, 'ready'),
            eq(objects.contentHash, old.contentHash!),
            eq(objects.createdAt, old.createdAt),
            isNull(objects.expiresAt),
            old.thumbStorageKey
              ? eq(objects.thumbStorageKey, old.thumbStorageKey)
              : isNull(objects.thumbStorageKey),
          ),
        )
        .returning({ id: objects.id });
      if (!row) throw new AppError('conflict', '图片在校验中已变化');
      await tx.db.insert(objects).values({
        id: newId(),
        ownerId: null,
        purpose: 'weibo_material',
        state: 'deleting',
        createdAt: this.clock.now(),
        storageKey: old.storageKey,
        thumbStorageKey: old.thumbStorageKey,
        contentHash: old.contentHash,
        mimeType: old.mimeType,
        width: old.width,
        height: old.height,
        sizeBytes: old.sizeBytes,
      });
    });
    return old.sizeBytes;
  }

  /** Reclaim only the specific old pair for a verified, still-live public reference.
   * Never run a generic lifecycle sweep from an operator's Weibo batch. */
  async reclaimWeiboSwitch(id: string, before: Date) {
    const live = await this.get(id);
    const [ticket] = await this.database.db
      .select()
      .from(objects)
      .where(eq(objects.storageKey, id + '.sealed'))
      .limit(1);
    if (!ticket) return 0; // The normal hourly lifecycle may already have finished.
    if (
      live.ownerId !== null ||
      live.purpose !== 'weibo_material' ||
      live.expiresAt ||
      live.createdAt >= before ||
      !Number.isFinite(+before) ||
      live.thumbStorageKey !== null ||
      ticket.id === id ||
      ticket.ownerId !== null ||
      ticket.purpose !== 'weibo_material' ||
      ticket.state !== 'deleting' ||
      ticket.expiresAt ||
      !ticket.contentHash ||
      !live.storageKey.startsWith('weibo-ref/v1/' + id + '/' + ticket.contentHash + '/') ||
      (ticket.thumbStorageKey !== null && !/^[a-f0-9-]{36}\.sealed$/.test(ticket.thumbStorageKey))
    )
      throw new AppError('conflict', '旧图与已转换的公开配图不符');
    const [shared] = await this.database.db
      .select({ id: objects.id })
      .from(objects)
      .where(
        or(
          eq(objects.thumbStorageKey, ticket.storageKey),
          ticket.thumbStorageKey ? eq(objects.storageKey, ticket.thumbStorageKey) : undefined,
        ),
      )
      .limit(1);
    if (shared) throw new AppError('conflict', '旧图仍被使用');
    await this.weiboLinks.verifyBeforeRemoval(live);
    await this.removeRow(ticket);
    return ticket.sizeBytes;
  }

  private isRowUsableBy(
    row: Row,
    userId: string,
    allowedPurposes: readonly MediaPurpose[],
  ): boolean {
    if (!allowedPurposes.includes(row.purpose as MediaPurpose)) return false;
    return row.ownerId === userId || (row.ownerId === null && LIBRARY_PURPOSES.has(row.purpose));
  }

  async canUse(
    userId: string,
    mediaId: string,
    allowedPurposes: MediaPurpose[],
    tx?: Tx,
  ): Promise<boolean> {
    return (await this.findUsable(userId, mediaId, allowedPurposes, tx)) !== null;
  }

  async findUsable(
    userId: string,
    mediaId: string,
    allowedPurposes: MediaPurpose[],
    tx?: Tx,
  ): Promise<MediaMetadata | null> {
    const row = await this.findReady(mediaId, tx ? asDbTx(tx) : undefined);
    if (!row || !this.isRowUsableBy(row, userId, allowedPurposes)) return null;
    return this.toMetadata(row);
  }

  async findUsableMany(
    userId: string,
    mediaIds: readonly string[],
    allowedPurposes: MediaPurpose[],
    tx?: Tx,
  ): Promise<Record<string, MediaMetadata>> {
    const unique = [...new Set(mediaIds)];
    if (!unique.length || !allowedPurposes.length) return {};
    const db = (tx ? asDbTx(tx) : this.database).db;
    const rows = await db
      .select()
      .from(objects)
      .where(
        and(
          inArray(objects.id, unique),
          eq(objects.state, 'ready'),
          inArray(objects.purpose, allowedPurposes),
          or(eq(objects.ownerId, userId), isNull(objects.ownerId)),
        ),
      );
    const out: Record<string, MediaMetadata> = {};
    for (const row of rows) {
      if (this.isRowUsableBy(row, userId, allowedPurposes)) out[row.id] = this.toMetadata(row);
    }
    return out;
  }

  /** 内置素材转 PNG（模型和复制品统一用位图，避免下游不认 SVG）。 */
  private async builtinPng(storageKey: string): Promise<Buffer> {
    const svg = renderBuiltinSvg(storageKey);
    if (!svg) throw new AppError('not_found', '找不到媒体');
    return sharp(svg).png().toBuffer();
  }

  async readBytes(mediaId: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
    const row = await this.get(mediaId);
    if (isWeiboReference(row.storageKey)) {
      const result = await this.weiboLinks.read(row, false);
      return { bytes: result.body, mimeType: result.mimeType };
    }
    if (isBuiltinKey(row.storageKey))
      return { bytes: await this.builtinPng(row.storageKey), mimeType: 'image/png' };
    const cipher = await this.storage.get(row.storageKey);
    const bytes = await this.crypto.open(
      row.ownerId ?? PLATFORM_KEY_OWNER,
      `media:${row.id}`,
      cipher,
    );
    return { bytes, mimeType: row.mimeType };
  }

  async putObject(input: {
    ownerUserId: string | null;
    purpose: MediaPurpose;
    bytes: Uint8Array;
    mimeType: string;
    durationMs?: number;
    originalWeiboImageKey?: string;
    weiboSourceUrl?: string;
  }): Promise<MediaObject> {
    let id: string | undefined;
    if (input.originalWeiboImageKey !== undefined) {
      if (
        input.ownerUserId !== null ||
        input.purpose !== 'weibo_material' ||
        !/^[a-f0-9]{64}$/.test(input.originalWeiboImageKey)
      )
        throw new AppError('bad_request', '原图身份或用途不正确');
      id = uuidV5('weiban:muse-original:' + input.originalWeiboImageKey, uuidV5.URL);
      const existing = await this.findReady(id);
      if (existing) {
        if (existing.ownerId !== null || existing.purpose !== 'weibo_material')
          throw new AppError('conflict', '原图身份已被其他用途占用');
        return this.toMedia(existing, PLATFORM_KEY_OWNER);
      }
    }
    if (input.purpose === 'weibo_material' || input.weiboSourceUrl !== undefined) {
      if (input.purpose !== 'weibo_material' || input.ownerUserId !== null || !input.weiboSourceUrl)
        throw new AppError('bad_request', '微博素材必须有核实的公开图片链接');
      const mediaId = id ?? newId();
      const info = await this.weiboLinks.prepare(
        mediaId,
        input.weiboSourceUrl,
        Buffer.from(input.bytes),
        input.mimeType,
      );
      const [created] = await this.database.db
        .insert(objects)
        .values({
          id: mediaId,
          ...info,
          ownerId: null,
          purpose: 'weibo_material',
          state: 'ready',
          createdAt: this.clock.now(),
        })
        .onConflictDoNothing({ target: objects.id })
        .returning();
      const stored = created ?? (await this.findReady(mediaId));
      if (!stored || stored.ownerId !== null || stored.purpose !== 'weibo_material')
        throw new AppError('conflict', '微博图片正在更新');
      return this.toMedia(stored, PLATFORM_KEY_OWNER);
    }
    const buffer = Buffer.from(input.bytes);
    const processed = isAudioPurpose(input.purpose)
      ? this.processAudio(
          input.purpose === 'chat_voice' ? 'generated_voice' : input.purpose,
          {
            buffer,
            mimetype: input.mimeType,
          },
          input.durationMs ?? null,
        )
      : await this.processImage(buffer, input.mimeType);
    const row = await this.store({
      ownerId: input.ownerUserId,
      purpose: input.purpose,
      processed,
      transcriptStatus: null,
    });
    return this.toMedia(row, input.ownerUserId ?? PLATFORM_KEY_OWNER);
  }

  async copyObject(input: {
    mediaId: string;
    ownerUserId: string | null;
    purpose: MediaPurpose;
  }): Promise<MediaObject> {
    const row = await this.copyRow(input.mediaId, input.ownerUserId, input.purpose);
    return this.toMedia(row, input.ownerUserId ?? PLATFORM_KEY_OWNER);
  }

  /** Internal bundled gallery only. A digest-derived ID gives all published copies one platform-owned object. */
  async storePublicMomentPhoto(id: string, bytes: Buffer, mime: string): Promise<void> {
    try {
      await this.store({
        id,
        ownerId: null,
        purpose: 'card_template',
        processed: await this.processImage(bytes, mime),
        transcriptStatus: null,
      });
    } catch (error) {
      // A second worker may have stored the same licensed file in the meantime.
      const ready = await this.findReady(id);
      if (!ready || ready.ownerId !== null || ready.purpose !== 'card_template') throw error;
    }
  }

  /** Offline migration only: deterministic identity, existing image/audio checks, owner-bound encryption. */
  async importLegacyObject(input: {
    id: string;
    adminId: string;
    ownerUserId: string;
    purpose: MediaPurpose;
    bytes: Uint8Array;
    mimeType: string;
    durationMs?: number;
    /** Legacy image rows sometimes contain MP4; verified by ffprobe in the offline importer only. */
    legacyVideo?: { width: number; height: number; durationMs: number; posterPng: Uint8Array };
  }): Promise<{ mediaId: string; created: boolean }> {
    if (
      !/^[0-9a-f-]{36}$/i.test(input.id) ||
      ![
        'chat_image',
        'chat_voice',
        'generated_voice',
        'user_sticker',
        'moments_image',
        'user_avatar',
        'group_avatar',
      ].includes(input.purpose)
    )
      throw new AppError('bad_request', '不支持的旧媒体导入身份或用途');
    const [existing] = await this.database.db
      .select()
      .from(objects)
      .where(eq(objects.id, input.id));
    if (existing) {
      if (
        existing.ownerId !== input.ownerUserId ||
        existing.purpose !== input.purpose ||
        existing.state !== 'ready'
      )
        throw new AppError('conflict', '旧媒体导入ID与现有记录不符');
      return { mediaId: existing.id, created: false };
    }
    const buffer = Buffer.from(input.bytes);
    let processed: Processed;
    if (input.legacyVideo) {
      const video = input.legacyVideo;
      if (
        input.purpose !== 'chat_image' ||
        input.mimeType !== 'video/mp4' ||
        buffer.length > MEDIA_LIMITS.imageMaxBytes ||
        buffer.length < 16 ||
        buffer.toString('ascii', 4, 8) !== 'ftyp' ||
        !Number.isInteger(video.width) ||
        !Number.isInteger(video.height) ||
        video.width < 1 ||
        video.height < 1 ||
        video.width * video.height > 40000000 ||
        !Number.isInteger(video.durationMs) ||
        video.durationMs < 1 ||
        video.durationMs > LONG_AUDIO_MAX_MS
      )
        throw new AppError('bad_request', '旧视频格式或尺寸不符合要求');
      const poster = await this.processImage(Buffer.from(video.posterPng), 'image/png');
      const thumb = poster.thumb ?? poster.body;
      if (poster.thumb) poster.body.fill(0);
      processed = {
        body: buffer,
        mimeType: 'video/mp4',
        width: video.width,
        height: video.height,
        thumb,
        durationMs: video.durationMs,
      };
    } else {
      processed = isAudioPurpose(input.purpose)
        ? this.processAudio(
            'generated_voice',
            { buffer, mimetype: input.mimeType },
            input.durationMs ?? null,
          )
        : await this.processImage(buffer, input.mimeType);
    }
    try {
      const row = await this.store({
        id: input.id,
        ownerId: input.ownerUserId,
        purpose: input.purpose,
        processed,
        transcriptStatus: null,
        importAudit: { adminId: input.adminId, provenance: { legacyMigration: true } },
      });
      return { mediaId: row.id, created: true };
    } finally {
      processed.body.fill(0);
      processed.thumb?.fill(0);
    }
  }

  /** 复制对象（重新加密到新所有者），保留宽高、时长、缩略图与内容摘要。 */
  async copyRow(mediaId: string, ownerId: string | null, purpose: string): Promise<Row> {
    const source = await this.get(mediaId);
    if (purpose === 'weibo_material')
      throw new AppError('bad_request', '微博素材必须来自公开图片链接');
    if (isWeiboReference(source.storageKey)) {
      const { body, mimeType } = await this.weiboLinks.read(source, false);
      try {
        return await this.store({
          ownerId,
          purpose,
          processed: await this.processImage(body, mimeType),
          transcriptStatus: null,
        });
      } finally {
        body.fill(0);
      }
    }
    if (isBuiltinKey(source.storageKey))
      return this.store({
        ownerId,
        purpose,
        processed: {
          body: await this.builtinPng(source.storageKey),
          mimeType: 'image/png',
          width: source.width,
          height: source.height,
          thumb: null,
          durationMs: null,
        },
        transcriptStatus: null,
      });
    const sourceOwner = source.ownerId ?? PLATFORM_KEY_OWNER;
    const body = await this.crypto.open(
      sourceOwner,
      `media:${source.id}`,
      await this.storage.get(source.storageKey),
    );
    const thumb = source.thumbStorageKey
      ? await this.crypto.open(
          sourceOwner,
          `media-thumb:${source.id}`,
          await this.storage.get(source.thumbStorageKey),
        )
      : null;
    return this.store({
      ownerId: ownerId,
      purpose,
      processed: {
        body,
        mimeType: source.mimeType,
        width: source.width,
        height: source.height,
        thumb,
        durationMs: source.durationMs,
      },
      transcriptStatus: null,
    });
  }

  async deleteObject(mediaId: string, tx?: Tx): Promise<void> {
    const db = tx ? asDbTx(tx).db : this.database.db;
    const [row] = await db
      .update(objects)
      .set({ state: 'deleting' })
      .where(eq(objects.id, mediaId))
      .returning();
    if (!row) return;
    const remove = async () => {
      try {
        if (!isBuiltinKey(row.storageKey) && !isWeiboReference(row.storageKey))
          await this.storage.delete(row.storageKey);
        if (row.thumbStorageKey) await this.storage.delete(row.thumbStorageKey);
        await this.database.db.delete(objects).where(eq(objects.id, row.id));
      } catch {
        // 留给生命周期任务重试。
      }
    };
    if (tx) asDbTx(tx).afterCommit(remove);
    else await remove();
  }

  // ---------- 语音转文字（MediaTranscriptPort） ----------

  async setTranscript(input: {
    mediaId: string;
    status: 'ready' | 'failed' | 'unavailable';
    text: string | null;
  }): Promise<void> {
    const row = await this.findReady(input.mediaId);
    if (!row) return;
    const text = input.status === 'ready' ? (input.text ?? '').slice(0, 4000) : null;
    await this.database.transaction(async (tx) => {
      const cipher =
        text !== null
          ? await this.crypto.seal(
              row.ownerId ?? PLATFORM_KEY_OWNER,
              `media-transcript:${row.id}`,
              text,
              tx,
            )
          : null;
      await tx.db
        .update(objects)
        .set({ transcriptStatus: input.status, transcriptCiphertext: cipher })
        .where(eq(objects.id, row.id));
      if (row.ownerId && this.sync)
        await this.sync.appendUpdate(tx, row.ownerId, {
          type: 'media.transcript_ready',
          data: { transcript: { mediaId: row.id, status: input.status, text } },
        });
    });
  }

  async getTranscript(
    mediaId: string,
    tx?: Tx,
  ): Promise<{ status: 'pending' | 'ready' | 'failed' | 'unavailable'; text: string | null }> {
    const dbTx = tx ? asDbTx(tx) : undefined;
    const row = await this.findReady(mediaId, dbTx);
    if (!row || !row.mimeType.startsWith('audio/')) return { status: 'unavailable', text: null };
    return this.readTranscript(row, dbTx);
  }

  async getTranscriptForUser(userId: string, mediaId: string): Promise<MediaTranscript> {
    const row = await this.get(mediaId);
    if (row.ownerId !== null && row.ownerId !== userId)
      throw new AppError('not_found', '找不到媒体');
    if (!row.mimeType.startsWith('audio/')) return { mediaId, status: 'unavailable', text: null };
    return { mediaId, ...(await this.readTranscript(row)) };
  }

  private async readTranscript(
    row: Row,
    tx?: DbTx,
  ): Promise<{ status: 'pending' | 'ready' | 'failed' | 'unavailable'; text: string | null }> {
    const status = (row.transcriptStatus ?? 'pending') as
      'pending' | 'ready' | 'failed' | 'unavailable';
    if (status !== 'ready' || !row.transcriptCiphertext) return { status, text: null };
    const plain = await this.crypto.open(
      row.ownerId ?? PLATFORM_KEY_OWNER,
      `media-transcript:${row.id}`,
      row.transcriptCiphertext,
      tx,
    );
    return { status, text: plain.toString('utf8') };
  }

  // ---------- 注销 ----------

  async purgeUser(userId: string): Promise<number> {
    const voiceRows = await this.database.db
      .delete(personalVoices)
      .where(eq(personalVoices.userId, userId))
      .returning({ id: personalVoices.id });
    const packs = await this.database.db
      .delete(userStickerPacks)
      .where(eq(userStickerPacks.userId, userId))
      .returning();
    const stickers = await this.database.db
      .delete(userStickers)
      .where(eq(userStickers.userId, userId))
      .returning({ id: userStickers.id });
    const rows = await this.database.db.select().from(objects).where(eq(objects.ownerId, userId));
    // 先删对象再删元数据；存储失败抛出，保留记录供注销重试，不能静默丢失清理位置。
    for (const row of rows) await this.removeRow(row);
    return rows.length + stickers.length + packs.length + voiceRows.length;
  }
  async countUserData(userId: string): Promise<number> {
    const [a] = await this.database.db
      .select({ n: count() })
      .from(objects)
      .where(eq(objects.ownerId, userId));
    const [b] = await this.database.db
      .select({ n: count() })
      .from(userStickers)
      .where(eq(userStickers.userId, userId));
    const [c] = await this.database.db
      .select({ n: count() })
      .from(userStickerPacks)
      .where(eq(userStickerPacks.userId, userId));
    const [v] = await this.database.db
      .select({ n: count() })
      .from(personalVoices)
      .where(eq(personalVoices.userId, userId));
    return (a?.n ?? 0) + (b?.n ?? 0) + (c?.n ?? 0) + (v?.n ?? 0);
  }

  /** 注销核验（MediaStorageAudit）：存储里没有元数据行对应的文件。 */
  async findOrphanKeys(limit = 50): ReturnType<MediaStorageAudit['findOrphanKeys']> {
    if (!this.storage.list) return { listed: false, total: 0, orphans: [] };
    const orphans: string[] = [];
    let total = 0;
    let batch: string[] = [];
    const flush = async () => {
      if (!batch.length) return;
      const keys = batch.map((k) => k.replace(/.pending$/, ''));
      const rows = await this.database.db
        .select({ a: objects.storageKey, b: objects.thumbStorageKey })
        .from(objects)
        .where(or(inArray(objects.storageKey, keys), inArray(objects.thumbStorageKey, keys)));
      const known = new Set(rows.flatMap((r) => [r.a, r.b]).filter(Boolean));
      for (const k of keys) if (!known.has(k) && orphans.length < limit) orphans.push(k);
      batch = [];
    };
    for await (const key of this.storage.list()) {
      total += 1;
      batch.push(key);
      if (batch.length >= 500) await flush();
    }
    await flush();
    return { listed: true, total, orphans };
  }

  /** 内部：批量读元数据（素材库列表用）。 */
  async findReadyMany(ids: string[]): Promise<Map<string, Row>> {
    if (!ids.length) return new Map();
    const rows = await this.database.db
      .select()
      .from(objects)
      .where(and(inArray(objects.id, ids), eq(objects.state, 'ready')));
    return new Map(rows.map((r) => [r.id, r]));
  }

  /** 内部：在调用方事务中追加同步更新（未装配同步时忽略）。 */
  async appendUpdate(tx: DbTx, userId: string, update: Parameters<MediaSync['appendUpdate']>[2]) {
    if (this.sync) await this.sync.appendUpdate(tx, userId, update);
  }
}

/** 内置素材按 Accept 选格式：接受 SVG（或没写 Accept）给 SVG，否则优先 WebP、其次 PNG。 */
function builtinFormat(accept: string | undefined): 'svg' | 'webp' | 'png' {
  const a = (accept ?? '').toLowerCase();
  if (!a || a.includes('image/svg+xml')) return 'svg';
  if (a.includes('image/webp')) return 'webp';
  if (a.includes('image/png')) return 'png';
  return 'svg';
}
