import { describe, expect, it } from 'vitest';
import {
  isStandaloneStickerReduction,
  mentionsSendingOtherMedia,
  stickerFeedback,
} from '../../../platform/sticker-feedback.js';
import { stickerBudgetOpen, stickerTurn } from './sticker-rules.js';

describe('stickers only change for the user’s own, explicit preference', () => {
  it.each([
    ['以后不要给我发表情包', 'off'],
    ['我不喜欢表情包', 'off'],
    ['表情包可以，但少发一点', 'low'],
    ['表情包以后少发点', 'low'],
    ['以后你少发点表情包', 'low'],
    ['别老给我发表情包', 'low'],
    ['我现在很喜欢表情包', 'high'],
    ['你以后能不能少发点表情包？', 'low'],
    ['我不是不喜欢表情包，只是希望你少发一点', 'low'],
    ['表情包太多了', 'low'],
    ['我很喜欢你发的表情包，可以多发', 'high'],
    ['表情包频率恢复正常', 'normal'],
    ['之前说别发表情包，现在你可以发表情包了', 'normal'],
    ['表情包恢复默认', null],
    ['撤销刚才的表情包设置', 'undo'],
    ['先生说“别发表情包”', undefined],
    ['朋友说少发表情包', undefined],
    ['我不是说别发表情包', undefined],
    ['这张表情包很好看', undefined],
    ['我给你发个表情包', undefined],
    ['给我发个表情包', undefined],
    ['今天先别发表情包', undefined],
    ['少发点消息', undefined],
    ['文字少发点，表情包正常', undefined],
    ['不喜欢表情管理课', undefined],
    ['可以，但是少发点', undefined],
    ['别发 emoji', undefined],
  ])('%s', (text, result) => expect(stickerFeedback(String(text))).toBe(result));
  it('uses the topic from a quoted character sticker without reinterpreting unrelated text', () => {
    expect(stickerFeedback('少发一点', true)).toBe('low');
    expect(stickerFeedback('以后少发点', true)).toBe('low');
    expect(stickerFeedback('少发点文字', true)).toBeUndefined();
  });
  it('only supplies a default topic for the exact standalone future request', () => {
    for (const text of ['以后少发点', ' 以后，少发点。 ', '以后少发点！']) {
      expect(isStandaloneStickerReduction(text), text).toBe(true);
    }
    for (const text of [
      '少发点',
      '这次少发点',
      '“以后少发点”',
      '朋友说以后少发点',
      '以后少发点？',
      '以后少发点消息',
      '以后少发点照片',
      '以后少发点语音',
      '以后少发点文字',
    ]) {
      expect(isStandaloneStickerReduction(text), text).toBe(false);
    }
    expect(mentionsSendingOtherMedia('以后别总给我发这么多张照片')).toBe(true);
    expect(mentionsSendingOtherMedia('可以多发语音消息')).toBe(true);
    expect(mentionsSendingOtherMedia('我刚在整理照片')).toBe(false);
    expect(mentionsSendingOtherMedia('我刚发现了一张照片')).toBe(false);
    expect(mentionsSendingOtherMedia('可以发照片，也可以发表情包')).toBe(false);
  });
});
const row = (key: string, type = 'text') => ({ client_msg_id: key, content_type: type });
describe('distinct actual turns and separate proactive limits', () => {
  it('ignores split bubbles and all speakers in one group round', () => {
    expect(stickerTurn('group:trigger:1:b2')).toEqual(stickerTurn('group:trigger:0:sticker'));
    expect(stickerTurn('self-chat:group:date:3:sticker')).toEqual({
      key: 'self-chat:group:date',
      proactive: true,
    });
    const last = row('reply:first:2', 'sticker');
    const split = Array.from({ length: 12 }, (_, i) => row('reply:one:' + i));
    expect(stickerBudgetOpen('high', [...split, last], false)).toBe(false);
    expect(stickerBudgetOpen('high', [row('reply:two:0'), ...split, last], false)).toBe(true);
    expect(stickerBudgetOpen('low', [row('reply:two:0'), ...split, last], false)).toBe(false);
    expect(
      stickerBudgetOpen('high', [row('reply:two:0'), ...split, last], false, 'reply:two'),
    ).toBe(false);
    expect(
      stickerBudgetOpen(
        'high',
        [row('group:trigger:0:sticker', 'sticker')],
        false,
        'group:trigger',
      ),
    ).toBe(false);
  });
  it('passive turns cannot pay down the autonomous interval', () => {
    const userReplies = Array.from({ length: 24 }, (_, i) => row('reply:' + i + ':0'));
    expect(stickerBudgetOpen('low', userReplies, true)).toBe(false);
    const pro = (n: number) => Array.from({ length: n }, (_, i) => row('proactive:' + i + ':0'));
    expect(stickerBudgetOpen('low', pro(2), true)).toBe(true);
    const last = row('proactive:first:form:0', 'sticker');
    expect(stickerBudgetOpen('low', [...pro(18), ...userReplies, last], true)).toBe(false);
    expect(stickerBudgetOpen('low', [...pro(19), last], true)).toBe(true);
  });
});
