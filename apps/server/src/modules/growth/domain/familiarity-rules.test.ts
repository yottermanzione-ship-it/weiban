import { describe, expect, it } from 'vitest';
import { P25_FAMILIARITY } from '../../../platform/index.js';
import {
  effectiveStage,
  evaluateUserMessage,
  levelFromPoints,
  scaledPoints,
} from './familiarity-rules.js';

const t0 = new Date('2026-10-20T08:00:00.000Z');
const later = (ms: number) => new Date(t0.getTime() + ms);

describe('16 号 §11 好感度参数', () => {
  it('免费 +4 / 上限 180；PRO+ 翻倍为 +8 / 上限 360', () => {
    expect(scaledPoints(P25_FAMILIARITY.points.userMessage, false)).toEqual({
      points: 4,
      dailyCap: 180,
    });
    expect(scaledPoints(P25_FAMILIARITY.points.userMessage, true)).toEqual({
      points: 8,
      dailyCap: 360,
    });
  });

  it('原有加分项同样翻倍', () => {
    expect(scaledPoints(P25_FAMILIARITY.points.activeChatDay, true).points).toBe(20);
    expect(scaledPoints(P25_FAMILIARITY.points.firstTimeInteraction, true).points).toBe(10);
  });

  it('初识和亲密好友不变，之后每次升级所需点数增加，连续聊也不能一天满级', () => {
    const thresholds = [0, 100, 400, 900, 1650, 2800];
    expect(P25_FAMILIARITY.defaultStageThresholds).toEqual(thresholds);
    for (const [i, threshold] of thresholds.entries()) {
      expect(levelFromPoints(threshold)).toBe(i + 1);
      if (i > 0) expect(levelFromPoints(threshold - 1)).toBe(i);
      if (i > 1)
        expect(threshold - thresholds[i - 1]!).toBeGreaterThan(
          thresholds[i - 1]! - thresholds[i - 2]!,
        );
    }
    expect(levelFromPoints(scaledPoints(4, true).dailyCap)).toBe(2);
    expect(levelFromPoints(700)).toBe(3);
    expect(effectiveStage(6, 700, thresholds, 6)).toBe(6);
    expect(effectiveStage(5, 600, thresholds, 6)).toBe(5);
    expect(effectiveStage(6, 700, thresholds, 3)).toBe(3);
    expect(effectiveStage(1, 500, [0, 50, 100, 200, 300, 400], 6)).toBe(6);
  });
});

describe('evaluateUserMessage 有效消息判定', () => {
  const first = { lastMessageHash: null, lastMessageScoredAt: null };

  it('第一条两个字以上的消息有效', () => {
    expect(evaluateUserMessage({ text: '你好', sentAt: t0, ...first }).valid).toBe(true);
  });

  it('去掉空白后不足 2 个字无效', () => {
    expect(evaluateUserMessage({ text: ' 嗯 ', sentAt: t0, ...first }).valid).toBe(false);
    expect(evaluateUserMessage({ text: ' \n\t ', sentAt: t0, ...first }).valid).toBe(false);
    expect(evaluateUserMessage({ text: '嗯 嗯', sentAt: t0, ...first }).valid).toBe(true);
  });

  it('与上一条内容相同（忽略空白）无效', () => {
    const a = evaluateUserMessage({ text: '早上好', sentAt: t0, ...first });
    const again = evaluateUserMessage({
      text: '早上 好',
      sentAt: later(10_000),
      lastMessageHash: a.hash,
      lastMessageScoredAt: t0,
    });
    expect(again.valid).toBe(false);
    expect(again.hash).toBe(a.hash);
  });

  it('距上一条计分消息不足 3 秒无效，满 3 秒有效', () => {
    const prev = evaluateUserMessage({ text: '在吗', sentAt: t0, ...first });
    const base = { lastMessageHash: prev.hash, lastMessageScoredAt: t0 };
    expect(evaluateUserMessage({ text: '睡了吗', sentAt: later(2_999), ...base }).valid).toBe(
      false,
    );
    expect(evaluateUserMessage({ text: '睡了吗', sentAt: later(3_000), ...base }).valid).toBe(true);
  });

  it('乱序到达不得回退计分时刻或覆盖最新消息指纹', () => {
    const base = { lastMessageHash: 'x', lastMessageScoredAt: t0 };
    expect(evaluateUserMessage({ text: '你好呀', sentAt: later(-1_000), ...base }).valid).toBe(
      false,
    );
    expect(evaluateUserMessage({ text: '你好呀', sentAt: later(-5_000), ...base }).valid).toBe(
      false,
    );
    expect(evaluateUserMessage({ text: '你好呀', sentAt: later(-5_000), ...base }).hash).toBe('x');
  });

  it('先后处理零秒、十秒、一秒，再到十三秒时，旧消息不会突破间隔或重复内容限制', () => {
    let lastMessageHash: string | null = null,
      lastMessageScoredAt: Date | null = null;
    const valid: boolean[] = [];
    for (const [text, ms] of [
      ['今天好吗', 0],
      ['已经好了', 10_000],
      ['今天再说', 1000],
      ['已经好了', 13_000],
      ['周末见吧', 13_000],
    ] as const) {
      const sentAt = later(ms);
      const result = evaluateUserMessage({ text, sentAt, lastMessageHash, lastMessageScoredAt });
      lastMessageHash = result.hash;
      if (result.valid) lastMessageScoredAt = sentAt;
      valid.push(result.valid);
    }
    expect(valid).toEqual([true, true, false, false, true]);
  });

  it('emoji 按一个字计', () => {
    expect(evaluateUserMessage({ text: '😀', sentAt: t0, ...first }).valid).toBe(false);
    expect(evaluateUserMessage({ text: '😀😀', sentAt: t0, ...first }).valid).toBe(true);
  });
});
