import { describe, expect, it, vi } from 'vitest';
import { ModelGatewayMedia, trustedPersonalVoiceTarget } from './media-gateway.js';
import { wavFromPcm } from '../infra/media-adapter.js';
import { ScenarioService } from './scenarios.js';

const userId = '00000000-0000-4000-8000-000000000001';
const characterId = '00000000-0000-4000-8000-000000000002';
const voiceId = '00000000-0000-4000-8000-000000000003';
const base = {
  userId,
  characterId,
  voiceId,
  text: '你好',
  purpose: 'voice' as const,
  billingOwner: 'user' as const,
  idempotencyKey: 'voice-selection-test',
};

/** Unit-level route checks: cache/precheck replaced, never a real DB/provider acceptance. */
function setup(voiceModel: string | null, selected: string | null = 'user-picked') {
  const gateway = Object.create(ModelGatewayMedia.prototype) as ModelGatewayMedia;
  const pick = vi.fn().mockResolvedValue(
    selected
      ? {
          facts: {
            modelKey: selected,
            upstreamStatus: 'active',
            entry: {
              modelKey: selected,
              upstreamId: 'u1',
              upstreamModelId: 'tts-system',
              enabled: true,
            },
          },
        }
      : null,
  );
  const fact = vi.fn();
  const run = vi.fn().mockResolvedValue({ ok: true, value: {} });
  const reserve = vi.fn().mockResolvedValue({ ok: false, error: 'insufficient_balance' });
  Object.assign(gateway, {
    scenarios: { pick, voiceCallPlan: async () => ({ kind: 'not_composite' }) },
    catalog: { fact, recommendedModel: vi.fn() },
    assets: {
      getVoice: async () => ({ enabled: true, modelKey: voiceModel, providerVoiceKey: 'system' }),
    },
    config: { nodeEnv: 'test' },
    bounds: { get: async () => ({ tts: { maxTextBytes: 8000, counting: 'codepoints' } }) },
    cached: async (_kind: string, _input: unknown, task: () => Promise<unknown>) => task(),
    precheck: async () => true,
    run,
    reserve,
  });
  return { gateway, pick, fact, run, reserve };
}

describe('voice binding cannot override selected scenario/character model', () => {
  it.each(['another-provider-model', null])(
    'refuses incompatible or unscoped voice (%s) before billing or network',
    async (voiceModel) => {
      const { gateway, pick, fact, run, reserve } = setup(voiceModel);
      expect(await gateway.synthesizeSpeech({ ...base, format: 'ogg_opus' })).toEqual({
        ok: false,
        error: 'model_unavailable',
      });
      expect(await gateway.streamSpeech({ ...base, format: 'pcm16_24k' })).toEqual({
        ok: false,
        error: 'model_unavailable',
      });
      expect(pick).toHaveBeenCalledWith(userId, 'voice_message', characterId);
      expect(fact).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
    },
  );

  it('does not pick the voice model when the user has not selected a scenario', async () => {
    const { gateway, run } = setup('voice-model', null);
    expect(await gateway.synthesizeSpeech({ ...base, format: 'ogg_opus' })).toEqual({
      ok: false,
      error: 'not_configured',
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('uses the migrated voice own registered model and its rates instead of sending its key elsewhere', async () => {
    const { gateway, run, fact } = setup('legacy-qwen', null);
    Object.assign(gateway, {
      assets: {
        getVoice: async () => ({
          enabled: true,
          modelKey: 'legacy-qwen',
          providerVoiceKey: 'qwen-clone-id',
          tags: ['legacy'],
        }),
      },
    });
    fact.mockResolvedValue({
      modelKey: 'legacy-qwen',
      upstreamStatus: 'active',
      entry: {
        modelKey: 'legacy-qwen',
        upstreamId: 'bailian',
        upstreamModelId: 'qwen-tts',
        enabled: true,
        capabilities: ['voice_output'],
        scenarios: ['voice_message'],
      },
    });
    await gateway.synthesizeSpeech({ ...base, format: 'ogg_opus' });
    expect(fact).toHaveBeenCalledWith('legacy-qwen');
    expect(run).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ modelKey: 'legacy-qwen', upstreamId: 'bailian' }),
      expect.anything(),
      expect.any(Function),
    );
  });

  it('uses the approved platform reference with MiMo, never the Qwen key or an untrusted route', async () => {
    const modelKey = 'xiaomi/mimo-v2.5-tts-voiceclone';
    const model = 'mimo-v2.5-tts-voiceclone';
    const { gateway, run, pick } = setup('qwen-audio-3.0-tts-plus', modelKey);
    const route = {
      modelKey,
      upstreamId: 'xiaomi',
      upstreamModelId: model,
      baseUrl: 'https://api.xiaomimimo.com/v1',
      billingBounds: { tts: { maxTextBytes: 8000, counting: 'codepoints' } },
    };
    const personalVoiceRoute = vi.fn().mockResolvedValue(route);
    const isPlatformReferenceSelected = vi.fn().mockResolvedValue(true);
    const startPersonalVoice = vi.fn(
      async (
        _route: unknown,
        confirm: (tx: object) => Promise<boolean>,
        send: () => Promise<unknown>,
      ) => ((await confirm({})) ? send() : null),
    );
    Object.assign(gateway, {
      scenarios: { pick, personalVoiceRoute, isPlatformReferenceSelected, startPersonalVoice },
    });
    const messageVoiceId = vi.fn().mockResolvedValue(null);
    const sampleMediaId = '00000000-0000-4000-8000-000000000004';
    const readBytes = vi
      .fn()
      .mockResolvedValue({ bytes: Buffer.from([1, 2, 3]), mimeType: 'audio/mpeg' });
    Object.assign(gateway, {
      assets: {
        getVoice: async () => ({
          voiceId,
          enabled: true,
          modelKey: 'qwen-audio-3.0-tts-plus',
          tags: ['legacy'],
          sampleMediaId,
          providerVoiceKey: 'existing-qwen-slot',
        }),
        messageVoiceId,
      },
      media: { readBytes },
    });
    expect(await gateway.speechSynthesisReady(base)).toBe(false);
    expect(readBytes).not.toHaveBeenCalled();
    messageVoiceId.mockResolvedValue(voiceId);
    for (const invalid of [null, { ...route, baseUrl: 'https://example.com/v1' }]) {
      personalVoiceRoute.mockResolvedValue(invalid);
      expect(await gateway.speechSynthesisReady(base)).toBe(false);
      expect((await gateway.synthesizeSpeech({ ...base, format: 'ogg_opus' })).ok).toBe(false);
    }
    personalVoiceRoute.mockResolvedValue(route);
    isPlatformReferenceSelected.mockResolvedValue(false);
    expect(await gateway.speechSynthesisReady(base)).toBe(false);
    expect((await gateway.synthesizeSpeech({ ...base, format: 'ogg_opus' })).ok).toBe(false);
    expect(readBytes).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    isPlatformReferenceSelected.mockResolvedValue(true);
    expect(await gateway.speechSynthesisReady(base)).toBe(true);
    await gateway.synthesizeSpeech({ ...base, format: 'ogg_opus' });
    expect(run.mock.calls[0]?.[1]).toMatchObject({ modelKey, upstreamModelId: model });
    const invoke = run.mock.calls[0]![3] as (target: object, adapter: object) => Promise<unknown>;
    const synthesize = vi.fn().mockResolvedValue({ ok: false, category: 'provider_error' });
    await invoke({ model, baseUrl: 'https://example.com/v1' }, { synthesize });
    expect(synthesize).not.toHaveBeenCalled();
    const target = { model, baseUrl: 'https://api.xiaomimimo.com/v1' };
    isPlatformReferenceSelected.mockResolvedValueOnce(false);
    await invoke(target, { synthesize });
    messageVoiceId.mockResolvedValueOnce(null);
    await invoke(target, { synthesize });
    expect(synthesize).not.toHaveBeenCalled();
    await invoke(target, { synthesize });
    expect(synthesize).toHaveBeenCalledWith(
      target,
      expect.objectContaining({ voice: 'data:audio/mpeg;base64,AQID' }),
    );
  });

  it('普通 MiMo 不接收参考音频，按已有千问槽位和实际价格播放，偏好变更后重新匹配', async () => {
    const plus = 'qwen-audio-3.0-tts-plus';
    const standard = 'xiaomi/mimo-v2.5-tts';
    const { gateway, run, pick, fact } = setup(plus, standard);
    const getVoice = vi
      .fn()
      .mockResolvedValue({
        voiceId,
        enabled: true,
        modelKey: plus,
        tags: ['legacy'],
        sampleMediaId: characterId,
        providerVoiceKey: 'existing-slot',
      });
    const readBytes = vi.fn(),
      personalVoiceRoute = vi.fn(),
      messageVoiceId = vi.fn().mockResolvedValue(voiceId);
    Object.assign(gateway, {
      assets: { getVoice, messageVoiceId },
      media: { readBytes },
      scenarios: { pick, personalVoiceRoute },
    });
    fact.mockResolvedValue({
      modelKey: plus,
      upstreamStatus: 'active',
      entry: {
        modelKey: plus,
        upstreamId: 'qwen',
        upstreamModelId: plus,
        enabled: true,
        capabilities: ['voice_output'],
        scenarios: ['voice_message'],
      },
    });
    expect(await gateway.speechSynthesisReady(base)).toBe(true);
    await gateway.synthesizeSpeech({ ...base, format: 'ogg_opus' });
    expect(run.mock.calls[0]?.[1]).toMatchObject({ modelKey: plus, upstreamId: 'qwen' });
    const invoke = run.mock.calls[0]![3] as (target: object, adapter: object) => Promise<unknown>;
    const synthesize = vi.fn().mockResolvedValue({ ok: false, category: 'provider_error' });
    await invoke({ model: plus }, { synthesize });
    expect(synthesize).toHaveBeenCalledWith(
      { model: plus },
      expect.objectContaining({ voice: 'existing-slot' }),
    );
    expect(personalVoiceRoute).not.toHaveBeenCalled();
    expect(readBytes).not.toHaveBeenCalled();
    pick.mockResolvedValueOnce({ facts: { modelKey: standard } }).mockResolvedValueOnce(null);
    expect(await gateway.speechSynthesisReady(base)).toBe(false);
    expect(run).toHaveBeenCalledOnce();
  });

  it('refuses stale legacy binding after the selected model changes', async () => {
    const { gateway, run } = setup('legacy-qwen', 'other');
    Object.assign(gateway, {
      assets: {
        getVoice: async () => ({
          enabled: true,
          modelKey: 'legacy-qwen',
          providerVoiceKey: 'qwen-existing',
          tags: ['legacy'],
        }),
      },
    });
    expect((await gateway.synthesizeSpeech({ ...base, format: 'ogg_opus' })).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('loads encrypted MiMo sample bytes for each request, and rejects a mismatched sample id before billing', async () => {
    const { gateway, run } = setup('user-picked');
    const sampleId = '00000000-0000-4000-8000-000000000004';
    const readBytes = vi
      .fn()
      .mockResolvedValue({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/mpeg' });
    Object.assign(gateway, {
      assets: {
        getVoice: async () => ({
          enabled: true,
          modelKey: 'xiaomi/mimo-v2.5-tts',
          providerVoiceKey: `mimo-reference:${sampleId}`,
          sampleMediaId: voiceId,
        }),
      },
      media: { readBytes },
    });
    // Use a matching scenario so the test reaches reference validation.
    Object.assign(gateway, {
      scenarios: {
        pick: async () => ({
          facts: {
            modelKey: 'xiaomi/mimo-v2.5-tts',
            upstreamStatus: 'active',
            entry: {
              modelKey: 'xiaomi/mimo-v2.5-tts',
              upstreamId: 'mimo',
              upstreamModelId: 'mimo-v2.5-tts',
              enabled: true,
            },
          },
        }),
      },
    });
    expect(await gateway.synthesizeSpeech({ ...base, format: 'ogg_opus' })).toEqual({
      ok: false,
      error: 'bad_request',
    });
    expect(readBytes).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    Object.assign(gateway, {
      assets: {
        getVoice: async () => ({
          enabled: true,
          modelKey: 'xiaomi/mimo-v2.5-tts',
          providerVoiceKey: `mimo-reference:${sampleId}`,
          sampleMediaId: sampleId,
        }),
      },
    });
    await gateway.synthesizeSpeech({ ...base, format: 'ogg_opus' });
    expect(readBytes).toHaveBeenCalledWith(sampleId);
    const invoke = run.mock.calls[0]![3] as (target: object, adapter: object) => Promise<unknown>;
    const synthesize = vi.fn().mockResolvedValue({ ok: false, category: 'provider_error' });
    await invoke({}, { synthesize });
    expect(synthesize).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ voice: 'data:audio/mpeg;base64,AQID' }),
    );
  });

  describe('个人录音只交给官方 MiMo 复刻', () => {
    const model = 'mimo-v2.5-tts-voiceclone',
      key = 'xiaomi/' + model;
    const baseUrl = 'https://api.xiaomimimo.com/v1';
    const route = {
      modelKey: key,
      upstreamId: 'mimo',
      upstreamModelId: model,
      baseUrl,
      billingBounds: {
        format: 'billing-bounds-v1',
        tts: { maxTextBytes: 8000, counting: 'codepoints' },
      },
    };
    const wav = wavFromPcm(Uint8Array.from([1, 2, 3, 4]), 24000);
    const reply = { ok: true, value: { bytes: wav, mimeType: 'audio/wav', durationMs: 10 } };
    function personal() {
      const gateway = Object.create(ModelGatewayMedia.prototype) as ModelGatewayMedia;
      const scenarios = Object.create(ScenarioService.prototype) as ScenarioService;
      const pick = vi.fn().mockResolvedValue({ facts: { modelKey: 'qwen' } });
      const personalVoiceRoute = vi.fn().mockResolvedValue(route);
      Object.assign(scenarios, {
        pick,
        personalVoiceRoute,
        database: { transaction: async (fn: (tx: object) => Promise<void>) => fn({}) },
      });
      const selected = vi.fn(
        async (u: string, c: string, v: string) =>
          u === userId && c === characterId && v === voiceId,
      );
      const readForSpeech = vi.fn(async () => Buffer.from([1, 2, 3]) as Buffer | null);
      const lockForSpeech = vi.fn().mockResolvedValue(true);
      const synthesize = vi.fn().mockResolvedValue(reply);
      const putObject = vi.fn().mockResolvedValue({ mediaId: 'media' });
      const reserveVoicePreview = vi.fn(
        async (
          _user: string,
          _key: string,
          _units: number,
          authorize: (tx: object) => Promise<boolean>,
        ) => ((await authorize({})) ? { day: '2027-01-01' } : ('not_found' as string)),
      );
      const cancelVoicePreview = vi.fn().mockResolvedValue(undefined);
      const getActiveContactEpoch = vi.fn().mockResolvedValue({ version: 'old' });
      const isBanned = vi.fn().mockResolvedValue(false);
      const getAccountStatus = vi.fn().mockResolvedValue('active');
      const reportStatus = vi.fn().mockResolvedValue(true);
      const checkContact = vi.fn().mockResolvedValue(true);
      const estimateAndReserve = vi.fn().mockResolvedValue({ ok: true, value: { holdId: 'hold' } });
      const settle = vi.fn().mockResolvedValue({ amountMicros: 42 });
      const release = vi.fn().mockResolvedValue({ costKnown: true });
      const target = { baseUrl, model };
      const adapter = { synthesize, reservePersonalEncoder: vi.fn().mockResolvedValue(undefined) };
      const cached = vi.fn(async (_kind: string, _input: unknown, task: () => Promise<unknown>) =>
        task(),
      );
      Object.assign(gateway, {
        activeGenerations: new WeakMap(),
        scenarios,
        assets: { getVoice: async () => null },
        accounts: { getAccountStatus, isBanned },
        characterVoice: { getActiveContactEpoch },
        samples: { selected, readForSpeech, lockForSpeech, info: async () => ({ voiceId }) },
        bounds: {
          reserveVoicePreview,
          cancelVoicePreview,
          get: async () => route.billingBounds,
          recordUsage: async () => {},
        },
        media: { putObject },
        cached,
        catalog: { routeCostRates: async () => ({ tts_10k_chars: 100 }) },
        clock: { now: () => new Date(0) },
        recorder: {
          start: async () => ({ created: true, record: { id: 'usage' } }),
          attachHold: vi.fn(),
          startAttempt: vi.fn(),
          markAttemptSent: vi.fn(),
          finish: vi.fn(),
          writeSettleSnapshot: vi.fn(),
          writeReleaseSnapshot: vi.fn(),
          finishAttempt: vi.fn(),
        },
        billing: { estimateAndReserve, settle, release, beginCall: async () => true },
        upstreams: { reportStatus },
        withTarget: async (_route: unknown, call: (t: object, a: object) => Promise<unknown>) =>
          call(target, adapter),
      });
      const message = () => gateway.synthesizeSpeech({ ...base, format: 'ogg_opus' });
      const preview = () =>
        gateway.previewPersonalVoice({ userId, characterId, voiceId, checkContact });
      return {
        gateway,
        message,
        preview,
        pick,
        personalVoiceRoute,
        selected,
        readForSpeech,
        lockForSpeech,
        synthesize,
        putObject,
        reserveVoicePreview,
        cancelVoicePreview,
        getActiveContactEpoch,
        isBanned,
        getAccountStatus,
        reportStatus,
        checkContact,
        estimateAndReserve,
        settle,
        release,
        target,
        adapter,
        cached,
      };
    }

    it.each(['qwen', null])(
      '场景选择为 %s 时，预检、试听和消息走 MiMo，通话不使用个人样本',
      async (preference) => {
        const p = personal();
        if (!preference) p.pick.mockResolvedValue(null);
        expect(await p.gateway.personalVoiceAvailable(userId, characterId)).toBe('ready');
        expect(await p.gateway.speechSynthesisReady(base)).toBe(true);
        expect(await p.gateway.speechSynthesisReady({ ...base, userId: characterId })).toBe(false);
        expect(await p.gateway.speechSynthesisReady({ ...base, characterId: userId })).toBe(false);
        expect((await p.gateway.streamSpeech({ ...base, format: 'pcm16_24k' })).ok).toBe(false);
        expect(p.readForSpeech).not.toHaveBeenCalled();
        expect(await p.message()).toMatchObject({
          ok: true,
          value: { modelKey: key, chargedMicros: 42 },
        });
        expect(p.pick).not.toHaveBeenCalled();
        expect(p.estimateAndReserve).toHaveBeenCalledWith(
          expect.objectContaining({
            account: { kind: 'user', userId },
            modelKey: key,
            estimate: { ttsChars: 2 },
            routeCostRates: { tts_10k_chars: 100 },
          }),
        );
        expect(p.settle).toHaveBeenCalledWith(
          expect.objectContaining({
            upstreamId: 'mimo',
            actual: { ttsChars: 2 },
            actualEstimated: true,
          }),
        );
        expect(p.lockForSpeech).toHaveBeenCalledWith(
          expect.anything(),
          userId,
          characterId,
          voiceId,
          'message',
        );
        expect(p.synthesize).toHaveBeenCalledWith(
          { baseUrl, model },
          { voice: 'data:audio/mpeg;base64,AQID', text: base.text, format: 'ogg_opus' },
        );
        expect(p.reserveVoicePreview).not.toHaveBeenCalled();
        expect(p.putObject).toHaveBeenCalledOnce();
        expect((await p.preview()).ok).toBe(true);
        expect(p.pick).not.toHaveBeenCalled();
        expect(p.estimateAndReserve).toHaveBeenCalledOnce();
        expect(p.settle).toHaveBeenCalledOnce();
        expect(p.synthesize).toHaveBeenCalledTimes(2);
      },
    );

    it('未选用也可免费试听固定短句，返回 WAV，不保存、不记用户账、不产生可重放缓存', async () => {
      const p = personal();
      p.selected.mockResolvedValue(false);
      expect((await p.message()).ok).toBe(false);
      p.cached.mockClear();
      expect(await p.preview()).toEqual({
        ok: true,
        value: { audioBase64: Buffer.from(wav).toString('base64') },
      });
      expect(p.reserveVoicePreview).toHaveBeenCalledWith(userId, key, 10, expect.any(Function));
      expect(p.lockForSpeech).toHaveBeenCalledWith(
        expect.anything(),
        userId,
        characterId,
        voiceId,
        'preview',
      );
      expect(p.synthesize).toHaveBeenCalledWith(
        { baseUrl, model },
        { voice: 'data:audio/mpeg;base64,AQID', text: '你好，很高兴见到你。', format: 'wav' },
      );
      for (const fn of [p.cached, p.putObject, p.pick, p.estimateAndReserve, p.settle, p.release])
        expect(fn).not.toHaveBeenCalled();
      p.reserveVoicePreview.mockResolvedValue('rate_limited');
      expect(await p.preview()).toEqual({ ok: false, error: 'rate_limited' });
      expect(p.synthesize).toHaveBeenCalledOnce();
      expect(p.readForSpeech).toHaveBeenCalledOnce();
    });

    it.each([null, { version: 'restored' }])(
      '消息取样后软删除或恢复好友 %j，最终锁拒绝并按零消耗释放',
      async (current) => {
        const p = personal();
        p.getActiveContactEpoch
          .mockResolvedValueOnce({ version: 'old' })
          .mockResolvedValueOnce(current);
        expect((await p.message()).ok).toBe(false);
        expect(p.getActiveContactEpoch).toHaveBeenLastCalledWith(
          userId,
          characterId,
          expect.anything(),
        );
        expect(p.release).toHaveBeenCalledWith(
          expect.objectContaining({ upstreamUsage: { ttsChars: 0 } }),
        );
        expect(p.synthesize).not.toHaveBeenCalled();
        expect(p.settle).not.toHaveBeenCalled();
      },
    );

    it('试听授权先于限频，账号停用、封禁、非好友、撤回样本均返回未找到', async () => {
      const p = personal();
      const absent = { ok: false, error: 'not_found' };
      p.getAccountStatus.mockResolvedValueOnce('deleted');
      expect(await p.preview()).toEqual(absent);
      p.isBanned.mockResolvedValueOnce(true);
      expect(await p.preview()).toEqual(absent);
      p.checkContact.mockResolvedValueOnce(false);
      expect(await p.preview()).toEqual(absent);
      p.lockForSpeech.mockResolvedValueOnce(false);
      expect(await p.preview()).toEqual(absent);
      expect(p.readForSpeech).not.toHaveBeenCalled();
      expect(p.cancelVoicePreview).not.toHaveBeenCalled();
      expect(p.synthesize).not.toHaveBeenCalled();
    });

    it('预占后解密前、最终锁前删除或更换好友均退还试听额度并返回未找到', async () => {
      const p = personal();
      const absent = { ok: false, error: 'not_found' };
      p.readForSpeech.mockResolvedValueOnce(null);
      expect(await p.preview()).toEqual(absent);
      p.lockForSpeech.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect(await p.preview()).toEqual(absent);
      p.checkContact.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect(await p.preview()).toEqual(absent);
      expect(p.cancelVoicePreview).toHaveBeenCalledTimes(3);
      expect(p.synthesize).not.toHaveBeenCalled();
    });

    it.each(['provider_error', 'quota_exhausted'])(
      '已派发的试听失败 %s 记入额度并上报上游，不扣用户余额',
      async (category) => {
        const p = personal();
        p.synthesize.mockResolvedValueOnce({ ok: false, category });
        expect(await p.preview()).toEqual({ ok: false, error: 'unavailable' });
        expect(p.reportStatus).toHaveBeenCalledWith(
          'mimo',
          category === 'quota_exhausted' ? category : 'unavailable',
          'gateway',
          category,
        );
        expect(p.cancelVoicePreview).not.toHaveBeenCalled();
        expect(p.estimateAndReserve).not.toHaveBeenCalled();
        expect(p.settle).not.toHaveBeenCalled();
      },
    );

    it('拒绝非官方地址、模型替换和下架，不解密、不向其他供应商回退', async () => {
      const p = personal();
      for (const host of [
        'https://api.xiaomimimo.com.example/v1',
        'http://api.xiaomimimo.com/v1',
        'https://someone@api.xiaomimimo.com/v1',
        'https://api.xiaomimimo.com/v1?redirect=1',
      ]) {
        expect(trustedPersonalVoiceTarget(host, model)).toBe(false);
        p.target.baseUrl = host;
        expect((await p.message()).ok).toBe(false);
        expect((await p.preview()).ok).toBe(false);
      }
      p.target.baseUrl = baseUrl;
      p.target.model = 'qwen-tts';
      expect((await p.message()).ok).toBe(false);
      p.personalVoiceRoute.mockResolvedValue(null);
      expect(await p.gateway.personalVoiceAvailable(userId, characterId)).toBe('unavailable');
      expect((await p.message()).ok).toBe(false);
      expect((await p.preview()).ok).toBe(false);
      for (const fn of [p.pick, p.synthesize, p.readForSpeech, p.settle])
        expect(fn).not.toHaveBeenCalled();
    });

    it('发送前核对样本、好友、模型与计价边界，失败时清空解密缓冲区并释放编码器和冻结', async () => {
      const p = personal();
      const bytes = Buffer.from([1, 2, 3]),
        release = vi.fn();
      p.readForSpeech.mockResolvedValueOnce(bytes);
      p.adapter.reservePersonalEncoder.mockResolvedValueOnce({ ok: true, lease: { release } });
      p.lockForSpeech.mockResolvedValue(false);
      expect((await p.message()).ok).toBe(false);
      expect(bytes).toEqual(Buffer.alloc(3));
      expect(release).toHaveBeenCalledOnce();
      expect(p.release).toHaveBeenCalledWith(
        expect.objectContaining({ upstreamUsage: { ttsChars: 0 } }),
      );
      expect((await p.preview()).ok).toBe(false);
      p.lockForSpeech.mockResolvedValue(true);
      p.checkContact.mockResolvedValueOnce(false);
      expect((await p.preview()).ok).toBe(false);
      for (const changed of [
        null,
        { ...route, upstreamId: 'other' },
        { ...route, billingBounds: {} },
        { ...route, baseUrl: 'https://other.test/v1' },
      ]) {
        p.personalVoiceRoute.mockResolvedValueOnce(route).mockResolvedValueOnce(changed);
        expect((await p.message()).ok).toBe(false);
      }
      p.adapter.reservePersonalEncoder.mockResolvedValueOnce({ ok: false, reason: 'busy' });
      expect((await p.message()).ok).toBe(false);
      p.readForSpeech.mockResolvedValue(null);
      expect((await p.message()).ok).toBe(false);
      expect(p.synthesize).not.toHaveBeenCalled();
      expect(p.settle).not.toHaveBeenCalled();
    });

    it('试听拒绝无效或过大音频，供应商错误不交付、不回退', async () => {
      const p = personal();
      for (const bytes of [
        Buffer.alloc(60),
        wavFromPcm(new Uint8Array(1_500_000), 24000),
        wavFromPcm(new Uint8Array(4), 8000),
      ]) {
        p.synthesize.mockResolvedValueOnce({ ok: true, value: { ...reply.value, bytes } });
        expect((await p.preview()).ok).toBe(false);
      }
      p.synthesize.mockResolvedValue({ ok: false, category: 'provider_error' });
      expect((await p.preview()).ok).toBe(false);
      expect((await p.message()).ok).toBe(false);
      expect(p.synthesize).toHaveBeenCalledTimes(5);
      for (const fn of [p.pick, p.putObject, p.settle]) expect(fn).not.toHaveBeenCalled();
    });
  });
  it('keeps a compatible selected model for both message and call synthesis', async () => {
    const { gateway, run, reserve, fact } = setup('user-picked');
    await gateway.synthesizeSpeech({ ...base, format: 'ogg_opus' });
    expect(run).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ modelKey: 'user-picked' }),
      expect.objectContaining({ ttsChars: 2 }),
      expect.any(Function),
    );
    await gateway.streamSpeech({ ...base, format: 'pcm16_24k' });
    expect(reserve).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ modelKey: 'user-picked' }),
      { ttsChars: 2 },
      0,
    );
    expect(fact).not.toHaveBeenCalled();
  });
});
