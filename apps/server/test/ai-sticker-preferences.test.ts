import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ChatAdminPort, ChatParticipantPort, MessageContent } from '@weiban/contracts';
import { CHAT_ADMIN_PORT, CHAT_PARTICIPANT_PORT } from '../src/modules/chat/index.js';
import { ContactsCommands } from '../src/modules/contacts/testing.js';
import { MembershipService } from '../src/modules/identity/testing.js';
import { makeIsolatedApp } from './support/isolated-app.js';
import { describeDb, roundTripMigration } from './support/db.js';

describeDb('AI sticker preferences across settings, user feedback and locked delivery', () => {
  let qa: Awaited<ReturnType<typeof makeIsolatedApp>>;
  let owner: Awaited<ReturnType<typeof qa.user>>;
  const roles: { id: string; chat: string; participant: string }[] = [];
  let group: string;
  const defaults = '/me/companion-defaults';
  const roleSettings = (id: string) => '/characters/' + id + '/companion-settings';
  const sticker: MessageContent = {
    type: 'sticker',
    source: 'library',
    stickerId: randomUUID(),
    mediaId: randomUUID(),
    description: '合成贴图',
  };
  beforeAll(async () => {
    qa = await makeIsolatedApp();
    await roundTripMigration('0179_ai_sticker_preferences');
    owner = await qa.user('qa_sticker_controls');
    for (let i = 0; i < 2; i++) {
      const created = await qa.http(owner.token, '/characters/custom', 'POST', {
        name: '合成贴图角色' + i,
        description:
          '这是一位完全虚构的成年角色，喜欢阅读和观察日常，语气自然简洁，尊重他人边界，愿意认真倾听。所有资料均为本地验收合成内容。',
        classification: {
          basis: 'original',
          realPersonKind: null,
          ageSetting: 'adult',
          childAppearance: false,
        },
      });
      expect(created.status).toBe(200);
      const id = created.data.characterId;
      const contacts = qa.app.get(ContactsCommands);
      await contacts.add(owner.id, { characterId: id });
      const { rows } = await qa.db.query<{ request_id: string; accept_after: Date }>(
        'SELECT request_id,accept_after FROM contacts.contacts WHERE user_id=$1 AND character_id=$2',
        [owner.id, id],
      );
      qa.clock.advance(Math.max(0, rows[0]!.accept_after.getTime() - qa.clock.nowMs()));
      await contacts.accept({ userId: owner.id, characterId: id, requestId: rows[0]!.request_id });
      const ref = await qa.db.query<{ chat: string; participant: string }>(
        `SELECT c.id AS chat,p.id AS participant FROM chat.conversations c JOIN chat.participants p ON p.conversation_id=c.id AND p.kind='character' WHERE c.owner_user_id=$1 AND c.character_id=$2`,
        [owner.id, id],
      );
      roles.push({ id, ...ref.rows[0]! });
    }
    await qa.db.transaction((tx) =>
      qa.app
        .get(MembershipService)
        .extendProPlus({ userId: owner.id, months: 1, operatorUserId: null }, tx),
    );
    const created = await qa.http(owner.token, '/groups', 'POST', {
      clientRequestId: randomUUID(),
      characterIds: roles.map((r) => r.id),
    });
    expect(created.status).toBe(201);
    group = created.data.conversationId;
  }, 120_000);
  afterAll(async () => {
    await qa?.close();
  });
  async function send(chat: string, text: string, key = randomUUID()) {
    const res = await qa.http(owner.token, '/conversations/' + chat + '/messages', 'POST', {
      clientMsgId: key,
      content: { type: 'text', text },
    });
    expect(res.status).toBe(200);
  }
  async function batch(chat: string, ...items: { text: string; quoteMessageId?: string }[]) {
    const messages = items.map(({ text, quoteMessageId }) => ({
      clientMsgId: randomUUID(),
      content: { type: 'text', text },
      quoteMessageId,
    }));
    const url = '/conversations/' + chat;
    expect(
      (
        await qa.http(owner.token, url + '/edit-activity', 'POST', {
          batchKey: messages[0]!.clientMsgId,
        })
      ).status,
    ).toBe(204);
    qa.clock.advance(5_000);
    const result = await qa.http(owner.token, url + '/message-batches', 'POST', {
      items: messages,
    });
    expect(result.status).toBe(200);
    expect(
      result.data.items.map(
        (item: { message: { content: MessageContent } }) => item.message.content,
      ),
    ).toEqual(messages.map((item) => item.content));
    return result.data.items[0].message.messageId as string;
  }
  it('feedback is scoped, reversible, retry-safe and survives fresh reads; the account switch wins', async () => {
    const [first, other] = roles as [(typeof roles)[number], (typeof roles)[number]];
    const path = roleSettings(first.id),
      second = roleSettings(other.id),
      groupPath = '/groups/' + group + '/companion-settings';
    expect((await qa.http(owner.token, defaults)).data).toMatchObject({
      aiStickersEnabled: true,
      aiStickerFrequency: 'low',
    });
    expect((await qa.http(owner.token, path)).data.aiStickerFrequency).toBe(null);
    const originalKey = randomUUID();
    await send(first.chat, '以后不要给我发表情包', originalKey);
    await send(first.chat, '给我发个表情包');
    expect((await qa.http(owner.token, path)).data.aiStickerFrequency).toBe('off');
    await send(first.chat, '表情包可以，但少发一点');
    await send(first.chat, '撤销刚才的表情包设置');
    expect((await qa.http(owner.token, path)).data.aiStickerFrequency).toBe('off');
    await send(first.chat, '我很喜欢你发的表情包，可以多发');
    await send(first.chat, '以后不要给我发表情包', originalKey);
    expect((await qa.http(owner.token, path)).data.aiStickerFrequency).toBe('high');
    expect((await qa.http(owner.token, second)).data.aiStickerFrequency).toBe(null);
    await send(group, '以后少发点表情包');
    expect((await qa.http(owner.token, groupPath)).data.aiStickerFrequency).toBe('low');
    expect((await qa.http(owner.token, path)).data.aiStickerFrequency).toBe('high');
    expect(
      (await qa.http(owner.token, defaults, 'PATCH', { aiStickersEnabled: false })).status,
    ).toBe(200);
    expect((await qa.http(owner.token, path)).data).toMatchObject({
      aiStickersEnabled: false,
      aiStickerFrequency: 'high',
    });
    const mine = {
      type: 'sticker',
      source: 'user',
      stickerId: randomUUID(),
      mediaId: randomUUID(),
      description: null,
    };
    await qa.db.query(
      'INSERT INTO media.user_stickers(id,user_id,media_id,sort_order,created_at) VALUES($1,$2,$3,0,now())',
      [mine.stickerId, owner.id, mine.mediaId],
    );
    const manual = await qa.http(
      owner.token,
      '/conversations/' + first.chat + '/messages',
      'POST',
      { clientMsgId: randomUUID(), content: mine },
    );
    expect(manual.status).toBe(200);
    expect(manual.data.message.senderKind).toBe('user');
    const writer = qa.app.get<ChatParticipantPort>(CHAT_PARTICIPANT_PORT);
    const turn = 'reply:' + randomUUID();
    const post = (key: string, content: MessageContent) =>
      writer.postMessage({
        conversationId: first.chat,
        senderParticipantId: first.participant,
        idempotencyKey: key,
        content,
        expectedScope: 'normal',
      });
    expect((await post(turn + ':0', { type: 'text', text: '文字照常' })).ok).toBe(true);
    expect(await post(turn + ':1', sticker)).toMatchObject({
      ok: false,
      error: 'ai_sticker_skipped',
    });
    await qa.http(owner.token, defaults, 'PATCH', { aiStickersEnabled: true });
    const keys = [turn + ':1', 'reply:' + randomUUID() + ':1'];
    const concurrency = await Promise.all(keys.map((key) => post(key, sticker)));
    expect(concurrency.filter((result) => result.ok)).toHaveLength(1);
    const winner = concurrency.findIndex((result) => result.ok);
    expect(await post(keys[winner]!, sticker)).toEqual(concurrency[winner]);
    expect(
      (await qa.http(owner.token, groupPath, 'PATCH', { aiStickerFrequency: null })).data
        .aiStickerFrequency,
    ).toBe(null);
    await qa.db.transaction((tx) =>
      qa.app
        .get<ChatAdminPort>(CHAT_ADMIN_PORT)
        .clearDirectConversation(tx, { userId: owner.id, characterId: first.id }),
    );
    expect((await qa.http(owner.token, path)).data.aiStickerFrequency).toBe(null);
  }, 60_000);
  it('remembers a standalone future request in the direct chat that sent it through the quiet batch', async () => {
    const [first, other] = roles as [(typeof roles)[number], (typeof roles)[number]];
    const secondUser = await qa.user('qa_sticker_second');
    const secondChat = await qa.db.transaction((tx) =>
      qa.app.get<ChatAdminPort>(CHAT_ADMIN_PORT).ensureDirectConversation(tx, {
        userId: secondUser.id,
        characterId: first.id,
        restoreHistory: true,
      }),
    );
    const account = await qa.http(owner.token, defaults, 'PATCH', { aiStickerFrequency: 'high' });
    expect(account.data.aiStickerFrequency).toBe('high');
    const instructionId = await batch(first.chat, { text: '以后少发点' });
    expect((await qa.http(owner.token, '/conversations/' + first.chat)).status).toBe(200);
    expect((await qa.http(owner.token, roleSettings(first.id))).data.aiStickerFrequency).toBe(
      'low',
    );
    expect((await qa.http(owner.token, defaults)).data.aiStickerFrequency).toBe('high');
    expect((await qa.http(secondUser.token, defaults)).data.aiStickerFrequency).toBe('low');
    expect(
      (
        await qa.db.query(
          'SELECT ai_sticker_frequency FROM chat.conversations WHERE id=$1 AND owner_user_id=$2',
          [secondChat.conversationId, secondUser.id],
        )
      ).rows,
    ).toEqual([{ ai_sticker_frequency: null }]);
    const otherPath = roleSettings(other.id);
    const unchanged = async () =>
      expect((await qa.http(owner.token, otherPath)).data.aiStickerFrequency).toBeNull();
    await unchanged();
    await batch(group, { text: '以后少发点' });
    expect(
      (await qa.http(owner.token, '/groups/' + group + '/companion-settings')).data
        .aiStickerFrequency,
    ).toBeNull();
    const forward = await qa.http(
      owner.token,
      '/conversations/' + first.chat + '/forward',
      'POST',
      {
        mode: 'individual',
        clientRequestId: randomUUID(),
        messageIds: [instructionId],
        targetConversationIds: [other.chat],
      },
    );
    expect(forward.data.results[0]).toMatchObject({ ok: true, conversationId: other.chat });
    await unchanged();
    const topic = await batch(other.chat, { text: '到家了吗？' });
    await batch(other.chat, { text: '以后少发点', quoteMessageId: topic });
    await unchanged();
    await batch(other.chat, { text: '给我发些语音消息' }, { text: '以后，少发点。' });
    await unchanged();
    await batch(
      other.chat,
      ...['少发点', '她说“以后少发点”', '这次少发点', '以后少发点文字'].map((text) => ({ text })),
    );
    await unchanged();
    const writer = qa.app.get<ChatParticipantPort>(CHAT_PARTICIPANT_PORT);
    const roleSticker = await writer.postMessage({
      conversationId: other.chat,
      senderParticipantId: other.participant,
      idempotencyKey: 'reply:' + randomUUID() + ':1',
      content: sticker,
      expectedScope: 'normal',
    });
    if (!roleSticker.ok) throw new Error(roleSticker.error);
    await batch(other.chat, { text: '以后少发点', quoteMessageId: roleSticker.value.messageId });
    expect((await qa.http(owner.token, otherPath)).data.aiStickerFrequency).toBe('low');
  }, 60_000);
  it('delivers the new text and keeps the existing preference when the preceding text is unreadable', async () => {
    const role = roles[0]!;
    const path = roleSettings(role.id);
    expect(
      (await qa.http(owner.token, path, 'PATCH', { aiStickerFrequency: 'normal' })).data
        .aiStickerFrequency,
    ).toBe('normal');
    const previousId = await batch(role.chat, { text: '一条旧消息' });
    await qa.db.query('UPDATE chat.messages SET content_ciphertext=$2 WHERE id=$1', [
      previousId,
      Buffer.from('unreadable synthetic fixture'),
    ]);
    const newId = await batch(role.chat, { text: '以后少发点' });
    expect(
      (await qa.http(owner.token, '/conversations/' + role.chat)).data.lastMessage.messageId,
    ).toBe(newId);
    expect((await qa.http(owner.token, path)).data.aiStickerFrequency).toBe('normal');
  });
  it('saves legacy direct and group forms without rolling back newer sticker choices', async () => {
    const role = roles[1]!;
    const rolePath = roleSettings(role.id);
    const groupPath = '/groups/' + group + '/companion-settings';
    const patch = async (path: string, body: unknown) => {
      const result = await qa.http(owner.token, path, 'PATCH', body);
      expect(result.status).toBe(200);
      return result.data;
    };
    await patch(defaults, { aiStickersEnabled: true });
    await patch(rolePath, { aiStickerFrequency: 'high' });
    await patch(groupPath, { aiStickerFrequency: 'high' });
    const roleForm = (await qa.http(owner.token, rolePath)).data;
    const groupForm = (await qa.http(owner.token, groupPath)).data;
    for (const form of [roleForm, groupForm]) {
      expect(form).toMatchObject({ aiStickersEnabled: true, aiStickerFrequency: 'high' });
    }
    await send(role.chat, '以后少发点表情包');
    await send(group, '以后少发点表情包');
    await patch(defaults, { aiStickersEnabled: false });

    const voiceId = randomUUID();
    await qa.db.query(
      "INSERT INTO media.voices(id,name,provider_voice_key,model_key,enabled,created_at,updated_at) VALUES($1,'测试音色','synthetic','synthetic',true,now(),now())",
      [voiceId],
    );
    const latest = { aiStickersEnabled: false, aiStickerFrequency: 'low' };
    expect(
      await patch(rolePath, { ...roleForm, scenarioMode: 'daily', personaFit: 4, voiceId }),
    ).toMatchObject({
      scenarioMode: 'daily',
      personaFit: 4,
      voiceId,
      ...latest,
    });
    expect(await patch(groupPath, { ...groupForm, selfChatEnabled: false })).toMatchObject({
      selfChatEnabled: false,
      ...latest,
    });
    expect(await patch(rolePath, { personaFit: 2 })).toMatchObject({ personaFit: 2, ...latest });
    expect(
      await patch(rolePath, { aiStickerFrequency: 'normal', splitBubbles: false }),
    ).toMatchObject({
      aiStickerFrequency: 'normal',
      splitBubbles: false,
    });
    expect(await patch(groupPath, { aiStickerFrequency: 'normal' })).toMatchObject({
      aiStickerFrequency: 'normal',
    });
    expect((await qa.http(owner.token, defaults)).data.aiStickersEnabled).toBe(false);
  });
});
