import { createHash } from 'node:crypto';
import { and, eq, isNull, gt, asc } from 'drizzle-orm';
import {
  AppError,
  newId,
  PLATFORM_KEY_OWNER,
  type Clock,
  type Database,
  type EnvelopeCrypto,
} from '../../../platform/index.js';
import { objects } from '../infra/db/schema.js';
import type { ObjectStorage } from '../infra/storage.js';
import {
  encodeWeibo,
  maxMain,
  publicPreview,
  previewBytes,
  smallPreviewBytes,
  type WeiboImage,
} from './weibo-encoding.js';

type Row = typeof objects.$inferSelect;
type Sql = Pick<Database, 'query'>;
const GiB = 1024 ** 3;
// Keep a burst reserve while the existing media worker compacts older images.
export const WEIBO_SPACE = { target: 3 * GiB, limit: 4 * GiB };
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const weibo = 'weibo_material';
const guard = "owner_id IS NULL AND purpose='weibo_material'";
// Before this release all main files were named after the media ID. Managed
// objects use an independent immutable key so readers never see a partial rewrite.
const managed = "storage_key<>id::text||'.sealed'";
const block = 4096,
  thumbAllowance = 48 * 1024;
const chargedSql =
  '((size_bytes::bigint+4351)/4096)*4096 + CASE WHEN thumb_storage_key IS NOT NULL THEN 49152 ELSE 0 END';
const cost = (size: number, thumb: boolean) =>
  Math.ceil((size + 256) / block) * block + (thumb ? thumbAllowance : 0);
export class WeiboStorageFull extends Error {}

/** Only these columns change. Existing social references and signed object IDs stay valid. */
function fields(image: WeiboImage) {
  if (image.body.length > maxMain) throw new Error('photo too large');
  if (image.thumb && image.thumb.length > previewBytes) throw new Error('preview too large');
  return {
    storageKey: newId() + '.sealed',
    thumbStorageKey: image.thumb ? newId() + '.sealed' : null,
    contentHash: digest(image.body),
    width: image.width,
    height: image.height,
    sizeBytes: image.body.length,
    mimeType: image.mimeType,
  };
}
export class WeiboSpace {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly crypto: EnvelopeCrypto,
    private readonly storage: ObjectStorage,
    private readonly budget = WEIBO_SPACE,
  ) {}

  async report(executor: Sql = this.db) {
    const { rows } = await executor.query<{
      n: string;
      legacy: string;
      legacy_bytes: string;
      charged: string;
      images: string;
      previews: string;
      pending: string;
    }>(
      `SELECT count(*) n,
        count(*) FILTER(WHERE NOT (${managed}) AND state='ready') legacy,
        COALESCE(sum(size_bytes) FILTER(WHERE NOT (${managed}) AND state='ready'),0) legacy_bytes,
        COALESCE(sum(${chargedSql}) FILTER(WHERE ${managed}),0) charged,
        count(*) FILTER(WHERE ${managed} AND state='ready' AND thumb_storage_key IS NOT NULL) images,
        count(*) FILTER(WHERE ${managed} AND state='ready' AND thumb_storage_key IS NULL) previews,
        count(*) FILTER(WHERE state<>'ready') pending
       FROM media.objects WHERE ${guard}`,
    );
    const r = rows[0]!;
    return {
      objects: Number(r.n),
      legacy: Number(r.legacy),
      legacyBytes: Number(r.legacy_bytes),
      reservedBytes: Number(r.charged),
      // Hold room for every unconverted legacy photo so new arrivals cannot
      // fill up the quota between the first rollout and a verified backfill.
      legacyHeadroomBytes: Number(r.legacy) * cost(maxMain, true),
      withPreview: Number(r.images),
      singleFile: Number(r.previews),
      pending: Number(r.pending),
      ...this.budget,
    };
  }

  // Serializing the reservation, including pending bytes, prevents two application
  // instances from admitting the same free space. No image processing under the lock.
  private async reserve(data: ReturnType<typeof fields>, id: string, old?: Row) {
    return this.db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('media.weibo-space.v1',0))");
      if (!old) {
        const [found] = await tx.db.select().from(objects).where(eq(objects.id, id));
        if (found) {
          if (found.state === 'ready' && found.ownerId === null && found.purpose === weibo)
            return found;
          throw new AppError('conflict', '微博图片正在处理或标识被占用');
        }
      }
      // Only one aggregate is needed inside the reservation lock, even when
      // the historical preview set is large. Unconverted photos reserve their
      // worst case at admission, but not when replacing themselves.
      const { rows } = await tx.query<{ used: string }>(
        `SELECT coalesce(sum(CASE WHEN ${managed} THEN ${chargedSql}
          WHEN state='ready' THEN $1::bigint ELSE 0 END),0) used FROM media.objects WHERE ${guard}`,
        [old ? 0 : cost(maxMain, true)],
      );
      const current = Number(rows[0]!.used);
      // Replacing an existing managed file only *reduces* the committed charge.
      // An in-progress rewrite may transiently reserve one additional thumbnail.
      const previous =
        old && old.storageKey !== old.id + '.sealed'
          ? cost(old.sizeBytes, !!old.thumbStorageKey)
          : 0;
      const added = cost(data.sizeBytes, !!data.thumbStorageKey);
      if (old && previous && current <= this.budget.target) return old;
      // Never let repeated storage failures accumulate unbounded staging files.
      // During a rollover only, a single 48 KiB scratch allowance covers the overlap.
      if (
        previous
          ? added >= previous || current + added > this.budget.limit + thumbAllowance
          : current + added > this.budget.limit
      )
        throw new WeiboStorageFull();
      await tx.db.insert(objects).values({
        id,
        ...data,
        ownerId: null,
        purpose: weibo,
        state: 'pending',
        createdAt: this.clock.now(),
      });
      return null;
    });
  }

  /** A pending ticket owns the fresh keys. A committed swap leaves a delete
   * ticket for the former files. The standard media worker recovers either
   * ticket after interruption. Never infer transaction outcome from an error. */
  private async commit(mediaId: string, image: WeiboImage, old?: Row): Promise<Row> {
    const keys = fields(image);
    const ticket = old ? newId() : mediaId;
    const existing = await this.reserve(keys, ticket, old);
    if (existing) return existing;
    const retire = old ? newId() : null;
    const result = await this.db.transaction(async (tx) => {
      const pending = await tx.query(
        `SELECT 1 FROM media.objects WHERE id=$1 AND storage_key=$2 AND ${guard} AND state='pending' FOR UPDATE`,
        [ticket, keys.storageKey],
      );
      if (!pending.rowCount) throw new Error('staging claim expired');
      const put = async (key: string, aad: string, data: Buffer) => {
        const cipher = await this.crypto.seal(PLATFORM_KEY_OWNER, aad, data, tx);
        if (cipher.length > data.length + 256) throw new Error('storage overhead changed');
        await this.storage.put(key, cipher, true);
        const check = await this.crypto.open(
          PLATFORM_KEY_OWNER,
          aad,
          await this.storage.get(key),
          tx,
        );
        try {
          if (!check.equals(data)) throw new Error('image write verification failed');
        } finally {
          check.fill(0);
        }
      };
      await put(keys.storageKey, 'media:' + mediaId, image.body);
      if (keys.thumbStorageKey && image.thumb)
        await put(keys.thumbStorageKey, 'media-thumb:' + mediaId, image.thumb);
      if (!old) {
        const [ready] = await tx.db
          .update(objects)
          .set({ state: 'ready' })
          .where(eq(objects.id, ticket))
          .returning();
        return ready!;
      }
      await tx.db.delete(objects).where(eq(objects.id, ticket));
      const [updated] = await tx.db
        .update(objects)
        .set(keys)
        .where(
          and(
            eq(objects.id, mediaId),
            isNull(objects.ownerId),
            eq(objects.purpose, weibo),
            eq(objects.state, 'ready'),
            eq(objects.storageKey, old.storageKey),
            old.thumbStorageKey
              ? eq(objects.thumbStorageKey, old.thumbStorageKey)
              : isNull(objects.thumbStorageKey),
          ),
        )
        .returning();
      if (!updated) throw new Error('weibo object changed');
      await tx.db.insert(objects).values({
        id: retire!,
        ownerId: null,
        purpose: weibo,
        state: 'deleting',
        createdAt: this.clock.now(),
        storageKey: old.storageKey,
        thumbStorageKey: old.thumbStorageKey,
        mimeType: old.mimeType,
        width: old.width,
        height: old.height,
        sizeBytes: old.sizeBytes,
      });
      return updated;
    });
    if (old && retire) {
      // Only reached after COMMIT. A failed removal is retryable by media.lifecycle.
      try {
        await this.storage.delete(old.storageKey);
        if (old.thumbStorageKey) await this.storage.delete(old.thumbStorageKey);
        await this.db.query(
          `DELETE FROM media.objects WHERE id=$1 AND ${guard} AND state='deleting' AND storage_key=$2`,
          [retire, old.storageKey],
        );
      } catch {
        /* the durable ticket must remain */
      }
    }
    return result;
  }

  async put(id: string, source: Buffer, mime: string) {
    const image = await encodeWeibo(source, mime);
    try {
      try {
        return await this.commit(id, image);
      } catch (error) {
        if (!(error instanceof WeiboStorageFull)) throw error;
      }
      await this.trim(8);
      try {
        return await this.commit(id, image);
      } catch (error) {
        if (!(error instanceof WeiboStorageFull)) throw error;
      }
      const small = await publicPreview(source, true);
      try {
        return await this.commit(id, small);
      } finally {
        small.body.fill(0);
      }
    } finally {
      image.body.fill(0);
      image.thumb?.fill(0);
    }
  }

  private async load(id: string): Promise<Row> {
    const [row] = await this.db.db
      .select()
      .from(objects)
      .where(
        and(
          eq(objects.id, id),
          eq(objects.purpose, weibo),
          eq(objects.state, 'ready'),
          isNull(objects.ownerId),
        ),
      );
    if (!row || !row.mimeType.startsWith('image/') || !row.contentHash)
      throw new Error('not a verified public photo');
    return row;
  }
  private async read(row: Row) {
    // Validate ownership of both old keys before either key can be retired.
    if (row.thumbStorageKey) {
      const thumb = await this.crypto.open(
        PLATFORM_KEY_OWNER,
        'media-thumb:' + row.id,
        await this.storage.get(row.thumbStorageKey),
      );
      try {
        if (thumb.toString('ascii', 0, 4) !== 'RIFF' || thumb.toString('ascii', 8, 12) !== 'WEBP')
          throw new Error('preview not WebP');
      } finally {
        thumb.fill(0);
      }
    }
    const plain = await this.crypto.open(
      PLATFORM_KEY_OWNER,
      'media:' + row.id,
      await this.storage.get(row.storageKey),
    );
    if (plain.length !== row.sizeBytes || digest(plain) !== row.contentHash) {
      plain.fill(0);
      throw new Error('unexpected original content');
    }
    return plain;
  }
  /** Trim oldest managed images first. Newly uploaded objects and other purposes
   * never get unlinked in-place. A thumbnail remains served under the original ID. */
  async trim(batch = 48) {
    const start = await this.report();
    if (start.reservedBytes <= this.budget.target) return { changed: 0, failed: 0 };
    // Keep the newest week sharp while old single-file previews still have room
    // to shrink. Within each age band, reduce main images before small previews.
    const recent = new Date(this.clock.nowMs() - 7 * 86_400_000);
    const { rows } = await this.db.query<{ id: string }>(
      `
      SELECT id FROM media.objects WHERE ${guard} AND state='ready' AND ${managed}
       AND (thumb_storage_key IS NOT NULL OR size_bytes>$1)
      ORDER BY (created_at >= $3), (thumb_storage_key IS NULL), created_at,id LIMIT $2`,
      [smallPreviewBytes, batch, recent],
    );
    let changed = 0,
      failed = 0;
    for (const item of rows) {
      try {
        const row = await this.load(item.id);
        if (
          row.storageKey === row.id + '.sealed' ||
          (!row.thumbStorageKey && row.sizeBytes <= smallPreviewBytes)
        )
          continue;
        const original = await this.read(row);
        try {
          const preview = await publicPreview(original, !row.thumbStorageKey);
          try {
            if (cost(preview.body.length, false) >= cost(row.sizeBytes, !!row.thumbStorageKey))
              continue;
            const updated = await this.commit(row.id, preview, row);
            if (updated.storageKey === row.storageKey) break;
            changed++;
          } finally {
            preview.body.fill(0);
          }
        } finally {
          original.fill(0);
        }
      } catch {
        failed++;
      }
    }
    return { changed, failed };
  }

  /** Read back actual encrypted bodies and previews. Never return payloads or paths. */
  async verifyBatch(limit: number, after?: string) {
    const rows = await this.db.db
      .select()
      .from(objects)
      .where(
        and(
          isNull(objects.ownerId),
          eq(objects.purpose, weibo),
          eq(objects.state, 'ready'),
          after ? gt(objects.id, after) : undefined,
        ),
      )
      .orderBy(asc(objects.id))
      .limit(limit);
    let checked = 0,
      failed = 0;
    for (const row of rows) {
      try {
        const plain = await this.read(row);
        plain.fill(0);
        checked++;
      } catch {
        failed++;
      }
    }
    return { checked, failed, after: rows.at(-1)?.id };
  }

  /** Explicit, checkpointable legacy conversion. Never called by automatic trim. */
  async legacyBatch(opts: {
    before: Date;
    limit: number;
    apply: boolean;
    after?: string;
    delayMs?: number;
  }) {
    const { rows } = await this.db.query<{ id: string }>(
      `
      SELECT id FROM media.objects WHERE ${guard} AND state='ready' AND NOT (${managed})
        AND created_at<$1 AND ($2::uuid IS NULL OR id>$2)
      ORDER BY id LIMIT $3`,
      [opts.before, opts.after ?? null, opts.limit],
    );
    let changed = 0,
      failed = 0,
      priorBytes = 0,
      nextBytes = 0,
      thumbnailBytes = 0,
      skipped = 0;
    for (const { id } of rows) {
      try {
        const row = await this.load(id);
        if (row.storageKey !== row.id + '.sealed' || row.createdAt >= opts.before) {
          skipped++;
          continue;
        }
        const original = await this.read(row);
        try {
          const out = await encodeWeibo(original, row.mimeType);
          try {
            if (opts.apply) await this.commit(id, out, row);
            priorBytes += row.sizeBytes;
            nextBytes += out.body.length;
            thumbnailBytes += out.thumb?.length ?? 0;
            changed++;
          } finally {
            out.body.fill(0);
            out.thumb?.fill(0);
          }
        } finally {
          original.fill(0);
        }
      } catch (error) {
        if (error instanceof WeiboStorageFull) throw error;
        failed++;
        if (failed >= 3) throw new Error('batch halted after three failures', { cause: error });
      }
      if (opts.delayMs) await new Promise<void>((done) => setTimeout(done, opts.delayMs));
    }
    return {
      changed,
      failed,
      skipped,
      priorBytes,
      nextBytes,
      thumbnailBytes,
      after: rows.at(-1)?.id,
    };
  }
}
