import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  GROUP_MEMORY_OUTPUT_INSTRUCTION,
  GROUP_MEMORY_OUTPUT_INSTRUCTION_V3,
  isGroupMemoryShapeRejection,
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
  rejected(result([add, { ...add, category: 'unknown' }]), 'group_memory_category');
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
  rejected({ characters: [{ characterId: 'r1' }], episode: '' }, 'group_memory_operations_type');
  rejected({ characters: [] }, 'group_memory_episode_missing');
  rejected({ characters: [], episode: '', operations: [add] }, 'group_memory_root_operations');
  rejected(result([{ ...add, sourceIds: ['s9'] }]), 'group_memory_source');
  expect(() => parseGroupMemoryText('文字 ' + JSON.stringify(result([add])), refs)).toThrow(
    'group_memory_json',
  );
  expect(() => parseGroupMemoryText(JSON.stringify(result([add])).slice(0, -1), refs)).toThrow(
    'group_memory_json',
  );
});

it('v2请求说明与已经分发的字节一致，v3说明给出数量、内容和可选字段边界', () => {
  expect(createHash('sha256').update(GROUP_MEMORY_OUTPUT_INSTRUCTION).digest('hex')).toBe(
    '93a28071c33c1574442f24083c1be808d2b742e9552dd4dc5990596d7ace8000',
  );
  for (const term of ['8项实际写入', '1000', '1到20', 'ISO', 'shareable', 'never', 'basic'])
    expect(GROUP_MEMORY_OUTPUT_INSTRUCTION_V3).toContain(term);
});

it('只用固定类别指出顶层、角色、操作与各字段错误，不带原值', () => {
  const cases: [unknown, GroupMemoryRejection][] = [
    [null, 'group_memory_root_type'],
    [{ characters: [], episode: '', operations: {} }, 'group_memory_root_operations'],
    [{ characters: 'private value', episode: '' }, 'group_memory_characters_type'],
    [{ characters: Array(21).fill({}), episode: '' }, 'group_memory_characters_limit'],
    [{ characters: [], episode: {} }, 'group_memory_episode_type'],
    [{ characters: [null], episode: '' }, 'group_memory_character_type'],
    [result([null]), 'group_memory_operation_type'],
    [result([{ ...add, content: '  ' }]), 'group_memory_content_required'],
    [result([{ ...add, content: 'x'.repeat(1001) }]), 'group_memory_content_limit'],
    [result([{ ...add, category: 'private sample' }]), 'group_memory_category'],
    [result([{ ...add, importance: 10.5 }]), 'group_memory_importance'],
    [result([{ ...add, dueAt: '明天' }]), 'group_memory_due_at'],
    [result([{ ...add, sharingClass: 'unknown field value' }]), 'group_memory_sharing_class'],
  ];
  for (const [raw, reason] of cases) {
    rejected(raw, reason);
    expect(isGroupMemoryShapeRejection(reason)).toBe(true);
  }
  expect(isGroupMemoryShapeRejection('group_memory_source')).toBe(false);
  expect(() => parseGroupMemoryText('  ', refs)).toThrow('group_memory_empty_output');
});
it('明确的UTC偏移、枚举大小写和空白可无损归一，不猜无时区日期', () => {
  const parsed = parseGroupMemoryValue(
    result([
      {
        ...add,
        category: ' Preference ',
        sharingClass: ' NEVER ',
        dueAt: '2026-11-26T01:02:03.123456+08:00',
      },
    ]),
    refs,
  );
  expect(parsed.characters[0]?.operations[0]).toMatchObject({
    category: 'preference',
    sharingClass: 'never',
    dueAt: '2026-11-25T17:02:03.123456Z',
  });
  for (const date of ['2026-11-26', '2026-11-26T01:02:03', '2026-02-30T01:02:03+08:00'])
    rejected(result([{ ...add, dueAt: date }]), 'group_memory_due_at');
});
it('有完整写入时可省略共同经历；只有空外壳时必须明确作出无变化回答', () => {
  const { characters } = result([add]);
  for (const raw of [
    { characters },
    { characters, episode: null },
    { characters, operations: [] },
  ]) {
    expect(parseGroupMemoryValue(raw, refs)).toMatchObject({
      episode: '',
      characters: [{ operations: [{ action: 'ADD' }] }],
    });
  }
  rejected(
    { characters: [{ characterId: 'r1', operations: [{ action: 'NOOP' }] }] },
    'group_memory_episode_missing',
  );
  rejected({ characters: [], episode: null }, 'group_memory_episode_missing');
  rejected({ characters, episode: 42 }, 'group_memory_episode_type');
  rejected({ characters, operations: [add] }, 'group_memory_root_operations');
});
it('8项上限只计实际写入；核对每条NOOP的来源和健康，即使它排在末尾', () => {
  const writes = Array.from({ length: 8 }, (_, n) => ({ ...add, content: `合成事实${n}` }));
  const noops = Array.from({ length: 12 }, () => ({ action: 'NOOP' }));
  expect(
    parseGroupMemoryValue(result([...writes, ...noops]), refs).characters[0]?.operations,
  ).toHaveLength(8);
  rejected(result([...writes, add]), 'group_memory_operations_limit');
  rejected(result([...writes, ...noops, { action: 'NOOP' }]), 'group_memory_operations_raw_limit');
  rejected(
    result([...writes, { action: 'NOOP', sourceMessageIds: ['s9'] }]),
    'group_memory_source',
  );
  rejected(result([...writes, { action: 'NOOP', content: '经期记录' }]), 'group_memory_restricted');
});
it('共同经历按保存规则折叠和限长，限制范围内外的原文都进行隐私验证', () => {
  const text = '  群里\n一起  '.repeat(55);
  expect(parseGroupMemoryValue(result([add], text), refs).episode).toBe(
    text.replace(/\s+/gu, ' ').trim().slice(0, 120),
  );
  rejected(result([add], text + '经期记录'), 'group_memory_restricted');
});
