import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Message } from '@weiban/contracts';
import { dialogueAction, quoteChoices, quoteHint, takeQuote } from './dialogue-cues.js';
import { replySceneInstruction } from './character-prompt.js';
it('旁白开关只影响动作，保留普通括号，语音提示与聊天互斥', () => {
  const s = '(抬头看了眼窗外)刚下过雪。*笑了笑* 明天（周三）见';
  expect(dialogueAction(s, true)).toBe('（抬头看了眼窗外）刚下过雪。 明天（周三）见');
  expect(dialogueAction(s, false)).toBe('刚下过雪。 明天（周三）见');
  expect(dialogueAction('（轻轻点头）', true)).toBe('');
  const ordinary = '这个词（将来）带时间义。（声音设置）里能调。（抱歉）';
  expect(dialogueAction(ordinary, false)).toBe(ordinary);
  expect(dialogueAction('好啊。（把杯子放到一旁）', false)).toBe('好啊。');
  expect(dialogueAction('（抿了口茶）我也是。（眨了下眼）', true)).toBe('（抿了口茶）我也是。');
  expect(dialogueAction('【动作：你点了点头】好啊', true)).toBe('好啊');
  const make = (voiceCall: boolean) =>
    replySceneInstruction({
      voiceCall,
      actionNarration: true,
      splitBubbles: true,
      maxTextBubbles: 4,
      privateMode: true,
    });
  expect(make(false)).toContain('全角圆括号');
  expect(make(false)).toContain('不替对方决定');
  expect(make(false)).not.toContain('不输出JSON或括号动作');
  expect(make(true)).not.toContain('全角圆括号');
});
it('只允许同轮候选编号，正文没有引用时不引，恶意或重复标记不生效', () => {
  const ref = { messageId: randomUUID(), seq: 4 };
  expect(takeQuote('[引用:1]\n那张票还在吗？', [ref], true)).toEqual({
    text: '那张票还在吗？',
    quote: ref,
  });
  for (const raw of [
    '你这么一说',
    '[引用:9]没忘',
    '［引用：1］[引用:1]',
    '算了[引用:1]',
    '[引用:1]',
    '【引用：' + randomUUID() + '】见过',
  ]) {
    const r = takeQuote(raw, [ref], true);
    expect(r.text).not.toContain('引用');
    expect(r.quote).toBeUndefined();
  }
  expect(takeQuote('[引用:1]没忘', [ref], false)).toEqual({ text: '没忘', quote: undefined });
});
it('只从可见普通文本选，不重复暴露本轮、健康、私密、他人或撤回的内容', () => {
  const src = {
    senderKind: 'user',
    scope: 'normal',
    status: 'normal',
    messageId: randomUUID(),
    seq: 1,
    content: { type: 'text', text: '很喜欢下雪' },
  } as Message;
  const hidden = { ...src, messageId: randomUUID(), content: { type: 'text', text: '不进提示' } };
  const rows = [
    src,
    { ...hidden, status: 'recalled' },
    { ...hidden, scope: 'adult' },
    { ...hidden, senderKind: 'character' },
    { ...hidden, labels: ['health'] },
    { ...hidden, seq: 15 },
  ] as Message[];
  const list = quoteChoices(rows, 15);
  expect(list).toEqual([{ messageId: src.messageId, seq: 1 }]);
  expect(quoteHint(list, rows)).toContain('很喜欢下雪');
  expect(quoteHint(list, rows)).not.toContain('不进提示');
  expect(quoteHint([], rows)).toBe('');
});
