/**
 * 验收：数据库迁移能执行和回滚；集成测试使用 TEST_DATABASE_URL。
 */
import { cpSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, expect, it } from 'vitest';
import { Migrator, readMigrations } from '../src/platform/db/migrator.js';
import {
  describeDb,
  dropEverything,
  MIGRATIONS_DIR,
  requireTestDatabaseUrl,
  withClient,
} from './support/db.js';

async function platformTables(): Promise<string[]> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'platform' ORDER BY 1`,
    );
    return rows.map((r) => r.table_name);
  });
}

/** 本项目建的 schema（不含 public 和系统 schema）。 */
async function schemas(): Promise<string[]> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ nspname: string }>(
      `SELECT nspname FROM pg_namespace
        WHERE nspname NOT IN ('public', 'information_schema') AND nspname NOT LIKE 'pg\\_%'
        ORDER BY 1`,
    );
    return rows.map((r) => r.nspname);
  });
}

it('每个迁移都有手写的回滚脚本', () => {
  const files = readMigrations(MIGRATIONS_DIR);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) expect(file.downSql, `${file.tag}.down.sql`).not.toBeNull();
  const sqlFiles = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'));
  expect(sqlFiles.length).toBe(files.length * 2);
});

it('注销迁移在广场建表后执行，保持原 SQL 的校验和校验', () => {
  const tags = readMigrations(MIGRATIONS_DIR).map((file) => file.tag);
  expect(tags.indexOf('0060_plaza')).toBeLessThan(tags.indexOf('0056_account_deletion'));
  expect(tags).toContain('0074_plaza_author_seen');
});

it('无效或循环迁移依赖在执行任何 SQL 前被拒绝', () => {
  const dir = mkdtempSync(join(tmpdir(), 'weiban-mig-deps-'));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  const journal = join(dir, 'meta', '_journal.json');
  writeFileSync(
    journal,
    JSON.stringify({ entries: [{ idx: 0, tag: 'a', dependsOn: ['missing'] }] }),
  );
  expect(() => readMigrations(dir)).toThrow('依赖不存在');
  writeFileSync(
    journal,
    JSON.stringify({
      entries: [
        { idx: 0, tag: 'a', dependsOn: ['b'] },
        { idx: 1, tag: 'b', dependsOn: ['a'] },
      ],
    }),
  );
  expect(() => readMigrations(dir)).toThrow('依赖存在循环');
});

describeDb('数据库迁移（真实 PostgreSQL）', () => {
  let url: string;
  beforeAll(async () => {
    url = requireTestDatabaseUrl();
    await dropEverything(url);
  });

  it('执行 → 回滚 → 再执行，结构与记录都正确', async () => {
    const migrator = new Migrator(url, MIGRATIONS_DIR);
    const tags = readMigrations(MIGRATIONS_DIR).map((f) => f.tag);
    const applied = await migrator.up();
    expect(applied).toEqual(tags);
    expect(applied).toContain('0000_platform_kernel');
    expect(await platformTables()).toEqual([
      'audit_log',
      'event_inbox',
      'outbox',
      'reply_worker_slots',
      'user_data_keys',
    ]);
    expect(await migrator.up()).toEqual([]); // 重复执行无副作用

    // 回滚最近 1 个，再全部回滚（从新到旧）
    expect(await migrator.down(1)).toEqual([tags[tags.length - 1]]);
    const rolledBack = await migrator.down(tags.length);
    expect(rolledBack).toEqual(tags.slice(0, -1).reverse());
    expect(await platformTables()).toEqual([]);
    expect(await schemas()).toEqual([]);
    expect((await migrator.status()).every((s) => !s.applied)).toBe(true);

    expect(await migrator.up()).toEqual(tags);
    expect(await platformTables()).toHaveLength(5);
  });

  it('0189 去重后保留点赞时间索引，回滚恢复等价索引，再执行仍能去重', async () => {
    const migrator = new Migrator(url, MIGRATIONS_DIR);
    const tags = readMigrations(MIGRATIONS_DIR).map((f) => f.tag);
    const tag = '0189_drop_duplicate_plaza_likes_idx';
    const index = tags.indexOf(tag);
    expect(index).toBeGreaterThan(tags.indexOf('0074_plaza_author_seen'));
    const indexes = () =>
      withClient(async (client) => {
        const { rows } = await client.query<{ indexname: string; indexdef: string }>(
          "SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='plaza' AND tablename='likes' AND indexname IN ('likes_recent_idx','likes_work_created_idx') ORDER BY indexname",
        );
        return rows.map((r) => [r.indexname, r.indexdef.split(' USING ')[1]]);
      });
    const retained = ['likes_recent_idx', 'btree (work_id, created_at)'];
    expect(await indexes()).toEqual([retained]);
    expect(await migrator.down(tags.length - index)).toContain(tag);
    expect(await indexes()).toEqual([retained, ['likes_work_created_idx', retained[1]]]);
    expect(await migrator.up()).toContain(tag);
    expect(await indexes()).toEqual([retained]);
  });

  it('0190 两次回退重升均保留送达标记，回退期间仍可按旧列写入', async () => {
    const tag = '0190_usage_requires_delivery_receipt';
    const migrator = new Migrator(url, MIGRATIONS_DIR);
    const steps =
      readMigrations(MIGRATIONS_DIR)
        .slice()
        .reverse()
        .findIndex((m) => m.tag === tag) + 1;
    expect(steps).toBeGreaterThan(0);
    await migrator.up();

    await withClient(async (client) => {
      async function insert(key: string, marked = false) {
        const columns = marked ? ', requires_delivery_receipt' : '';
        const values = marked ? ', true' : '';
        await client.query(
          `INSERT INTO model_access.usage_records (
            id, created_at, user_id, purpose, billing_owner, model_role, model_key, upstream_id,
            upstream_model_id, idempotency_key, status, retry_count, input_tokens, cached_input_tokens,
            output_tokens, estimated, latency_ms, safety_priority, counts_as_background, charged_micros,
            cost_micros, absorbed_cost_micros, safety_overdraft${columns}
          ) VALUES (gen_random_uuid(), now(), gen_random_uuid(), 'chat_reply', 'user', 'chat', 'fixture',
            gen_random_uuid(), 'fixture', $1, 'succeeded', 0, 0, 0, 1, false, 1, false, false, 0, 0, 0, false${values})`,
          [key],
        );
      }
      await insert('0190-marked', true);
      for (const epoch of [1, 2]) {
        expect(await migrator.down(steps)).toContain(tag);
        expect((await migrator.status()).find((m) => m.tag === tag)?.applied).toBe(false);
        await insert(`0190-old-${epoch}`);
        expect(await migrator.up()).toContain(tag);
        expect(await migrator.up()).toEqual([]);
        expect(
          (
            await client.query(
              `SELECT requires_delivery_receipt AS marked FROM model_access.usage_records WHERE idempotency_key LIKE '0190-%' ORDER BY idempotency_key`,
            )
          ).rows,
        ).toEqual([{ marked: true }, ...Array.from({ length: epoch }, () => ({ marked: false }))]);
      }
    });
  });

  it('已执行的迁移被改动时拒绝继续（迁移只增不改）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weiban-mig-'));
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    writeFileSync(join(dir, '0000_platform_kernel.sql'), '-- 被改过\nSELECT 1;');
    await expect(new Migrator(url, dir).up()).rejects.toThrow(/被修改过/);
  });

  it('迁移失败时整个迁移回滚，不留半截结构', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weiban-mig-'));
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    const journalPath = join(dir, 'meta', '_journal.json');
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: '7',
        dialect: 'postgresql',
        entries: [
          { idx: 0, version: '7', when: 0, tag: '0000_platform_kernel', breakpoints: true },
          { idx: 1, version: '7', when: 1, tag: '0001_broken', breakpoints: true },
        ],
      }),
    );
    writeFileSync(
      join(dir, '0001_broken.sql'),
      'CREATE TABLE platform.half_done (id int);\nSELECT * FROM no_such_table;',
    );
    writeFileSync(join(dir, '0001_broken.down.sql'), 'DROP TABLE IF EXISTS platform.half_done;');
    await expect(new Migrator(url, dir).up()).rejects.toThrow();
    expect(await platformTables()).not.toContain('half_done');
  });
});
