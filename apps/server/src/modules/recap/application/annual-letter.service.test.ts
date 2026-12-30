/**
 * 年度来信服务测试（2026-12）：
 * - 只读 GET 绝不触发模型或扣费；
 * - 日期与用户时区边界（12-25 开放、跨年 1-15 宽限、平时关闭）；
 * - 既有 PRO+ 资格与到期后已生成来信持续可读；
 * - 拒绝（declined）是终态：不再打扰、不再重启，迟到生成任务严禁覆盖终态且不得发误通知；
 * - 同一 clientRequestId 持久去重（含失败后重放不二次执行），硬尝试上限 3 次防无限重试；
 * - 生成写回前与历史展示/预览前实时证据重检，撤回/删记忆/重置后立即失效，查询异常保守阻断；
 * - 往年历史来信保留；注销与重置清理；既有 RecapService 兼容。
 */
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import type {
  AnnualLetterWriterPort,
  ContactsReadPort,
  IdentityAccountStatusPort,
  IdentityReadPort,
  IdentityRegistrationReadPort,
  SyncPort,
  UserUpdatePayload,
} from '@weiban/contracts';
import { AppError, TestClock } from '../../../platform/index.js';
import { ANNUAL_LETTER_MAX_ATTEMPTS } from '../domain/annual-letter-rules.js';
import { AnnualLetterService } from './annual-letter.service.js';
import { RecapService } from './recap.service.js';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const CHAR_1 = '33333333-3333-4333-8333-333333333333';
const CHAR_2 = '44444444-4444-4444-8444-444444444444';
const EPOCH_1 = '55555555-5555-4555-8555-555555555555';
const EPOCH_2 = '66666666-6666-4666-8666-666666666666';
const REQ_1 = '77777777-7777-4777-8777-777777777777';
const REQ_2 = '88888888-8888-4888-8888-888888888888';
const REQ_3 = '88888888-8888-4888-8888-888888888883';
const REQ_4 = '88888888-8888-4888-8888-888888888884';
const USAGE_1 = '99999999-9999-4999-8999-999999999999';
const CONV_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MSG_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

interface LetterRow {
  id: string;
  user_id: string;
  character_id: string;
  year: number;
  contact_epoch: string;
  conversation_id: string | null;
  status: 'declined' | 'generating' | 'ready' | 'failed';
  attempt_count: number;
  request_key: string | null;
  request_keys: string[];
  payload_ciphertext: Buffer | null;
  usage_record_id: string | null;
  charged_micros: number | null;
  model_key: string | null;
  failure_code: string | null;
  failure_message: string | null;
  started_at: Date | null;
  generated_at: Date | null;
  declined_at: Date | null;
  read_at: Date | null;
  created_at: Date;
  updated_at: Date;
  version: number;
}

function sameInstant(a: Date | null, b: Date | null): boolean {
  if (!a || !b) return a === b;
  return a.getTime() === b.getTime();
}

class MemoryLetterDb {
  readonly rows = new Map<string, LetterRow>();

  key(userId: string, characterId: string, year: number) {
    return `${userId}:${characterId}:${year}`;
  }

  async query(sql: string, args: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 0 };

    if (
      sql.includes('FROM recap.annual_letters') &&
      sql.includes('WHERE conversation_id = $1::uuid') &&
      sql.includes("status = 'ready'")
    ) {
      const [conversationId] = args as [string];
      const list = [...this.rows.values()].filter(
        (r) => r.conversation_id === conversationId && r.status === 'ready',
      );
      return { rows: list, rowCount: list.length };
    }

    if (
      sql.includes('FROM recap.annual_letters') &&
      sql.includes("status = 'ready'") &&
      sql.includes('year = $3::int')
    ) {
      const [userId, characterId, year] = args as [string, string, number];
      const row = this.rows.get(this.key(userId, characterId, year));
      return row?.status === 'ready' ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (sql.includes('FROM recap.annual_letters') && sql.includes('ORDER BY year DESC')) {
      const [userId, characterId] = args as [string, string];
      const list = [...this.rows.values()]
        .filter((r) => r.user_id === userId && r.character_id === characterId)
        .sort((a, b) => b.year - a.year);
      return { rows: list, rowCount: list.length };
    }

    if (sql.includes('FROM recap.annual_letters') && sql.includes('FOR UPDATE')) {
      const [userId, characterId, year] = args as [string, string, number];
      const row = this.rows.get(this.key(userId, characterId, year));
      return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (
      sql.includes('SELECT') &&
      sql.includes('FROM recap.annual_letters') &&
      sql.includes('WHERE id = $1::uuid')
    ) {
      const [id, userId, characterId] = args as [string, string, string];
      const row = [...this.rows.values()].find(
        (r) =>
          r.id === id &&
          r.user_id === userId &&
          r.character_id === characterId &&
          r.status === 'ready',
      );
      return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (sql.includes('INSERT INTO recap.annual_letters') && sql.includes("'generating'")) {
      const [id, userId, characterId, year, epoch, conversationId, attempt, reqKey, now] = args as [
        string,
        string,
        string,
        number,
        string,
        string,
        number,
        string,
        Date,
      ];
      this.rows.set(this.key(userId, characterId, year), {
        id,
        user_id: userId,
        character_id: characterId,
        year,
        contact_epoch: epoch,
        conversation_id: conversationId,
        status: 'generating',
        attempt_count: attempt,
        request_keys: [reqKey],
        request_key: reqKey,
        payload_ciphertext: null,
        usage_record_id: null,
        charged_micros: null,
        model_key: null,
        failure_code: null,
        failure_message: null,
        started_at: now,
        generated_at: null,
        declined_at: null,
        read_at: null,
        created_at: now,
        updated_at: now,
        version: 1,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes('INSERT INTO recap.annual_letters') && sql.includes("'declined'")) {
      const [id, userId, characterId, year, epoch, conversationId, now] = args as [
        string,
        string,
        string,
        number,
        string,
        string | null,
        Date,
      ];
      this.rows.set(this.key(userId, characterId, year), {
        id,
        user_id: userId,
        character_id: characterId,
        year,
        contact_epoch: epoch,
        conversation_id: conversationId,
        status: 'declined',
        attempt_count: 0,
        request_keys: [],
        request_key: null,
        payload_ciphertext: null,
        usage_record_id: null,
        charged_micros: null,
        model_key: null,
        failure_code: null,
        failure_message: null,
        started_at: null,
        generated_at: null,
        declined_at: now,
        read_at: null,
        created_at: now,
        updated_at: now,
        version: 1,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes('SET contact_epoch = $2::uuid') && sql.includes("status = 'generating'")) {
      const [id, epoch, conversationId, attempt, reqKey, now, nextVersion, expectedVersion] =
        args as [string, string, string, number, string, Date, number, number];
      const row = [...this.rows.values()].find((r) => r.id === id && r.version === expectedVersion);
      if (!row) return { rows: [], rowCount: 0 };
      Object.assign(row, {
        contact_epoch: epoch,
        conversation_id: conversationId,
        status: 'generating',
        attempt_count: attempt,
        request_key: reqKey,
        request_keys: [...row.request_keys, reqKey],
        failure_code: null,
        failure_message: null,
        declined_at: null,
        started_at: now,
        updated_at: now,
        version: nextVersion,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SET status = 'ready'")) {
      const [
        id,
        attempt,
        epoch,
        version,
        startedAt,
        conversationId,
        sealed,
        usageId,
        chargedMicros,
        modelKey,
        now,
      ] = args as [
        string,
        number,
        string,
        number,
        Date,
        string,
        Buffer,
        string | null,
        number,
        string,
        Date,
      ];
      const row = [...this.rows.values()].find(
        (r) =>
          r.id === id &&
          r.status === 'generating' &&
          r.attempt_count === attempt &&
          r.contact_epoch === epoch &&
          r.version === version &&
          sameInstant(r.started_at, startedAt),
      );
      if (!row) return { rows: [], rowCount: 0 };
      Object.assign(row, {
        status: 'ready',
        conversation_id: conversationId,
        payload_ciphertext: sealed,
        usage_record_id: usageId,
        charged_micros: chargedMicros,
        model_key: modelKey,
        failure_code: null,
        failure_message: null,
        generated_at: now,
        updated_at: now,
        version: row.version + 1,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SET status = 'failed'") && sql.includes("AND status = 'generating'")) {
      const [id, attempt, epoch, version, startedAt, code, msg, now] = args as [
        string,
        number,
        string,
        number,
        Date,
        string,
        string,
        Date,
      ];
      const row = [...this.rows.values()].find(
        (r) =>
          r.id === id &&
          r.status === 'generating' &&
          r.attempt_count === attempt &&
          r.contact_epoch === epoch &&
          r.version === version &&
          sameInstant(r.started_at, startedAt),
      );
      if (!row) return { rows: [], rowCount: 0 };
      Object.assign(row, {
        status: 'failed',
        failure_code: code,
        failure_message: msg,
        updated_at: now,
        version: row.version + 1,
      });
      return { rows: [], rowCount: 1 };
    }

    if (
      sql.includes("SET status = 'failed'") &&
      sql.includes('WHERE id = $1::uuid AND version = $2::int')
    ) {
      const [id, version, code, msg, now] = args as [string, number, string, string, Date];
      const row = [...this.rows.values()].find((r) => r.id === id && r.version === version);
      if (!row) return { rows: [], rowCount: 0 };
      Object.assign(row, {
        status: 'failed',
        failure_code: code,
        failure_message: msg,
        updated_at: now,
        version: row.version + 1,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SET status = 'declined'")) {
      const [id, now, expectedVersion] = args as [string, Date, number];
      const row = [...this.rows.values()].find((r) => r.id === id && r.version === expectedVersion);
      if (!row) return { rows: [], rowCount: 0 };
      Object.assign(row, {
        status: 'declined',
        declined_at: now,
        started_at: null,
        failure_code: null,
        failure_message: null,
        updated_at: now,
        version: row.version + 1,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes('SET read_at = $4::timestamptz')) {
      const [id, userId, characterId, now] = args as [string, string, string, Date];
      const row = [...this.rows.values()].find(
        (r) =>
          r.id === id &&
          r.user_id === userId &&
          r.character_id === characterId &&
          r.status === 'ready' &&
          r.read_at === null,
      );
      if (!row) return { rows: [], rowCount: 0 };
      row.read_at = now;
      row.updated_at = now;
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes('DELETE FROM recap.annual_letters') && sql.includes("status = 'generating'")) {
      const [id, attempt, epoch, version, startedAt] = args as [
        string,
        number,
        string,
        number,
        Date,
      ];
      let deleted = 0;
      for (const [k, r] of this.rows) {
        if (
          r.id === id &&
          r.status === 'generating' &&
          r.attempt_count === attempt &&
          r.contact_epoch === epoch &&
          r.version === version &&
          sameInstant(r.started_at, startedAt)
        ) {
          this.rows.delete(k);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }

    if (sql.includes('DELETE FROM recap.annual_letters') && sql.includes("status = 'ready'")) {
      const [id, version] = args as [string, number];
      let deleted = 0;
      for (const [k, r] of this.rows) {
        if (r.id === id && r.status === 'ready' && r.version === version) {
          this.rows.delete(k);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }

    if (sql.includes('DELETE FROM recap.annual_letters') && sql.includes('AND character_id = $2')) {
      const [userId, characterId] = args as [string, string];
      let deleted = 0;
      for (const [k, row] of this.rows) {
        if (row.user_id === userId && row.character_id === characterId) {
          this.rows.delete(k);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }

    if (sql.includes('DELETE FROM recap.annual_letters WHERE user_id = $1::uuid')) {
      const userId = args[0] as string;
      let deleted = 0;
      for (const [k, row] of this.rows) {
        if (row.user_id === userId) {
          this.rows.delete(k);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }

    if (sql.includes('SELECT count(*)::int AS n FROM recap.annual_letters')) {
      const userId = args[0] as string;
      const n = [...this.rows.values()].filter((r) => r.user_id === userId).length;
      return { rows: [{ n }], rowCount: 1 };
    }

    throw new Error(`MemoryLetterDb 未知 SQL: ${sql.slice(0, 100)}`);
  }
}

function createHarness(options?: {
  now?: string;
  timeZones?: Record<string, string>;
  registeredAt?: Record<string, string | null>;
  writer?: Partial<AnnualLetterWriterPort>;
}) {
  const clock = new TestClock(options?.now ?? '2026-12-27T10:00:00+08:00');
  const db = new MemoryLetterDb();
  const sealedAads: Array<{ owner: string; aad: string }> = [];
  const updates: Array<{ userId: string; update: UserUpdatePayload }> = [];
  const writeCalls: Array<{
    userId: string;
    characterId: string;
    year: number;
    key: string;
    windowStartIso: string;
    windowEndIso: string;
  }> = [];
  const prepareCalls: Array<{
    userId: string;
    characterId: string;
    year: number;
    windowStartIso: string;
    windowEndIso: string;
  }> = [];

  const timeZones: Record<string, string> = {
    [USER_A]: 'Asia/Shanghai',
    [USER_B]: 'America/Los_Angeles',
    ...options?.timeZones,
  };
  const registeredAt: Record<string, string | null> = {
    [USER_A]: '2025-11-01T00:00:00.000Z',
    [USER_B]: '2025-11-01T00:00:00.000Z',
    ...options?.registeredAt,
  };

  const defaultWriter: AnnualLetterWriterPort = {
    prepareInvitation: async (input) => {
      prepareCalls.push({
        userId: input.userId,
        characterId: input.characterId,
        year: input.year,
        windowStartIso: input.windowStartIso,
        windowEndIso: input.windowEndIso,
      });
      return {
        hasGroundedHistory: true,
        relationshipSpan: 'long',
        evidenceSummary: { activeDays: 28, monthCount: 6, fragmentCount: 40 },
        modelConfigured: true,
        cost: {
          modelKey: null,
          estimatedPoints: 0,
          disclosure:
            '面向注册满一个自然月以上的账号免费开放：每个角色每年可写一封，由平台承担费用，不消耗积分。',
          billedOnlyAfterConfirm: true,
        },
        invitation: {
          year: input.year,
          characterId: input.characterId,
          characterName: input.characterId === CHAR_1 ? '林知远' : '苏小满',
          greeting: '快到年底了，有些想告诉你的话，想给你写一封信，愿意读一读吗？',
          ctaLabel: '给我写封信',
          dismissLabel: '今年不再接收',
          relationshipSpan: 'long',
          evidenceNote: '结合今年 6 个活跃月份的普通私聊记忆。',
          cost: {
            modelKey: null,
            estimatedPoints: 0,
            disclosure:
              '面向注册满一个自然月以上的账号免费开放：每个角色每年可写一封，由平台承担费用，不消耗积分。',
            billedOnlyAfterConfirm: true,
          },
        },
      };
    },
    writeAnnualLetter: async (input) => {
      writeCalls.push({
        userId: input.userId,
        characterId: input.characterId,
        year: input.year,
        key: input.idempotencyKey,
        windowStartIso: input.windowStartIso,
        windowEndIso: input.windowEndIso,
      });
      return {
        ok: true,
        value: {
          characterName: input.characterId === CHAR_1 ? '林知远' : '苏小满',
          body: `阿澈：\n\n这是 ${input.year} 年写给你的专属来信，记得你三月拍胶片、十月写笔记的样子。\n\n——${input.characterId === CHAR_1 ? '林知远' : '苏小满'}`,
          relationshipSpan: 'long',
          evidenceSummary: { activeDays: 28, monthCount: 6, fragmentCount: 24 },
          evidenceProvenance: {
            conversationId: CONV_1,
            messageIds: [MSG_1],
            memoryIds: [],
            episodeIds: [],
            citedRefIds: ['E1'],
          },
          modelKey: 'platform/content',
          chargedMicros: 0,
          usageRecordId: USAGE_1,
        },
      };
    },
    verifyEvidence: async () => ({ status: 'valid' }),
    ...options?.writer,
  };

  const dbAdapter = {
    query: (sql: string, args?: unknown[]) => db.query(sql, args),
    transaction: async <T>(run: (tx: unknown) => Promise<T>) =>
      run({ query: (sql: string, args?: unknown[]) => db.query(sql, args) }),
  };

  const identity = {
    getProfile: async (userId: string) => ({
      userId,
      nickname: '阿澈',
      timeZone: timeZones[userId] ?? 'Asia/Shanghai',
    }),
  } as unknown as IdentityReadPort;

  const accounts = {
    getAccountStatus: async () => 'active',
    isBanned: async () => false,
  } as unknown as IdentityAccountStatusPort;

  const registration: IdentityRegistrationReadPort = {
    getRegisteredAt: async (userId: string) =>
      userId in registeredAt ? registeredAt[userId]! : null,
  };

  const contacts = {
    getActiveContact: async (_userId: string, characterId: string) => ({
      characterId,
      status: 'active',
      conversationId: CONV_1,
    }),
    getActiveContactEpoch: async (_userId: string, characterId: string) => ({
      version: characterId === CHAR_1 ? EPOCH_1 : EPOCH_2,
      acceptAfter: '2026-01-01T00:00:00.000Z',
    }),
  } as unknown as ContactsReadPort;

  const sync = {
    appendUpdate: async (_tx: unknown, userId: string, update: UserUpdatePayload) => {
      updates.push({ userId, update });
    },
  } as unknown as SyncPort;

  const crypto = {
    seal: async (owner: string, aad: string, plaintext: string) => {
      sealedAads.push({ owner, aad });
      return Buffer.from(JSON.stringify({ owner, aad, plaintext }), 'utf8');
    },
    open: async (owner: string, aad: string, sealed: Buffer) => {
      const box = JSON.parse(sealed.toString('utf8')) as {
        owner: string;
        aad: string;
        plaintext: string;
      };
      if (box.owner !== owner || box.aad !== aad) {
        throw new Error('AAD_OR_OWNER_MISMATCH');
      }
      return Buffer.from(box.plaintext, 'utf8');
    },
  };

  const service = new AnnualLetterService(
    dbAdapter as never,
    clock,
    crypto as never,
    identity,
    accounts,
    registration,
    contacts,
    { info: () => undefined, warn: () => undefined } as never,
    undefined,
    undefined,
    sync,
    defaultWriter,
  );

  return {
    service,
    clock,
    db,
    registeredAt,
    sealedAads,
    updates,
    writeCalls,
    prepareCalls,
  };
}

describe('年度来信服务（AnnualLetterService）', () => {
  it('GET 严格只读：不调用生成模型、不扣费；返回角色口吻邀请与平台承担说明', async () => {
    const h = createHarness();
    const state = await h.service.getState(USER_A, CHAR_1);
    expect(state.status).toBe('invited');
    expect(state.windowOpen).toBe(true);
    expect(state.showInChatPrompt).toBe(true);
    expect(state.invitation?.ctaLabel).toBe('给我写封信');
    expect(state.invitation?.dismissLabel).toBe('今年不再接收');
    expect(state.invitation?.cost.estimatedPoints).toBe(0);
    expect(state.invitation?.cost.billedOnlyAfterConfirm).toBe(true);
    expect(h.prepareCalls).toHaveLength(1);
    expect(h.writeCalls).toHaveLength(0);
    expect(h.db.rows.size).toBe(0);
  });

  it('日期与时区隔离：同一 UTC 时刻上海已开放、洛杉矶仍为 outside_season 且拒绝提前发起', async () => {
    const h = createHarness({ now: '2026-12-24T23:30:00.000Z' });
    const sh = await h.service.getState(USER_A, CHAR_1);
    expect(sh.windowOpen).toBe(true);
    expect(sh.status).toBe('invited');

    const la = await h.service.getState(USER_B, CHAR_1);
    expect(la.windowOpen).toBe(false);
    expect(la.status).toBe('unavailable');
    expect(la.eligibilityReason).toBe('outside_season');
    expect(la.showInChatPrompt).toBe(false);

    await expect(
      h.service.requestLetter(USER_B, CHAR_1, { clientRequestId: REQ_1 }),
    ).rejects.toThrow(AppError);
    expect(h.writeCalls).toHaveLength(0);
  });

  it('面向注册严格大于一个自然月的普通非会员（0 积分）：刚好满月/未满月拒发且不误锁拒绝，满月后+1ms可用，历史来信永久可读', async () => {
    const h = createHarness({
      now: '2026-12-27T10:00:00+08:00',
      timeZones: { [USER_A]: 'Asia/Shanghai', [USER_B]: 'Asia/Shanghai' },
      registeredAt: {
        // USER_A 刚好满一个自然月（11-27 10:00 → 12-27 10:00）：严格大于才放行，此刻仍不满足
        [USER_A]: '2026-11-27T10:00:00+08:00',
        // USER_B 未满月（12-10 注册）
        [USER_B]: '2026-12-10T10:00:00+08:00',
      },
    });

    const exactState = await h.service.getState(USER_A, CHAR_1);
    expect(exactState.status).toBe('unavailable');
    expect(exactState.eligibilityReason).toBe('registration_too_recent');
    expect(exactState.showInChatPrompt).toBe(false);
    await expect(
      h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_1 }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    // 未获资格时调用 dismiss 不得提前写入 declined 终态锁死后续满月后的体验
    await h.service.dismissInvitation(USER_A, CHAR_1, {});
    expect(h.db.rows.size).toBe(0);
    expect(h.writeCalls).toHaveLength(0);

    // 推进 1 毫秒：严格大于一个自然月，普通非会员 0 积分立刻可用，且窗口下界从注册时刻起算
    h.clock.advance(1);
    const eligibleState = await h.service.getState(USER_A, CHAR_1);
    expect(eligibleState.status).toBe('invited');
    expect(h.prepareCalls.at(-1)?.windowStartIso).toBe('2026-11-27T02:00:00.000Z');

    const ready = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_1 });
    expect(ready.status).toBe('ready');
    expect(ready.currentLetter?.chargedPoints).toBe(0);
    expect(ready.currentLetter?.windowStart).toBe('2026-11-27T02:00:00.000Z');
    expect(h.writeCalls.at(-1)?.windowStartIso).toBe('2026-11-27T02:00:00.000Z');
    const letterId = ready.currentLetter!.letterId;

    // 窗口关闭后历史来信依然可读
    h.clock.set('2027-03-10T10:00:00+08:00');
    const laterState = await h.service.getState(USER_A, CHAR_1);
    expect(laterState.windowOpen).toBe(false);
    expect(laterState.pastLetters).toHaveLength(1);
    expect(laterState.pastLetters[0]?.year).toBe(2026);
    const letter = await h.service.getLetter(USER_A, CHAR_1, letterId);
    expect(letter.body).toContain('2026 年写给你的专属来信');
  });

  it('跨年宽限期（2027-01-05）上界严锁次年 1 月 1 日 00:00 且年中注册严控下界，绝无注册前与 2027 证据', async () => {
    const h = createHarness({
      now: '2027-01-05T10:00:00+08:00',
      timeZones: { [USER_A]: 'Asia/Shanghai' },
      registeredAt: { [USER_A]: '2026-08-15T09:00:00+08:00' },
    });
    const res = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_1 });
    expect(res.status).toBe('ready');
    expect(h.writeCalls[0]?.windowStartIso).toBe('2026-08-15T01:00:00.000Z');
    expect(h.writeCalls[0]?.windowEndIso).toBe('2026-12-31T16:00:00.000Z');
    expect(res.currentLetter?.windowStart).toBe('2026-08-15T01:00:00.000Z');
    expect(res.currentLetter?.windowEnd).toBe('2026-12-31T16:00:00.000Z');
    expect(res.currentLetter?.cutoffNote).toContain('2026-08-15 09:00');
    expect(res.currentLetter?.cutoffNote).toContain('2026-12-31 24:00');
  });

  it('拒绝是该年度终态：不再打扰、不接受重启，且不覆盖已写好的信', async () => {
    const h = createHarness();
    const declined = await h.service.dismissInvitation(USER_A, CHAR_1, {});
    expect(declined.status).toBe('declined');
    expect(declined.showInChatPrompt).toBe(false);
    expect(declined.invitation).toBeNull();
    expect(h.writeCalls).toHaveLength(0);

    // 拒绝后即使再次调用 requestLetter 也不重启生成
    const replayAfterDecline = await h.service.requestLetter(USER_A, CHAR_1, {
      clientRequestId: REQ_1,
    });
    expect(replayAfterDecline.status).toBe('declined');
    expect(replayAfterDecline.showInChatPrompt).toBe(false);
    expect(h.writeCalls).toHaveLength(0);

    // 另一角色正常写好后误调 dismiss 绝不覆盖已有来信
    const ready = await h.service.requestLetter(USER_A, CHAR_2, { clientRequestId: REQ_2 });
    expect(ready.status).toBe('ready');
    const afterDismiss = await h.service.dismissInvitation(USER_A, CHAR_2, {});
    expect(afterDismiss.status).toBe('ready');
    expect(afterDismiss.currentLetter).not.toBeNull();
  });

  it('P1 迟到生成不得覆盖终态拒绝：超时 181 秒后用户拒绝，旧任务返回后仍保持 declined 且不发误通知', async () => {
    let start!: () => void;
    let release!: () => void;
    const begun = new Promise<void>((r) => {
      start = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = createHarness({
      writer: {
        writeAnnualLetter: async () => {
          start();
          await gate;
          return {
            ok: true,
            value: {
              characterName: '合成角色',
              body: '合成迟到文本'.repeat(30),
              relationshipSpan: 'long',
              evidenceSummary: { activeDays: 20, monthCount: 5, fragmentCount: 18 },
              evidenceProvenance: {
                conversationId: CONV_1,
                messageIds: [MSG_1],
                memoryIds: [],
                episodeIds: [],
                citedRefIds: ['E1'],
              },
              modelKey: 'platform/content',
              chargedMicros: 0,
              usageRecordId: USAGE_1,
            },
          };
        },
      },
    });
    const pending = h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_1 });
    await begun;
    h.clock.advance(181_000);
    const dismissed = await h.service.dismissInvitation(USER_A, CHAR_1, {});
    expect(dismissed.status).toBe('declined');
    const updatesBeforeRelease = h.updates.length;
    release();
    const final = await pending;
    expect(final.status).toBe('declined');
    expect(final.showInChatPrompt).toBe(false);
    expect(final.currentLetter).toBeNull();
    // 迟到任务被 CAS 与租约守卫拦下，不得补发误导同步通知
    expect(h.updates.length).toBe(updatesBeforeRelease);
  });

  it('P0 失败同键重放幂等与次数上限：重放相同失败 clientRequestId 不重跑，达 3 次上限禁止无限重试', async () => {
    const calls: string[] = [];
    const h = createHarness({
      writer: {
        writeAnnualLetter: async (input) => {
          calls.push(input.idempotencyKey);
          return { ok: false, error: 'output_guard_rejected' };
        },
      },
    });

    // 同一 clientRequestId 连续调用 2 次：第 2 次必须命中持久去重，仅调用写作器 1 次
    const fail1 = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_1 });
    const replay1 = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_1 });
    expect(fail1.status).toBe('failed');
    expect(fail1.failure?.retryable).toBe(true);
    expect(replay1.status).toBe('failed');
    expect(calls).toHaveLength(1);

    // 显式更换新 clientRequestId 重试第 2、第 3 次
    const fail2 = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_2 });
    expect(fail2.failure?.retryable).toBe(true);
    const oldReplay = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_1 });
    expect(oldReplay.failure?.retryable).toBe(true);
    expect(calls).toHaveLength(2);
    const fail3 = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_3 });
    expect(fail3.status).toBe('failed');
    expect(fail3.failure?.code).toBe('attempt_limit_reached');
    expect(fail3.failure?.retryable).toBe(false);
    expect(calls).toHaveLength(ANNUAL_LETTER_MAX_ATTEMPTS);

    // 第 4 次新请求键被硬上限阻断，不再触发模型调用
    const blocked4 = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_4 });
    expect(blocked4.status).toBe('failed');
    expect(blocked4.failure?.retryable).toBe(false);
    expect(calls).toHaveLength(ANNUAL_LETTER_MAX_ATTEMPTS);
  });

  it('重复点击幂等（不二次调用），标记已读后聊天页不再提醒', async () => {
    const h = createHarness();
    const first = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_1 });
    const second = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_2 });
    expect(first.status).toBe('ready');
    expect(second.status).toBe('ready');
    expect(second.currentLetter?.letterId).toBe(first.currentLetter?.letterId);
    expect(h.writeCalls).toHaveLength(1);
    expect(h.sealedAads[0]?.aad).toBe(`recap:annual-letter:2026:${CHAR_1}:${EPOCH_1}`);

    expect(first.showInChatPrompt).toBe(true);
    await h.service.markRead(USER_A, CHAR_1, first.currentLetter!.letterId);
    const afterRead = await h.service.getState(USER_A, CHAR_1);
    expect(afterRead.showInChatPrompt).toBe(false);
    expect(afterRead.currentLetter?.readAt).not.toBeNull();
  });

  it('失败后以新请求键显式重试成功（递增版本号），成功后落盘加密', async () => {
    let calls = 0;
    const h = createHarness({
      writer: {
        writeAnnualLetter: async (input) => {
          calls += 1;
          if (calls === 1) {
            return { ok: false, error: 'provider_unavailable', message: '暂时繁忙' };
          }
          return {
            ok: true,
            value: {
              characterName: '林知远',
              body: `阿澈：\n\n重试后的完整来信（${input.idempotencyKey}）。\n\n——林知远`,
              relationshipSpan: 'long',
              evidenceSummary: { activeDays: 20, monthCount: 5, fragmentCount: 18 },
              evidenceProvenance: {
                conversationId: CONV_1,
                messageIds: [MSG_1],
                memoryIds: [],
                episodeIds: [],
                citedRefIds: ['E1'],
              },
              modelKey: 'platform/content',
              chargedMicros: 0,
              usageRecordId: USAGE_1,
            },
          };
        },
      },
    });

    const failed = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_1 });
    expect(failed.status).toBe('failed');
    expect(failed.failure?.code).toBe('provider_unavailable');
    expect(failed.failure?.retryable).toBe(true);

    const retried = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_2 });
    expect(retried.status).toBe('ready');
    expect(retried.currentLetter?.body).toContain(':v2');
    expect(calls).toBe(2);
  });

  it('P0 撤销后再次校验：生成中撤回拒绝落盘；历史阅读/预览前证据失效或查询异常均保守阻断，撤回事件同步清除', async () => {
    let evidenceState: 'valid' | 'revoked' | 'error' = 'valid';
    const h = createHarness({
      writer: {
        writeAnnualLetter: async () => {
          // 模拟生成过程中用户撤回了支撑消息
          evidenceState = 'revoked';
          return {
            ok: true,
            value: {
              characterName: '林知远',
              body: '阿澈：\n\n这是一封依据刚撤回消息生成的信。\n\n——林知远',
              relationshipSpan: 'long',
              evidenceSummary: { activeDays: 10, monthCount: 2, fragmentCount: 6 },
              evidenceProvenance: {
                conversationId: CONV_1,
                messageIds: [MSG_1],
                memoryIds: [],
                episodeIds: [],
                citedRefIds: ['E1'],
              },
              modelKey: 'platform/content',
              chargedMicros: 0,
              usageRecordId: USAGE_1,
            },
          };
        },
        verifyEvidence: async () =>
          evidenceState === 'valid'
            ? { status: 'valid' }
            : { status: evidenceState, reason: 'mock_change' },
      },
    });

    // 1. 生成中证据被撤回 -> 落盘前重检拦截，不存为 ready
    const blockedSave = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_1 });
    expect(blockedSave.status).toBe('failed');
    expect(blockedSave.failure?.code).toBe('evidence_revoked');
    expect(blockedSave.currentLetter).toBeNull();
    expect(blockedSave.pastLetters).toHaveLength(0);

    // 2. 正常生成一封信后，模拟查询暂态异常（error）与后续撤回（revoked）
    let mode: 'valid' | 'revoked' | 'error' = 'valid';
    const h2 = createHarness({
      writer: {
        verifyEvidence: async () =>
          mode === 'valid' ? { status: 'valid' } : { status: mode, reason: 'post_gen_check' },
      },
    });
    const ok = await h2.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_1 });
    const letterId = ok.currentLetter!.letterId;

    // 核验查询失败 -> 保守隐藏正文与历史预览，不销毁行也不暴露未核验内容
    mode = 'error';
    const onErrorState = await h2.service.getState(USER_A, CHAR_1);
    expect(onErrorState.currentLetter).toBeNull();
    expect(onErrorState.pastLetters).toHaveLength(0);
    expect(onErrorState.status).toBe('unavailable');
    await expect(h2.service.getLetter(USER_A, CHAR_1, letterId)).rejects.toMatchObject({
      code: 'service_unavailable',
    });

    // 恢复正常可读
    mode = 'valid';
    expect((await h2.service.getLetter(USER_A, CHAR_1, letterId)).letterId).toBe(letterId);

    // 证据被撤回 -> 历史预览与正文立刻隐藏并同步清除失效行
    mode = 'revoked';
    const afterRevoked = await h2.service.getState(USER_A, CHAR_1);
    expect(afterRevoked.currentLetter).toBeNull();
    expect(afterRevoked.pastLetters).toHaveLength(0);
    await expect(h2.service.getLetter(USER_A, CHAR_1, letterId)).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(h2.db.rows.size).toBe(0);

    // 3. chat.message_recalled 事件处理直接同步失效引用该消息的已生成来信
    mode = 'valid';
    await h2.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_2 });
    expect(h2.db.rows.size).toBe(1);
    const invalidated = await h2.service.invalidateOnMessageRecalled(CONV_1, MSG_1);
    expect(invalidated).toBe(1);
    expect(h2.db.rows.size).toBe(0);
  });

  it('同一用户同一角色严格隔离，往年历史与次年新信互不覆盖', async () => {
    const h = createHarness();
    const res2026 = await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_1 });
    const id2026 = res2026.currentLetter!.letterId;

    await expect(h.service.getLetter(USER_B, CHAR_1, id2026)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(h.service.getLetter(USER_A, CHAR_2, id2026)).rejects.toMatchObject({
      code: 'not_found',
    });
    const char2State = await h.service.getState(USER_A, CHAR_2);
    expect(char2State.status).toBe('invited');
    expect(char2State.pastLetters).toHaveLength(0);

    h.clock.set('2027-12-27T10:00:00+08:00');
    const state2027 = await h.service.getState(USER_A, CHAR_1);
    expect(state2027.targetYear).toBe(2027);
    expect(state2027.status).toBe('invited');
    expect(state2027.pastLetters.map((item) => item.year)).toEqual([2026]);
  });

  it('重置角色仅清理该角色来信；用户注销经 RecapService 统一清完年报与年度来信', async () => {
    const h = createHarness();
    await h.service.requestLetter(USER_A, CHAR_1, { clientRequestId: REQ_1 });
    await h.service.requestLetter(USER_A, CHAR_2, { clientRequestId: REQ_2 });
    expect(await h.service.countUserData(USER_A)).toBe(2);

    expect(await h.service.purgeCharacterForUser(USER_A, CHAR_1)).toBe(1);
    expect(await h.service.countUserData(USER_A)).toBe(1);

    const recapService = Object.create(RecapService.prototype) as RecapService;
    Object.assign(recapService, {
      db: {
        query: async (sql: string) =>
          sql.includes('SELECT count')
            ? { rows: [{ n: 1 }], rowCount: 1 }
            : { rows: [], rowCount: 1 },
      },
      annualLetters: h.service,
    });
    expect(await recapService.countUserData(USER_A)).toBe(2);
    expect(await recapService.purgeUser(USER_A)).toBe(2);
    expect(await h.service.countUserData(USER_A)).toBe(0);
  });
});
