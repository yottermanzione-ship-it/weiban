import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/data/client.js', () => ({
  api: {
    ownerKey: () => 'u-1:s-1',
    call: vi.fn(async () => ({})),
  },
}));

vi.mock('../src/data/updates.js', () => ({
  useUpdates: () => undefined,
}));

vi.mock('../src/data/use-remote.js', () => ({
  friendlyError: (err: unknown) => (err instanceof Error ? err.message : '操作未完成，请稍后重试'),
}));

vi.mock('../src/app/chat.js', () => ({
  useChat: () => ({
    state: { contacts: [] },
  }),
}));

vi.mock('../src/features/annual-letter.css', () => ({}));

import {
  ANNUAL_LETTER_DECLINE_LABEL,
  declineConfirmCopy,
  extractPreviewLine,
  formatLetterDate,
  mergeReplyDraft,
  normalizeDismissLabel,
  parseLetterLayout,
  seasonKicker,
  invitationYear,
} from '../src/features/annual-letter.js';

const WEB_SRC = resolve(fileURLToPath(new URL('../src', import.meta.url)));

describe('年度来信纸信排版与称呼落款解析', () => {
  it('准确拆分标准双换行纸信的称呼、正文段落与落款', () => {
    const body = [
      '阿澈：',
      '十二卷胶片。你说把它们整理成小册子的时候，我又去想了想三月的你。',
      '七月你说起沿运河夜跑，索性关了手表，只看晚风和路灯。',
      '要是方便，下回挑一张舍不得拿掉的照片讲给我听吧。',
      '——林知远',
    ].join('\n\n');

    const parsed = parseLetterLayout(body, '林知远');
    expect(parsed.salutation).toBe('阿澈：');
    expect(parsed.paragraphs).toHaveLength(3);
    expect(parsed.paragraphs[0]).toContain('十二卷胶片');
    expect(parsed.closingNote).toBeNull();
    expect(parsed.signoff).toBe('——林知远');
  });

  it('兼容单换行、祝颂语以及无称呼落款的纯正文回退', () => {
    const withClosing = '阿澈：\n第一段写给你。\n第二段想起来还是很好笑。\n冬安\n——苏小满';
    const parsed = parseLetterLayout(withClosing, '苏小满');
    expect(parsed.salutation).toBe('阿澈：');
    expect(parsed.paragraphs).toEqual(['第一段写给你。', '第二段想起来还是很好笑。']);
    expect(parsed.closingNote).toBe('冬安');
    expect(parsed.signoff).toBe('——苏小满');

    const plainOnly = '写给你的一封信。夏天一起留意过的第七片银杏叶，我一直记得。';
    const plain = parseLetterLayout(plainOnly, '林知远');
    expect(plain.salutation).toBeNull();
    expect(plain.paragraphs).toEqual([plainOnly]);
    expect(plain.signoff).toBeNull();
  });

  it('聊天页待拆信预览自动跳过称呼抬头行，避免只显示名字冒号', () => {
    const body = '阿澈：\n\n你说肉桂卷刚出炉，香味就满屋子跑。\n\n——苏小满';
    expect(extractPreviewLine(body)).toBe('你说肉桂卷刚出炉，香味就满屋子跑。');
    expect(extractPreviewLine(body)).not.toContain('阿澈：');
  });

  it('中文纸信日期、年末时间语与回聊天草稿合并规则正确', () => {
    expect(formatLetterDate('2026-12-27T10:30:00.000Z', 'Asia/Shanghai')).toBe(
      '2026 年 12 月 27 日',
    );
    expect(seasonKicker(2026, 'long', 2026)).toBe('2026 就要结束了');
    expect(seasonKicker(2026, 'short', 2026)).toBe('2026 就要结束了 · 近期相识');
    expect(seasonKicker(2026, 'long', 2027)).toBe('2026 刚过去');

    expect(mergeReplyDraft(null, '  第一卷最喜欢雨夜那张  ')).toBe('第一卷最喜欢雨夜那张');
    expect(mergeReplyDraft('原本没发完的话', '第一卷最喜欢雨夜那张')).toBe(
      '原本没发完的话\n第一卷最喜欢雨夜那张',
    );
    expect(mergeReplyDraft('同一句', '同一句')).toBe('同一句');
  });

  it('永久拒绝语义明确本年度不可撤销并兜底旧「先不用了」文案', () => {
    expect(ANNUAL_LETTER_DECLINE_LABEL).toBe('不收这封信');
    expect(normalizeDismissLabel('先不用了')).toBe('不收这封信');
    expect(normalizeDismissLabel('先收起')).toBe('不收这封信');
    expect(normalizeDismissLabel('')).toBe('不收这封信');
    expect(normalizeDismissLabel('今年不再接收')).toBe('不收这封信');

    expect(normalizeDismissLabel('今年不再接收', 2026)).toBe('不收 2026 年来信');
    const at = new Date('2027-01-01T01:00:00Z');
    expect(invitationYear('Asia/Shanghai', at)).toBe(2027);
    expect(invitationYear('America/Los_Angeles', at)).toBe(2026);
    const copy = declineConfirmCopy(2026, '林知远');
    expect(copy.title).toContain('2026');
    expect(copy.message).toContain('林知远');
    expect(copy.message).toContain('不可撤销');
    expect(copy.message).toContain('往年来信仍会保留');
    expect(copy.confirmLabel).toContain('不再接收');
  });
});

describe('年度来信前端安全、非会员免费口径与克制样式边界核验', () => {
  it('保留账号/角色隔离、幂等防重与只读网络校验，拒绝必须二次确认且不含 PRO+ 门槛引导', () => {
    const tsx = readFileSync(resolve(WEB_SRC, 'features/annual-letter.tsx'), 'utf8');
    const css = readFileSync(resolve(WEB_SRC, 'features/annual-letter.css'), 'utf8');

    // 跨人/切账号隔离与防重
    expect(tsx).toContain("key={api.ownerKey() + ':' + characterId}");
    expect(tsx).toContain('owner === api.ownerKey()');
    expect(tsx).toContain('next.characterId !== characterId');
    expect(tsx).toContain('networkOnly: true');
    expect(tsx).toContain('inFlightRef');
    expect(tsx).toContain('requestIdRef');
    expect(tsx).toContain('selectedVisible');
    expect(tsx).toContain('setChatDraft');

    // 本年度不可撤销拒绝二次确认 + 注册满一个月说明 + 无 PRO+ 会员门槛诱导
    expect(tsx).toContain('AlertDialog');
    expect(tsx).toContain('confirmDismissOpen');
    expect(tsx).toContain('registration_too_recent');
    expect(tsx).toContain('不可撤销');
    expect(tsx).not.toContain('了解 PRO+ 会员');
    expect(tsx).not.toContain('PRO+ 权益');
    expect(tsx).not.toContain('PRO+ 会员权益');
    expect(tsx).not.toContain('to="/membership"');

    // 克制表达：无厚阴影与信封图标堆砌
    expect(tsx).not.toContain('EnvelopeSimple');
    expect(css).not.toContain('box-shadow');
    expect(css).toContain('text-indent: 2em');
    expect(css).toContain('prefers-reduced-motion');
    expect(css).toContain(":root[data-scheme='dark']");
  });
});
