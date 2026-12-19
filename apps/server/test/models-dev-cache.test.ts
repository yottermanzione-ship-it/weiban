import 'reflect-metadata';
import { ModelsDevLookupResponse } from '@weiban/contracts';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { ModelsDevService, type ModelsDevFetcher } from '../src/modules/model-access/testing.js';
import { AuditLog, Database, TestClock } from '../src/platform/index.js';
import { describeDb, requireTestDatabaseUrl, resetTestDatabase } from './support/db.js';

const model = { name: 'openai/sample-4.1' };
const secondModel = { name: 'openai/sample-lite' };
const startedAt = '2026-12-17T00:00:00.000Z';

function payload(price: number) {
  return {
    openai: {
      id: 'openai',
      name: 'OpenAI',
      models: {
        'sample-4.1': { cost: { input: price, output: price * 2 } },
        'sample-lite': { cost: { input: price + 1 } },
      },
    },
  };
}

describeDb('models.dev snapshot cache', () => {
  let writerDb: Database;
  let readerDb: Database;
  let clock: TestClock;

  beforeAll(async () => {
    await resetTestDatabase();
    const url = requireTestDatabaseUrl();
    writerDb = new Database({ url, poolMax: 1 });
    readerDb = new Database({ url, poolMax: 1 });
  });

  afterAll(async () => {
    await Promise.all([writerDb?.close(), readerDb?.close()]);
  });

  beforeEach(async () => {
    clock = new TestClock(startedAt);
    await writerDb.query('DELETE FROM model_access.models_dev_snapshot');
    await writerDb.query("DELETE FROM platform.audit_log WHERE action = 'models_dev.refreshed'");
  });

  function service(db: Database, fetcher: ModelsDevFetcher) {
    return new ModelsDevService(db, clock, new AuditLog(db, clock), {} as never, fetcher);
  }

  it('sees the last committed price when two refreshes start in the same millisecond', async () => {
    let release!: (value: unknown) => void;
    const delayed = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    const writerFetch = vi.fn(() => delayed);
    const writer = service(writerDb, writerFetch);
    const reader = service(readerDb, async () => payload(4));
    const refresh = writer.refresh(null);
    const duplicate = writer.refresh(null);

    let before;
    try {
      await reader.refresh(null);
      before = await reader.lookup({ items: [model] });
    } finally {
      release(payload(5));
      await Promise.all([refresh, duplicate]);
    }
    const cached = await reader.lookup({ items: [model] });
    const coldFetch = vi.fn(async () => payload(99));
    const fresh = await service(readerDb, coldFetch).lookup({ items: [model] });
    expect(before).toMatchObject({
      fetchedAt: startedAt,
      items: [{ match: { exact: true, priceUsd: { input: 4 } } }],
    });
    expect(fresh).toMatchObject({
      fetchedAt: startedAt,
      items: [{ match: { exact: true, priceUsd: { input: 5 }, priceCny: { input: 36 } } }],
    });
    expect(cached).toEqual(fresh);
    const batch = ModelsDevLookupResponse.strict().parse(
      await reader.lookup({ items: [model, secondModel, { name: 'unknown-model' }] }),
    );
    expect(batch).toMatchObject({
      fetchedAt: startedAt,
      items: [fresh.items[0], { match: { exact: true, priceUsd: { input: 6 } } }, { match: null }],
    });
    const single = await reader.lookup({ items: [secondModel] });
    expect(single.items[0]).toEqual(batch.items[1]);
    expect(writerFetch).toHaveBeenCalledTimes(1);
    expect(coldFetch).not.toHaveBeenCalled();
    const audit = await writerDb.query(
      "SELECT details FROM platform.audit_log WHERE action = 'models_dev.refreshed'",
    );
    expect(audit.rows).toEqual([
      { details: { models: 2, error: null } },
      { details: { models: 2, error: null } },
    ]);
  });

  it('reads a legacy snapshot and reloads repeated price-only updates after the clock moves back', async () => {
    await writerDb.query(
      `INSERT INTO model_access.models_dev_snapshot
         (id, fetched_at, last_attempt_at, updated_at, provider_count, model_count, data)
       VALUES (1, $1, $1, $1, 1, 2, $2)`,
      [
        clock.now(),
        {
          providers: { openai: 'OpenAI' },
          models: [
            {
              p: 'openai',
              id: 'sample-4.1',
              n: 'sample-4.1',
              c: [1, 2, null, null],
              ctx: null,
              out: null,
              img: null,
            },
            {
              p: 'openai',
              id: 'sample-lite',
              n: 'sample-lite',
              c: [2, null, null, null],
              ctx: null,
              out: null,
              img: null,
            },
          ],
        },
      ],
    );
    let price = 1;
    const writer = service(writerDb, async () => payload(price));
    const readerFetch = vi.fn(async () => payload(99));
    const reader = service(readerDb, readerFetch);
    const lookup = () => reader.lookup({ items: [model] });
    expect((await lookup()).items[0]?.match?.priceUsd.input).toBe(1);

    clock.advance(-30_000);
    for (price of [2, 3, 4]) {
      const status = await writer.refresh(null);
      expect(status).toMatchObject({
        fetchedAt: clock.now().toISOString(),
        modelCount: 2,
        providerCount: 1,
      });
      expect(await lookup()).toMatchObject({
        fetchedAt: status.fetchedAt,
        items: [{ match: { priceUsd: { input: price } } }],
      });
    }
    expect(readerFetch).not.toHaveBeenCalled();
  });

  it('reports a failed refresh and keeps the last valid price and snapshot time', async () => {
    const writer = service(writerDb, async () => payload(5));
    const reader = service(readerDb, async () => {
      throw new Error('Synthetic provider failure');
    });
    await writer.refresh(null);
    const before = await reader.lookup({ items: [model, secondModel] });

    clock.advance(1_000);
    expect(await reader.refresh(null)).toMatchObject({
      fetchedAt: startedAt,
      lastAttemptAt: clock.now().toISOString(),
      lastError: 'Synthetic provider failure',
      modelCount: 2,
      providerCount: 1,
    });
    expect(await reader.lookup({ items: [model, secondModel] })).toEqual(before);
    expect(await writer.lookup({ items: [model, secondModel] })).toEqual(before);
    const audit = await writerDb.query(
      `SELECT actor_type, details FROM platform.audit_log
       WHERE action = 'models_dev.refreshed' AND occurred_at = $1`,
      [clock.now()],
    );
    expect(audit.rows).toEqual([
      { actor_type: 'system', details: { models: 0, error: 'Synthetic provider failure' } },
    ]);
  });
});
