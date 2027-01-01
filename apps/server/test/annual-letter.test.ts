import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  AnnualLetterStateResponse,
  AuthResponse,
  type AnnualLetterWriterPort,
  type ChatRecapReadPort,
} from '@weiban/contracts';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/main.js';
import { CHAT_RECAP_READ_PORT } from '../src/modules/chat/index.js';
import { AnnualLetterService, RecapService } from '../src/modules/recap/index.js';
import {
  DATABASE,
  ENVELOPE_CRYPTO,
  TestClock,
  type Database,
  type EnvelopeCrypto,
} from '../src/platform/index.js';
import { describeDb, resetTestDatabase } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

describeDb('年度来信，真实鉴权、加密、PostgreSQL 和模拟角色', () => {
  const clock = new TestClock('2026-12-26T03:00:00Z');
  const { logger, capture } = captureLogger('warn');
  const conversationId = randomUUID(),
    epoch = randomUUID(),
    canary = '夏天一起留意过的第七片银杏叶';
  const cost = {
    modelKey: null,
    estimatedPoints: 0,
    disclosure: '本次不扣积分',
    billedOnlyAfterConfirm: true as const,
  };
  const evidenceSummary = { activeDays: 20, monthCount: 4, fragmentCount: 12 };
  let app: INestApplication,
    db: Database,
    crypto: EnvelopeCrypto,
    chatRecap: ChatRecapReadPort,
    recapService: RecapService,
    service: AnnualLetterService;
  let owner: string,
    ownerId: string,
    stranger: string,
    strangerId: string,
    newcomer: string,
    newcomerId: string;
  const path = (id: string) => '/api/v1/characters/' + id + '/annual-letter';
  const http = () => request(app.getHttpServer());
  const api = (id: string) => http().get(path(id)).set('Authorization', owner);
  const send = (id: string, k: string) =>
    http()
      .post(path(id) + '/request')
      .set('Authorization', owner)
      .send({ clientRequestId: k, year: 2026 });
  const write: AnnualLetterWriterPort['writeAnnualLetter'] = async () => ({
    ok: true,
    value: {
      characterName: '林知远',
      body: '写给你的一封信。' + canary + '，你说想拿来做书签，我一直记得。',
      relationshipSpan: 'long',
      evidenceSummary,
      evidenceProvenance: {
        conversationId,
        messageIds: [randomUUID()],
        memoryIds: [],
        episodeIds: [],
        citedRefIds: ['E1'],
      },
      modelKey: 'platform/content',
      chargedMicros: 0,
      usageRecordId: randomUUID(),
    },
  });
  const mock = vi.fn(write);
  let revoked = false;
  let platformReady = true;
  beforeAll(async () => {
    await resetTestDatabase();
    const config = testConfig({ HTTP_TRUST_PROXY: 'true' });
    const mod = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config,
          logger,
          clock,
          kekRing: testKekRing().ring,
          background: false,
        }),
      ],
    }).compile();
    app = mod.createNestApplication({ logger: false });
    configureHttpApp(app, config);
    await app.init();
    service = app.get(AnnualLetterService);
    recapService = app.get(RecapService);
    db = app.get(DATABASE);
    crypto = app.get(ENVELOPE_CRYPTO);
    chatRecap = app.get<ChatRecapReadPort>(CHAT_RECAP_READ_PORT);
    const create = async (n: number) => {
      const parsed = AuthResponse.parse(
        (
          await http()
            .post('/api/v1/auth/register')
            .set('X-Forwarded-For', '10.10.25.' + n)
            .send({
              username: 'recap_member_' + n,
              password: 'synthetic-only',
              device: {
                platform: 'web',
                name: '合成设备',
                appVersion: '1',
                timeZone: 'Asia/Shanghai',
              },
            })
            .expect(201)
        ).body,
      );
      return { token: 'Bearer ' + parsed.session.token, userId: parsed.user.userId };
    };
    const ownerAuth = await create(1);
    const strangerAuth = await create(2);
    const newcomerAuth = await create(3);
    owner = ownerAuth.token;
    ownerId = ownerAuth.userId;
    stranger = strangerAuth.token;
    strangerId = strangerAuth.userId;
    newcomer = newcomerAuth.token;
    newcomerId = newcomerAuth.userId;
    // 普通非会员（默认 free 档、0 积分余额）：owner/stranger 真实注册时间设为 2026-06-01（已超 1 个自然月）；
    // newcomer 保留当天 2026-12-26 注册，用于验证服务端权威拦截未满一个自然月账号。
    await db.query(
      "UPDATE identity.users SET created_at = '2026-06-01T02:00:00.000Z'::timestamptz WHERE id = ANY($1::uuid[])",
      [[ownerId, strangerAuth.userId]],
    );
    vi.spyOn(service['contacts'], 'getActiveContact').mockImplementation(
      async (_user, characterId) => ({ characterId, status: 'active', conversationId }) as never,
    );
    vi.spyOn(service['contacts'], 'getActiveContactEpoch').mockResolvedValue({
      version: epoch,
      acceptAfter: '2026-01-01T00:00:00Z',
    } as never);
    const writer = service['writer']!;
    vi.spyOn(writer, 'prepareInvitation').mockImplementation(async (input) => ({
      hasGroundedHistory: true,
      relationshipSpan: 'long' as const,
      evidenceSummary,
      modelConfigured: platformReady,
      cost,
      invitation: {
        year: input.year,
        characterId: input.characterId,
        characterName: '林知远',
        greeting: '年底了，我想给你写一封信。你愿意读吗？',
        ctaLabel: '给我写封信',
        dismissLabel: '今年不再接收',
        relationshipSpan: 'long' as const,
        evidenceNote: '只使用可见的普通私聊',
        cost,
      },
    }));
    vi.spyOn(writer, 'writeAnnualLetter').mockImplementation(mock);
    vi.spyOn(writer, 'verifyEvidence').mockImplementation(async () =>
      revoked
        ? ({ status: 'revoked', reason: 'message_recalled' } as const)
        : ({ status: 'valid' } as const),
    );
  }, 90000);
  afterAll(async () => {
    vi.restoreAllMocks();
    if (app) await app.close();
  });
  it('新注册未满一个自然月的账号被服务端权威拦截（registration_too_recent / 403），且零写作调用', async () => {
    const id = randomUUID();
    const beforeCalls = mock.mock.calls.length;
    const state = AnnualLetterStateResponse.parse(
      (await http().get(path(id)).set('Authorization', newcomer).expect(200)).body,
    );
    expect(state.status).toBe('unavailable');
    expect(state.eligibilityReason).toBe('registration_too_recent');
    expect(state.showInChatPrompt).toBe(false);
    await http()
      .post(path(id) + '/request')
      .set('Authorization', newcomer)
      .send({ clientRequestId: randomUUID(), year: 2026 })
      .expect(403);
    expect(mock).toHaveBeenCalledTimes(beforeCalls);
  });

  it('平台没有写作模型时，旧页面连续提交三次也不占次数、恢复配置后仍能收到邀请', async () => {
    const id = randomUUID();
    platformReady = false;
    try {
      expect((await api(id).expect(200)).body).toMatchObject({
        status: 'unavailable',
        showInChatPrompt: false,
        eligibilityReason: 'model_not_configured',
        invitation: null,
      });
      for (let i = 0; i < 3; i++)
        expect((await send(id, randomUUID()).expect(200)).body.status).toBe('unavailable');
      expect(
        (await db.query('SELECT id FROM recap.annual_letters WHERE character_id=$1', [id]))
          .rowCount,
      ).toBe(0);
      expect(mock).not.toHaveBeenCalled();
    } finally {
      platformReady = true;
    }
    expect((await api(id).expect(200)).body.status).toBe('invited');
  });

  it('普通非会员 0 积分可写信：查询不生成，重复与并发只落一封，窗口下界对齐注册时刻，私密正文不进其他用户/日志/明文行，撤回后停止展示', async () => {
    const id = randomUUID(),
      key = randomUUID();
    const state = AnnualLetterStateResponse.parse(
      (
        await api(id)
          .expect('Cache-Control', /no-store/)
          .expect(200)
      ).body,
    );
    expect(state.status).toBe('invited');
    expect(mock).not.toHaveBeenCalled();
    await Promise.all([
      send(id, key).expect(200),
      send(id, key).expect(200),
      send(id, randomUUID()).expect(200),
    ]);
    const result = AnnualLetterStateResponse.parse((await send(id, key).expect(200)).body);
    expect(result.status).toBe('ready');
    expect(result.currentLetter!.chargedPoints).toBe(0);
    expect(result.currentLetter!.windowStart).toBe('2026-06-01T02:00:00.000Z');
    expect(mock).toHaveBeenCalledTimes(1);
    const letter = path(id) + '/' + result.currentLetter!.letterId;
    await http().get(letter).set('Authorization', stranger).expect(404);
    expect(
      (await http().get(letter).set('Authorization', owner).expect(200)).body.letter.body,
    ).toContain(canary);
    const rows = await db.query<{ n: string; count: string }>(
      "SELECT encode(payload_ciphertext,'hex') n,attempt_count::text count FROM recap.annual_letters WHERE character_id=$1",
      [id],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.count).toBe('1');
    expect(rows.rows[0]!.n).not.toContain(Buffer.from(canary).toString('hex'));
    expect(capture.text).not.toContain(canary);
    revoked = true;
    await http().get(letter).set('Authorization', owner).expect(404);
    const updated = AnnualLetterStateResponse.parse((await api(id).expect(200)).body);
    expect(updated.currentLetter).toBeNull();
    expect(updated.pastLetters).toHaveLength(0);
    revoked = false;
  });
  it('三次截断后自动补写，预算恢复后只交付一次，旧点击不会重复生成', async () => {
    const id = randomUUID(),
      first = randomUUID(),
      start = mock.mock.calls.length;
    for (const key of [first, randomUUID(), randomUUID()]) {
      mock.mockResolvedValueOnce({ ok: false, error: 'provider_unavailable' });
      const failed = await send(id, key).expect(200);
      expect(failed.body.failure.retryable).toBe(true);
    }
    expect((await send(id, first).expect(200)).body.status).toBe('failed');
    await service.retryPending();
    expect(mock.mock.calls.length).toBe(start + 3);
    const due = () =>
      db.query(
        "UPDATE recap.annual_letters SET retry_at=$2 WHERE character_id=$1 AND status='failed'",
        [id, clock.now()],
      );
    await due();
    mock.mockResolvedValueOnce({ ok: false, error: 'insufficient_balance' });
    await Promise.all([service.retryPending(), service.retryPending()]);
    expect(mock.mock.calls.length).toBe(start + 4);
    expect((await api(id).expect(200)).body.failure.code).toBe('insufficient_balance');
    await service.retryPending();
    expect(mock.mock.calls.length).toBe(start + 4);
    await due();
    await Promise.all([service.retryPending(), service.retryPending()]);
    expect((await api(id).expect(200)).body.status).toBe('ready');
    await send(id, first).expect(200);
    await service.retryPending();
    expect(mock.mock.calls.length).toBe(start + 5);
    const row = await db.query(
      'SELECT attempt_count,charged_micros::text AS charged,retry_at FROM recap.annual_letters WHERE character_id=$1',
      [id],
    );
    expect(row.rows).toEqual([{ attempt_count: 4, charged: '0', retry_at: null }]);
  });
  it('手动第 4 次成功，保留较早请求键和超过旧上限的完整正文', async () => {
    const id = randomUUID(),
      first = randomUUID(),
      start = mock.mock.calls.length;
    for (const key of [first, randomUUID(), randomUUID()]) {
      mock.mockResolvedValueOnce({ ok: false, error: 'output_guard_rejected' });
      await send(id, key).expect(200);
    }
    const long = '一封完整的长信。'.repeat(1100) + '最后一行。';
    mock.mockImplementationOnce(async (input) => {
      const value = await write(input);
      if (value.ok) value.value.body = long;
      return value;
    });
    const ready = await send(id, randomUUID()).expect(200);
    expect(ready.body.currentLetter.body).toBe(long);
    expect((await send(id, first).expect(200)).body.status).toBe('ready');
    expect(mock.mock.calls.length).toBe(start + 4);
    const result = await db.query(
      'SELECT cardinality(request_keys) AS n,retry_at FROM recap.annual_letters WHERE character_id=$1',
      [id],
    );
    expect(result.rows).toEqual([{ n: 4, retry_at: null }]);
  });
  it('占位后平台配置撤下或预算不足，释放名额并为恢复后的真实写信使用新业务号', async () => {
    const id = randomUUID();
    const keys: string[] = [];
    for (const error of ['not_configured', 'insufficient_balance', 'not_configured'] as const) {
      mock.mockImplementationOnce(async (input) => {
        keys.push(input.idempotencyKey);
        return { ok: false, error };
      });
      const requestId = randomUUID();
      const first = await send(id, requestId).expect(200);
      expect(first.body.failure?.code).toBe(error);
      const before = mock.mock.calls.length;
      await send(id, requestId).expect(200);
      expect(mock.mock.calls.length).toBe(before);
      const state = await db.query(
        'SELECT attempt_count,request_keys FROM recap.annual_letters WHERE character_id=$1',
        [id],
      );
      expect(state.rows[0]).toMatchObject({ attempt_count: 0, request_keys: [] });
    }
    expect(new Set(keys).size).toBe(keys.length);
    mock.mockResolvedValueOnce({ ok: false, error: 'provider_unavailable' });
    await send(id, randomUUID()).expect(200);
    const state = await db.query(
      'SELECT attempt_count,cardinality(request_keys) AS used FROM recap.annual_letters WHERE character_id=$1',
      [id],
    );
    expect(state.rows[0]).toMatchObject({ attempt_count: 1, used: 1 });
  });

  it('失败 A、B 后重放 A，不会重复写信', async () => {
    const id = randomUUID(),
      a = randomUUID(),
      b = randomUUID();
    const start = mock.mock.calls.length;
    mock
      .mockResolvedValueOnce({ ok: false, error: 'output_guard_rejected' })
      .mockResolvedValueOnce({ ok: false, error: 'output_guard_rejected' });
    for (const key of [a, b, a]) {
      const r = await send(id, key).expect(200);
      expect(r.body.status).toBe('failed');
      expect(r.body.failure.retryable).toBe(true);
    }
    expect(mock).toHaveBeenCalledTimes(start + 2);
    expect((await send(id, randomUUID()).expect(200)).body.status).toBe('ready');
    const record = await db.query<{ n: number }>(
      'SELECT cardinality(request_keys) AS n FROM recap.annual_letters WHERE character_id=$1',
      [id],
    );
    expect(record.rows[0]?.n).toBe(3);
  });
  it('迟到的回复不能覆盖已经确认的拒绝', async () => {
    const id = randomUUID(),
      begun = latch(),
      finish = latch();
    mock.mockImplementationOnce(async (input) => {
      begun.resolve();
      await finish.promise;
      return write(input);
    });
    const pending = send(id, randomUUID())
      .expect(200)
      .then((x) => x.body);
    await begun.promise;
    try {
      clock.advance(181000);
      const denied = await http()
        .post(path(id) + '/dismiss')
        .set('Authorization', owner)
        .send({ year: 2026 })
        .expect(200);
      expect(denied.body.status).toBe('declined');
    } finally {
      finish.resolve();
    }
    await pending;
    expect((await api(id).expect(200)).body).toMatchObject({
      status: 'declined',
      showInChatPrompt: false,
      currentLetter: null,
    });
  });

  it('实库 SQL：三段分层采样覆及早中晚且排除注册前与次年；年度回忆聚合按个人时区含 12-31 最后两小时且跨年最后一晚准确', async () => {
    const sqlCharId = randomUUID();
    const sqlConvId = randomUUID();
    const sysPartId = randomUUID();
    const userPartId = randomUUID();
    const regAt = '2026-06-01T02:00:00.000Z'; // 2026-06-01 10:00+08:00
    await db.query(
      `INSERT INTO chat.conversations
         (id, owner_user_id, type, character_id, system_participant_id, content_scope, last_seq, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, 'direct', $3::uuid, $4::uuid, 'normal', 40, $5::timestamptz, $5::timestamptz)`,
      [sqlConvId, ownerId, sqlCharId, sysPartId, regAt],
    );
    await db.query(
      `INSERT INTO chat.participants (id, conversation_id, kind, ref_id, joined_at, read_seq)
       VALUES ($1::uuid, $2::uuid, 'user', $3::uuid, $4::timestamptz, 0)`,
      [userPartId, sqlConvId, ownerId, regAt],
    );
    await db.query(
      `INSERT INTO chat.user_conversation_states (conversation_id, user_id, cleared_through_seq, read_seq)
       VALUES ($1::uuid, $2::uuid, 0, 0)`,
      [sqlConvId, ownerId],
    );

    const insertMsg = async (seqNum: number, createdAtIso: string, text: string) => {
      const mid = randomUUID();
      const sealed = await crypto.seal(
        ownerId,
        `chat:message:${mid}`,
        JSON.stringify({ type: 'text', text }),
      );
      await db.query(
        `INSERT INTO chat.messages
           (id, conversation_id, seq, sender_participant_id, sender_kind, client_msg_id,
            content_ciphertext, status, scope, content_type, created_at)
         VALUES ($1::uuid, $2::uuid, $3::bigint, $4::uuid, 'user', $5::text,
                 $6::bytea, 'normal', 'normal', 'text', $7::timestamptz)`,
        [mid, sqlConvId, seqNum, userPartId, `sql-${seqNum}`, sealed, createdAtIso],
      );
    };

    let seqNo = 1;
    // 注册前消息（2026-05-20）：绝不得进入 2026 统计或采样
    await insertMsg(seqNo++, '2026-05-20T04:00:00.000Z', 'PRE_REG_SHOULD_EXCLUDE');
    // 早段密集 10 条（2026-06，04:00Z = 北京 12:00 / 洛杉矶 21:00，两地均非夜间）
    for (let i = 0; i < 10; i += 1) {
      await insertMsg(
        seqNo++,
        `2026-06-${String(2 + i).padStart(2, '0')}T04:00:00.000Z`,
        `EARLY_SQL_${i}`,
      );
    }
    // 中段仅 2 条（2026-09）
    await insertMsg(seqNo++, '2026-09-10T04:00:00.000Z', 'MID_SQL_0');
    await insertMsg(seqNo++, '2026-09-20T04:00:00.000Z', 'MID_SQL_1');
    // 晚段密集 10 条（2026-12），包含北京 12-31 最后两小时 23:45+08:00 (= 2026-12-31T15:45:00Z)
    for (let i = 0; i < 9; i += 1) {
      await insertMsg(
        seqNo++,
        `2026-12-${String(10 + i).padStart(2, '0')}T04:00:00.000Z`,
        `LATE_SQL_${i}`,
      );
    }
    await insertMsg(seqNo++, '2026-12-31T15:45:00.000Z', 'LATE_SQL_BJ_LAST_2H');
    // 北京已跨入 2027（2027-01-01 00:15+08），但洛杉矶仍是 2026-12-31 08:15-08
    await insertMsg(seqNo++, '2026-12-31T16:15:00.000Z', 'BJ_2027_EXCLUDED');
    // 洛杉矶 12-31 最后一晚 23:30-08:00 (= 2027-01-01T07:30:00Z = 北京 2027-01-01 15:30+08)
    await insertMsg(seqNo++, '2027-01-01T07:30:00.000Z', 'LA_2026_LAST_2H');
    // 洛杉矶已跨入 2027（2027-01-01 00:05-08 = 2027-01-01T08:05:00Z）
    await insertMsg(seqNo, '2027-01-01T08:05:00.000Z', 'LA_2027_EXCLUDED');

    // 1. 年度来信三段分层抽样（北京窗口 [regAt, 2027-01-01 00:00+08)）：maxFragments = 12，三段均须有代表且无注册前/次年
    const evidence = await chatRecap.annualLetterEvidence!(ownerId, sqlCharId, {
      fromIso: regAt,
      toIso: '2026-12-31T16:00:00.000Z',
      timeZone: 'Asia/Shanghai',
      maxFragments: 12,
    });
    expect(evidence.totalMessages).toBe(22);
    expect(evidence.fragments).toHaveLength(12);
    const texts = evidence.fragments.map((f) => f.text);
    expect(texts.some((t) => t.startsWith('EARLY_SQL_'))).toBe(true);
    expect(texts.filter((t) => t.startsWith('MID_SQL_'))).toHaveLength(2);
    expect(texts.some((t) => t.startsWith('LATE_SQL_'))).toBe(true);
    expect(texts.join('\n')).not.toContain('PRE_REG_SHOULD_EXCLUDE');
    expect(texts.join('\n')).not.toContain('BJ_2027_EXCLUDED');

    // 2. 年度回忆聚合：北京完整年含 12-31 23:45+08（最后两小时），不含 2027-01-01 00:15+08 与注册前
    const bjAgg = await chatRecap.recapAggregates(ownerId, {
      fromIso: regAt,
      toIso: '2026-12-31T16:00:00.000Z',
      timeZone: 'Asia/Shanghai',
    });
    expect(bjAgg.totalMessages).toBe(22);
    expect(bjAgg.nightCount).toBe(1);
    expect(bjAgg.nightCandidates[0]).toMatchObject({ date: '2026-12-31', time: '23:45' });
    for (const timeZone of ['+08', '+0800', '+08:00']) {
      const window = { fromIso: regAt, toIso: '2026-12-31T16:00:00.000Z', timeZone };
      expect(await chatRecap.recapAggregates(ownerId, window)).toEqual(bjAgg);
      const byOffset = await chatRecap.annualLetterEvidence!(ownerId, sqlCharId, {
        ...window,
        maxFragments: 12,
      });
      expect(byOffset).toEqual(evidence);
    }

    // 3. 年度回忆聚合：洛杉矶完整年 [regAt, 2027-01-01 00:00-08) 含洛杉矶 12-31 23:30-08，不含 2027-01-01 00:05-08
    const laAgg = await chatRecap.recapAggregates(ownerId, {
      fromIso: regAt,
      toIso: '2027-01-01T08:00:00.000Z',
      timeZone: 'America/Los_Angeles',
    });
    expect(laAgg.totalMessages).toBe(24);
    expect(laAgg.nightCount).toBe(1);
    expect(laAgg.nightCandidates[0]).toMatchObject({ date: '2026-12-31', time: '23:30' });
    // Just the last hour in a negative offset, with the absolute cutoff still exclusive.
    for (const timeZone of ['-0800', '-08:00', '−08:00']) {
      const window = { fromIso: '2027-01-01T07:00:00Z', toIso: '2027-01-01T08:00:00Z', timeZone };
      const summary = await chatRecap.recapAggregates(ownerId, window);
      expect(summary.totalMessages).toBe(1);
      expect(summary.nightCandidates[0]).toMatchObject({ date: '2026-12-31', time: '23:30' });
      const letters = await chatRecap.annualLetterEvidence!(ownerId, sqlCharId, window);
      expect(letters.fragments[0]).toMatchObject({
        localDate: '2026-12-31',
        localMonth: '2026-12',
      });
    }
    const fractional = await chatRecap.recapAggregates(ownerId, {
      fromIso: '2026-12-31T16:00:00Z',
      toIso: '2026-12-31T16:30:00Z',
      timeZone: '+05:45',
    });
    expect(fractional.nightCandidates[0]).toMatchObject({ date: '2026-12-31', time: '22:00' });
  });

  it('实库 RecapService.generate：recapCandidates 无参数空洞、按页批量跳过已结算用户、跨时区含 12-31 最后两小时且恰好满月拒发', async () => {
    // 配置三位真实普通非会员（0 积分）：
    // - ownerId（北京）：2026-06-01 注册（已有上方 sqlConvId 的 2026 消息含 12-31 23:45+08 与 2027-01-01 00:15+08）
    // - strangerId（洛杉矶）：2026-06-01 注册，发在洛杉矶 12-31 23:30-08（= 2027-01-01T07:30Z）与 2027-01-01 00:05-08
    // - newcomerId（北京）：恰好在 2026-12-01 00:00:00+08 注册（+1自然月 = 2027-01-01 00:00:00+08，刚好满月必须拒发）
    await db.query(
      "UPDATE identity.profiles SET time_zone = 'America/Los_Angeles' WHERE user_id = $1::uuid",
      [strangerId],
    );
    await db.query(
      "UPDATE identity.users SET created_at = '2026-11-30T16:00:00.000Z'::timestamptz WHERE id = $1::uuid",
      [newcomerId],
    );

    const seedUserChat = async (
      uid: string,
      regIso: string,
      msgs: Array<{ atIso: string; text: string }>,
    ) => {
      const cid = randomUUID();
      const chId = randomUUID();
      const sysId = randomUUID();
      const upId = randomUUID();
      await db.query(
        `INSERT INTO chat.conversations
           (id, owner_user_id, type, character_id, system_participant_id, content_scope, last_seq, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, 'direct', $3::uuid, $4::uuid, 'normal', $5::bigint, $6::timestamptz, $6::timestamptz)`,
        [cid, uid, chId, sysId, msgs.length, regIso],
      );
      await db.query(
        `INSERT INTO chat.participants (id, conversation_id, kind, ref_id, joined_at, read_seq)
         VALUES ($1::uuid, $2::uuid, 'user', $3::uuid, $4::timestamptz, 0)`,
        [upId, cid, uid, regIso],
      );
      await db.query(
        `INSERT INTO chat.user_conversation_states (conversation_id, user_id, cleared_through_seq, read_seq)
         VALUES ($1::uuid, $2::uuid, 0, 0)`,
        [cid, uid],
      );
      for (let i = 0; i < msgs.length; i += 1) {
        const mid = randomUUID();
        const sealed = await crypto.seal(
          uid,
          `chat:message:${mid}`,
          JSON.stringify({ type: 'text', text: msgs[i]!.text }),
        );
        await db.query(
          `INSERT INTO chat.messages
             (id, conversation_id, seq, sender_participant_id, sender_kind, client_msg_id,
              content_ciphertext, status, scope, content_type, created_at)
           VALUES ($1::uuid, $2::uuid, $3::bigint, $4::uuid, 'user', $5::text,
                   $6::bytea, 'normal', 'normal', 'text', $7::timestamptz)`,
          [mid, cid, i + 1, upId, `recap-${i + 1}`, sealed, msgs[i]!.atIso],
        );
      }
    };

    await seedUserChat(strangerId, '2026-06-01T02:00:00.000Z', [
      { atIso: '2026-07-10T04:00:00.000Z', text: 'LA_MID_2026' },
      { atIso: '2027-01-01T07:30:00.000Z', text: 'LA_DEC31_2330' },
      { atIso: '2027-01-01T08:05:00.000Z', text: 'LA_JAN01_0005_EXCLUDED' },
    ]);
    await seedUserChat(newcomerId, '2026-11-30T16:00:00.000Z', [
      { atIso: '2026-12-15T04:00:00.000Z', text: 'EXACT_MONTH_USER_MSG' },
    ]);

    const aggSpy = vi.spyOn(chatRecap, 'recapAggregates');
    const prevClock = clock.now().toISOString();
    try {
      // 1. 北京 12-31 22:00：不得提前冻结北京或洛杉矶
      clock.set('2026-12-31T22:00:00+08:00');
      const r22 = await recapService.generate(2026, { retry: false });
      expect(r22.candidates).toBeGreaterThanOrEqual(3);
      expect(r22.generated).toBe(0);
      expect(aggSpy).not.toHaveBeenCalled();

      // 2. 北京 2027-01-01 00:00：仅结算北京老用户（含 12-31 23:45 最后两小时），洛杉矶未跨年不冻结，恰好满月拒发
      clock.set('2027-01-01T00:00:00+08:00');
      const rBj = await recapService.generate(2026, { retry: false });
      expect(rBj.generated).toBe(1);
      expect(aggSpy).toHaveBeenCalledTimes(1);
      expect(aggSpy.mock.calls[0]?.[0]).toBe(ownerId);

      // 3. 15 分钟后再次轮询（2027-01-01 00:15+08）：已结算的北京用户按页批量跳过，不再调用 recapAggregates
      aggSpy.mockClear();
      clock.set('2027-01-01T00:15:00+08:00');
      const rSweep = await recapService.generate(2026, { retry: false });
      expect(rSweep.generated).toBe(0);
      expect(aggSpy).not.toHaveBeenCalled();

      // 4. 洛杉矶跨年（2027-01-01 00:00-08 = 2027-01-01T08:00:00Z）：仅结算洛杉矶用户，北京不再重复聚合
      clock.set('2027-01-01T08:00:00.000Z');
      const rLa = await recapService.generate(2026, { retry: false });
      expect(rLa.generated).toBe(1);
      expect(aggSpy).toHaveBeenCalledTimes(1);
      expect(aggSpy.mock.calls[0]?.[0]).toBe(strangerId);

      // 5. 1 月 3 日补跑：北京与洛杉矶均按页批量跳过（0 次聚合），恰好满月账号依然拒发
      aggSpy.mockClear();
      clock.set('2027-01-03T03:15:00+08:00');
      const rRetry = await recapService.generate(2026, { retry: true });
      expect(rRetry.generated).toBe(0);
      expect(aggSpy).not.toHaveBeenCalled();

      // 核验落库解密后的完整年报
      const bjRecap = await recapService.getPending(ownerId);
      expect(bjRecap?.stats.totalMessages).toBe(22);
      expect(bjRecap?.stats.latestNight).toMatchObject({ date: '2026-12-31', time: '23:45' });
      expect(bjRecap?.cutoffNote).toContain('2026-12-31 24:00');

      const laRecap = await recapService.getPending(strangerId);
      expect(laRecap?.stats.totalMessages).toBe(2);
      expect(laRecap?.stats.latestNight).toMatchObject({ date: '2026-12-31', time: '23:30' });
      expect(laRecap?.cutoffNote).toContain('America/Los_Angeles');
      expect(laRecap?.cutoffNote).toContain('2026-12-31 24:00');

      expect(await recapService.getPending(newcomerId)).toBeNull();
    } finally {
      aggSpy.mockRestore();
      clock.set(prevClock);
    }
  });
});
