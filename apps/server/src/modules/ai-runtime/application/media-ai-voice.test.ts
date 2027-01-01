import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import { VoiceEndpoints } from '@weiban/contracts';
import { MediaAssetService } from '../../media/testing.js';
import {
  ModelGateway,
  ModelGatewayMedia,
  ModelResolver,
  ScenarioService,
} from '../../model-access/testing.js';
import { MediaAiService } from './media-ai.js';
import { CompanionSettingsService } from './settings.js';

const userId = randomUUID(),
  otherUser = randomUUID(),
  characterId = randomUUID(),
  otherRole = randomUUID();
const qwen = {
  id: randomUUID(),
  name: '夏天',
  modelKey: 'qwen-tts',
  providerVoiceKey: 'summer',
  tags: ['legacy'],
  enabled: true,
  sampleMediaId: randomUUID(),
  careFallbackMediaId: null,
};
const mimo = {
  ...qwen,
  id: randomUUID(),
  modelKey: 'xiaomi/mimo-v2.5-tts',
  providerVoiceKey: 'mimo-reference:' + qwen.sampleMediaId,
};
const plain = {
  ...qwen,
  id: randomUUID(),
  tags: [],
  providerVoiceKey: 'plain',
  sampleMediaId: null,
};
const input = {
  ctx: { userId, characterId, conversationId: randomUUID() },
  userText: '给我发条语音',
  bubbles: ['晚安。'],
  voiceId: null,
  history: [],
  triggerId: randomUUID(),
};

/** 只替换存储和外部调用，经过实际的角色归属、场景 pick、音色预检与消息派发。 */
function setup() {
  const rows = [qwen, mimo, plain];
  const scope = {
    defaultKey: qwen.id as string | null,
    legacyKey: false,
    assignedElsewhere: [] as string[],
  };
  const dialect = new PgDialect();
  const db = {
    select: (columns?: object) => ({
      from: () => ({
        orderBy: async () => rows,
        where: (clause: SQL) => {
          const { params } = dialect.sqlToQuery(clause);
          if (columns)
            return {
              limit: async () =>
                rows
                  .filter((r) => r.providerVoiceKey === params[0])
                  .map((r) => ({ voiceId: r.id })),
            };
          return Promise.resolve(
            rows.filter(
              (r) =>
                r.id === params[0] ||
                r.providerVoiceKey === params[0] ||
                r.sampleMediaId === params[1],
            ),
          );
        },
      }),
    }),
  };
  const urlFor = vi.fn(async () => 'https://media.example/sample');
  const voiceScope = async (id: string | null) =>
    id === characterId
      ? scope
      : {
          defaultKey: null,
          legacyKey: true,
          assignedElsewhere: [qwen.id],
        };
  const assets = Object.assign(Object.create(MediaAssetService.prototype), {
    database: { db },
    media: { urlFor },
    bindings: { voiceScope },
  }) as MediaAssetService;
  const settings = Object.assign(Object.create(CompanionSettingsService.prototype), {
    assets,
    contacts: { getActiveContact: async (id: string) => id === userId },
  }) as CompanionSettingsService;

  const account = new Map<string, string>([
    [userId, mimo.modelKey],
    [otherUser, qwen.modelKey],
  ]);
  const overrides = new Map<string, string>();
  const prefs = (key?: string) => new Map(key ? [['voice_message', key]] : []);
  const raw = vi.fn(async (id: string) => prefs(account.get(id)));
  const rawOverrides = vi.fn(async (u: string, c: string) => prefs(overrides.get(u + c)));
  const catalog = {
    fact: async (modelKey: string) => ({
      modelKey,
      upstreamStatus: 'active',
      entry: {
        modelKey,
        enabled: true,
        upstreamId: 'test',
        upstreamModelId: modelKey,
        capabilities: ['voice_output'],
        scenarios: ['voice_message'],
      },
    }),
  };
  const scenarios = Object.assign(Object.create(ScenarioService.prototype), {
    raw,
    rawOverrides,
    catalog,
  });
  const resolver = Object.assign(Object.create(ModelResolver.prototype), { scenarios });
  const gateway = Object.assign(Object.create(ModelGateway.prototype), { resolver });
  const synthesizeSpeech = vi.fn().mockResolvedValue({
    ok: true,
    value: { mediaId: randomUUID(), durationMs: 500, chargedMicros: 37 },
  });
  const bounds = vi.fn().mockResolvedValue({ tts: {} });
  const media = Object.assign(Object.create(ModelGatewayMedia.prototype), {
    assets,
    scenarios,
    catalog,
    bounds: { get: bounds },
    config: { nodeEnv: 'test' },
    isServiceEnabled: async () => true,
    synthesizeSpeech,
  }) as ModelGatewayMedia;
  const service = Object.assign(Object.create(MediaAiService.prototype), {
    media,
    gateway,
    assets,
    voices: { getDefaultVoiceId: async (id: string) => (await voiceScope(id)).defaultKey },
    quiet: { getInconvenientUntil: async () => null },
  }) as MediaAiService;
  return {
    assets,
    service,
    settings,
    media,
    account,
    overrides,
    raw,
    rawOverrides,
    bounds,
    scope,
    urlFor,
    synthesizeSpeech,
  };
}

it('好友列表保持两条可读音色，只标一个专属代表。通用、非好友不获得专属', async () => {
  const { settings, assets, urlFor } = setup();
  await expect(settings.characterVoices(otherUser, characterId)).rejects.toThrow('好友不存在');
  expect(urlFor).not.toHaveBeenCalled();
  const result = await settings.characterVoices(userId, characterId);
  expect(VoiceEndpoints.characterVoices.response.parse(result)).toEqual(result);
  expect(result.dedicatedVoiceId).toBe(mimo.id);
  expect(result.items.map((v) => v.voiceId)).toEqual([qwen.id, mimo.id]);
  const generic = await settings.characterVoices(userId, otherRole);
  expect(generic.dedicatedVoiceId).toBeNull();
  expect(generic.items.map((v) => v.voiceId)).toEqual([plain.id]);
  expect(await assets.listUserVoices(userId)).toEqual({
    items: [expect.objectContaining({ voiceId: plain.id, name: plain.name })],
  });
  expect(urlFor).toHaveBeenCalledTimes(2);
});

it('预设默认、已选两端、旧卡供应商键随账号和角色覆盖双向切换，通话仍取原选择', async () => {
  const { service, account, overrides, rawOverrides, scope } = setup();
  expect(await service.resolveVoice(characterId, qwen.id)).toBe(qwen.id);
  expect(rawOverrides).not.toHaveBeenCalled();
  for (const id of [null, qwen.id, mimo.id]) {
    expect(await service.resolveVoice(characterId, id, null, userId)).toBe(mimo.id);
    expect(await service.resolveVoice(characterId, id, null, otherUser)).toBe(qwen.id);
  }
  overrides.set(userId + characterId, qwen.modelKey);
  expect(await service.resolveVoice(characterId, mimo.id, null, userId)).toBe(qwen.id);
  expect(account.get(userId)).toBe(mimo.modelKey);
  overrides.clear();
  scope.legacyKey = true;
  scope.defaultKey = qwen.providerVoiceKey;
  expect(await service.resolveVoice(characterId, null, null, userId)).toBe(mimo.id);
  account.delete(userId);
  expect(await service.resolveVoice(characterId, null, null, userId)).toBe(qwen.id);
  expect(await service.resolveVoice(characterId, mimo.id, null, userId)).toBe(mimo.id);
  expect(await service.resolveVoice(otherRole, mimo.id, null, userId)).toBeNull();
});

it('发送前重新解析原选择，预检后清除偏好时仍用原默认，费用来自实际调用', async () => {
  const { service, media, synthesizeSpeech, account } = setup();
  const ready = media.speechSynthesisReady.bind(media);
  vi.spyOn(media, 'speechSynthesisReady').mockImplementationOnce(async (request) => {
    const ok = await ready(request);
    account.delete(userId);
    return ok;
  });
  const onMediaCharged = vi.fn();
  expect((await service.planExtras({ ...input, onMediaCharged }))?.[0]?.type).toBe('voice');
  expect(media.speechSynthesisReady).toHaveBeenNthCalledWith(1, {
    userId,
    characterId,
    voiceId: mimo.id,
  });
  expect(synthesizeSpeech).toHaveBeenCalledOnce();
  expect(synthesizeSpeech).toHaveBeenCalledWith(
    expect.objectContaining({ voiceId: qwen.id, userId, characterId }),
  );
  expect(onMediaCharged).toHaveBeenCalledWith(37);
});

it('缺少对应项、跨角色占用、模型预检不可用或偏好读取异常均保留文字，不发起合成', async () => {
  const { service, account, scope, bounds, raw, synthesizeSpeech } = setup();
  account.set(userId, 'unbound-model');
  expect(await service.planExtras(input)).toBeNull();
  account.set(userId, mimo.modelKey);
  scope.assignedElsewhere = [mimo.id];
  expect(await service.planExtras(input)).toBeNull();
  scope.assignedElsewhere = [];
  bounds.mockResolvedValue(null);
  expect(await service.planExtras(input)).toBeNull();
  bounds.mockResolvedValue({ tts: {} });
  raw.mockRejectedValueOnce(new Error('offline'));
  expect(await service.planExtras(input)).toBeNull();
  expect(synthesizeSpeech).not.toHaveBeenCalled();
  expect((await service.planExtras(input))?.[0]?.type).toBe('voice');
  expect(synthesizeSpeech).toHaveBeenCalledWith(expect.objectContaining({ voiceId: mimo.id }));
});

it('老角色只有 MiMo 复刻绑定时选千问仍用原声音，选择不改写', async () => {
  const { service, account, synthesizeSpeech, scope } = setup();
  const original = mimo.modelKey,
    tag = qwen.sampleMediaId;
  try {
    mimo.modelKey = 'xiaomi/mimo-v2.5-tts-voiceclone';
    qwen.sampleMediaId = randomUUID();
    scope.defaultKey = mimo.id;
    account.set(userId, 'qwen-audio-3.0-tts-plus');
    expect(await service.resolveVoice(characterId, null, null, userId)).toBe(mimo.id);
    expect((await service.planExtras(input))?.[0]?.type).toBe('voice');
    expect(synthesizeSpeech).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ voiceId: mimo.id }),
    );
    expect(account.get(userId)).toBe('qwen-audio-3.0-tts-plus');
  } finally {
    mimo.modelKey = original;
    qwen.sampleMediaId = tag;
  }
});

it('推荐千问停用时，已选个人录音仍由 MIMO 合成，MIMO 故障不发起其他合成', async () => {
  const { service, media, account, synthesizeSpeech } = setup();
  const voiceId = randomUUID();
  account.set(userId, qwen.modelKey);
  vi.spyOn(media, 'isServiceEnabled').mockResolvedValue(false);
  const ready = vi.spyOn(media, 'personalVoiceAvailable').mockResolvedValue('ready');
  Object.assign(service, {
    personalVoices: {
      selected: async (u: string, c: string, v: string) =>
        u === userId && c === characterId && v === voiceId,
    },
  });
  expect((await service.planExtras({ ...input, voiceId }))?.[0]?.type).toBe('voice');
  expect(synthesizeSpeech).toHaveBeenCalledWith(
    expect.objectContaining({ voiceId, userId, characterId }),
  );
  ready.mockResolvedValue('unavailable');
  expect(await service.planExtras({ ...input, voiceId })).toBeNull();
  expect(await service.planExtras({ ...input, voiceId: qwen.id })).toBeNull();
  expect(synthesizeSpeech).toHaveBeenCalledOnce();
  expect(account.get(userId)).toBe(qwen.modelKey);
});
