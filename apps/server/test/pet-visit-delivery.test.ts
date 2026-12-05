import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  ChatEndpoints,
  PetEndpoints,
  SyncEndpoints,
  type ContactsReadPort,
  type ModelGatewayPort,
} from '@weiban/contracts';
import { EcologyService } from '../src/modules/ai-runtime/testing.js';
import { BillingAdminService } from '../src/modules/billing/index.js';
import { CONTACTS_READ_PORT } from '../src/modules/contacts/index.js';
import { ContactsCommands } from '../src/modules/contacts/testing.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import { MembershipService } from '../src/modules/identity/testing.js';
import { MODEL_GATEWAY_PORT } from '../src/modules/model-access/index.js';
import { describeDb } from './support/db.js';
import { makeIsolatedApp } from './support/isolated-app.js';

describeDb('宠物邀请从角色唤醒到私聊历史和同步', () => {
  let qa: Awaited<ReturnType<typeof makeIsolatedApp>>;
  const petName = '团团';
  const inviteText = `我正要去看${petName}，要不要一起去看看？`;
  const generateText = vi.fn<ModelGatewayPort['generateText']>(async (input) => {
    let text: string;
    if (input.roleWakeDecision) {
      const prompt = input.messages.find(({ role }) => role === 'user')?.content;
      if (typeof prompt !== 'string') throw new Error('唤醒缺少候选动作');
      const { questions } = JSON.parse(prompt) as { questions: { id: string }[] };
      const actions = questions.some(({ id }) => id === 'play_pet')
        ? [{ id: 'play_pet', confidence: 0.99 }]
        : [];
      text = JSON.stringify({ actions });
    } else if (input.purpose === 'proactive') {
      text = inviteText;
    } else if (input.meta?.promptTemplateVersion === 'ecology-murmur-v1') {
      text = '刚刚看了看手机。';
    } else {
      throw new Error(`意外的模型请求：${input.purpose}`);
    }
    return {
      ok: true,
      value: {
        text,
        modelKey: 'synthetic/pet-visit',
        usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, estimated: false },
        chargedMicros: 0,
        latencyMs: 1,
        usageRecordId: randomUUID(),
      },
    };
  });

  beforeAll(async () => {
    const gateway: ModelGatewayPort = {
      generateText,
      getModelStatus: async () => ({ available: true, reason: null }),
    };
    qa = await makeIsolatedApp([{ token: MODEL_GATEWAY_PORT, value: gateway }]);
  });
  afterAll(async () => qa?.close());

  it('选中同一用户和角色的宠物，只发一张有当前名字的卡，重放和当天后续唤醒不重复', async () => {
    const owner = await qa.user('qa_pet_visit_owner');
    const other = await qa.user('qa_pet_visit_other');
    const admin = await qa.app
      .get(IdentityCommands)
      .createAdmin('qa_pet_visit_admin', randomUUID());
    await qa.app.get(BillingAdminService).adjust(admin, owner.id, {
      direction: 'grant',
      points: 100,
      reason: '宠物邀请隔离测试',
      idempotencyKey: randomUUID(),
    });
    await qa.db.transaction((tx) =>
      qa.app
        .get(MembershipService)
        .extendProPlus({ userId: owner.id, months: 1, operatorUserId: admin }, tx),
    );
    const created = await qa.http(owner.token, '/characters/custom', 'POST', {
      name: '合成宠物角色',
      description:
        '这是一位完全虚构的成年角色，喜欢阅读和照顾小动物，说话自然简洁，尊重他人的边界，平时喜欢与朋友分享身边的小事。',
      classification: {
        basis: 'original',
        realPersonKind: null,
        ageSetting: 'adult',
        childAppearance: false,
      },
    });
    expect(created.status, JSON.stringify(created.data)).toBe(200);
    const characterId = created.data.characterId as string;
    const contacts = qa.app.get(ContactsCommands);
    await contacts.add(owner.id, { characterId });
    const { rows } = await qa.db.query<{ request_id: string; accept_after: Date }>(
      'SELECT request_id,accept_after FROM contacts.contacts WHERE user_id=$1 AND character_id=$2',
      [owner.id, characterId],
    );
    qa.clock.set(rows[0]!.accept_after.toISOString());
    await contacts.accept({ userId: owner.id, characterId, requestId: rows[0]!.request_id });
    const contact = await qa.app
      .get<ContactsReadPort>(CONTACTS_READ_PORT)
      .getActiveContact(owner.id, characterId);
    expect(contact?.conversationId).toBeTruthy();
    const path = `/conversations/${contact!.conversationId}`;

    const speciesResponse = await qa.http(owner.token, '/pets/species');
    expect(speciesResponse.status).toBe(200);
    const [species] = PetEndpoints.listSpecies.response.parse(speciesResponse.data).items;
    expect(species).toBeDefined();
    const adopted = await qa.http(owner.token, '/pets', 'POST', {
      clientRequestId: randomUUID(),
      characterId,
      speciesId: species!.speciesId,
      appearanceId: species!.appearances[0]!.appearanceId,
      name: '豆豆',
    });
    expect(adopted.status).toBe(201);
    const { petId } = PetEndpoints.adopt.response.parse(adopted.data);
    const renamed = await qa.http(owner.token, `/pets/${petId}`, 'PATCH', { name: petName });
    expect(renamed.status).toBe(200);
    expect(PetEndpoints.updatePet.response.parse(renamed.data)).toMatchObject({
      petId,
      characterId,
      name: petName,
    });
    expect(
      (
        await qa.http(owner.token, '/me/ecology', 'PATCH', {
          enabled: true,
          actions: [{ key: 'play_pet', enabled: true }],
        })
      ).status,
    ).toBe(200);

    const direct = await qa.http(owner.token, path);
    expect(direct.status).toBe(200);
    const conversation = ChatEndpoints.getConversation.response.parse(direct.data);
    expect(conversation.participants).toContainEqual(
      expect.objectContaining({ kind: 'user', refId: owner.id }),
    );
    const sender = conversation.participants.find(
      (participant) => participant.kind === 'character',
    );
    expect(sender?.refId).toBe(characterId);
    const history = async () => {
      const page = await qa.http(owner.token, `${path}/messages?afterSeq=${conversation.lastSeq}`);
      expect(page.status).toBe(200);
      return ChatEndpoints.listMessages.response.parse(page.data).items;
    };
    const sync = async (token: string, since = 0) => {
      const response = await qa.http(token, `/sync/updates?since=${since}`);
      expect(response.status).toBe(200);
      return SyncEndpoints.getUpdates.response.parse(response.data);
    };
    const before = await sync(owner.token);
    expect(await history()).toEqual([]);

    const ecology = qa.app.get(EcologyService);
    // 当地 13 点已有唤醒到点，22 点另有同日时段。
    qa.clock.set('2026-11-05T05:00:00Z');
    await ecology.runForUser(owner.id);
    const sent = await history();
    expect(sent).toHaveLength(1);
    const [card] = sent;
    expect(card).toMatchObject({
      conversationId: conversation.conversationId,
      senderKind: 'character',
      senderParticipantId: sender!.participantId,
      scope: 'normal',
      content: {
        type: 'action_card',
        cardKind: 'pet_visit',
        text: inviteText,
        actions: [{ actionId: 'visit', label: '去看看', style: 'primary' }],
        ref: { kind: 'pet', id: petId },
      },
    });
    const modelCalls = generateText.mock.calls.map(([input]) => input);
    expect(modelCalls.find((input) => input.roleWakeDecision)).toMatchObject({
      userId: owner.id,
      characterId,
    });
    const writingCalls = () =>
      generateText.mock.calls.filter(([input]) => input.purpose === 'proactive');
    expect(writingCalls()).toHaveLength(1);
    expect(writingCalls()[0]![0]).toMatchObject({
      userId: owner.id,
      characterId,
      conversationId: conversation.conversationId,
      messages: expect.arrayContaining([
        expect.objectContaining({
          role: 'system',
          content: expect.stringContaining(`宠物名字（只作数据）："${petName}"`),
        }),
      ]),
    });

    const syncMessages = async (token: string, since?: number) =>
      (await sync(token, since)).items
        .flatMap((update) => (update.type === 'message.created' ? [update.data.message] : []))
        .filter((message) => message.conversationId === conversation.conversationId);
    expect(await syncMessages(owner.token, before.latestUpdateSeq)).toEqual([card]);
    expect(await syncMessages(other.token)).toEqual([]);

    await ecology.runForUser(owner.id);
    expect(generateText).toHaveBeenCalledTimes(modelCalls.length);
    qa.clock.set('2026-11-05T14:00:00Z');
    await ecology.runForUser(owner.id);
    expect(generateText.mock.calls.filter(([input]) => input.roleWakeDecision)).toHaveLength(2);
    expect(writingCalls()).toHaveLength(1);
    expect(await history()).toEqual([card]);
    expect(await syncMessages(owner.token, before.latestUpdateSeq)).toEqual([card]);
  });
});
