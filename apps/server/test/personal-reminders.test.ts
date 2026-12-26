import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type {
  IdentityReadPort,
  NotificationSettings,
  PeriodContext,
  Profile,
} from '@weiban/contracts';
import { AppModule } from '../src/app.module.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import {
  PlayAiService,
  HealthCareService,
  ProactiveSchedulerService,
  ReplyPlanStore,
  healthCareLedger,
  proactivePlans,
  simulationStates,
  reminderStatus,
  recentEnough,
  PERSONAL_REMINDER_WINDOW,
  localParts,
  isBirthday,
} from '../src/modules/ai-runtime/testing.js';
import { TestClock, newId } from '../src/platform/index.js';
import { describeDb, resetTestDatabase } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';

describeDb('个人提醒 · 真实排期和隔离账本', () => {
  let mod: Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>>;
  let service: ProactiveSchedulerService,
    health: HealthCareService,
    play: PlayAiService,
    store: ReplyPlanStore,
    userId: string;
  const zone = 'Asia/Shanghai',
    date = '2026-12-22';
  const clock = new TestClock('2026-12-22T04:00:00Z');
  const one = newId(),
    two = newId(),
    off = newId();
  const limits = { enabled: false, start: '23:00', end: '08:00' };
  const notification = (patch: Partial<NotificationSettings> = {}) =>
    ({ proactiveMessagesEnabled: true, doNotDisturb: limits, ...patch }) as NotificationSettings;
  const idMock = (age: number, patch: Partial<NotificationSettings> = {}) =>
    ({
      getLastActiveAt: async () => new Date(clock.nowMs() - age).toISOString(),
      getNotificationSettings: async () => notification(patch),
      getProfile: async () => ({ timeZone: zone, birthday: '2000-12-22' }) as Profile,
    }) satisfies IdentityReadPort;
  const bind = (age = 0, patch: Partial<NotificationSettings> = {}) => {
    const original = service['identity'],
      m = idMock(age, patch);
    vi.spyOn(original, 'getLastActiveAt').mockImplementation(m.getLastActiveAt);
    vi.spyOn(original, 'getNotificationSettings').mockImplementation(m.getNotificationSettings);
    vi.spyOn(original, 'getProfile').mockImplementation(m.getProfile);
  };
  const rows = () =>
    store.db.db.select().from(proactivePlans).where(eq(proactivePlans.userId, userId));
  beforeAll(async () => {
    await resetTestDatabase();
    mod = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config: testConfig({ APP_ROLE: 'web' }),
          clock,
          logger: captureLogger().logger,
          kekRing: testKekRing().ring,
          background: false,
        }),
      ],
    }).compile();
    userId = await mod.get(IdentityCommands).createAdmin('birthday_fixture', 'test only password');
    store = mod.get(ReplyPlanStore);
    service = mod.get(ProactiveSchedulerService);
    health = mod.get(HealthCareService);
    play = mod.get(PlayAiService);
  }, 90000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await store.db.db.delete(proactivePlans).where(eq(proactivePlans.userId, userId));
  });
  afterAll(async () => {
    await mod?.close();
  });
  it('三十天临界值、时区、关闭、跨夜免打扰和活跃时间读失败', async () => {
    expect(
      recentEnough(new Date(clock.nowMs() - PERSONAL_REMINDER_WINDOW).toISOString(), clock.now()),
    ).toBe(true);
    expect(recentEnough(null, clock.now())).toBe(false);
    expect(recentEnough('bad-input', clock.now())).toBe(false);
    const check = (identity: IdentityReadPort, now = clock.now()) =>
      reminderStatus(identity, store.db, userId, zone, now);
    expect(await check(idMock(PERSONAL_REMINDER_WINDOW + 1))).toBe('inactive');
    expect(await check(idMock(0, { proactiveMessagesEnabled: false }))).toBe('disabled');
    const quiet = idMock(0, { doNotDisturb: { ...limits, enabled: true } });
    expect(await check(quiet, new Date('2026-12-22T15:00:00Z'))).toBe('quiet');
    expect(await check(quiet, new Date('2026-12-23T00:00:00Z'))).toBe('allowed');
    expect(
      await check({
        ...idMock(0),
        getLastActiveAt: async () => {
          throw Error('unavailable');
        },
      }),
    ).toBe('unknown');
    expect(isBirthday('1997-12-23', localParts(new Date('2026-12-22T16:01:00Z'), zone).date)).toBe(
      true,
    );
    expect(isBirthday(null, date)).toBe(false);
    expect(isBirthday('2004-02-29', '2026-02-28')).toBe(false);
    await store.db.db.insert(simulationStates).values({
      id: newId(),
      userId,
      characterId: one,
      lastActiveAt: clock.now(),
      updatedAt: clock.now(),
    });
    try {
      expect(await check(idMock(34 * 86400000))).toBe('allowed');
    } finally {
      await store.db.db.delete(simulationStates).where(eq(simulationStates.userId, userId));
    }
  });
  it('生日逐好友入队，每人一次，个人关闭和重复调度均不重复写；不发真实消息', async () => {
    bind();
    vi.spyOn(service['ecology'], 'isActive').mockResolvedValue(true);
    vi.spyOn(service['settings'], 'get').mockImplementation(
      async (_u, c) => ({ proactiveMessages: c !== off }) as never,
    );
    const contacts = [one, two, off].map((characterId) => ({
      characterId,
      conversationId: newId(),
    }));
    vi.spyOn(service['contacts'], 'listActiveContacts').mockResolvedValue(contacts as never);
    vi.spyOn(
      service as unknown as { collectCandidates(): Promise<void> },
      'collectCandidates',
    ).mockResolvedValue();
    vi.spyOn(
      service as unknown as { processDue(): Promise<void> },
      'processDue',
    ).mockResolvedValue();
    await service.runForUser(userId);
    await service.runForUser(userId);
    const plans = await rows();
    expect(plans.map((p) => p.characterId).sort()).toEqual([one, two].sort());
    expect(
      plans.every(
        (p) => p.sourceRef === 'birthday:' + date && p.reason === 'anniversary' && p.isHoliday,
      ),
    ).toBe(true);
  });
  it('人已静默时不创建生日、周年信和健康排期，已排的经期任务也不能触发生成', async () => {
    bind(31 * 86400000);
    vi.spyOn(service['ecology'], 'isActive').mockResolvedValue(true);
    vi.spyOn(service['contacts'], 'getActiveContact').mockResolvedValue({
      conversationId: newId(),
    } as never);
    vi.spyOn(service['contacts'], 'listActiveContacts').mockResolvedValue([
      { characterId: one, conversationId: newId() },
    ] as never);
    vi.spyOn(
      service as unknown as { collectCandidates(): Promise<void> },
      'collectCandidates',
    ).mockResolvedValue();
    const generate = vi
      .spyOn(health['gateway'], 'generateText')
      .mockRejectedValue(new Error('no external provider'));
    await service.runForUser(userId);
    await play.onAnniversaryReached({
      userId,
      characterId: one,
      anniversaryId: newId(),
      kind: 'custom',
      daysKnown: 20,
      date,
    });
    expect((await health.checkUser(userId)).sent).toBe(false);
    expect(
      await health.sendPlanned({
        userId,
        characterId: one,
        localDate: date,
        perCharacterLimit: 3,
        sourceRef: 'care:test:1:' + date,
        planId: newId(),
      }),
    ).toMatchObject({ ok: false, reason: 'reminder_inactive' });
    expect(await rows()).toHaveLength(0);
    expect(generate).not.toHaveBeenCalled();
  });
  it('纪念日同源键重复事件合并为一封信，免打扰期间不调用模型', async () => {
    bind(0, { doNotDisturb: { enabled: true, start: '10:00', end: '13:00' } });
    vi.spyOn(play['contacts'], 'getActiveContact').mockResolvedValue({
      conversationId: newId(),
    } as never);
    const event = {
      userId,
      characterId: one,
      anniversaryId: newId(),
      kind: 'custom' as const,
      daysKnown: 30,
      date,
    };
    await play.onAnniversaryReached(event);
    await play.onAnniversaryReached(event);
    expect(await rows()).toHaveLength(1);
    const sender = vi.spyOn(play, 'sendAnniversaryLetter').mockRejectedValue(new Error('quiet'));
    vi.spyOn(service['ecology'], 'isActive').mockResolvedValue(true);
    vi.spyOn(service['contacts'], 'listActiveContacts').mockResolvedValue([
      { characterId: one, conversationId: newId() },
    ] as never);
    vi.spyOn(
      service as unknown as { collectCandidates(): Promise<void> },
      'collectCandidates',
    ).mockResolvedValue();
    await service.runForUser(userId);
    expect(sender).not.toHaveBeenCalled();
    expect((await rows())[0]?.status).toBe('planned');
  });
  it.each(['总开关', '主动消息', '单个好友', '不变'] as const)(
    '纪念信生成期间更改生态设置（%s），寄出时按最新权限重新核对',
    async (change) => {
      bind();
      const ecology = service['ecology'];
      const characterId = newId();
      const contact = { characterId, conversationId: newId() };
      vi.spyOn(ecology['membership'], 'isProPlus').mockResolvedValue(true);
      vi.spyOn(ecology['contacts'], 'listActiveContacts').mockResolvedValue([contact] as never);
      vi.spyOn(ecology['contacts'], 'getActiveContactEpoch').mockResolvedValue({
        version: 1,
      } as never);
      vi.spyOn(ecology['media'], 'isServiceEnabled').mockResolvedValue(false);
      vi.spyOn(play['settings']['contacts'], 'getActiveContact').mockResolvedValue(
        contact as never,
      );
      vi.spyOn(play['settings'], 'get').mockResolvedValue({ proactiveMessages: true } as never);
      await ecology.update(userId, { enabled: true, actions: [{ key: 'message', enabled: true }] });
      await ecology.setCharacter(userId, characterId, true);
      expect(await ecology.isActive(userId, characterId, 'message')).toBe(true);
      const generator = play as unknown as {
        target(): Promise<unknown>;
        todayContext(): Promise<string>;
        guardOk(): boolean;
        generate(): Promise<{ ok: true; text: string }>;
      };
      vi.spyOn(generator, 'target').mockResolvedValue({ userId, ...contact, timeZone: zone });
      vi.spyOn(generator, 'todayContext').mockResolvedValue('');
      vi.spyOn(generator, 'guardOk').mockReturnValue(true);
      const generate = vi.spyOn(generator, 'generate').mockImplementation(async () => {
        if (change === '总开关') await ecology.update(userId, { enabled: false });
        if (change === '主动消息')
          await ecology.update(userId, { actions: [{ key: 'message', enabled: false }] });
        if (change === '单个好友') await ecology.setCharacter(userId, characterId, false);
        return { ok: true, text: '合成纪念信' };
      });
      const quota = vi.spyOn(play['quota'], 'recordSent').mockResolvedValue(undefined as never);
      const letterId = newId();
      const send = vi
        .spyOn(play['playAgent'], 'sendCharacterLetter')
        .mockResolvedValue({ ok: true, value: { letterId } } as never);
      const result = await play.sendAnniversaryLetter({
        userId,
        characterId,
        planId: newId(),
        sourceRef: 'play_letter_anniv:' + newId() + ':' + date,
        localDate: date,
        perCharacterLimit: 3,
      });
      expect(generate).toHaveBeenCalledTimes(1);
      const allowed = change === '不变';
      expect(await ecology.isActive(userId, characterId, 'message')).toBe(allowed);
      expect(quota).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(send).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(result).toEqual(
        allowed ? { ok: true, messageId: letterId } : { ok: false, reason: 'reminder_inactive' },
      );
    },
  );
  it('生成后撤回分享不落消息，恢复后可重试但一个名额只发给原好友一次', async () => {
    bind();
    const context = {
      cycleKey: 'carefixture',
      inPeriod: false,
      predictedNextStart: '2026-12-23',
    } as PeriodContext;
    const input = {
      userId,
      characterId: one,
      localDate: date,
      perCharacterLimit: 3,
      sourceRef: 'care:carefixture:1:' + date,
      planId: newId(),
    };
    const conversationId = newId(),
      messageId = newId();
    const read = vi
      .spyOn(health['health'], 'getPeriodContext')
      .mockResolvedValue(context)
      .mockResolvedValueOnce(context)
      .mockResolvedValueOnce(null);
    vi.spyOn(health['contacts'], 'getActiveContact').mockResolvedValue({ conversationId } as never);
    vi.spyOn(health['settings'], 'get').mockResolvedValue({ proactiveMessages: true } as never);
    vi.spyOn(health['settings'], 'reminderEnabled').mockResolvedValue(true);
    if (health['ecology']) vi.spyOn(health['ecology'], 'isActive').mockResolvedValue(true);
    vi.spyOn(health['chat'], 'getConversation').mockResolvedValue({
      conversationId,
      type: 'direct',
      participants: [{ kind: 'character', refId: one, participantId: newId() }],
    } as never);
    vi.spyOn(health['characters'], 'getForRuntime').mockResolvedValue({
      personaVersion: 1,
    } as never);
    vi.spyOn(health['policy'], 'getCharacterPolicy').mockResolvedValue({
      isMinor: false,
      romanceAllowed: false,
    } as never);
    vi.spyOn(health['gateway'], 'generateText').mockResolvedValue({
      ok: true,
      value: { text: '早点休息' },
    } as never);
    const post = vi
      .spyOn(health['writer'], 'postMessage')
      .mockResolvedValue({ ok: true, value: { messageId } } as never);
    if (health['proactive'])
      vi.spyOn(health['proactive'], 'recordSent').mockResolvedValue(undefined as never);
    expect(await health.sendPlanned(input)).toEqual({ ok: false, reason: 'no_longer_due' });
    expect(read.mock.calls[1]?.[1]).toBeDefined();
    expect(post).not.toHaveBeenCalled();
    expect(await health.sendPlanned(input)).toEqual({ ok: true, messageId });
    expect(await health.sendPlanned(input)).toEqual({ ok: false, reason: 'already_sent' });
    expect(await health.sendPlanned({ ...input, characterId: two })).toEqual({
      ok: false,
      reason: 'cycle_already_assigned',
    });
    expect(post).toHaveBeenCalledTimes(1);
  });
  it('只有授权且允许主动消息的好友可参与，同周期同一位，下周期换人', async () => {
    bind();
    const state = {
      cycleKey: 'newcycle',
      inPeriod: false,
      predictedNextStart: '2026-12-23',
    } as PeriodContext;
    vi.spyOn(health['health'], 'getAuthorizedCharacters').mockResolvedValue([one, two, off]);
    vi.spyOn(health['health'], 'getPeriodContext').mockResolvedValue(state);
    vi.spyOn(health['contacts'], 'getActiveContact').mockResolvedValue({
      conversationId: newId(),
    } as never);
    vi.spyOn(health['settings'], 'get').mockImplementation(
      async (_u, c) => ({ proactiveMessages: c !== off }) as never,
    );
    vi.spyOn(health['chat'], 'getConversation').mockResolvedValue({
      type: 'direct',
      updatedAt: clock.now().toISOString(),
    } as never);
    if (health['ecology']) vi.spyOn(health['ecology'], 'isActive').mockResolvedValue(true);
    if (health['familiarity'])
      vi.spyOn(health['familiarity'], 'getFamiliarityPoints').mockImplementation(async (_u, c) =>
        c === one ? 80 : 0,
      );
    await store.db.db
      .insert(healthCareLedger)
      .values({ userId, characterId: one, cycleKey: 'past', slot: 'pre_period' });
    expect(await health.pickCharacter(userId)).toBe(two);
    await store.db.db
      .insert(healthCareLedger)
      .values({ userId, characterId: one, cycleKey: state.cycleKey, slot: 'pre_period' });
    expect(await health.pickCharacter(userId)).toBe(one);
    vi.mocked(health['health'].getAuthorizedCharacters).mockResolvedValue([two]);
    expect(await health.pickCharacter(userId)).toBeNull();
    vi.mocked(health['health'].getAuthorizedCharacters).mockResolvedValue([]);
    expect(await health.pickCharacter(userId)).toBeNull();
  });
});
