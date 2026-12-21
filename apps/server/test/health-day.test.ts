import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, it, expect } from 'vitest';
import request from 'supertest';
import { AuthResponse, PeriodDay, type DayLog } from '@weiban/contracts';
import { AppModule } from '../src/app.module.js';
import { describeDb, resetTestDatabase, withClient } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';
import { JOB_QUEUE, type JobQueue } from '../src/platform/index.js';

describeDb('经期日记单日写入，真实 HTTP 和隔离数据库', () => {
  let app: INestApplication;
  const { logger, capture } = captureLogger();
  const http = () => request(app.getHttpServer());
  const root = '/api/v1/me/health';
  let counter = 0;
  const owner = async () => {
    const response = await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', '10.17.0.' + ++counter)
      .send({
        username: 'period_day_' + counter,
        password: 'synthetic daylog user',
        device: { platform: 'web', name: 'test', appVersion: '0.1.0', timeZone: 'Asia/Shanghai' },
      })
      .expect(201);
    return 'Bearer ' + AuthResponse.parse(response.body).session.token;
  };
  async function get(auth: string, date: string) {
    return PeriodDay.parse(
      (
        await http()
          .post(root + '/day/read')
          .set('Authorization', auth)
          .send({ date })
          .expect(200)
      ).body,
    );
  }
  function put(
    auth: string,
    date: string,
    log: DayLog | null,
    expectedRevision: string | null = null,
  ) {
    return http()
      .put(root + '/day')
      .set('Authorization', auth)
      .send({ date, expectedRevision, log });
  }
  async function list(auth: string) {
    return (
      await http()
        .get(root + '/cycles')
        .set('Authorization', auth)
        .expect(200)
    ).body.items;
  }
  const log = (date: string, notes: string | null = null): DayLog => ({
    date,
    flow: 'light',
    pain: null,
    symptoms: [],
    notes,
  });
  beforeAll(async () => {
    await resetTestDatabase();
    const module = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config: testConfig({ APP_ROLE: 'web' }),
          kekRing: testKekRing().ring,
          logger,
          background: false,
        }),
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
    await app.get<JobQueue>(JOB_QUEUE).start();
  }, 90000);
  afterAll(async () => {
    if (app) await app.close();
  });
  it('补记、关闭中间一天、原样恢复、删两端，周围日期和隐私均不受影响', async () => {
    const who = await owner(),
      other = await owner();
    const first = '2024-02-28',
      middle = '2024-02-29',
      last = '2024-03-01';
    const secret = '私人日记金丝雀-9ec337';
    await put(who, last, log(last, secret)).expect(200);
    await put(who, first, log(first, '前一天')).expect(200);
    await put(who, middle, log(middle, '中间')).expect(200);
    expect(await list(who)).toMatchObject([
      {
        startDate: first,
        endDate: last,
        dayLogs: [{ notes: '前一天' }, { notes: '中间' }, { notes: secret }],
      },
    ]);
    const previous = await get(who, middle);
    await put(who, middle, null, previous.revision).expect(200);
    const split = await list(who);
    expect(split).toMatchObject([
      { startDate: last, endDate: last, dayLogs: [{ notes: secret }] },
      { startDate: first, endDate: first, dayLogs: [{ notes: '前一天' }] },
    ]);
    expect((await get(who, middle)).log).toBeNull();
    expect((await get(other, last)).log).toBeNull();
    await put(who, middle, previous.log).expect(200);
    await put(who, first, null, (await get(who, first)).revision).expect(200);
    expect((await get(who, last)).log?.notes).toBe(secret);
    await put(who, last, null, (await get(who, last)).revision).expect(200);
    expect(await list(who)).toMatchObject([
      { startDate: middle, endDate: middle, dayLogs: [{ notes: '中间' }] },
    ]);
    await put(who, middle, null, (await get(who, middle)).revision).expect(200);
    expect(await list(who)).toEqual([]);
    expect(capture.text).not.toContain(secret);
  });
  it('同一日的并发不能相互覆盖，重复回执保持幂等，旧版写入也会变更版本', async () => {
    const who = await owner(),
      date = '2023-04-02';
    const results = await Promise.all([
      put(who, date, log(date, '甲')),
      put(who, date, log(date, '乙')),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const current = await get(who, date);
    expect((await put(who, date, current.log).expect(200)).body).toEqual(current);
    const { cycleId } = (await list(who))[0];
    await http()
      .patch(root + '/cycles/' + cycleId)
      .set('Authorization', who)
      .send({ dayLog: log(date, '旧版编辑') })
      .expect(200);
    await put(who, date, null, current.revision).expect(409);
    expect((await get(who, date)).log?.notes).toBe('旧版编辑');
    await put(
      who,
      date,
      { ...log(date), symptoms: ['未知的症状标签'] },
      (await get(who, date)).revision,
    ).expect(400);
    await put(who, date, log('2023-04-03')).expect(400);
    await put(who, '2026-02-31', null).expect(400);
    expect((await get(who, date)).log?.notes).toBe('旧版编辑');
    await put(who, '2099-01-01', log('2099-01-01')).expect(400);
    expect(await list(who)).toHaveLength(1);
  });
  it('清空细节不会关闭开关，备注仅本人可读，日记表没有明文', async () => {
    const who = await owner(),
      day = '2024-03-16';
    const secret = 'hidden-health-note-b502';
    const record = PeriodDay.parse((await put(who, day, log(day, secret)).expect(200)).body);
    expect(record.log?.notes).toBe(secret);
    const raw = await withClient((c) => c.query('SELECT payload FROM health.period_entries'));
    expect(raw.rows.some((r) => (r.payload as Buffer).includes(secret))).toBe(false);
    expect(capture.text).not.toContain(secret);
    const blank = { ...log(day), flow: null };
    await put(who, day, blank, record.revision).expect(200);
    expect((await get(who, day)).log).toEqual(blank);
    expect((await list(who))[0].dayLogs).toHaveLength(0);
    expect(
      (
        await http()
          .get(root + '/authorization')
          .set('Authorization', who)
          .expect(200)
      ).body.authorizedCharacterIds,
    ).toEqual([]);
  });
});
