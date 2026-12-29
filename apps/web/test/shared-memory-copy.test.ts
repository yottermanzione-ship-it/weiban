import { describe, expect, it } from 'vitest';
import type { MemoryEntry } from '@weiban/contracts';
import { memoryCopy, memoryView } from '../src/features/shared-memory-copy.js';
describe('一起经历的事', () => {
  it('昵称跟着本人资料走，空昵称回退到你，不恢复旧强制称呼', () => {
    const line = '用户在雪天跟我说，明年用户想再来。';
    expect(memoryCopy(line, '小禾')).toBe('小禾在雪天跟我说，明年小禾想再来。');
    expect(memoryCopy(line, '  ')).toBe('你在雪天跟我说，明年你想再来。');
    expect(memoryCopy('{{user}}和{{userNickname}}', '$&')).toBe('$&和$&');
    expect(memoryCopy('我和用户的约定', '用户123')).toBe('我和你的约定');
  });
  it('保留直引、专业词、多人指代和自己写的记忆', () => {
    const src = '用户说：“我给其他用户写了《用户手册》。”用户的用户名和用户协议都要改。';
    expect(memoryCopy(src, '白')).toBe(
      '白说：“我给其他用户写了《用户手册》。”白的用户名和用户协议都要改。',
    );
    expect(memoryCopy('新用户、其他用户和付费用户的用户体验')).toBe(
      '新用户、其他用户和付费用户的用户体验',
    );
    const raw = { createdBy: 'user_manual', content: '用户说不要改这句' } as MemoryEntry;
    expect(memoryView(raw, '小禾')).toBe(raw);
  });
  it('打开编辑页不改原始记录，昵称展开也不超编辑上限', () => {
    const src = { createdBy: 'extracted', content: '用户在那一天唱了首歌' } as MemoryEntry;
    const view = memoryView(src, '小禾');
    expect(view.content).toBe('小禾在那一天唱了首歌');
    expect(src.content).toBe('用户在那一天唱了首歌');
    expect(memoryView({ ...src, content: '用户'.repeat(500) }, '好长的名字').content).toBe(
      '你'.repeat(500),
    );
  });
});
