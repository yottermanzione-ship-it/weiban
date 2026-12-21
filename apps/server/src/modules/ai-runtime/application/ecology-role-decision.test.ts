import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EcologyActionKey } from '@weiban/contracts';
import {
  DEFAULT_ECOLOGY_CONFIG,
  MIN_WAKE_CONFIDENCE,
  gateKeyForRunKind,
  filterWakeAnswers,
  wakeQuestion,
  resolveEcologyConflicts,
} from '../domain/ecology.js';
import type { EcologyRunKind } from '../domain/ecology-counters.js';
import { EcologyService } from './ecology.js';

const USER = '00000000-0000-4000-8000-000000000001';
const CHAR = '00000000-0000-4000-8000-000000000002';
const CONV = '00000000-0000-4000-8000-000000000003';

const answer = (questionId: string, choice: 'act' | 'defer', confidence: number) => ({
  questionId,
  choice,
  confidence,
});
describe('固定候选的判断解读（纯规则）', () => {
  it('每题独立：act 且把握达标才通过；defer、低把握、非法值分别归类', () => {
    const v = filterWakeAnswers(
      ['message', 'voice', 'nudge', 'status'],
      [
        answer('message', 'act', 0.9),
        answer('voice', 'act', MIN_WAKE_CONFIDENCE - 0.01),
        answer('nudge', 'defer', 0.99),
        { questionId: 'status', choice: 'maybe', confidence: 0.9 },
      ],
    );
    expect(v.approved).toEqual([{ action: 'message', confidence: 0.9 }]);
    expect(v.lowConfidence).toEqual(['voice']);
    expect(v.declined).toEqual(['nudge']);
    expect(v.invalid).toEqual(['status']);
  });

  it('陌生 ID 忽略；重复 ID、缺答案、把握越界都不做', () => {
    // greeting 是并入 message 的内部 kind（2026-11-02 清理），仍可作候选样本。
    const candidates: EcologyRunKind[] = ['message', 'greeting', 'status'];
    const v = filterWakeAnswers(candidates, [
      answer('message', 'act', 0.9),
      answer('message', 'act', 0.9),
      answer('call_user', 'act', 1),
      { questionId: 'status', choice: 'act', confidence: 1.5 },
    ]);
    expect(v.approved).toEqual([]);
    expect(v.unknownIds).toBe(1);
    expect(v.invalid.sort()).toEqual(['greeting', 'message', 'status']);
  });

  it('角色判断后排除互斥动作，早安晚安与主动消息同轮只做一个', () => {
    expect(gateKeyForRunKind('greeting')).toBe('message');
    expect(gateKeyForRunKind('care_anniversary')).toBe('message');
    expect(wakeQuestion('greeting')).toContain('早安 / 晚安');
    expect(wakeQuestion('care_anniversary')).toContain('生日、纪念日、约定的日子');
    const r = resolveEcologyConflicts(
      [
        { action: 'message', confidence: 0.8 },
        { action: 'greeting', confidence: 0.8 },
      ],
      2,
    );
    expect(r.selected).toEqual(['greeting']);
    expect(r.dropped).toEqual(['message']);
  });

  it('看宠物邀请与普通主动消息互斥', () => {
    expect(gateKeyForRunKind('play_pet')).toBe('play_pet');
    expect(wakeQuestion('play_pet')).toContain('共同领养');
    const r = resolveEcologyConflicts(
      [
        { action: 'play_pet', confidence: 0.9 },
        { action: 'message', confidence: 0.8 },
      ],
      2,
    );
    expect(r.selected).toEqual(['play_pet']);
    expect(r.dropped).toEqual(['message']);
  });

  it('程序排冲突：同轮只发一条聊天、状态签名二选一、微博同步与转发二选一，总数受上限', () => {
    const r = resolveEcologyConflicts(
      [
        { action: 'nudge', confidence: 0.95 },
        { action: 'message', confidence: 0.9 },
        { action: 'signature', confidence: 0.8 },
        { action: 'status', confidence: 0.85 },
        { action: 'weibo_sync', confidence: 0.7 },
      ],
      2,
    );
    expect(r.selected).toEqual(['nudge', 'status']);
    expect(r.dropped).toEqual(['message', 'signature', 'weibo_sync']);
    const tie = resolveEcologyConflicts(
      [
        { action: 'message', confidence: 0.8 },
        { action: 'care_follow_up', confidence: 0.8 },
      ],
      2,
    );
    expect(tie.selected).toEqual(['care_follow_up']);
  });
});

type Request = import('@weiban/contracts').GenerateTextInput;
const MODEL = 'fixture/selected-chat';
const testRun = {
  id: 'run-1',
  userId: USER,
  characterId: CHAR,
  localDate: '2026-12-04',
};
function fixture(
  tools: EcologyActionKey[],
  response:
    | string
    | {
        error: 'insufficient_balance' | 'provider_unavailable' | 'model_not_allowed';
        message?: string;
      }
    | 'hang',
  options: {
    privateMode?: boolean;
    insufficient?: boolean;
    relationshipEpoch?: string;
    recordOutcome?: (outcome: unknown) => Promise<void>;
  } = {},
) {
  const finish = vi.fn().mockResolvedValue(undefined);
  const generateText = vi.fn(async (_input: Request) => {
    if (response === 'hang') return new Promise(() => undefined);
    if (typeof response === 'object') return { ok: false, ...response };
    return {
      ok: true,
      value: { text: response, usageRecordId: 'receipt', chargedMicros: 28, modelKey: MODEL },
    };
  });
  const pause = vi.fn().mockResolvedValue(undefined);
  const perform = vi.fn(async (_run: unknown, _action: EcologyActionKey) => ({
    ok: true,
    chargedMicros: 100,
  }));
  const config = { ...DEFAULT_ECOLOGY_CONFIG, decisionModelKey: 'jev/jev-latest' };
  const svc = Object.assign(Object.create(EcologyService.prototype), {
    clock: {
      nowMs: () => Date.parse('2026-12-04T18:00:00Z'),
      now: () => new Date('2026-12-04T18:00:00Z'),
    },
    contacts: { getActiveContactEpoch: async () => ({ version: 'original' }) },
    settings: {
      config: async () => config,
      pause,
      isActive: async () => true,
      row: async () => ({ disabledActions: [] }),
      actionAvailable: async () => null,
    },
    gateway: { generateText },
    buildSnapshot: async () => ({
      timeZone: 'UTC',
      local: { date: '2026-12-04', hour: 18, minute: 0 },
      features: { localHour: 18, userActiveInApp30m: false, unansweredCount: 0 },
      summary: 'do-not-transmit',
      privateMode: options.privateMode ?? false,
      conversationId: CONV,
      balanceInsufficient: options.insufficient ?? false,
      tools,
    }),
    perform,
    finish,
    ...(options.recordOutcome && {
      taskOutcomes: { record: options.recordOutcome },
      db: { transaction: (work: (tx: object) => Promise<void>) => work({}) },
    }),
    generateMurmur: vi.fn().mockResolvedValue(null),
  });
  return {
    run: (retryUntil?: Date) =>
      svc.executeWake({ ...testRun, retryEpoch: options.relationshipEpoch, retryUntil }),
    config,
    generateText,
    pause,
    perform,
    finish,
    settings: svc.settings,
    clock: svc.clock,
    contacts: svc.contacts,
    murmur: svc.generateMurmur,
  };
}
afterEach(() => vi.useRealTimers());
describe('角色聊天模型的唤醒判断', () => {
  it('看宠物邀请由角色自己决定，并在与其他非聊天动作同轮做完时仍记入主线', async () => {
    const approved = fixture(
      ['play_pet', 'status'],
      JSON.stringify({
        actions: [
          { id: 'play_pet', confidence: 0.9 },
          { id: 'status', confidence: 0.8 },
        ],
      }),
    );
    await approved.run();
    expect(approved.generateText).toHaveBeenCalledOnce();
    expect(approved.perform.mock.calls.map(([, action]) => action)).toEqual(['play_pet', 'status']);
    expect(approved.finish).toHaveBeenCalledWith(
      testRun.id,
      expect.objectContaining({ status: 'done', actionKey: 'play_pet' }),
    );
    const declined = fixture(['play_pet'], '{"actions":[]}');
    await declined.run();
    expect(declined.perform).not.toHaveBeenCalled();
  });
  it('一次判断全部候选，只送数字情境；保留计费与角色选择并在程序侧排除互斥', async () => {
    const f = fixture(
      ['message', 'nudge', 'status', 'moment_interact'],
      JSON.stringify({
        actions: [
          { id: 'message', confidence: 0.95 },
          { id: 'nudge', confidence: 0.89 },
          { id: 'status', confidence: 0.8 },
        ],
      }),
    );
    await f.run();
    expect(f.generateText).toHaveBeenCalledTimes(1);
    const input = f.generateText.mock.calls[0]![0];
    expect(input).toMatchObject({
      modelRole: 'chat',
      characterId: CHAR,
      conversationId: CONV,
      purpose: 'behavior_planning',
      billingOwner: 'user',
      ecologyTask: true,
      roleWakeDecision: true,
      deadlineAt: '2026-12-04T18:02:00.000Z',
      countAsBackground: true,
      idempotencyKey: 'eco:run-1:jev',
      responseFormat: 'json',
      maxOutputTokens: 500,
    });
    expect(input).not.toHaveProperty('modelKeyOverride');
    const payload = JSON.parse(input.messages[1]!.content as string);
    expect(Object.keys(payload).sort()).toEqual(['features', 'questions']);
    expect(payload.questions.map((q: { id: string }) => q.id)).toEqual([
      'message',
      'nudge',
      'status',
      'moment_interact',
    ]);
    expect(input.messages[1]!.content).not.toContain('do-not-transmit');
    expect(f.perform.mock.calls.map((c) => c[1])).toEqual(['message', 'status']);
    expect(f.finish).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'done', modelKey: MODEL, chargedMicros: 228 }),
    );
  });
  it('私密模式使用自己的对应场景；明确先不行动时不会规则补发', async () => {
    const f = fixture(['message'], '{"actions":[]}', { privateMode: true });
    await f.run();
    expect(f.generateText.mock.calls[0]![0]).toMatchObject({
      modelRole: 'adult',
      conversationId: CONV,
      meta: { scenarioMode: 'adult' },
    });
    expect(f.perform).not.toHaveBeenCalled();
    expect(f.finish).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({
        status: 'idle',
        outcome: expect.stringContaining('role_declined'),
        chargedMicros: 28,
      }),
    );
  });
  it.each([
    'not json',
    '{"actions":[{"id":"message","confidence":1,"text":"forged content"}]}',
    '{"actions":[{"id":"new_target","confidence":1}]}',
    '{"actions":[{"id":"message","confidence":0.8},{"id":"message","confidence":0.9}]}',
    '{"actions":[{"id":"message","confidence":4}]}',
    '{"actions":[{"id":"message","confidence":1},{"id":"fake","confidence":1}]}',
  ])('非法输出本轮不执行、不要求模型重写，记录已结算的费用：%s', async (raw) => {
    const f = fixture(['message', 'status'], raw);
    await f.run();
    expect(f.perform).not.toHaveBeenCalled();
    expect(f.generateText).toHaveBeenCalledTimes(1);
    expect(f.finish).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'skipped', outcome: 'role_invalid', chargedMicros: 28 }),
    );
  });
  it('把握不足、无候选或未成功的模型调用都不补发；余额不足暂停', async () => {
    const low = fixture(['message'], '{"actions":[{"id":"message","confidence":0.2}]}');
    await low.run();
    expect(low.perform).not.toHaveBeenCalled();
    const empty = fixture([], 'not called');
    await empty.run();
    expect(empty.generateText).not.toHaveBeenCalled();
    const blocked = fixture(['message'], { error: 'insufficient_balance' });
    await blocked.run();
    expect(blocked.pause).toHaveBeenCalledWith(USER, 'insufficient_balance');
    expect(blocked.perform).not.toHaveBeenCalled();
    const poor = fixture(['message'], 'not called', { insufficient: true });
    await poor.run();
    expect(poor.generateText).not.toHaveBeenCalled();
    const failed = fixture(['message'], { error: 'provider_unavailable' });
    await failed.run();
    expect(failed.perform).not.toHaveBeenCalled();
  });
  it('所选私密模型不允许用于行为规划时停止，也不改用日常模型', async () => {
    const f = fixture(['message'], { error: 'model_not_allowed' }, { privateMode: true });
    await f.run();
    expect(f.generateText).toHaveBeenCalledTimes(1);
    expect(f.perform).not.toHaveBeenCalled();
    expect(f.finish).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'skipped', outcome: 'role_model_not_allowed' }),
    );
  });
  it.each([
    ['rate_limited', 'rate_limited'],
    ['provider_error', 'provider_error'],
    ['SYNTHETIC_PROVIDER_TEXT', 'provider_unavailable'],
  ])('角色唤醒终态保留白名单原因（%s），失败不执行动作', async (message, reason) => {
    const recordOutcome = vi.fn().mockResolvedValue(undefined);
    const f = fixture(['message'], { error: 'provider_unavailable', message }, { recordOutcome });
    await f.run();
    expect(f.generateText).toHaveBeenCalledTimes(1);
    expect(f.perform).not.toHaveBeenCalled();
    expect(recordOutcome).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ state: 'failed', purpose: 'behavior_planning', reason }),
      expect.anything(),
    );
  });
  it('等到两分钟才放弃无法确认的请求，超时后不重复发起', async () => {
    vi.useFakeTimers();
    const f = fixture(['message'], 'hang');
    const pending = f.run();
    await vi.advanceTimersByTimeAsync(46_500);
    expect(f.finish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(73_000);
    expect(f.finish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_600);
    await pending;
    expect(f.generateText).toHaveBeenCalledTimes(1);
    expect(f.perform).not.toHaveBeenCalled();
    expect(f.finish).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'failed', outcome: 'role_timeout' }),
    );
  });
  it('慢模型在第 100 秒完成时仍执行一次，临近失效的任务只等到原来的截止', async () => {
    vi.useFakeTimers();
    const f = fixture(['message'], '{"actions":[{"id":"message","confidence":1}]}');
    const generate = f.generateText.getMockImplementation()!;
    f.generateText.mockImplementationOnce(async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 100_000));
      return generate(request);
    });
    const waiting = f.run();
    await vi.advanceTimersByTimeAsync(100_001);
    await waiting;
    expect(f.generateText).toHaveBeenCalledTimes(1);
    expect(f.perform).toHaveBeenCalledTimes(1);

    const stale = fixture(['message'], '{"actions":[{"id":"message","confidence":1}]}');
    const expires = new Date(stale.clock.nowMs() + 20_000);
    const deliver = stale.generateText.getMockImplementation()!;
    stale.generateText.mockImplementationOnce(async (request) => {
      expect(request.deadlineAt).toBe(expires.toISOString());
      stale.clock.nowMs = () => expires.getTime();
      return deliver(request);
    });
    await stale.run(expires);
    expect(stale.perform).not.toHaveBeenCalled();
    expect(stale.murmur).not.toHaveBeenCalled();
    await stale.run(expires);
    expect(stale.generateText).toHaveBeenCalledTimes(1);
  });
  it('判断时跨过时段、用户关掉这个角色、或替换好友关系均不会派发', async () => {
    for (const change of ['window', 'role', 'relationship']) {
      const f = fixture(['message'], '{"actions":[{"id":"message","confidence":1}]}', {
        relationshipEpoch: 'original',
      });
      if (change === 'window') f.clock.now = () => new Date('2026-12-05T01:00:00Z');
      if (change === 'role')
        f.settings.isActive = async (_user: string, char?: string) => char !== CHAR;
      if (change === 'relationship')
        f.contacts.getActiveContactEpoch = async () => ({ version: 'replacement' });
      await f.run();
      expect(f.generateText).toHaveBeenCalledTimes(1);
      expect(f.perform).not.toHaveBeenCalled();
      expect(f.murmur).not.toHaveBeenCalled();
      expect(f.finish).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ status: 'failed', chargedMicros: 28 }),
      );
    }
  });
  it('派发动作前重新读取用户开关', async () => {
    const f = fixture(['message'], '{"actions":[{"id":"message","confidence":0.99}]}');
    f.settings.row = async () => ({ disabledActions: ['message'] });
    await f.run();
    expect(f.perform).not.toHaveBeenCalled();
  });
});
