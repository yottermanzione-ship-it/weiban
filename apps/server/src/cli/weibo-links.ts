/** Local operator command. No listeners, scheduler or write access by default. */
import 'reflect-metadata';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import { AuditLog, Database, EnvelopeCrypto, SystemClock, loadConfig } from '../platform/index.js';
import { loadKekRing } from '../platform/crypto/kek-ring.js';
import {
  createImportMediaService,
  LinkPreviewService,
  trustedWeiboUrl,
  UnlinkableWeiboImage,
  WeiboOriginFailure,
} from '../modules/media/index.js';

const print = (v: unknown) => process.stdout.write(JSON.stringify(v) + '\n');
function strict(text: string) {
  const t = new Date(text);
  if (!Number.isFinite(+t) || t.toISOString().replace('.000Z', 'Z') !== text)
    throw new Error('UTC timestamp required');
  return t;
}
const canManage = "owner_id IS NULL AND purpose='weibo_material' AND state='ready'";
const canonical = "storage_key=id::text||'.sealed'";
let phase = 'arguments';
const sources = `WITH candidates(id,url) AS (
 SELECT img.id,img.url FROM ai_runtime.muse_weibo_inbox i,
 LATERAL unnest(i.image_media_ids,i.image_urls) img(id,url)
 WHERE i.state='published' AND img.id IS NOT NULL AND img.url IS NOT NULL
 UNION ALL SELECT media_id,source_url FROM ai_runtime.weibo_item_media
), links AS (SELECT id,min(url) url FROM candidates GROUP BY id HAVING count(DISTINCT url)=1)`;
async function run() {
  const { values: opts } = parseArgs({
    options: {
      mode: { type: 'string', default: 'report' },
      before: { type: 'string' },
      limit: { type: 'string', default: '10' },
      after: { type: 'string' },
      'backup-reference': { type: 'string' },
      'pause-ms': { type: 'string', default: '300' },
    },
    strict: true,
    allowPositionals: false,
  });
  const mode = opts.mode ?? 'report',
    reclaim = mode === 'reclaim',
    writing = mode === 'switch' || reclaim,
    clock = new SystemClock();
  const limit = Number(opts.limit),
    pause = Number(opts['pause-ms']);
  const before = mode === 'report' ? clock.now() : strict(opts.before ?? '');
  if (
    !['report', 'probe', 'switch', 'verify', 'reclaim'].includes(mode) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 10000 ||
    !Number.isSafeInteger(pause) ||
    pause < 50 ||
    pause > 30000 ||
    +before > clock.nowMs() ||
    (opts.after !== undefined && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(opts.after))
  )
    throw new Error();
  if (writing) {
    phase = 'invalid_backup_reference';
    const found = /^weiban-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-[A-Za-z0-9]{6}$/.exec(
      opts['backup-reference'] ?? '',
    );
    if (!found) throw new Error();
    const stamp = strict(
      found[1] +
        '-' +
        found[2] +
        '-' +
        found[3] +
        'T' +
        found[4] +
        ':' +
        found[5] +
        ':' +
        found[6] +
        'Z',
    );
    if (+before >= +stamp || +stamp > clock.nowMs()) throw new Error();
  }
  phase = 'configuration';
  const config = loadConfig();
  const db = new Database({ url: config.database.url, singleSession: true });
  const audit = new AuditLog(db, clock);
  let ring: ReturnType<typeof loadKekRing> = null;
  sharp.concurrency(1);
  sharp.cache(false);
  const report = async () =>
    (
      await db.query(`${sources} SELECT count(*)::int photos,
   count(*) FILTER(WHERE ${canonical})::int local,
   count(*) FILTER(WHERE ${canonical} AND links.url IS NOT NULL)::int local_with_one_source,
   count(*) FILTER(WHERE ${canonical} AND links.url IS NULL)::int local_without_unique_source,
   count(*) FILTER(WHERE storage_key LIKE 'weibo-ref/v1/%')::int linked,
   coalesce(sum(size_bytes) FILTER(WHERE ${canonical}),0) local_body_bytes,
   (SELECT count(*)::int FROM media.objects WHERE purpose='weibo_material' AND owner_id IS NULL AND state='deleting') awaiting_cleanup
   FROM media.objects LEFT JOIN links USING(id) WHERE ${canManage}`)
    ).rows[0];
  try {
    phase = 'database';
    if (!writing) await db.query('SET default_transaction_read_only=on');
    if (mode === 'report') {
      print({ ok: true, mode, summary: await report() });
      return;
    }
    if (
      writing &&
      !(
        await db.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock(hashtextextended('media.weibo.links',0)) locked",
        )
      ).rows[0]?.locked
    ) {
      phase = 'lock_busy';
      throw new Error();
    }
    phase = 'encryption';
    ring = loadKekRing(config);
    if (!ring) {
      phase = 'missing_kek_ring';
      throw new Error();
    }
    const crypto = new EnvelopeCrypto(db, clock, ring);
    const media = createImportMediaService({
      config,
      clock,
      database: db,
      audit,
      crypto,
      apply: writing,
      readOnlyStorage: !writing,
    });
    media.weiboLinks.attach(new LinkPreviewService(media, clock));
    phase = 'candidates';
    // Resolve only published, unambiguous source positions; malformed and
    // unassociated rows remain local. The service verifies the source digest.
    const check = mode === 'verify';
    const { rows } = await db.query<{ id: string; url: string }>(
      reclaim
        ? `SELECT live.id FROM media.objects live
        JOIN media.objects old ON old.storage_key=live.id::text||'.sealed'
        WHERE old.owner_id IS NULL AND old.purpose='weibo_material' AND old.state='deleting'
        AND live.owner_id IS NULL AND live.purpose='weibo_material' AND live.state='ready'
        AND live.storage_key LIKE 'weibo-ref/v1/%' AND live.created_at<$1
        AND ($2::uuid IS NULL OR live.id>$2)
        ORDER BY live.id LIMIT $3`
        : `
    ${sources}
     SELECT id,links.url FROM media.objects ${check ? 'LEFT JOIN' : 'JOIN'} links USING(id)
     WHERE ${canManage} AND ${check ? "storage_key LIKE 'weibo-ref/v1/%'" : canonical}
     AND created_at<$1 AND ($2::uuid IS NULL OR id>$2)
     ORDER BY id LIMIT $3`,
      [before, opts.after ?? null, limit],
    );
    let after = opts.after,
      verified = 0,
      bytes = 0;
    const failed: { id: string; reason: string }[] = [];
    const record = (state: string) =>
      audit.record({
        module: 'media',
        action: (reclaim ? 'weibo.reclaim_' : 'weibo.references_') + state,
        actorType: 'system',
        targetType: 'weibo_material',
        details: {
          backup: opts['backup-reference'],
          before: opts.before,
          after,
          verified,
          failed: failed.length,
          bytes,
        },
      });
    if (writing) await record('started');
    phase = mode;
    for (const row of rows) {
      try {
        if (reclaim) bytes += await media.reclaimWeiboSwitch(row.id, before);
        else if (check) {
          const r = await media.readBytes(row.id);
          r.bytes.fill(0);
        } else
          bytes += await media.referencePublicWeibo(
            row.id,
            trustedWeiboUrl(row.url),
            before,
            writing,
          );
        verified++;
      } catch (error) {
        await db.query('SELECT 1');
        const reason =
          error instanceof UnlinkableWeiboImage
            ? 'unlinkable_url'
            : error instanceof WeiboOriginFailure
              ? error.reason
              : check
                ? 'reference_unavailable'
                : 'local_validation_or_write';
        failed.push({ id: row.id, reason });
      }
      after = row.id;
      if (failed.length >= 3) break;
      if ((verified + failed.length) % 25 === 0) print({ mode, after, verified, bytes, failed });
      await new Promise<void>((resolve) => setTimeout(resolve, pause));
    }
    if (writing) await record(failed.length ? 'partial' : 'finished');
    print({
      ok: !failed.length,
      mode,
      verified,
      bytes,
      after,
      failed,
      more: rows.length === limit || failed.length >= 3,
      summary: await report(),
    });
    if (failed.length) process.exitCode = 2;
  } finally {
    await db.close();
    for (const key of ring?.keys.values() ?? []) key.fill(0);
  }
}
run().catch(() => {
  print({ ok: false, phase });
  process.exitCode = 1;
});
