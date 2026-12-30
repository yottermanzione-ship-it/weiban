import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, it, expect } from 'vitest';
import {
  AdminCharacterWrite,
  CharacterCard,
  MuseSyncReceipt,
  type ChatUserPort,
  type ChatReadPort,
  type ModelGatewayPort,
  type GenerateTextInput,
} from '@weiban/contracts';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/main.js';
import {
  DATABASE,
  JOB_QUEUE,
  EVENT_DISPATCHER,
  TestClock,
  newId,
  SCOPE_MUSE_PUBLIC_SYNC,
  type JobQueue,
  type EventDispatcher,
  type Database,
} from '../src/platform/index.js';
import { IdentityCommands, AdminApiKeyService } from '../src/modules/identity/index.js';
import {
  CharacterService,
  CharacterCheckWorker,
  CHARACTER_EVALUATOR,
} from '../src/modules/characters/testing.js';
import { ContactsCommands, ContactsTestQueries } from '../src/modules/contacts/testing.js';
import { CHAT_USER_PORT, CHAT_READ_PORT } from '../src/modules/chat/index.js';
import { MODEL_GATEWAY_PORT } from '../src/modules/model-access/index.js';
import {
  BrainContextService,
  CompanionSettingsService,
  ReplyContext,
  ReplyEngine,
  ReplyPlanStore,
  replyPlans,
} from '../src/modules/ai-runtime/testing.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';
import { describeDb, resetTestDatabase } from './support/db.js';
import { fixtureMemoryUsage } from './support/memory-usage.js';

describeDb('公开人设 · 真角色卡、通讯录、Muse HTTP、聊天计划与受控模型', () => {
  const clock = new TestClock('2026-12-30T04:00:00Z');
  const characterName = '林溪';
  let app: INestApplication,
    db: Database,
    admin: string,
    key: string,
    url: string,
    characterId: string;
  type Friend = { userId: string; conversationId: string };
  let a: Friend, b: Friend;
  const captured: GenerateTextInput[] = [];
  const gateway: ModelGatewayPort = {
    getModelStatus: async () => {
      throw new Error('unused');
    },
    generateText: async (input) => {
      captured.push(input);
      return {
        ok: true,
        value: {
          text: '嗯，这句恭喜我收下了。',
          modelKey: 'fixture/persona',
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, estimated: false },
          chargedMicros: 1,
          latencyMs: 1,
          usageRecordId: await fixtureMemoryUsage(db, clock, input),
        },
      };
    },
  };
  async function friend(username: string) {
    const identity = app.get(IdentityCommands);
    const userId = await identity.createAdmin(username, newId());
    await identity.setRole(username, 'user');
    const contacts = app.get(ContactsCommands);
    await contacts.add(userId, { characterId, greeting: '你好' });
    const row = (await new ContactsTestQueries(db).row(userId, characterId))!;
    clock.advance(Math.max(0, row.accept_after.getTime() - clock.nowMs()));
    await contacts.accept({ userId, characterId, requestId: row.request_id });
    const { conversationId } = (await app
      .get<ChatReadPort>(CHAT_READ_PORT)
      .findDirectConversation(userId, characterId))!;
    return { userId, conversationId };
  }
  async function dispatch() {
    for (let i = 0; i < 20; i++)
      if ((await app.get<EventDispatcher>(EVENT_DISPATCHER).dispatchOnce(200)).claimed === 0)
        return;
    throw Error('unexpected backlog');
  }
  const sync = async (data: object) =>
    MuseSyncReceipt.parse(
      (
        await request(url)
          .post('/api/v1/admin/muse-public/sync')
          .set('Authorization', 'Bearer ' + key)
          .send({ ...data, characterName, characterId })
          .expect(200)
      ).body,
    );
  const send = async (who: Friend, text: string) =>
    (
      await app.get<ChatUserPort>(CHAT_USER_PORT).sendMessage(who.userId, who.conversationId, {
        clientMsgId: newId(),
        content: { type: 'text', text },
      })
    ).message;
  const normal = async (who: Friend, text: string) => {
    const m = await send(who, text);
    return (await app.get(ReplyContext).build({
      ...who,
      characterId,
      triggerId: m.messageId,
      triggerSeq: m.seq,
      batchFirstSeq: m.seq,
      createdAt: clock.now(),
      retryEpoch: 0,
      kind: 'message',
    }))!;
  };
  const call = async (who: Friend, content: string) =>
    (await app.get(ReplyContext).buildCall({
      ...who,
      characterId,
      callId: newId(),
      startedAt: clock.now(),
      turns: [{ role: 'user', content }],
    }))!;
  const update = {
    entryId: newId(),
    revision: 1,
    operation: 'publish',
    authority: 'organizer',
    kind: 'event',
    startDate: '2027-01-02',
    content: '话剧《海风》创作分享会定档。',
    sourceUrl: 'https://theatre.example.org/news/3',
  };
  const release = {
    ...update,
    entryId: newId(),
    authority: 'publisher',
    kind: 'new_work',
    startDate: '2026-12-27',
    content: '新片《云的形状》已上映。',
    sourceUrl: 'https://movie.example.org/news/1',
  };
  const award = {
    ...update,
    entryId: newId(),
    authority: 'award_body',
    kind: 'award',
    startDate: '2026-12-29',
    content: '《云的形状》获得新锐作品奖。',
    sourceUrl: 'https://prize.example.org/news/2',
  };
  const reschedule = {
    ...update,
    revision: 2,
    content: '话剧《海风》创作分享会改至一月九日。',
    startDate: '2027-01-09',
  };
  const withdraw = {
    entryId: update.entryId,
    operation: 'withdraw',
    revision: 3,
    authority: 'organizer',
    sourceUrl: update.sourceUrl + '/cancel',
  };
  beforeAll(async () => {
    await resetTestDatabase();
    const config = testConfig({ APP_ROLE: 'web' });
    const module = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config,
          clock,
          logger: captureLogger().logger,
          kekRing: testKekRing().ring,
          background: false,
        }),
      ],
    })
      .overrideProvider(CHARACTER_EVALUATOR)
      .useValue({
        evaluate: async () => ({
          childFeaturesDetected: false,
          personaStabilityPassed: true,
          hardBoundaryCasesPassed: true,
        }),
      })
      .overrideProvider(MODEL_GATEWAY_PORT)
      .useValue(gateway)
      .compile();
    app = module.createNestApplication({ logger: false });
    configureHttpApp(app, config);
    await app.init();
    await app.listen(0, '127.0.0.1');
    await app.get<JobQueue>(JOB_QUEUE).start();
    url = await app.getUrl();
    db = app.get(DATABASE);
    admin = await app.get(IdentityCommands).createAdmin('persona_editor', newId());
    key = (await app.get(AdminApiKeyService).create('fixture', SCOPE_MUSE_PUBLIC_SYNC, admin)).key;
    const input = readFileSync(
      resolve(import.meta.dirname, '../../../docs/ai/samples/S-01-cheng-che.md'),
      'utf8',
    );
    const card = CharacterCard.parse(
      JSON.parse(input.split('\x60\x60\x60json')[1]!.split('\x60\x60\x60')[0]!).card,
    );
    card.data.knowledge.entries = [];
    card.data.admin.sourceList = [
      {
        title: '测试资料',
        url: 'https://example.org/source',
        type: 'fixture',
        accessedAt: '2026-10-10',
      },
    ];
    card.data.safetyStyle.deflectStyle = '不传播未经证实的说法';
    card.data.safetyStyle.refuseSelfieStyle = '不发送真人图片';
    card.data.examples.push({
      id: 'deflect',
      scene: 'deflectRumor',
      turns: [{ role: 'char', text: '我不确定这件事。' }],
    });
    const service = app.get(CharacterService);
    const draft = await service.create(
      admin,
      AdminCharacterWrite.parse({
        name: characterName,
        tagline: '测试',
        intro: '合成角色',
        categoryId: 'original',
        avatar: {
          imageMediaId: null,
          display: { supportColors: [], avatarText: null, avatarPattern: 'star', themeColor: null },
        },
        birthday: null,
        fanName: null,
        classification: {
          basis: 'real_person',
          realPersonKind: 'celebrity',
          ageSetting: 'adult',
          childAppearance: false,
        },
        fallbackGreetings: ['你好'],
        card,
      }),
    );
    characterId = draft.characterId;
    await app.get(CharacterCheckWorker).runChecks({ characterId, adminId: admin, revision: 1 });
    await service.publish(admin, characterId);
    a = await friend('persona_one');
    b = await friend('persona_two');
    await dispatch();
  });
  afterAll(async () => {
    await app?.close();
  });
  it('非会员随口一句能在实际模型请求的人设中看到近期作品、得奖和预告，正文不重复，不把链接送出', async () => {
    const before = await app.get(CharacterService).getForRuntime(a.userId, characterId);
    // 新版工具只交事实。保留活动的旧版 HTTPS 链接，验证混合历史也能进入人设。
    await sync({ ...release, sourceUrl: undefined });
    await sync({ ...award, sourceUrl: undefined });
    await sync(update);
    const message = await send(a, '恭喜呀！');
    await dispatch();
    const pending = (await db.db.select().from(replyPlans)).find(
      (r) => r.triggerId === message.messageId,
    )!;
    expect(pending).toBeDefined();
    const store = app.get(ReplyPlanStore);
    for (let i = 0; i < 7; i++) {
      const row = (await store.get(pending.id))!;
      if (['done', 'cancelled', 'waiting'].includes(row.status)) break;
      clock.advance(Math.max(0, row.dueAt.getTime() - clock.nowMs()));
      await app.get(ReplyEngine).run(row.id);
    }
    const req = captured.find((r) => r.purpose === 'chat_reply' && r.characterId === characterId)!;
    expect(req).toBeDefined();
    const prefix = req.messages[0]!.content;
    expect(prefix).toContain('人设补充·我的作品和近况');
    expect(prefix).toContain('预告，尚未发生');
    const all = req.messages.map((m) => m.content).join('\n');
    for (const event of [release, award, update]) {
      expect(prefix).toContain(event.content);
      expect(all.split(event.content)).toHaveLength(2);
      expect(all).not.toContain(event.sourceUrl);
      expect(all).not.toContain('urn:uuid:');
    }
    const after = await app.get(CharacterService).getForRuntime(a.userId, characterId);
    expect(after!.personaVersion).toBe(before!.personaVersion);
    expect(after!.card).toEqual(before!.card);
    expect(after!.userSupplement).toEqual(before!.userSupplement);
  });
  it('第二位好友和精简记忆也知道，电话和普通群聊人设跟随改期，撤回后拒绝旧快照', async () => {
    await app
      .get(CompanionSettingsService)
      .update(b.userId, characterId, { memoryMode: 'recent_summary' });
    const first = await normal(b, '早上好');
    expect(first.messages[0]!.content).toContain(update.content);
    expect(first.activitySources?.ids).toHaveLength(3);
    const brain = app.get(BrainContextService);
    const group = await brain.build(b.userId, characterId, 'normal', '早安', {
      publicTopic: '早安',
    });
    expect(group!.prefix).toContain(award.content);
    const protectedScene = await brain.build(b.userId, characterId, 'normal', '早安');
    expect(protectedScene!.prefix).not.toContain(award.content);
    const sensitive = await normal(b, '经期有点难受');
    expect(sensitive.activitySources).toBeUndefined();
    expect(sensitive.messages[0]!.content).not.toContain(release.content);
    await sync(reschedule);
    expect(await brain.activityCurrent(characterId, group!.activitySources!)).toBe(false);
    const second = await call(a, '这几天还好吗');
    expect(second.messages[0]!.content).toContain(reschedule.content);
    expect(second.messages[0]!.content).not.toContain(update.content);
    await sync(withdraw);
    expect(await brain.activityCurrent(characterId, second.activitySources!)).toBe(false);
    const next = await normal(b, '最近在忙什么');
    expect(next.messages[0]!.content).not.toContain('海风');
    expect(next.messages[0]!.content).toContain(release.content);
    expect(next.messages[0]!.content).toContain(award.content);
  });
  it('打听行踪和关怀回合不附人设动态，旧卡保留原有性格且读同一份近期作品', async () => {
    const privateQuestion = await normal(b, '你最近活动后住哪家酒店？');
    expect(privateQuestion.activitySources).toBeUndefined();
    expect(JSON.stringify(privateQuestion.messages)).toContain('不提供私人行踪');
    expect(JSON.stringify(privateQuestion.messages)).not.toContain(award.content);
    const care = await normal(b, '我不想活了，想自杀');
    expect(care.highRisk).toBe(true);
    expect(care.activitySources).toBeUndefined();
    const legacy = {
      display_name: characterName,
      core_persona: '喜欢写钢笔字的演员',
      soul_personality: '率真',
    };
    await db.query('UPDATE characters.characters SET legacy_card=$2 WHERE id=$1', [
      characterId,
      JSON.stringify(legacy),
    ]);
    const old = await call(a, '我好开心');
    expect(old.messages[0]!.content).toContain('喜欢写钢笔字');
    expect(old.messages[0]!.content).toContain(release.content);
    expect(old.messages[0]!.content).toContain(award.content);
  });
  it('旧版官方明星卡保留人工聊天资格，仍可同步，仅正常对话读到作品', async () => {
    const facts = {
      basis: 'fictional',
      realPersonKind: null,
      ageSetting: 'adult',
      childAppearance: false,
      childFeaturesDetected: false,
    };
    await db.query(
      "UPDATE characters.characters SET eligibility_override=$2,category_id='original' WHERE id=$1",
      [characterId, JSON.stringify(facts)],
    );
    const roster = async () =>
      JSON.stringify(
        (
          await request(url)
            .get('/api/v1/admin/muse-public/roster')
            .set('Authorization', 'Bearer ' + key)
            .expect(200)
        ).body,
      );
    expect(await roster()).not.toContain(characterId);
    expect((await call(a, '你好')).activitySources).toBeUndefined();
    await db.query("UPDATE characters.characters SET category_id='celebrity' WHERE id=$1", [
      characterId,
    ]);
    expect(await roster()).toContain(characterId);
    const extra = {
      ...release,
      content: '新片《岛上的灯》上映。',
      startDate: '2026-12-30',
      sourceUrl: 'https://film.example.org/public?id=5',
      entryId: newId(),
    };
    await sync(extra);
    const runtime = await app.get(CharacterService).getForRuntime(a.userId, characterId);
    expect(runtime!.classification.basis).toBe('fictional');
    const current = await normal(a, '恭喜呀！');
    expect(current.policy.isRealPerson).toBe(false);
    expect(current.messages[0]!.content).toContain(extra.content);
    expect(
      current.messages
        .map((x) => x.content)
        .join('\n')
        .split(extra.content),
    ).toHaveLength(2);
    expect((await call(a, '最近在忙什么')).messages[0]!.content).toContain(extra.content);
    const brain = app.get(BrainContextService);
    const group = await brain.build(a.userId, characterId, 'normal', '早安', {
      publicTopic: '早安',
    });
    expect(group!.prefix).toContain(extra.content);
    const sensitive = await call(a, '住哪个酒店？');
    expect(sensitive.activitySources).toBeUndefined();
    const hidden = await brain.build(a.userId, characterId, 'adult', '早安', {
      publicTopic: '早安',
    });
    expect(hidden?.activitySources).toBeUndefined();
    expect(hidden?.prefix ?? '').not.toContain(extra.content);
    await db.query('UPDATE characters.characters SET ever_private_person=true WHERE id=$1', [
      characterId,
    ]);
    const disabled = await call(a, '好久不见');
    expect(disabled.activitySources).toBeUndefined();
    expect(disabled.messages[0]!.content).not.toContain(award.content);
  });
});
