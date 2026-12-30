import { expect, it } from 'vitest';
import { voiceChoices, voiceLabel } from './voice-choice.js';

const qwen = {
  id: 'a',
  name: '夏天 - Qwen',
  modelKey: 'qwen-tts',
  sampleMediaId: 'one',
  providerVoiceKey: 'sample-q',
  tags: ['legacy'],
  enabled: true,
};
const mimo = {
  ...qwen,
  id: 'b',
  name: '夏天 / MiMo Clone',
  modelKey: 'xiaomi/mimo-tts',
  providerVoiceKey: 'mimo-reference:one',
  tags: ['legacy', 'clone'],
};
const spare = {
  ...qwen,
  id: 'c',
  name: '夏天',
  tags: [],
  providerVoiceKey: 'summer',
  sampleMediaId: null,
};
const first = { defaultKey: qwen.id, legacyKey: false, assignedElsewhere: [] };
const global = { defaultKey: null, legacyKey: false, assignedElsewhere: [] };

it('标签移到开头，清掉旧克隆字样和多余分隔符，超长名字仍符合 80 字限制', () => {
  expect(voiceLabel(qwen)).toBe('千问 / 夏天');
  for (const label of [
    '夏天 / MiMo Clone',
    '夏天 - MiMo 克隆',
    'MiMo／夏天',
    'MIMO / 夏天',
    '夏天／MIMO音色复刻',
  ]) {
    expect(voiceLabel({ ...mimo, name: label })).toBe('MIMO / 夏天');
  }
  expect(voiceLabel({ ...mimo, name: 'MiMo Clone' })).toBe('MIMO');
  const long = voiceLabel({ ...mimo, name: '🌷'.repeat(40) });
  expect(long.length).toBeLessThanOrEqual(80);
  expect(long.endsWith('🌷')).toBe(true);
});
it('相同名字不参与匹配，同源样音双向互认，错的供应商引用和停用条目不补入', () => {
  const rows = [
    qwen,
    mimo,
    spare,
    { ...mimo, id: 'd', providerVoiceKey: 'mimo-reference:two' },
    { ...mimo, id: 'e', enabled: false },
  ];
  for (const defaultKey of [qwen.id, mimo.id]) {
    expect(voiceChoices(rows, { ...first, defaultKey })).toEqual([qwen, mimo]);
  }
  expect(voiceChoices(rows, { ...first, assignedElsewhere: [mimo.id] })).toEqual([qwen]);
  expect(voiceChoices(rows, { ...first, assignedElsewhere: [qwen.id] })).toEqual([qwen]);
});
it('通用列表不显示游离的旧卡、复用专属样音的条目或已被其他角色指定的同一音色', () => {
  const rows = [
    qwen,
    mimo,
    spare,
    { ...spare, id: 'd', sampleMediaId: 'one' },
    { ...spare, id: 'e', providerVoiceKey: 'sample-q' },
  ];
  expect(voiceChoices(rows, global)).toEqual([spare]);
  expect(voiceChoices(rows, { ...global, assignedElsewhere: ['c'] })).toEqual([]);
});
it('只有明确的旧卡才可以使用唯一供应商键，无权把其他角色的绑定认作自己的', () => {
  const old = { ...first, defaultKey: qwen.providerVoiceKey, legacyKey: true };
  expect(voiceChoices([qwen, mimo], old)).toEqual([qwen, mimo]);
  expect(voiceChoices([qwen, mimo], { ...old, assignedElsewhere: [qwen.id] })).toEqual([]);
  expect(voiceChoices([qwen, { ...qwen, id: 'duplicate' }], old)).toEqual([]);
  expect(voiceChoices([{ ...spare, providerVoiceKey: qwen.id }], first)).toEqual([]);
});
it('旧卡不复用另一角色显式绑定的同源样音，明确绑定的角色保持可用', () => {
  for (const [primary, peer] of [
    [qwen, mimo],
    [mimo, qwen],
  ] as const) {
    const scope = {
      defaultKey: primary.providerVoiceKey,
      legacyKey: true,
      assignedElsewhere: [peer.id],
    };
    expect(voiceChoices([qwen, mimo], scope)).toEqual([]);
    expect(voiceChoices([qwen, mimo], { ...first, defaultKey: peer.id })).toContain(peer);
    const duplicate = { ...primary, id: 'dupe', sampleMediaId: null };
    expect(voiceChoices([qwen, mimo, duplicate], { ...scope, assignedElsewhere: [] })).toEqual([]);
  }
});
it('未标记的供应商键仍有旧预设使用时不出现在通用列表，老键退役后仍可选普通声音', () => {
  const exclusive = { ...spare, id: 'held', providerVoiceKey: 'held-key' };
  const scope = { ...global, legacyElsewhere: ['held-key'] };
  expect(voiceChoices([spare, exclusive], scope)).toEqual([spare]);
  expect(
    voiceChoices([spare, exclusive], { ...scope, defaultKey: 'gone', legacyKey: true }),
  ).toEqual([spare]);
});
it('不同样音但对端的供应商键已被另一个角色占用，不能通过配对取回', () => {
  const other = { ...mimo, id: 'assigned', sampleMediaId: 'other' };
  expect(voiceChoices([qwen, mimo, other], { ...first, assignedElsewhere: [other.id] })).toEqual([
    qwen,
  ]);
});
