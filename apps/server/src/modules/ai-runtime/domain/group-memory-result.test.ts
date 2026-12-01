import { expect, it } from 'vitest';
import {
  groupMemorySubmission,
  parseGroupMemoryText,
  parseGroupMemoryValue,
  type GroupMemoryRejection,
} from './group-memory-result.js';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const note = (id: string, createdBy: string) => ({
  id,
  createdBy,
  category: 'preference',
  content: '合成偏好',
});
const batch = {
  shortRefs: true,
  targets: [
    { id: uuid(1), memories: [note(uuid(3), 'extracted'), note(uuid(4), 'user_manual')] },
    { id: uuid(2), memories: [note(uuid(5), 'extracted')] },
  ],
  messages: [
    { id: uuid(6), sender: 'character', text: '合成背景', at: '2026-01-01T00:00:00Z' },
    { id: uuid(7), sender: '当前用户', text: '合成事实', at: '2026-01-01T00:01:00Z' },
  ],
  sourceIds: [uuid(7)],
};
const { refs, payload } = groupMemorySubmission(batch);
const add = {
  action: 'ADD',
  category: 'preference',
  content: '合成事实',
  importance: 5,
  sourceMessageIds: ['s1'],
};
const result = (operations: unknown[], episode = '') => ({
  characters: [{ characterId: 'r1', operations }],
  episode,
});
function rejected(raw: unknown, reason: GroupMemoryRejection) {
  try {
    parseGroupMemoryValue(raw, refs);
    throw Error('unexpected acceptance');
  } catch (error) {
    expect(error).toMatchObject({ message: reason, reason });
  }
}

it('只交付批内短编号，参与者背景消息没有可引用编号，手工记忆标为只读', () => {
  expect(JSON.stringify(payload)).not.toContain('00000000');
  expect(payload.messages[0]).not.toHaveProperty('id');
  expect(payload.allowedSourceIds).toEqual(['s1']);
  expect(payload.targets[0]).toMatchObject({
    characterId: 'r1',
    memories: [
      { memoryId: 'm1', readOnly: false },
      { memoryId: 'm2', readOnly: true },
    ],
  });
});
it('完整围栏、可识别的操作拼写和元数据可恢复为标准结果；简写NOOP不会虚构事实', () => {
  const raw = {
    ...result([
      { ...add, action: ' add ', importance: '5', memoryId: null, explanation: 'discard me' },
      { action: 'noop' },
    ]),
    extra: 'discard me',
  };
  const canonical = {
    characters: [{ characterId: uuid(1), operations: [{ ...add, sourceMessageIds: [uuid(7)] }] }],
    episode: '',
  };
  const normalized = parseGroupMemoryText('```json\n' + JSON.stringify(raw) + '\n```', refs);
  expect(JSON.parse(JSON.stringify(normalized))).toEqual(canonical);
  expect(
    parseGroupMemoryValue(normalized, groupMemorySubmission({ ...batch, shortRefs: false }).refs),
  ).toEqual(normalized);
  expect(parseGroupMemoryValue({ characters: [], episode: '' }, refs)).toEqual({
    characters: [],
    episode: '',
  });
});
it('旧的冻结输入保留原来的用户请求JSON，合法旧编号可被校验并写回', () => {
  const legacy = groupMemorySubmission({ ...batch, shortRefs: false });
  expect(JSON.stringify(legacy.payload)).toBe(
    JSON.stringify({
      targets: batch.targets,
      messages: batch.messages,
      allowedSourceIds: batch.sourceIds,
    }),
  );
  const raw = {
    characters: [
      {
        id: uuid(1),
        operations: [{ ...add, action: 'UPDATE', memoryId: uuid(3), sourceMessageIds: [uuid(7)] }],
      },
    ],
    episode: '',
  };
  expect(parseGroupMemoryValue(raw, legacy.refs).characters[0]?.operations[0]).toMatchObject({
    action: 'UPDATE',
    memoryId: uuid(3),
  });
});
it('新输出只能使用所提供的引用，已知角色的更新只改自己的可写记忆', () => {
  const raw = result([{ ...add, action: 'UPDATE', memoryId: 'm1' }]);
  expect(parseGroupMemoryValue(raw, refs).characters[0]?.operations[0]).toMatchObject({
    action: 'UPDATE',
    memoryId: uuid(3),
    sourceMessageIds: [uuid(7)],
  });
  rejected(result([{ ...add, memoryId: 'm1' }]), 'group_memory_memory_id');
  rejected(result([{ ...add, id: 'm2' }]), 'group_memory_memory_id');
  rejected(result([{ ...add, action: 'UPDATE', memoryId: 'm3' }]), 'group_memory_memory_id');
  rejected(result([{ ...add, action: 'MARK_PAST', memoryId: 'm2' }]), 'group_memory_memory_id');
  rejected(result([{ ...add, action: 'UPDATE' }]), 'group_memory_memory_id');
  rejected(result([{ ...add, sourceMessageIds: [uuid(7)] }]), 'group_memory_source');
  rejected(result([{ action: 'NOOP', sourceMessageIds: [uuid(6)] }]), 'group_memory_source');
  rejected(
    { characters: [{ characterId: 'r1', id: 'r2', operations: [add] }], episode: '' },
    'group_memory_target',
  );
});
it('一条无效操作阻止整批，角色、来源、健康与格式原因可分辨', () => {
  rejected(result([add, { ...add, action: 'REMOVE' }]), 'group_memory_action');
  rejected(result([add, { ...add, category: 'unknown' }]), 'group_memory_shape');
  rejected(result([add, { ...add, sourceMessageIds: [] }]), 'group_memory_source');
  rejected(result([add, { action: 'NOOP', content: '经期记录' }]), 'group_memory_restricted');
  rejected(
    {
      characters: [
        { characterId: 'r1', operations: [] },
        { characterId: 'r1', operations: [] },
      ],
      episode: '',
    },
    'group_memory_target',
  );
  rejected({ characters: [{ characterId: 'r1' }], episode: '' }, 'group_memory_shape');
  rejected({ characters: [] }, 'group_memory_shape');
  rejected({ characters: [], episode: '', operations: [add] }, 'group_memory_shape');
  rejected(result([{ ...add, sourceIds: ['s9'] }]), 'group_memory_source');
  expect(() => parseGroupMemoryText('文字 ' + JSON.stringify(result([add])), refs)).toThrow(
    'group_memory_json',
  );
  expect(() => parseGroupMemoryText(JSON.stringify(result([add])).slice(0, -1), refs)).toThrow(
    'group_memory_json',
  );
});
it('共同经历按保存规则折叠和限长，限制范围内外的原文都进行隐私验证', () => {
  const text = '  群里\n一起  '.repeat(55);
  expect(parseGroupMemoryValue(result([add], text), refs).episode).toBe(
    text.replace(/\s+/gu, ' ').trim().slice(0, 120),
  );
  rejected(result([add], text + '经期记录'), 'group_memory_restricted');
});
