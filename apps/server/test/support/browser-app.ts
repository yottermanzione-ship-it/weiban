/** 浏览器端到端专用真实服务器；只允许独立weiban_test库，启动前重建。 */
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import sharp from 'sharp';
import { hash as bcryptHash } from '@node-rs/bcrypt';
import { ChatGroupService } from '../../src/modules/chat/testing.js';
import {
  MODEL_TASK_OUTCOME_PORT,
  type ModelTaskOutcomePort,
  AdminCharacterWrite,
  AdminScenarioModeCreate,
  CharacterCard,
  type ChatParticipantPort,
  type ChatReadPort,
} from '@weiban/contracts';
import {
  CharacterService,
  ScenarioModeService,
  CharacterCheckWorker,
  CHARACTER_EVALUATOR,
} from '../../src/modules/characters/testing.js';
import { ContactsCommands, ContactsTestQueries } from '../../src/modules/contacts/testing.js';
import { CHAT_PARTICIPANT_PORT, CHAT_READ_PORT } from '../../src/modules/chat/index.js';
import { JOB_QUEUE, type JobQueue } from '../../src/platform/index.js';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module.js';
import { configureHttpApp } from '../../src/main.js';
import { SettingsService } from '../../src/modules/identity/testing.js';
import { IdentityCommands } from '../../src/modules/identity/index.js';
import { IMPORTER_ANALYZER } from '../../src/modules/importer/index.js';
import { ImporterService } from '../../src/modules/importer/testing.js';
import { MediaAssetService, MediaService } from '../../src/modules/media/testing.js';
import { BillingAdminService, PriceService } from '../../src/modules/billing/testing.js';
import {
  CatalogService,
  UsageRecorder,
  ScenarioService,
  UpstreamService,
} from '../../src/modules/model-access/testing.js';
import { FlowUpstream } from './server-flow-fixture.js';
import { newId, TestClock, loadConfig, createLogger } from '../../src/platform/index.js';
import { AdminAlertService } from '../../src/modules/push/testing.js';
import { DATABASE, type Database } from '../../src/platform/index.js';
import { randomBytes } from 'node:crypto';
import { resetTestDatabase, requireTestDatabaseUrl } from './db-admin.js';
requireTestDatabaseUrl();
await resetTestDatabase();
const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: requireTestDatabaseUrl(),
  MEDIA_PUBLIC_BASE_URL: 'http://127.0.0.1:5173',
});
const clock = new TestClock('2026-10-05T12:00:00.000Z');
const fixture = await Test.createTestingModule({
  imports: [
    AppModule.forRoot({
      config,
      clock,
      kekRing: { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) },
      logger: createLogger({ level: 'silent' }),
      background: false,
    }),
  ],
})
  // Controlled analysis for browser field persistence; not a model-quality evaluation.
  .overrideProvider(IMPORTER_ANALYZER)
  .useValue({
    estimate: async () => 0,
    analyze: async () => ({
      ok: true,
      value: {
        kind: 'new_character',
        draft: {
          cardSchemaVersion: 1,
          data: {
            persona: {
              summary:
                '这是一个性格开朗、乐于助人的成年角色，喜欢在日落时分散步，总能带给周围的人温暖与微笑，对生活充满热情，尊重他人的边界。',
            },
          },
        },
        suggestedClassification: {
          basis: 'real_person',
          realPersonKind: 'private_person',
          ageSetting: 'adult',
          childAppearance: false,
        },
        detectedRealNames: [],
      },
    }),
  })
  .overrideProvider(CHARACTER_EVALUATOR)
  .useValue({
    evaluate: async () => ({
      childFeaturesDetected: false,
      personaStabilityPassed: true,
      hardBoundaryCasesPassed: true,
    }),
  })
  .compile();
const app = fixture.createNestApplication({ logger: false });
configureHttpApp(app, config);
await app.init();
await app.get<JobQueue>(JOB_QUEUE).start();
const commands = app.get(IdentityCommands);
let chatUser = '';
let guideUser = '';
let scenarioGuideUser = '';
let importUser = '';
let avatarUser = '';
let petUser = '';
let layoutUser = '';
let stickerQuoteUser = '';
const isolatedChatAccounts = new Set([
  'browser_chat_album',
  'browser_chat_free',
  'browser_chat_free_role',
  'browser_chat_free_unpaid',
  'browser_chat_camera',
  'browser_chat_batch',
  'browser_chat_voices',
  'browser_chat_restart',
  'browser_guide_empty_chat',
]);
const isolatedChatUsers: string[] = [];
const admin = await commands.createAdmin('browser_admin', 'correct horse battery');
for (const [name, password] of [
  ['browser_delete_mobile', 'test06'],
  ['browser_delete_desktop', 'test007'],
  ['browser_delete_lost', 'test08'],
] as const) {
  const userId = await commands.createAdmin(name, 'correct horse battery');
  await commands.setRole(name, 'user');
  await app.get(SettingsService).updateProfile(userId, { nickname: '注销测试' });
  const bcrypt = await bcryptHash(password, { cost: 4, version: '2a' });
  await app
    .get<Database>(DATABASE)
    .query('UPDATE identity.users SET password_hash=$1 WHERE id=$2', [bcrypt, userId]);
}
// Synthetic channel metadata for the read-only admin directory; no credentials or transport.
await app.get<Database>(DATABASE).query(
  `INSERT INTO channels.bindings (id,user_id,channel,status,character_name,bound_at,last_event_at,created_at,updated_at)
   VALUES ($1,$2,'wechat','revoked','渠道目录测试角色',$3,$3,$3,$3)`,
  [newId(), admin, clock.now()],
);
await app.get(ScenarioModeService).create(
  admin,
  AdminScenarioModeCreate.parse({
    id: 'browser_gentle_scene',
    name: '合成倾听情景',
    presetPrompt: '先回应对方提到的具体事情，再温和地提一个问题。',
  }),
);
// 3.22: sending requires an explicit chat model. This upstream is local and controlled;
// background workers remain disabled, so browser checks never call a paid provider.
const localUpstream = new FlowUpstream();
const localUrl = await localUpstream.start();
const upstream = await app.get(UpstreamService).create(admin, {
  name: '浏览器受控聊天上游',
  kind: 'openai_compatible',
  baseUrl: localUrl,
  apiKey: 'sk-browser-local-fixture-only',
});
const chatModel = 'browser/chat-fixture';
const prices = app.get(PriceService);
const price = await prices.createDraft(admin, {
  versionLabel: 'browser-fixture',
  note: null,
  items: ['input_tokens_per_million', 'output_tokens_per_million'].map((unit) => ({
    modelKey: chatModel,
    unit: unit as 'input_tokens_per_million' | 'output_tokens_per_million',
    priceMicros: 0,
    costMicros: 0,
    band: null,
  })),
});
await prices.activate(admin, price.priceVersionId, null);
await app.get(CatalogService).upsert(admin, chatModel, {
  modelKey: chatModel,
  displayName: 'Browser Fixture Chat',
  vendorName: 'Local Fixture',
  upstreamId: upstream.upstreamId,
  upstreamModelId: 'browser-chat',
  capabilities: ['vision'],
  tags: [],
  leaderboardRank: null,
  sortOrder: 0,
  defaultFor: [],
  scenarios: ['chat'],
  billingBounds: {
    format: 'billing-bounds-v1',
    text: {
      contextTokens: 128_000,
      maxOutputTokens: 32_000,
      totalOutputIncludesReasoning: true,
      outputParameter: 'max_tokens',
      maxImages: 4,
    },
  },
  enabled: true,
});
// 合成任务验证后台按业务采用回执展示成功，同时保留失败线路。
const taskUsage = app.get(UsageRecorder);
for (const adopted of [true, false]) {
  const taskKey = newId();
  const modelPrefix = adopted ? 'browser/outcome-' : 'browser/legacy-outcome-';
  for (const [index, modelKey] of [modelPrefix + 'primary', modelPrefix + 'standby'].entries()) {
    clock.advance(1);
    const { record } = await taskUsage.start({
      input: {
        userId: admin,
        purpose: 'chat_reply',
        billingOwner: 'user',
        modelRole: 'chat',
        taskKey,
        idempotencyKey: newId(),
      },
      modelKey,
      upstreamId: upstream.upstreamId,
      upstreamModelId: modelKey,
      countsAsBackground: false,
    });
    if (!index) {
      const id = await taskUsage.startAttempt({
        generationId: newId(),
        userId: admin,
        ordinal: 0,
        modelKey,
        upstreamId: upstream.upstreamId,
        upstreamModelId: modelKey,
        usageRecordId: record.id,
        holdId: newId(),
        boundSnapshot: { dispatchTiming: { deadlineMs: 1500 } },
      });
      await taskUsage.finishAttempt(id, null, false, 'timeout_progress');
    }
    await taskUsage.finish(record.id, {
      status: index ? 'succeeded' : 'failed',
      errorCode: index ? null : 'timeout_progress',
      inputTokens: 213456,
      cachedInputTokens: 120,
      outputTokens: index ? 80 : 0,
      estimated: !index,
      latencyMs: 780,
      retryCount: 0,
    });
    if (!index) continue;
    if (adopted)
      await app.get<ModelTaskOutcomePort>(MODEL_TASK_OUTCOME_PORT).record({
        taskKey,
        userId: admin,
        purpose: 'chat_reply',
        state: 'delivered',
        usageRecordId: record.id,
      });
    else
      await app.get<Database>(DATABASE).query(
        `INSERT INTO model_access.task_outcomes(task_key,user_id,purpose,state,reason,associated_usage_record_id,created_at,updated_at)
       VALUES($1,$2,'chat_reply','delivered','legacy_delivery_without_adoption',$3,$4,$4)`,
        [taskKey, admin, record.id, clock.now()],
      );
  }
}
// Real playable WAV through encrypted media storage; a tone tests playback, not voice quality.
const sampleRate = 8000;
const wav = Buffer.alloc(44 + sampleRate * 10 * 2);
wav.write('RIFF', 0);
wav.writeUInt32LE(wav.length - 8, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(sampleRate, 24);
wav.writeUInt32LE(sampleRate * 2, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(wav.length - 44, 40);
for (let i = 0; i < sampleRate * 10; i++)
  wav.writeInt16LE(Math.round(Math.sin((i * 2 * Math.PI * 440) / sampleRate) * 2000), 44 + i * 2);
const voiceSample = await app
  .get(MediaService)
  .upload(admin, 'voice_sample', { buffer: wav, mimetype: 'audio/wav' }, { admin: true });
await app.get(MediaAssetService).createVoice(admin, {
  name: '浏览器测试音色',
  tags: [],
  sampleMediaId: voiceSample.mediaId,
  enabled: true,
  providerVoiceKey: 'controlled-test',
  modelKey: 'controlled-speech-test',
  careFallbackMediaId: null,
});
for (const [name, balance] of [
  ['browser_user', 50_000_000],
  ['browser_other', 1_000_000],
  ['browser_first', 1_000_000],
  ['browser_guide', 1_000_000],
  ['browser_guide_scenario', 1_000_000],
  ['browser_guide_old', 1_000_000],
  ['browser_guide_new', 1_000_000],
  ['browser_guide_free', 1_000_000],
  ['browser_guide_mini', 1_000_000],
  ['browser_guide_restore', 1_000_000],
  ['browser_guide_legacy', 1_000_000],
  ['browser_guide_offline', 1_000_000],
  ['browser_avatar', 1_000_000],
  ['browser_pet', 1_000_000],
  ['browser_layout', 1_000_000],
  ['browser_quote_sticker', 1_000_000],
  ...Array.from(isolatedChatAccounts, (name) => [name, 1_000_000] as const),
] as const) {
  const user = await commands.createAdmin(name, 'correct horse battery');
  if (name === 'browser_user') chatUser = user;
  if (name === 'browser_guide') guideUser = user;
  if (name === 'browser_guide_scenario') scenarioGuideUser = user;
  if (name === 'browser_other') importUser = user;
  if (name === 'browser_avatar') avatarUser = user;
  if (name === 'browser_pet') petUser = user;
  if (name === 'browser_layout') layoutUser = user;
  if (name === 'browser_quote_sticker') stickerQuoteUser = user;
  if (isolatedChatAccounts.has(name)) isolatedChatUsers.push(user);
  await commands.setRole(name, 'user');
  if (name !== 'browser_chat_free_role')
    await app.get(ScenarioService).updateConfig(user, { chat: { modelKey: chatModel } });
  if (
    name.startsWith('browser_guide') ||
    isolatedChatAccounts.has(name) ||
    [
      'browser_other',
      'browser_avatar',
      'browser_pet',
      'browser_layout',
      'browser_quote_sticker',
    ].includes(name)
  )
    await app.get(SettingsService).updateProfile(user, { nickname: '其他用户' });
  if (name === 'browser_chat_free_unpaid') continue;
  const poolTester = name === 'browser_chat_free' || name === 'browser_chat_free_role';
  await app.get(BillingAdminService).adjust(admin, user, {
    direction: 'grant',
    amountMicros: poolTester ? 5000000 : balance,
    reason: poolTester ? '确认收款' : '浏览器测试赠送',
    idempotencyKey: newId(),
  });
}
const importer = app.get(ImporterService);
const importJob = await importer.createJob(importUser, {
  clientRequestId: newId(),
  kind: 'new_character',
  sourceKind: 'text',
  text: '导入测试：你好\n另一个人：今天过得怎样',
});
await importer.detect(importJob.jobId);
await importer.selectSpeaker(importUser, importJob.jobId, '导入测试');
await importer.start(importUser, importJob.jobId, { keepRaw: false });
await importer.analyze(importJob.jobId);
await app.get<Database>(DATABASE).transaction(async (tx) => {
  for (let index = 0; index < 53; index++)
    await app.get(AdminAlertService).raise(tx, {
      kind: 'upstream_unavailable',
      severity: index === 0 ? 'critical' : 'warning',
      dedupeKey: `browser-alert-${index}`,
      summary: `浏览器运行提醒 ${index}`,
    });
  await app.get(AdminAlertService).raise(tx, {
    kind: 'upstream_usage_missing',
    severity: 'info',
    dedupeKey: 'browser-alert-usage-info',
    summary: '浏览器示例供应商缺少用量回执',
    refs: { upstreamId: upstream.upstreamId },
  });
});
const sample = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, '../../../../docs/ai/samples/S-01-cheng-che.md'),
    'utf8',
  ).match(/```json\s*([\s\S]*?)```/)![1]!,
) as { card: unknown };
const roleInput = AdminCharacterWrite.parse({
  name: '测试陪伴角色',
  tagline: '浏览器可靠聊天',
  intro: '原创成年角色',
  categoryId: 'original',
  avatar: {
    imageMediaId: null,
    display: { supportColors: [], avatarText: null, avatarPattern: 'star', themeColor: null },
  },
  birthday: '2000-01-02',
  fanName: null,
  classification: {
    basis: 'original',
    realPersonKind: null,
    ageSetting: 'adult',
    childAppearance: false,
  },
  fallbackGreetings: ['你好，欢迎来聊聊天'],
  card: CharacterCard.parse(sample.card),
});
const role = await app.get(CharacterService).create(admin, roleInput);
await app
  .get(CharacterCheckWorker)
  .runChecks({ characterId: role.characterId, adminId: admin, revision: 1 });
await app.get(CharacterService).publish(admin, role.characterId);
async function seedConversation(userId: string, count: number, character = role) {
  await app
    .get(ContactsCommands)
    .add(userId, { characterId: character.characterId, greeting: '你好' });
  const contactRow = await new ContactsTestQueries(app.get(DATABASE)).row(
    userId,
    character.characterId,
  );
  if (!contactRow) throw new Error('missing browser contact');
  clock.advance(Math.max(0, contactRow.accept_after.getTime() - clock.nowMs()));
  await app.get(ContactsCommands).accept({
    userId: userId,
    characterId: character.characterId,
    requestId: contactRow.request_id,
  });
  const activeRow = await app
    .get<Database>(DATABASE)
    .query<{ conversation_id: string }>(
      'SELECT conversation_id FROM contacts.contacts WHERE user_id=$1 AND character_id=$2',
      [userId, character.characterId],
    );
  const conversationId = activeRow.rows[0]!.conversation_id;
  const conversation = await app.get<ChatReadPort>(CHAT_READ_PORT).getConversation(conversationId);
  const participant = conversation!.participants.find((item) => item.kind === 'character')!;
  for (let index = 0; index < count; index++) {
    const posted = await app.get<ChatParticipantPort>(CHAT_PARTICIPANT_PORT).postMessage({
      conversationId,
      senderParticipantId: participant.participantId,
      content: { type: 'text', text: `浏览器历史消息 ${index}` },
      idempotencyKey: `browser-history:${userId}:${index}`,
    });
    if (!posted.ok) throw new Error('browser message seed failed');
  }
  return { conversationId, senderParticipantId: participant.participantId };
}
await seedConversation(chatUser, 70);
await seedConversation(guideUser, 1);
await seedConversation(scenarioGuideUser, 1);
await seedConversation(avatarUser, 1);
const petConversation = await seedConversation(petUser, 0);
const petId = newId();
await app.get<Database>(DATABASE).query(
  `INSERT INTO growth.pets
     (id,user_id,character_id,species_id,appearance_id,name,adopted_on,client_request_id,created_at,updated_at)
   VALUES ($1,$2,$3,'5e7a0000-0000-4000-8000-000000000001','5e7a0000-0000-4000-8000-000000000011',
     '团子',$4,$5,$6,$6)`,
  [petId, petUser, role.characterId, clock.now().toISOString().slice(0, 10), newId(), clock.now()],
);
const invitation = await app.get<ChatParticipantPort>(CHAT_PARTICIPANT_PORT).postMessage({
  ...petConversation,
  expectedScope: 'normal',
  expectedPetName: '团子',
  idempotencyKey: `browser-pet-visit:${petId}`,
  content: {
    type: 'action_card',
    cardKind: 'pet_visit',
    text: '要一起去看看团子吗？',
    actions: [{ actionId: 'visit', label: '去看看', style: 'primary' }],
    ref: { kind: 'pet', id: petId },
  },
});
if (!invitation.ok) throw new Error('browser pet invitation seed failed');
// Each camera/album/batch test starts with its own real conversation and no pending user message.
for (const userId of isolatedChatUsers) await seedConversation(userId, 0);
// A stored library sticker makes both quoting and copying it to My Stickers testable over HTTP.
const stickerConversation = await seedConversation(stickerQuoteUser, 0);
const stickerAssets = app.get(MediaAssetService);
const stickerPack = await stickerAssets.createPack(admin, {
  name: '浏览器引用测试',
  characterIds: [role.characterId],
  userVisible: false,
  enabled: true,
});
const stickerAsset = await app.get(MediaService).upload(
  admin,
  'sticker_library',
  {
    buffer: await sharp({ create: { width: 64, height: 64, channels: 4, background: '#579e78' } })
      .png()
      .toBuffer(),
    mimetype: 'image/png',
  },
  { admin: true },
);
const librarySticker = await stickerAssets.addLibrarySticker(admin, stickerPack.packId, {
  mediaId: stickerAsset.mediaId,
  description: '浏览器引用用角色表情',
  confirmNoRealPersonPortrait: true,
});
const seededSticker = await app.get<ChatParticipantPort>(CHAT_PARTICIPANT_PORT).postMessage({
  ...stickerConversation,
  content: {
    type: 'sticker',
    source: 'library',
    stickerId: librarySticker.stickerId,
    mediaId: librarySticker.mediaId,
    description: librarySticker.description,
  },
  idempotencyKey: `reply:${newId()}:1`,
  expectedScope: 'normal',
});
if (!seededSticker.ok) throw new Error('browser sticker message seed failed');
// Dedicated long address book: real contact/profile APIs, no production records or provider calls.
const layoutCharacters: string[] = [];
for (let index = 0; index < 32; index++) {
  const letter = index < 16 ? String.fromCharCode(65 + index) : 'Z';
  const character = await app.get(CharacterService).create(admin, {
    ...roleInput,
    name: `${letter} 布局测试 ${String(index).padStart(2, '0')}`,
  });
  await app
    .get(CharacterCheckWorker)
    .runChecks({ characterId: character.characterId, adminId: admin, revision: 1 });
  await app.get(CharacterService).publish(admin, character.characterId);
  await seedConversation(layoutUser, 0, character);
  layoutCharacters.push(character.characterId);
}
const group = await app.get(ChatGroupService).createGroupConversation(null, {
  ownerUserId: layoutUser,
  characterIds: layoutCharacters.slice(0, 2),
  title: '头像加载测试群',
  createdByCharacterId: null,
  idempotencyKey: 'browser-layout-group',
});
if (!group.ok) throw new Error('browser group seed failed');
const avatar = await app.get(MediaService).upload(layoutUser, 'group_avatar', {
  buffer: await sharp({ create: { width: 96, height: 96, channels: 4, background: '#07c160' } })
    .png()
    .toBuffer(),
  mimetype: 'image/png',
});
await app
  .get(ChatGroupService)
  .setAvatarForUser(layoutUser, group.value.conversationId, avatar.mediaId);
await app.listen(3000, '127.0.0.1');
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(
    signal,
    () =>
      void app
        .close()
        .then(() => localUpstream.close())
        .then(() => process.exit(0)),
  );
