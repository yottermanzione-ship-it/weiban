import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type {
  CharacterForRuntime,
  CharacterReadPort,
  PolicyPort,
  ContactsReadPort,
  IdentityAccountStatusPort,
  IdentityReadPort,
  ModelGatewayPort,
  PublicUpdateReadPort,
} from '@weiban/contracts';
import {
  Database,
  TestClock,
  newId,
  type JobQueue,
  type EnvelopeCrypto,
} from '../src/platform/index.js';

import { SimulationService, ReplyPlanStore } from '../src/modules/ai-runtime/testing.js';
import {
  describeDb,
  resetTestDatabase,
  roundTripMigration,
  requireTestDatabaseUrl,
} from './support/db.js';

describeDb('T-051 推演真实PG：迁移、预算、幂等、活跃与迟到注销', () => {
  let db: Database;
  let service: SimulationService;
  let active = true;
  let epoch = 'relationship-1';
  const userId = newId();
  const characterId = newId();
  const clock = new TestClock('2026-10-09T10:00:00Z');
  const jobs = { send: vi.fn().mockResolvedValue(newId()) } as unknown as JobQueue;
  const accounts: IdentityAccountStatusPort = {
    getAccountStatus: async () => (active ? 'active' : 'deleting'),
  };
  const contacts: ContactsReadPort = {
    getActiveContactEpoch: async () => ({ version: epoch, acceptAfter: '2026-10-01T00:00:00Z' }),
    getActiveContact: async () => null,
    listActiveRecipients: async () => [],
    listActiveContacts: async () => [],
    getPendingGreeting: async () => null,
  };
  const generate = vi.fn<ModelGatewayPort['generateText']>();
  const publicFacts = vi.fn<PublicUpdateReadPort['listEffective']>();
  const role = {
    profile: { characterId, name: '日常测试演员', kind: 'preset' },
    card: null,
    legacyCard: { core_persona: '一位热爱舞台的演员，空闲时喜欢画画。', soul_personality: '直爽' },
    userSupplement: '喜欢在私人世界里练毛笔字',
    personaVersion: 1,
  } as unknown as CharacterForRuntime;
  const getRole = vi.fn<CharacterReadPort['getForRuntime']>();
  const characters = { getForRuntime: getRole } as unknown as CharacterReadPort;
  const policy = {
    getCharacterPolicy: async () => ({
      characterId,
      isRealPerson: true,
      isMinor: false,
      romanceAllowed: false,
    }),
  } as unknown as PolicyPort;
  const gateway: ModelGatewayPort = {
    generateText: generate,
    getModelStatus: async () => {
      throw new Error('unused');
    },
  };
  const output = (n = 3) =>
    JSON.stringify({
      characterId,
      events: Array.from({ length: n }, (_, i) => ({ kind: 'work', summary: `日常事件${i}` })),
      overallMood: 'happy',
    });
  const result = (text = output()) => ({
    ok: true as const,
    value: {
      text,
      modelKey: 'test/model',
      usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, estimated: false },
      chargedMicros: 1,
      latencyMs: 1,
      usageRecordId: newId(),
    },
  });

  beforeAll(async () => {
    await resetTestDatabase();
    db = new Database({ url: requireTestDatabaseUrl() });
    const identity = { getLastActiveAt: async () => null } as unknown as IdentityReadPort;
    service = new SimulationService(
      db,
      clock,
      jobs,
      gateway,
      accounts,
      identity,
      contacts,
      characters,
      policy,
      undefined,
      { listEffective: publicFacts },
    );
  });
  afterAll(async () => {
    await db?.close();
  });
  beforeEach(async () => {
    await db.query(
      'TRUNCATE ai_runtime.simulation_states, ai_runtime.daily_events, ai_runtime.mood_states',
    );
    active = true;
    epoch = 'relationship-1';
    clock.set('2026-10-09T10:00:00Z');
    generate.mockReset().mockResolvedValue(result());
    publicFacts.mockReset().mockResolvedValue([]);
    getRole.mockReset().mockResolvedValue(role);
    jobs.send = vi.fn().mockResolvedValue(newId());
    await db.transaction((tx) => service.markActive(tx, userId, characterId));
  });

  it('迁移已登记，实际回滚再执行后三张表可用', async () => {
    await roundTripMigration('0019_simulation_engine');
    expect(
      (await db.query("SELECT to_regclass('ai_runtime.daily_events') AS name")).rows[0],
    ).toEqual({ name: 'ai_runtime.daily_events' });
  });

  it('日报调度与生成走后台网关，同日重跑不重复事件或模型调用', async () => {
    await service.runDailySimulations();
    expect(jobs.send).toHaveBeenCalledWith(
      'ai.simulate_character',
      { userId, characterId },
      expect.anything(),
    );
    await service.simulateCharacter(userId, characterId);
    await service.simulateCharacter(userId, characterId);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: 'simulation',
        modelRole: 'background',
        countAsBackground: true,
      }),
    );
    expect(await service.getDailyEvents(userId, characterId, '2026-10-09')).toHaveLength(3);
    expect(await service.getCurrentMood(userId, characterId)).toBe('happy');
  });

  it('余额/后台预算不足静默暂停，恢复预算后可继续', async () => {
    generate.mockResolvedValueOnce({ ok: false, error: 'budget_exceeded' });
    await service.simulateCharacter(userId, characterId);
    expect(await service.getDailyEvents(userId, characterId, '2026-10-09')).toEqual([]);
    expect(
      (await db.query('SELECT paused_reason FROM ai_runtime.simulation_states')).rows[0],
    ).toEqual({ paused_reason: 'budget_exceeded' });
    await service.simulateCharacter(userId, characterId);
    expect(await service.getDailyEvents(userId, characterId, '2026-10-09')).toHaveLength(3);
  });

  it('生成请求实际包含对应用户可见的角色身份与旧卡人设，不让模型猜自己是谁', async () => {
    await service.simulateCharacter(userId, characterId);
    expect(getRole).toHaveBeenCalledWith(userId, characterId);
    const request = generate.mock.calls[0]![0];
    const text = request.messages.map((message) => message.content).join('\n');
    expect(text).toContain('日常测试演员');
    expect(text).toContain('热爱舞台');
    expect(text).toContain('毛笔字');
    expect(text).toContain(characterId);
    expect(request.messages[0]?.role).toBe('system');
  });

  it('已公布的未来活动只作预告，不声称人工审核或真人已参加，也不将链接传给模型', async () => {
    publicFacts.mockResolvedValueOnce([
      {
        updateId: newId(),
        characterId,
        kind: 'event',
        phase: 'recent',
        startDate: '2026-10-21',
        endDate: null,
        effectiveDate: '2026-10-08',
        content: '舞台剧《远行》主创交流会。',
        sourceUrl: 'https://example.org/synthetic-secret-test',
      },
    ]);
    await service.simulateCharacter(userId, characterId);
    const text = generate.mock.calls[0]![0].messages.map((x) => x.content).join('\n');
    expect(text).toContain('预告，尚未发生');
    expect(text).toContain('舞台剧《远行》主创交流会');
    expect(text).not.toContain('管理员审核过');
    expect(text).not.toContain('example.org');
  });

  it('角色资料缺失时不调用模型，也不写入无主语日常', async () => {
    getRole.mockResolvedValue(null);
    await service.simulateCharacter(userId, characterId);
    expect(generate).not.toHaveBeenCalled();
    expect(await service.getDailyEvents(userId, characterId, '2026-10-09')).toEqual([]);
  });

  it('角色编号错配、没有人设正文时都不生成', async () => {
    getRole.mockResolvedValueOnce({ ...role, profile: { ...role.profile, characterId: newId() } });
    await service.simulateCharacter(userId, characterId);
    getRole.mockResolvedValueOnce({ ...role, legacyCard: { core_persona: '  ' } });
    await service.simulateCharacter(userId, characterId);
    expect(generate).not.toHaveBeenCalled();
  });

  it('结果缺少或错配角色编号，不把模型的无归属结果写进该角色', async () => {
    const wrong = JSON.parse(output());
    wrong.characterId = newId();
    generate.mockResolvedValueOnce(result(JSON.stringify(wrong)));
    await service.simulateCharacter(userId, characterId);
    delete wrong.characterId;
    generate.mockResolvedValueOnce(result(JSON.stringify(wrong)));
    await service.simulateCharacter(userId, characterId);
    expect(await service.getDailyEvents(userId, characterId, '2026-10-09')).toEqual([]);
  });

  it('日常生成仍拦不允许的真人恋情，失败不保存部分事件', async () => {
    const bad = JSON.parse(output());
    bad.events[1].detail = '我和某人正在交往';
    generate.mockResolvedValue(result(JSON.stringify(bad)));
    await service.simulateCharacter(userId, characterId);
    expect(await service.getDailyEvents(userId, characterId, '2026-10-09')).toEqual([]);
  });

  it('新卡职业与日常素材进入请求，程序员角色的正常编程活动不会被一刀切禁止', async () => {
    const developer = {
      ...role,
      legacyCard: null,
      card: {
        data: {
          persona: { summary: '一位软件工程师', personality: '耐心' },
          speech: { tone: '自然' },
          profileExtra: { occupation: '程序员' },
          simulation: {
            dailyActivities: ['维护个人开源项目'],
            placeTypes: ['图书馆'],
            hobbies: ['骑车'],
          },
        },
      },
    } as unknown as CharacterForRuntime;
    getRole.mockResolvedValue(developer);
    const coding = JSON.parse(output());
    coding.events[0].summary = '上午为自己的开源项目调试代码';
    generate.mockResolvedValue(result(JSON.stringify(coding)));
    await service.simulateCharacter(userId, characterId);
    const prompt = generate.mock.calls[0]![0].messages.map((m) => m.content).join('\n');
    for (const text of ['软件工程师', '程序员', '维护个人开源项目', '图书馆', '骑车'])
      expect(prompt).toContain(text);
    expect(await service.getDailyEvents(userId, characterId, '2026-10-09')).toHaveLength(3);
  });

  it('P-17七天不活跃停止生成，活跃更新后恢复', async () => {
    clock.advance(7 * 86400_000);
    await service.simulateCharacter(userId, characterId);
    expect(generate).not.toHaveBeenCalled();
    await db.transaction((tx) => service.markActive(tx, userId, characterId));
    await service.simulateCharacter(userId, characterId);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it.each([2, 7])('P-15范围外的%s条事件不入库', async (n) => {
    generate.mockResolvedValue(result(output(n)));
    await service.simulateCharacter(userId, characterId);
    expect(await service.getDailyEvents(userId, characterId, '2026-10-09')).toEqual([]);
    expect(await service.getCurrentMood(userId, characterId)).toBe('neutral');
  });

  it('关系恢复期间迟到生成不能写入新关系', async () => {
    generate.mockImplementation(async () => {
      epoch = 'relationship-2';
      return result();
    });
    await service.simulateCharacter(userId, characterId);
    expect(await service.getDailyEvents(userId, characterId, '2026-10-09')).toEqual([]);
  });

  it('注销清理包含全部推演数据，迟到生成不能复原', async () => {
    const store = new ReplyPlanStore(db, clock, {} as EnvelopeCrypto, jobs, accounts);
    await service.simulateCharacter(userId, characterId);
    expect(await store.countUserData(userId)).toBe(5);
    expect(await store.purgeUser(userId)).toBe(5);
    expect(await store.countUserData(userId)).toBe(0);
    await db.transaction((tx) => service.markActive(tx, userId, characterId));
    generate.mockImplementation(async () => {
      active = false;
      await store.purgeUser(userId);
      return result();
    });
    await service.simulateCharacter(userId, characterId);
    expect(await store.countUserData(userId)).toBe(0);
  });
});
