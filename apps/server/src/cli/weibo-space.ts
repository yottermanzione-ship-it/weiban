/** Explicit operator invocation on the running application's configuration. No listeners or queues. */
import 'reflect-metadata';
import sharp from 'sharp';
import { parseArgs } from 'node:util';
import { Database } from '../platform/db/database.js';
import { loadConfig } from '../platform/config/config.js';
import { loadKekRing } from '../platform/crypto/kek-ring.js';
import { EnvelopeCrypto } from '../platform/crypto/envelope.js';
import { SystemClock } from '../platform/clock/clock.js';
import { AuditLog } from '../platform/audit/audit-log.js';
import { createImportMediaService } from '../modules/media/index.js';

const output = (summary: unknown) => process.stdout.write(JSON.stringify(summary) + '\n');
function backupTime(ref: string) {
  const m = /^weiban-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-[A-Za-z\d]{6}$/.exec(ref);
  if (!m) throw new Error();
  return Date.parse(m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':' + m[6] + 'Z');
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      mode: { type: 'string', default: 'report' },
      limit: { type: 'string', default: '50' },
      before: { type: 'string' },
      'backup-reference': { type: 'string' },
      'pause-ms': { type: 'string', default: '60' },
    },
    strict: true,
    allowPositionals: false,
  });
  const clock = new SystemClock();
  const mode = v.mode;
  if (!mode || !['report', 'preview', 'apply', 'verify'].includes(mode)) throw new Error();
  const write = mode === 'apply',
    before = new Date(v.before ?? '');
  const max = Number(v.limit),
    pause = Number(v['pause-ms']);
  if (
    !Number.isSafeInteger(max) ||
    max < 1 ||
    max > 100000 ||
    !Number.isSafeInteger(pause) ||
    pause < 0 ||
    pause > 30000
  )
    throw new Error();
  if (
    (write || mode === 'preview') &&
    (!Number.isFinite(+before) || +before > clock.nowMs() || !v.before?.endsWith('Z'))
  )
    throw new Error();
  if (write) {
    const saved = backupTime(v['backup-reference'] ?? '');
    if (!Number.isFinite(saved) || +before > saved || saved > clock.nowMs()) throw new Error();
  }
  const config = loadConfig();
  const db = new Database({ url: config.database.url, poolMax: 1 });
  const audit = new AuditLog(db, clock);
  sharp.cache(false);
  sharp.concurrency(1);
  let ring: ReturnType<typeof loadKekRing> = null;
  try {
    if (!write) await db.query('SET default_transaction_read_only=on');
    if (mode !== 'report') {
      ring = loadKekRing(config);
      if (!ring) throw new Error();
    }
    if (write) {
      const lease = await db.query<{ ok: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended('media.weibo-legacy.v1',0)) AS ok",
      );
      if (!lease.rows[0]?.ok) throw new Error();
    }
    const crypto = new EnvelopeCrypto(db, clock, ring);
    const service = createImportMediaService({
      database: db,
      clock,
      crypto,
      audit,
      config,
      apply: mode !== 'report',
    });
    const library = service.weiboSpace;
    output({ mode, initial: await library.report() });
    if (mode === 'report') return;
    const counts = {
      scanned: 0,
      failed: 0,
      changed: 0,
      skipped: 0,
      priorBytes: 0,
      nextBytes: 0,
      thumbnailBytes: 0,
    };
    const record = async (action: string) =>
      audit.record({
        module: 'media',
        action: 'weibo.compaction_' + action,
        actorType: 'system',
        targetType: 'weibo_material',
        details: {
          backup: v['backup-reference'],
          before: v.before,
          max,
          ...counts,
        },
      });
    if (write) await record('started');
    let after: string | undefined;
    try {
      while (counts.scanned < max) {
        const limit = Math.min(mode === 'verify' ? 200 : 50, max - counts.scanned);
        if (mode === 'verify') {
          const result = await library.verifyBatch(limit, after);
          counts.scanned += result.checked + result.failed;
          counts.failed += result.failed;
          after = result.after;
        } else {
          const result = await library.legacyBatch({
            before,
            limit,
            apply: write,
            after,
            delayMs: pause,
          });
          counts.scanned += result.changed + result.failed + result.skipped;
          for (const field of [
            'changed',
            'failed',
            'skipped',
            'priorBytes',
            'nextBytes',
            'thumbnailBytes',
          ] as const)
            counts[field] += result[field];
          after = result.after;
        }
        if (!after) break;
        output({ mode, ...counts });
        if (counts.failed) break;
      }
      if (counts.failed) throw new Error();
      if (write) await record('finished');
      output({ ok: true, mode, ...counts, final: await library.report() });
    } catch (error) {
      if (write) await record('stopped');
      throw error;
    }
  } finally {
    await db.close();
    for (const key of ring?.keys.values() ?? []) key.fill(0);
  }
}
main().catch(() => {
  output({ ok: false, error: '微博图片维护未完成，请核对参数、备份、容量和媒体状态。' });
  process.exitCode = 1;
});
