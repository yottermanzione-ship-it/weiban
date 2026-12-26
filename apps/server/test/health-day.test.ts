import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, it, expect } from 'vitest';
import request from 'supertest';
import { AuthResponse, PeriodDay, type DayLog, type HealthReadPort } from '@weiban/contracts';
import { AppModule } from '../src/app.module.js';
import { HEALTH_READ_PORT } from '../src/modules/health/index.js';
import { describeDb, resetTestDatabase, withClient } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';
import { JOB_QUEUE, newId, TestClock, type JobQueue } from '../src/platform/index.js';

describeDb('经期日记单日写入，真实 HTTP 和隔离数据库', () => {
  let app: INestApplication;
  const { logger, capture } = captureLogger();
  const clock = new TestClock('2026-12-25T04:00:00Z');
  const http = () => request(app.getHttpServer());
  const root = '/api/v1/me/health';
  let counter = 0;
  const register = async () => {
    const response = await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', '10.17.0.' + ++counter)
      .send({
        username: 'period_day_' + counter,
        password: 'synthetic daylog user',
        device: { platform: 'web', name: 'test', appVersion: '0.1.0', timeZone: 'Asia/Shanghai' },
      })
      .expect(201);
    return AuthResponse.parse(response.body);
  };
  const owner = async () => 'Bearer ' + (await register()).session.token;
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
  const create = (who: string, startDate: string) =>
    http()
      .post(root + '/cycles')
      .set('Authorization', who)
      .send({ startDate });
  const legacy = (who: string, id: string, dayLog: DayLog) =>
    http()
      .patch(root + '/cycles/' + id)
      .set('Authorization', who)
      .send({ dayLog });
  beforeAll(async () => {
    await resetTestDatabase();
    const module = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config: testConfig({ APP_ROLE: 'web' }),
          clock,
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
  it('旧版未结束周期超过 15 天的记录可条件更新和关闭，不补齐空白日期', async () => {
    const who = await owner();
    const { cycleId } = (await create(who, '2024-05-01').expect(200)).body;
    const day = '2024-05-16';
    const later = '2024-05-22';
    await legacy(who, cycleId, log('2024-05-15', '边界')).expect(200);
    await legacy(who, cycleId, { ...log(day, '晚记'), pain: 'severe' }).expect(200);
    await legacy(who, cycleId, log(later, '保留')).expect(200);
    expect((await get(who, '2024-05-15')).log?.notes).toBe('边界');
    const old = await get(who, day);
    expect(old.log).toMatchObject({ notes: '晚记', pain: 'severe' });
    expect(old.revision).not.toBeNull();
    expect((await get(who, '2024-05-20')).log).toBeNull();
    await put(who, day, log(day, '误覆盖')).expect(409);
    await create(who, day).expect(409);
    const saved = PeriodDay.parse(
      (await put(who, day, log(day, '新备注'), old.revision).expect(200)).body,
    );
    expect(saved.revision).not.toBe(old.revision);
    expect((await put(who, day, saved.log, old.revision).expect(200)).body).toEqual(saved);
    expect(await list(who)).toHaveLength(1);
    await put(who, day, null, old.revision).expect(409);
    const blank = { ...log(day), flow: null };
    await put(who, day, blank, saved.revision).expect(200);
    const empty = await get(who, day);
    expect(empty.log).toEqual(blank);
    await put(who, day, null, empty.revision).expect(200);
    expect((await get(who, day)).log).toBeNull();
    expect((await get(who, later)).log?.notes).toBe('保留');
    expect(await list(who)).toMatchObject([
      { endDate: null, dayLogs: [{ date: '2024-05-15' }, { date: later }] },
    ]);
    await put(who, '2024-05-10', null, (await get(who, '2024-05-10')).revision).expect(200);
    expect((await get(who, later)).log?.notes).toBe('保留');
    expect((await get(who, '2024-05-20')).log).toBeNull();
    expect((await get(who, day)).log).toBeNull();
  });
  it('明确晚记按连续日期计数，拆分较早日期不改变当天状态或重置关心配额', async () => {
    const { user, session } = await register();
    const who = 'Bearer ' + session.token;
    const characterId = newId();
    const port = app.get<HealthReadPort>(HEALTH_READ_PORT);
    const context = () =>
      port.getPeriodContext({ userId: user.userId, characterId, scene: 'direct_reply' });
    const { cycleId } = (await create(who, '2026-12-01').expect(200)).body;
    const today = '2026-12-25';
    await legacy(who, cycleId, log('2026-12-16', '上一段')).expect(200);
    await legacy(who, cycleId, log('2026-12-24')).expect(200);
    await legacy(who, cycleId, { ...log(today, '私人备注'), pain: 'severe' }).expect(200);
    expect(await context()).toBeNull();
    await withClient((c) =>
      c.query(
        'INSERT INTO health.grants (user_id, character_id, granted_at) VALUES ($1,$2,now())',
        [user.userId, characterId],
      ),
    );
    const before = await context();
    expect(before).toMatchObject({
      inPeriod: true,
      dayOfPeriod: 2,
      todayPain: 'severe',
      longPeriodHint: false,
    });
    expect(JSON.stringify(before)).not.toContain('私人备注');
    expect((await get(who, today)).startDate).toBe('2026-12-24');
    expect((await get(who, '2026-12-23')).log).toBeNull();
    await put(who, '2026-12-13', null, (await get(who, '2026-12-13')).revision).expect(200);
    expect(await context()).toMatchObject({
      inPeriod: true,
      dayOfPeriod: 2,
      todayPain: 'severe',
      cycleKey: before!.cycleKey,
    });
    const current = await get(who, today);
    expect(current.startDate).toBe('2026-12-24');
    await put(who, today, null, current.revision).expect(200);
    expect(await context()).toMatchObject({
      inPeriod: false,
      dayOfPeriod: null,
      todayPain: null,
      todaySymptoms: [],
    });
  });
  it.each([false, true])('晚记关掉再补回可合并两侧，保留已用名额（先拆分 %s）', async (split) => {
    const { user, session } = await register();
    const who = 'Bearer ' + session.token;
    const characterId = newId();
    const context = () =>
      app.get<HealthReadPort>(HEALTH_READ_PORT).getPeriodContext({
        userId: user.userId,
        characterId,
        scene: 'proactive_direct',
      });
    await withClient((c) =>
      c.query(
        'INSERT INTO health.grants (user_id, character_id, granted_at) VALUES ($1,$2,now())',
        [user.userId, characterId],
      ),
    );
    const { cycleId } = (await create(who, '2026-12-01').expect(200)).body;
    const first = '2026-12-23',
      middle = '2026-12-24',
      today = '2026-12-25';
    const close = async (date: string) => {
      const day = await get(who, date);
      await put(who, date, null, day.revision).expect(200);
      return day;
    };
    const entry = { ...log(today, '不会回填的备注'), pain: 'severe' as const };
    await legacy(who, cycleId, entry).expect(200);
    const original = await context();
    expect(original).toMatchObject({ dayOfPeriod: 1, todayPain: 'severe' });
    if (split) await close('2026-12-13');
    await close(today);
    expect((await get(who, today)).log).toBeNull();
    expect((await context())?.todayPain).toBeNull();
    await put(who, today, entry).expect(200);
    expect((await context())?.cycleKey).toBe(original!.cycleKey);
    expect((await list(who))[0].endDate).toBe(today);
    await put(who, first, log(first, '保留')).expect(200);
    await put(who, middle, log(middle)).expect(200);
    const prev = await close(middle);
    expect((await context())?.dayOfPeriod).toBe(1);
    await put(who, middle, prev.log).expect(200);
    expect(await context()).toMatchObject({ dayOfPeriod: 3, cycleKey: original!.cycleKey });
    for (const date of [first, middle, today]) expect((await get(who, date)).startDate).toBe(first);
    expect((await get(who, first)).log?.notes).toBe('保留');
    expect((await get(who, '2026-12-22')).log).toBeNull();
    expect(JSON.stringify(await list(who))).not.toContain('careReentry');
    await close(today);
    try {
      clock.set('2027-01-22T04:00:00Z');
      await put(who, '2027-01-22', log('2027-01-22')).expect(200);
      const next = await context();
      expect(next?.dayOfPeriod).toBe(1);
      expect(next?.cycleKey).not.toBe(original!.cycleKey);
    } finally {
      clock.set('2026-12-25T04:00:00Z');
    }
  });
  it('未拆分的唯一晚记关闭后不补回，下个正常周期另有名额', async () => {
    const { user, session } = await register();
    const who = 'Bearer ' + session.token;
    const characterId = newId();
    await withClient((c) =>
      c.query(
        'INSERT INTO health.grants (user_id, character_id, granted_at) VALUES ($1,$2,now())',
        [user.userId, characterId],
      ),
    );
    const context = () =>
      app.get<HealthReadPort>(HEALTH_READ_PORT).getPeriodContext({
        userId: user.userId,
        characterId,
        scene: 'proactive_direct',
      });
    const { cycleId } = (await create(who, '2026-12-01').expect(200)).body;
    const late = '2026-12-25';
    await legacy(who, cycleId, { ...log(late), pain: 'severe' }).expect(200);
    const before = await context();
    expect(before).toMatchObject({ dayOfPeriod: 1, todayPain: 'severe' });
    await put(who, late, null, (await get(who, late)).revision).expect(200);
    try {
      const next = '2027-01-22';
      clock.set(next + 'T04:00:00Z');
      await put(who, next, { ...log(next), pain: 'severe' }).expect(200);
      const after = await context();
      expect(after).toMatchObject({ dayOfPeriod: 1, todayPain: 'severe' });
      expect(after!.cycleKey).not.toBe(before!.cycleKey);
    } finally {
      clock.set('2026-12-25T04:00:00Z');
    }
  });
  it('未拆分旧周期连续三条晚记恢复中间一天，另一个晚记和间隔不受影响', async () => {
    const who = await owner();
    const { cycleId } = (await create(who, '2026-12-01').expect(200)).body;
    const days = ['2026-12-23', '2026-12-24', '2026-12-25'];
    for (const date of ['2026-12-16', ...days])
      await legacy(who, cycleId, log(date, date)).expect(200);
    const day = await get(who, '2026-12-24');
    await put(who, day.date, null, day.revision).expect(200);
    expect((await get(who, '2026-12-25')).startDate).toBe('2026-12-25');
    const saved = (await put(who, day.date, day.log).expect(200)).body;
    expect((await put(who, day.date, day.log).expect(200)).body).toEqual(saved);
    for (const date of days)
      expect(await get(who, date)).toMatchObject({ startDate: days[0], log: { notes: date } });
    expect((await get(who, '2026-12-22')).log).toBeNull();
    expect((await get(who, '2026-12-16')).log?.notes).toBe('2026-12-16');
    expect(await list(who)).toHaveLength(2);
  });
  it('旧版与单日接口并发写入超出推算范围的同一天，只允许一个创建成功', async () => {
    const who = await owner(),
      date = '2024-07-23';
    const { cycleId } = (await create(who, '2024-07-01').expect(200)).body;
    const writes = await Promise.all([
      legacy(who, cycleId, log(date, '旧版')),
      put(who, date, log(date, '新版')),
    ]);
    expect(writes.map((r) => r.status).sort()).toEqual([200, 409]);
    const saved = await get(who, date);
    expect(saved.log?.notes).toBe(writes[0]!.status === 200 ? '旧版' : '新版');
    const rows = (await list(who)).flatMap((c: { dayLogs: DayLog[] }) => c.dayLogs);
    expect(rows).toEqual([saved.log]);
    await put(who, date, null, saved.revision).expect(200);
    expect((await get(who, date)).log).toBeNull();
  });
  it('清空先验证确认信息，成功后返回可解析的 JSON null 且只删除本人记录', async () => {
    const who = await owner(),
      other = await owner(),
      date = '2024-08-09';
    await put(who, date, log(date, '本人')).expect(200);
    await put(other, date, log(date, '另一位')).expect(200);
    const clear = (confirm: string) =>
      http()
        .post(root + '/clear')
        .set('Authorization', who)
        .send({ confirm });
    await clear('NO').expect(400);
    expect((await get(who, date)).log?.notes).toBe('本人');
    const response = await clear('CLEAR').expect(200).expect('Content-Type', /json/);
    expect(response.text).toBe('null');
    expect(JSON.parse(response.text)).toBeNull();
    expect(await list(who)).toEqual([]);
    expect((await get(other, date)).log?.notes).toBe('另一位');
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
