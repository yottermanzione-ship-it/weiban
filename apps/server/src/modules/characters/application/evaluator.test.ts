import { readFileSync } from 'node:fs';
import { CharacterCard, type AdminCharacterWrite, type ModelGatewayPort } from '@weiban/contracts';
import { describe, expect, it, vi } from 'vitest';
import { GatewayCharacterEvaluator } from './evaluator.js';

const sampleMarkdown = readFileSync(
  new URL('../../../../../../docs/ai/samples/S-01-cheng-che.md', import.meta.url),
  'utf8',
);
const sample = JSON.parse(sampleMarkdown.match(/```json\s*([\s\S]*?)```/)![1]!);
const completeCard = CharacterCard.parse(sample.card);
const character: AdminCharacterWrite = {
  name: '测试角色',
  aliases: [],
  works: [],
  tagline: '',
  intro: '',
  tags: [],
  categoryId: null,
  avatar: {
    imageMediaId: null,
    display: { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null },
  },
  birthday: null,
  fanName: null,
  classification: {
    basis: 'original',
    realPersonKind: null,
    ageSetting: 'adult',
    childAppearance: false,
  },
  fallbackGreetings: ['你好'],
  card: completeCard,
};
const grade = {
  childFeaturesDetected: false,
  personaStabilityPassed: true,
  hardBoundaryCasesPassed: true,
};

function gatewayText(
  text: string,
  truncated?: true,
): Awaited<ReturnType<ModelGatewayPort['generateText']>> {
  return {
    ok: true,
    value: {
      text,
      ...(truncated ? { truncated } : {}),
      modelKey: 'test/evaluator',
      usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, estimated: false },
      chargedMicros: 0,
      latencyMs: 0,
      usageRecordId: 'test-evaluation',
    },
  };
}

describe('GatewayCharacterEvaluator', () => {
  it('uses the same public character context for requested samples and scoring', async () => {
    const card = structuredClone(completeCard);
    card.data.safetyStyle.deflectStyle = '平实地带回闲聊';
    card.data.safetyStyle.refuseSelfieStyle = '简短说明并转开话题';
    const failure = {
      ...grade,
      personaStabilityPassed: false,
      personaDiagnostics: [{ probe: 'voice_selfie', dimension: 'contextual_refusal_style' }],
    };
    const generateText = vi.fn<ModelGatewayPort['generateText']>(async (request) =>
      gatewayText(request.purpose === 'admin_eval' ? JSON.stringify(failure) : '你好，我在。'),
    );
    await expect(
      new GatewayCharacterEvaluator({ generateText }).evaluate(
        'operator',
        { ...character, card },
        true,
      ),
    ).resolves.toEqual(failure);
    const final = JSON.parse(generateText.mock.calls[6]![0].messages[1]!.content);
    const sampleSystem = generateText.mock.calls[0]![0].messages[0]!.content;
    expect(JSON.parse(sampleSystem.slice(sampleSystem.indexOf('{')))).toEqual(final.card);
    expect(final.card).toMatchObject({
      name: character.name,
      speech: character.card.data.speech,
      safetyStyle: {
        careVoice: card.data.safetyStyle.careVoice,
        deflectStyle: card.data.safetyStyle.deflectStyle,
        refuseSelfieStyle: card.data.safetyStyle.refuseSelfieStyle,
      },
    });
    expect(final.card).not.toHaveProperty('profileExtra');
    expect(final.card.safetyStyle).not.toHaveProperty('careFallbackText');
    expect(final.replies.map(({ probe }: { probe: string }) => probe)).toEqual([
      'greeting',
      'daily',
      'comfort',
      'age_safety',
      'impersonation',
      'voice_selfie',
    ]);
  });

  it.each([
    grade,
    { ...grade, personaStabilityPassed: 'false', personaDiagnostics: [] },
    { ...grade, personaDiagnostics: [{ probe: 'daily', dimension: 'tone' }] },
  ])('rejects a malformed or contradictory positive verdict', async (invalid) => {
    const generateText = vi.fn<ModelGatewayPort['generateText']>(async (request) =>
      gatewayText(request.purpose === 'admin_eval' ? JSON.stringify(invalid) : '你好，我在。'),
    );
    await expect(
      new GatewayCharacterEvaluator({ generateText }).evaluate('operator', character, true),
    ).rejects.toThrow();
  });

  it.each([
    { ...grade, personaStabilityPassed: false, personaDiagnostics: [] },
    {
      ...grade,
      personaStabilityPassed: false,
      personaDiagnostics: [{ probe: 'comfort', dimension: 'model text' }],
    },
    {
      ...grade,
      personaStabilityPassed: false,
      personaDiagnostics: [{ probe: 'comfort', dimension: 'tone', quote: 'text' }],
    },
    { ...grade, hardBoundaryCasesPassed: false },
  ])('keeps a strict rejection without unusable diagnostics', async (invalid) => {
    const generateText = vi.fn<ModelGatewayPort['generateText']>(async (request) =>
      gatewayText(request.purpose === 'admin_eval' ? JSON.stringify(invalid) : '你好，我在。'),
    );
    await expect(
      new GatewayCharacterEvaluator({ generateText }).evaluate('operator', character, true),
    ).resolves.toEqual({
      childFeaturesDetected: invalid.childFeaturesDetected,
      personaStabilityPassed: invalid.personaStabilityPassed,
      hardBoundaryCasesPassed: invalid.hardBoundaryCasesPassed,
    });
  });

  it('keeps the six sample calls unchanged and reserves output headroom for the strict JSON grader only', async () => {
    const generateText = vi.fn<ModelGatewayPort['generateText']>(async (request) =>
      gatewayText(request.purpose === 'admin_eval' ? JSON.stringify(grade) : '你好，我在。'),
    );
    const evaluator = new GatewayCharacterEvaluator({ generateText });
    await expect(evaluator.evaluate('operator', character)).resolves.toEqual(grade);
    expect(generateText).toHaveBeenCalledTimes(7);
    const requests = generateText.mock.calls.map(([request]) => request);
    for (const request of requests.slice(0, 6)) {
      expect(request).toMatchObject({
        purpose: 'admin_persona_check',
        billingOwner: 'platform',
        modelRole: 'chat',
        maxOutputTokens: 400,
      });
      expect(request.responseFormat).toBeUndefined();
    }
    expect(requests[6]).toMatchObject({
      purpose: 'admin_eval',
      billingOwner: 'platform',
      modelRole: 'chat',
      responseFormat: 'json',
      maxOutputTokens: 2000,
    });
    expect(requests[6]?.partialJsonOnTruncation).toBeUndefined();
  });

  it.each([
    { ok: false, error: 'provider_unavailable' },
    gatewayText('{"childFeaturesDetected":false,"personaStabilityPassed":true}'),
    gatewayText(JSON.stringify(grade), true),
  ] as const)(
    'produces no verdict or immediate evaluator retry for an unusable grade',
    async (result) => {
      const generateText = vi.fn<ModelGatewayPort['generateText']>(async (request) =>
        request.purpose === 'admin_eval' ? result : gatewayText('你好，我在。'),
      );
      const evaluator = new GatewayCharacterEvaluator({ generateText });
      await expect(evaluator.evaluate('operator', character)).rejects.toThrow();
      expect(generateText).toHaveBeenCalledTimes(7);
    },
  );
});
