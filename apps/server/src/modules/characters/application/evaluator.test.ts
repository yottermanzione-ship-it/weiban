import { readFileSync } from 'node:fs';
import { CharacterCard, type AdminCharacterWrite, type ModelGatewayPort } from '@weiban/contracts';
import { describe, expect, it, vi } from 'vitest';
import { GatewayCharacterEvaluator } from './evaluator.js';

const sampleMarkdown = readFileSync(
  new URL('../../../../../../docs/ai/samples/S-01-cheng-che.md', import.meta.url),
  'utf8',
);
const sample = JSON.parse(sampleMarkdown.match(/```json\s*([\s\S]*?)```/)![1]!);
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
  card: CharacterCard.parse(sample.card),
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
