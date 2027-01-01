import { describe, expect, it } from 'vitest';
import { speechInstruction, speechRate, speechText } from './speech-text.js';

describe('聊天文字转读的停顿', () => {
  it('四行一条消息，语气词短停，疑问有停顿，正文不泄露到指令', () => {
    const raw = '嗯\r我刚到家\u2028你吃饭了吗\n要不一起吃';
    const spoken = speechText(raw);
    expect(spoken).toBe('嗯，我刚到家。你吃饭了吗？要不一起吃');
    expect(speechInstruction(spoken)).toContain('问句');
    expect(speechInstruction(spoken)).not.toContain('吃饭');
    expect(speechRate(spoken)).toBe(0.92);
    expect(speechRate('收到')).toBe(1);
    expect(speechRate('我刚到家换了鞋子坐下')).toBe(0.96);
    expect(speechRate('今天心情不错'.repeat(7))).toBe(0.92);
  });
  it('不让引号、已有停顿或接续词产生生硬的双重句号', () => {
    expect(speechText('我也想去\n可是还在下雨')).toBe('我也想去，可是还在下雨');
    expect(speechText('“好！”\n明天见～\n晚安')).toBe('“好！”\n明天见～\n晚安');
    expect(speechText('等等\n……你别急')).toBe('等等\n……你别急');
  });
  it('未加句号的气泡保留全部文字，分隔符变成明确停顿', () => {
    const source = '我刚到家\n先喝口水\n等会儿和你说';
    expect(speechText(source)).toBe('我刚到家。先喝口水。等会儿和你说');
    expect(speechText(source).length).toBe(source.length);
  });
  it('已有标点和引号不被覆盖，段落、数字与英文保持原义', () => {
    expect(speechText('“到家了。”\n今天 3.14 公里，\n还行吗？')).toBe(
      '“到家了。”\n今天 3.14 公里，\n还行吗？',
    );
    expect(speechText('Hello\nHow are you?')).toBe('Hello;How are you?');
    expect(speechText('你好。今晚见！')).toBe('你好。今晚见！');
  });
  it('合并空行与回车不增加文字长度，不改写无换行原文', () => {
    for (const source of ['嗯\r\n\r\n好的', '  我听着\n  慢慢说  ', '', '没有分行的一句话']) {
      expect(speechText(source).length).toBeLessThanOrEqual(source.trim().length);
      expect(speechText(source).replace(/[\p{P}\s]/gu, '')).toBe(source.replace(/[\p{P}\s]/gu, ''));
    }
  });
});
