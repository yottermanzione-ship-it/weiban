import { expect, it } from 'vitest';
import { groupMemorySubmission, parseGroupMemoryValue } from './group-memory-result.js';

const seed = 1204;
const roleId = '00000000-0000-4000-8000-000000000001';
const sourceId = '00000000-0000-4000-8000-000000000007';
const { refs } = groupMemorySubmission({
  shortRefs: true,
  targets: [{ id: roleId, memories: [] }],
  messages: [{ id: sourceId, sender: '当前用户', text: '合成事实', at: '2026-12-02T00:01:00Z' }],
  sourceIds: [sourceId],
});
const envelope = (operations: unknown[]) => ({
  characters: [{ characterId: 'r1', operations }],
  episode: '合成共同经历',
});

it('插入合法 NOOP 不改变群记忆内容、来源和排序，即使原始条数超过八条', () => {
  let state = seed;
  const pick = (limit: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state % limit;
  };

  // Exhaust each combination of accepted counts. Randomize each insertion without reordering writes.
  for (let writesCount = 0; writesCount <= 8; writesCount++) {
    const writes = Array.from({ length: writesCount }, (_, index) => ({
      action: 'ADD',
      category: 'preference',
      content: `合成事实${pick(10_000)}-${index}`,
      importance: pick(10) + 1,
      sourceMessageIds: ['s1'],
    }));
    const canonical = parseGroupMemoryValue(envelope(writes), refs);
    expect(canonical.characters[0]?.operations).toHaveLength(writesCount);
    for (let total = writesCount; total <= 20; total++) {
      const operations: unknown[] = [...writes];
      const withoutSource = { action: 'NOOP' };
      const withSource = { action: 'NOOP', sourceMessageIds: ['s1'] };
      while (operations.length < total) {
        operations.splice(pick(operations.length + 1), 0, pick(7) < 3 ? withoutSource : withSource);
      }
      const witness = `seed=${seed}, writes=${writesCount}, noops=${total - writesCount}`;
      expect(() => parseGroupMemoryValue(envelope(operations), refs), witness).not.toThrow();
      expect(parseGroupMemoryValue(envelope(operations), refs), witness).toEqual(canonical);
    }
  }
});
