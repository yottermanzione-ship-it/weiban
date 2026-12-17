import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  AdminAlertFacts,
  ClientRuntimeEvent,
  ClientLogBatch,
  ClientLogAdminEndpoints,
  clientLogResourceId,
} from '@weiban/contracts';
import { AppModule } from '../src/app.module.js';
import { ClientLogsService } from '../src/modules/client-logs/testing.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import { AdminAlertService } from '../src/modules/push/testing.js';
import {
  DATABASE,
  USER_DATA_REGISTRY,
  newId,
  TestClock,
  type Database,
  type UserDataRegistry,
} from '../src/platform/index.js';
import { describeDb, resetTestDatabase, roundTripMigration } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';

describeDb('L 客户端运行记录（真实 PostgreSQL）', () => {
  let app: INestApplication;
  let logs: ClientLogsService;
  let db: Database;
  let user: string;
  const clock = new TestClock('2026-10-22T10:00:00Z');
  beforeAll(async () => {
    await resetTestDatabase();
    const module = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config: testConfig(),
          clock,
          logger: captureLogger().logger,
          kekRing: testKekRing().ring,
          background: false,
        }),
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
    logs = app.get(ClientLogsService);
    db = app.get(DATABASE);
    user = await app
      .get(IdentityCommands)
      .createAdmin('diagnostics_admin', 'correct horse battery');
  }, 120_000);
  afterAll(async () => {
    await app?.close();
  });
  function batch(count = 1, version = '1.0.0', line = 1, build = '123') {
    const sessionId = newId();
    const e = ClientRuntimeEvent.parse({
      clientEventId: newId(),
      sessionId,
      occurredAt: clock.now().toISOString(),
      kind: 'api_failure',
      appKind: 'web',
      version,
      build,
      page: '/chat/:id',
      code: 'server_error',
      count,
      frames: [{ file: 'app.js', line, column: 1 }],
      environment: {
        os: 'android',
        browser: 'chrome',
        major: 120,
        screen: 'small',
        language: 'zh',
        network: 'wifi',
      },
      api: {
        route: '/api/v1/conversations/:id/messages',
        method: 'POST',
        status: 500,
        durationMs: 10,
      },
    });
    return ClientLogBatch.parse({ sessionId, appKind: 'web', version, build, events: [e] });
  }

  it('并发重放只增加累计差值，保留 API 版本路径并通过完整后台响应契约', async () => {
    const body = batch();
    await Promise.all([
      logs.report(user, '', body),
      logs.report(user, '', body),
      logs.report(user, '', body),
    ]);
    body.events[0]!.count = 3;
    await logs.report(user, '', body);
    const page = ClientLogAdminEndpoints.list.response.parse(await logs.list({ limit: 1 }));
    expect(page.items[0]?.totalCount).toBe(3);
    expect(page.items[0]?.affectedUsers).toBe(1);
    expect(page.items[0]?.title).toContain('HTTP 500');
    const detail = ClientLogAdminEndpoints.get.response.parse(
      await logs.detail(page.items[0]!.fingerprint),
    );
    expect(detail.samples).toHaveLength(1);
    expect(detail.samples[0]?.event.api?.route).toBe('/api/v1/conversations/:id/messages');
    expect(detail.samples[0]?.event.count).toBe(3);
  });

  it('同一事件补报累计次数时保留首条技术样本，禁止回传自由文本型号', async () => {
    const body = batch(1, '1.0.0', 211);
    const event = body.events[0]!;
    event.call = { stopToAudioMs: 1200, uploadGapMs: 10, model: 'PRIVATE_MODEL_INPUT_CANARY' };
    await logs.report(user, '', body);
    event.count = 2;
    event.api!.durationMs = 20000;
    event.occurredAt = new Date(clock.nowMs() + 1).toISOString();
    await logs.report(user, '', body);
    const sample = (await logs.user(user)).items.find(
      (item) => item.event.clientEventId === event.clientEventId,
    );
    expect(sample?.event).toMatchObject({
      api: { durationMs: 10 },
      count: 2,
      occurredAt: clock.now().toISOString(),
    });
    expect(JSON.stringify(sample)).not.toContain('PRIVATE_MODEL_INPUT_CANARY');
    const stored = await db.query<{ fingerprint: string }>(
      "UPDATE client_logs.events SET event=jsonb_set(event, '{call,model}', to_jsonb($2::text)) WHERE client_id=$1 RETURNING fingerprint",
      [event.clientEventId, 'LEGACY_PRIVATE_MODEL_CANARY'],
    );
    const historical = await logs.detail(stored.rows[0]!.fingerprint);
    expect(historical.samples[0]?.event.call).toEqual({ stopToAudioMs: 1200, uploadGapMs: 10 });
  });

  it('同时间分页稳定且不重复，新版本重开已解决问题，旧离线版本不倒退版本号', async () => {
    await logs.report(user, '', batch(1, '1.0.0', 2));
    const first = await logs.list({ limit: 1 });
    expect(first.nextCursor).toBeTruthy();
    const next = await logs.list({ limit: 1, cursor: first.nextCursor });
    expect(next.items[0]!.fingerprint).not.toBe(first.items[0]!.fingerprint);
    const fp = first.items[0]!.fingerprint;
    await logs.update(user, fp, { status: 'resolved', note: 'fixed' });
    const detail = await logs.detail(fp);
    const line = detail.samples[0]!.event.frames[0]!.line;
    await logs.report(user, '', batch(1, '2.0.0', line));
    expect((await logs.detail(fp)).issue).toMatchObject({ status: 'open', lastVersion: '2.0.0' });
    await logs.report(user, '', batch(1, '1.0.0', line));
    expect((await logs.detail(fp)).issue.lastVersion).toBe('2.0.0');
  });

  it('本人限额含新会话计数，超限静默丢弃；反馈快照受账户删除登记清理', async () => {
    const limitedUser = await app
      .get(IdentityCommands)
      .createAdmin('diagnostics_limit', 'correct horse battery');
    const body = batch(299, '3.0.0', 3);
    expect(await logs.report(limitedUser, '', body)).toEqual({ accepted: true });
    expect(await logs.report(limitedUser, '', batch(1, '3.0.0', 4))).toEqual({ accepted: true });
    expect((await logs.user(limitedUser)).items).toHaveLength(1);
    const ticket = newId();
    await db.transaction((tx) => logs.attach(tx, limitedUser, ticket, body.events));
    expect((await logs.ticket(ticket)).items).toHaveLength(1);
    const owner = app
      .get<UserDataRegistry>(USER_DATA_REGISTRY)
      .list()
      .find((x) => x.module === 'client_logs')!;
    expect(await owner.countUserData(limitedUser)).toBeGreaterThan(0);
    await owner.purgeUser(limitedUser);
    expect(await owner.countUserData(limitedUser)).toBe(0);
    expect((await logs.ticket(ticket)).items).toEqual([]);
  });

  it('一批 20 条按指纹合计，重试、重复事件编号及改写指纹不会重复计数', async () => {
    const body = batch(1, '4.0.0', 40);
    const first = body.events[0]!;
    body.events = Array.from({ length: 20 }, (_, i) => ({
      ...first,
      clientEventId: newId(),
      frames: [{ file: 'app.js', line: 40 + (i % 2), column: 1 }],
    }));
    await Promise.all([logs.report(user, '', body), logs.report(user, '', body)]);
    const page = await logs.list({ version: body.version });
    expect(page.items.map((i) => [i.totalCount, i.affectedUsers])).toEqual([
      [10, 1],
      [10, 1],
    ]);
    const original = body.events[0]!;
    const retry = { ...original, count: 4 };
    await logs.report(user, '', {
      ...body,
      events: [
        retry,
        { ...retry, clientEventId: retry.clientEventId.toUpperCase() },
        { ...body.events[1]!, count: 5, frames: original.frames },
      ],
    });
    const groups = await logs.list({ version: body.version });
    const changed = groups.items.find((g) => g.totalCount === 13)!;
    expect(groups.items.map((g) => g.totalCount).sort((a, b) => a - b)).toEqual([10, 13]);
    const detail = await logs.detail(changed.fingerprint);
    expect(detail.days.map((d) => d.count)).toEqual([13]);
    expect(detail.samples).toHaveLength(10);
  });

  it('同版本新数字构建重开，旧版本和同构建补发不会重开；迁移仅从本版本样本恢复最大构建', async () => {
    const version = '5.1.0';
    const report = (build: string, v = version) => logs.report(user, '', batch(1, v, 51, build));
    await report('9000', '5.0.0');
    await report('dev');
    const fp = (await logs.list({ version })).items[0]!.fingerprint;
    const resolve = () => logs.update(user, fp, { status: 'resolved', note: '已核实' });
    const status = async () => (await logs.detail(fp)).issue.status;
    await resolve();
    await report('99');
    expect(await status()).toBe('resolved');
    await report('100');
    expect(await status()).toBe('open');
    await resolve();
    await report('9');
    await report('abc123');
    await roundTripMigration('0182_client_log_build');
    await report('100');
    await report('9999', '5.0.0');
    expect(await status()).toBe('resolved');
    await report('101');
    expect(await status()).toBe('open');
    await logs.update(user, fp, { status: 'ignored', note: '忽略' });
    await report('102');
    expect(await status()).toBe('ignored');
  });

  it('每个问题 1 小时内的第 20 位独立登录用户触发一次提醒', async () => {
    const body = batch(1, '5.2.0', 52);
    await logs.report(user, '', body);
    const fp = (await logs.list({ version: body.version })).items[0]!.fingerprint;
    const addUsers = async (count: number, seenAt: Date) =>
      db.query(
        'INSERT INTO client_logs.group_users(fingerprint,user_id,last_seen_at) SELECT $1,id,$2 FROM unnest($3::uuid[]) AS t(id)',
        [fp, seenAt, Array.from({ length: count }, () => newId())],
      );
    const alerts = async () =>
      Number(
        (
          await db.query<{ total: string }>(
            "SELECT count(*) AS total FROM platform.outbox WHERE producer='client_logs' AND event->'payload'->>'dedupeKey'=$1",
            [`client_logs:${fp}`],
          )
        ).rows[0]!.total,
      );
    const increase = () => {
      body.events[0]!.count++;
      return logs.report(user, '', body);
    };
    await addUsers(18, clock.now());
    await addUsers(2, new Date(clock.nowMs() - 3600000));
    await increase();
    expect(await alerts()).toBe(0);
    await addUsers(1, clock.now());
    await increase();
    await increase();
    expect(await alerts()).toBe(1);
  });

  it('今日会话计入跨天新增上报，历史报错及重复回执不进入当日分子', async () => {
    const start = clock.now();
    try {
      const active = batch(1, '5.3.0', 53);
      const quiet = batch(1, '5.3.0', 54);
      await logs.report(user, '', { ...active, events: [] });
      await logs.report(user, '', quiet);
      clock.advance(86400000);
      await logs.report(user, '', active);
      await logs.report(user, '', quiet);
      await logs.report(user, '', { ...quiet, events: [] });
      expect((await logs.list({})).versions.find((v) => v.version === active.version)).toEqual({
        version: active.version,
        sessions: 2,
        affectedSessions: 1,
      });
    } finally {
      clock.set(start);
    }
  });

  it('最近出现时间同时约束两个日期；明细过期后仍能查有依据的历史版本', async () => {
    const start = clock.now();
    try {
      await logs.report(user, '', batch(1, '5.4.0', 55));
      const fp = (await logs.list({ version: '5.4.0' })).items[0]!.fingerprint;
      clock.advance(3 * 86400000);
      await logs.report(user, '', batch(1, '5.5.0', 55));
      expect((await logs.list({ version: '5.4.0', until: start.toISOString() })).items).toEqual([]);
      await db.query('DELETE FROM client_logs.events WHERE fingerprint=$1', [fp]);
      for (const version of ['5.4.0', '5.5.0'])
        expect((await logs.list({ version })).items.map((g) => g.fingerprint)).toContain(fp);
    } finally {
      clock.set(start);
    }
  });

  it('可识别的资源类型在后台标题区分图片与页面代码', async () => {
    const body = batch(1, '5.6.0', 56);
    const first = body.events[0]!;
    body.events = [
      {
        ...first,
        kind: 'chunk_load_error',
        code: 'chunk_load_failed',
        components: [clientLogResourceId('img')],
      },
    ];
    await logs.report(user, '', body);
    expect((await logs.list({ version: body.version })).items[0]!.title).toContain('图片加载失败');
  });

  it('30 条以外仍能多选分类，次数相同的分组按完整数据稳定翻页，旧 kind 参数兼容', async () => {
    const version = '5.7.0';
    await db.query(
      `INSERT INTO client_logs.issue_groups(fingerprint,kind,app_kind,title,first_seen_at,last_seen_at,total_count,first_version,last_version)
       SELECT lpad(i::text,64,'a'),CASE WHEN i=38 THEN 'js_error' WHEN i>=39 THEN 'render_error' ELSE 'api_failure' END,
         'web','测试', $1::timestamptz-i*interval '1 second',$1::timestamptz-i*interval '1 second',
         CASE WHEN i=40 THEN 901 WHEN i>=38 THEN 500 ELSE 1 END,$2,$2 FROM generate_series(1,40) AS t(i)`,
      [clock.now(), version],
    );
    const recent = await logs.list({ version });
    expect(recent.items).toHaveLength(30);
    expect(recent.items.every((g) => g.kind === 'api_failure')).toBe(true);
    for (const sort of ['count_desc', 'count_asc'] as const) {
      const query = { version, kinds: 'js_error,render_error', sort, limit: 1 };
      const first = await logs.list(query);
      const second = await logs.list({ ...query, cursor: first.nextCursor });
      const third = await logs.list({ ...query, cursor: second.nextCursor });
      const all = [...first.items, ...second.items, ...third.items];
      expect(all.map((g) => g.totalCount)).toEqual(
        sort === 'count_desc' ? [901, 500, 500] : [500, 500, 901],
      );
      expect(new Set(all.map((g) => g.fingerprint)).size).toBe(3);
      expect(third.nextCursor).toBeNull();
      await expect(logs.list({ version, cursor: first.nextCursor })).rejects.toThrow();
    }
    expect((await logs.list({ version, kind: 'js_error' })).items).toHaveLength(1);
    await expect(logs.list({ kinds: 'js_error,wrong_kind' })).rejects.toThrow();
  });

  it('连续两分钟达到全局接收上限，同一分钟仅一次，未确认时归入同一提醒', async () => {
    const start = clock.now();
    const alerts = app.get(AdminAlertService);
    try {
      const raised = [];
      for (let i = 0; i < 2; i++) {
        clock.advance(60_000);
        const minute = Math.floor(clock.nowMs() / 60_000);
        await db.query(
          'INSERT INTO client_logs.rate_windows(key,expires_at,count) VALUES($1,$2,6000)',
          [`global:${minute}`, new Date((minute + 1) * 60_000)],
        );
        const body = batch();
        await logs.report(user, '', body);
        await logs.report(user, '', body);
        const { rows } = await db.query<{ facts: unknown }>(
          "SELECT event->'payload' AS facts FROM platform.outbox WHERE producer='client_logs' AND occurred_at=$1",
          [clock.now()],
        );
        expect(rows).toHaveLength(1);
        const alert = await db.transaction((tx) =>
          alerts.raise(tx, AdminAlertFacts.parse(rows[0]!.facts)),
        );
        raised.push(alert);
      }
      expect(raised[0]).toMatchObject({ first: true, shouldPush: true, alert: { occurrences: 1 } });
      expect(raised[1]).toMatchObject({
        first: false,
        shouldPush: false,
        alert: {
          alertId: raised[0]!.alert.alertId,
          kind: 'client_error_spike',
          occurrences: 2,
          acknowledgedAt: null,
        },
      });
    } finally {
      clock.set(start);
    }
  });
});
