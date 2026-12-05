import type { Message } from '@weiban/contracts';
import { describe, expect, it } from 'vitest';
import { nudgeText, readableMessageText } from './content-text.js';
import { MediaAiService } from './media-ai.js';

const target = '00000000-0000-4000-8000-000000000001';

it('用户回复宠物邀请时，历史中保留角色说的话', async () => {
  const text = '要一起去看看团子吗？';
  const invitation: Message = {
    messageId: target,
    conversationId: target,
    seq: 1,
    senderParticipantId: target,
    senderKind: 'character',
    createdAt: '2026-12-05T00:00:00Z',
    scope: 'normal',
    status: 'normal',
    quote: null,
    clientMsgId: null,
    recalledAt: null,
    content: {
      type: 'action_card',
      cardKind: 'pet_visit',
      text,
      actions: [{ actionId: 'visit', label: '去看看', style: 'primary' }],
      ref: { kind: 'pet', id: target },
    },
  };
  expect(readableMessageText(invitation)).toBe(text);
  const media = Object.create(MediaAiService.prototype) as MediaAiService;
  const rendered = await media.render(
    { userId: target, characterId: target, conversationId: target },
    invitation,
    { fresh: false, selfNames: [], captions: new Map() },
  );
  expect(rendered).toEqual({ text });
});

describe('3.27 拍一拍进模型上下文', () => {
  it('私聊按角色视角：用户拍了拍你 / 你拍了拍用户（带用户后缀）', () => {
    expect(
      nudgeText({ type: 'nudge', targetParticipantId: target, targetKind: 'character' }, 'user'),
    ).toContain('用户拍了拍你');
    expect(
      nudgeText(
        { type: 'nudge', targetParticipantId: target, targetKind: 'user', suffix: '的小脑袋' },
        'character',
      ),
    ).toBe('[拍一拍：你拍了拍用户的小脑袋]');
    expect(
      nudgeText(
        { type: 'nudge', targetParticipantId: target, targetKind: 'user', suffix: '的肩膀' },
        'user',
      ),
    ).toBe('[拍一拍：用户拍了拍自己的肩膀]');
  });

  it('群聊带名字；旧消息没有 targetKind 也能读', () => {
    expect(
      nudgeText({ type: 'nudge', targetParticipantId: target }, 'user', {
        sender: '小明',
        target: '阿杰',
      }),
    ).toBe('[拍一拍：小明拍了拍阿杰]');
    const message = {
      senderKind: 'user',
      content: { type: 'nudge', targetParticipantId: target },
    } as unknown as Message;
    expect(readableMessageText(message)).toContain('用户拍了拍你');
  });
});
