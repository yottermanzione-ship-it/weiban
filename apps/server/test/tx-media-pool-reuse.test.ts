/**
 * S03 真库小连接池并发与回归用例：
 * - APP_ROLE=web 且 DATABASE_POOL_MAX=3：应用启动后 SocketServer 自动长驻占用 1 条真实 LISTEN 连接；
 * - 测试再手动占住 1 条连接（总占用 2/3），严格仅余 1 条空闲连接给业务事务，
 *   任一事务内若未透传 tx 而再次向业务连接池借连接，会立即阻塞并触发 5 秒连接超时失败；
 * - 覆盖图片（无 sizeBytes 补全）、语音、自建与库内表情（canSendSticker）、合批多图、
 *   转发含图与语音（getTranscript + postForward）、会话背景设置、角色申请头像校验（stageRequestedPreset）；
 * - 释放测试占位连接后恢复 2 条业务空闲连接（3 - 1 SocketServer LISTEN = 2），验证双会话真并发零死锁、零超时。
 */
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  AdminCharacterWrite,
  AuthResponse,
  CharacterCard,
  MessageAck,
  type ChatAdminPort,
  type ChatUserPort,
  type MediaSystemPort,
} from '@weiban/contracts';
import { AppModule } from '../src/app.module.js';
import { DATABASE, TestClock, newId, type Database } from '../src/platform/index.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import {
  CHARACTER_EVALUATOR,
  CharacterCheckWorker,
  CharacterService,
} from '../src/modules/characters/testing.js';
import { CHAT_ADMIN_PORT, CHAT_USER_PORT } from '../src/modules/chat/index.js';
import { ChatTestQueries } from '../src/modules/chat/testing.js';
import { MEDIA_SYSTEM_PORT } from '../src/modules/media/index.js';
import { MediaAssetService, MediaService } from '../src/modules/media/testing.js';
import { describeDb, resetTestDatabase } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';

function makeSilentWav(): Buffer {
  const sampleRate = 8000;
  const samples = sampleRate;
  const wav = Buffer.alloc(44 + samples * 2);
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
  wav.writeUInt32LE(samples * 2, 40);
  return wav;
}

describeDb('S03 事务内媒体与表情校验零二次借连接（真实 PG 小连接池）', () => {
  let app: INestApplication;
  let db: Database;
  let chatUsers: ChatUserPort;
  let chatAdmin: ChatAdminPort;
  let mediaService: MediaService;
  let mediaAssets: MediaAssetService;
  let mediaSystem: MediaSystemPort;
  let characterService: CharacterService;
  let adminId: string;
  let userId: string;
  let userToken: string;
  let conv1Id: string;
  let conv2Id: string;
  let charId: string;
  let pngBuf: Buffer;
  let sampleCard: unknown;
  let mediaDir: string;
  const clock = new TestClock('2026-12-16T08:00:00.000Z');

  beforeAll(async () => {
    await resetTestDatabase();
    mediaDir = await mkdtemp(join(tmpdir(), 'weiban-s03-pool-'));
    pngBuf = await sharp({
      create: { width: 32, height: 32, channels: 4, background: '#38a169' },
    })
      .png()
      .toBuffer();
    sampleCard = JSON.parse(
      readFileSync(
        resolve(import.meta.dirname, '../../../docs/ai/samples/S-01-cheng-che.md'),
        'utf8',
      ).match(/```json\s*([\s\S]*?)```/)![1]!,
    ).card;

    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          // 小连接池上限 3：SocketServer 长驻占用 1 条真实 LISTEN 连接；测试再占 1 条时仅余 1 条业务连接，释放后余 2 条真并发
          config: testConfig({
            APP_ROLE: 'web',
            DATABASE_POOL_MAX: '3',
            MEDIA_DISK_ROOT: mediaDir,
          }),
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
          personaStabilityPassed: true,
          hardBoundaryCasesPassed: true,
          childFeaturesDetected: false,
        }),
      })
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    await app.init();

    db = app.get(DATABASE);
    chatUsers = app.get(CHAT_USER_PORT);
    chatAdmin = app.get(CHAT_ADMIN_PORT);
    mediaService = app.get(MediaService);
    mediaAssets = app.get(MediaAssetService);
    mediaSystem = app.get(MEDIA_SYSTEM_PORT);
    characterService = app.get(CharacterService);

    const identity = app.get(IdentityCommands);
    adminId = await identity.createAdmin('s03_pool_admin', 'horse battery staple');
    const username = `s03_user_${newId().replaceAll('-', '').slice(-12)}`;
    userId = await identity.createAdmin(username, 'horse battery staple');
    await identity.setRole(username, 'user');
    const login = AuthResponse.parse(
      (
        await request(app.getHttpServer())
          .post('/api/v1/auth/login')
          .send({
            username,
            password: 'horse battery staple',
            kind: 'app',
            device: {
              platform: 'web',
              name: 's03-test',
              appVersion: '0.1.0',
              timeZone: 'Asia/Shanghai',
            },
          })
          .expect(200)
      ).body,
    );
    userToken = login.session.token;

    const created = await characterService.create(
      adminId,
      AdminCharacterWrite.parse({
        name: '小池测试角色',
        tagline: '连接池回归',
        intro: '原创成年角色',
        categoryId: 'original',
        birthday: null,
        fanName: null,
        avatar: {
          imageMediaId: null,
          display: { supportColors: [], avatarText: null, avatarPattern: 'star', themeColor: null },
        },
        classification: {
          basis: 'original',
          realPersonKind: null,
          ageSetting: 'adult',
          childAppearance: false,
        },
        fallbackGreetings: ['你好'],
        card: CharacterCard.parse(sampleCard),
      }),
    );
    await app
      .get(CharacterCheckWorker)
      .runChecks({ characterId: created.characterId, adminId, revision: 1 });
    charId = (await characterService.publish(adminId, created.characterId)).characterId;

    const char2 = await characterService.create(
      adminId,
      AdminCharacterWrite.parse({
        name: '小池测试角色二',
        tagline: '连接池回归二',
        intro: '原创成年角色二',
        categoryId: 'original',
        birthday: null,
        fanName: null,
        avatar: {
          imageMediaId: null,
          display: { supportColors: [], avatarText: null, avatarPattern: 'star', themeColor: null },
        },
        classification: {
          basis: 'original',
          realPersonKind: null,
          ageSetting: 'adult',
          childAppearance: false,
        },
        fallbackGreetings: ['嗨'],
        card: CharacterCard.parse(sampleCard),
      }),
    );
    await app
      .get(CharacterCheckWorker)
      .runChecks({ characterId: char2.characterId, adminId, revision: 1 });
    const char2Id = (await characterService.publish(adminId, char2.characterId)).characterId;

    conv1Id = (
      await db.transaction((tx) =>
        chatAdmin.ensureDirectConversation(tx, {
          userId,
          characterId: charId,
          restoreHistory: false,
        }),
      )
    ).conversationId;
    conv2Id = (
      await db.transaction((tx) =>
        chatAdmin.ensureDirectConversation(tx, {
          userId,
          characterId: char2Id,
          restoreHistory: false,
        }),
      )
    ).conversationId;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    if (mediaDir) await rm(mediaDir, { recursive: true, force: true });
  });

  it('poolMax=3（SocketServer 长驻 1 条 + 测试占位 1 条 = 仅余 1 条业务连接）完成全部写路径校验，释放后 2 条业务连接真并发零超时', async () => {
    // 准备测试媒体（在未锁满池前上传）
    const img1 = await mediaService.upload(userId, 'chat_image', {
      buffer: pngBuf,
      mimetype: 'image/png',
    });
    const img2 = await mediaService.upload(userId, 'chat_image', {
      buffer: pngBuf,
      mimetype: 'image/png',
    });
    const voice = await mediaService.upload(
      userId,
      'chat_voice',
      {
        buffer: makeSilentWav(),
        mimetype: 'audio/wav',
      },
      { durationMs: 1000 },
    );
    await mediaService.setTranscript({
      mediaId: voice.mediaId,
      status: 'ready',
      text: '小池语音转写正文',
    });
    const bg = await mediaService.upload(userId, 'chat_background', {
      buffer: pngBuf,
      mimetype: 'image/png',
    });
    const userStickerUpload = await mediaService.upload(userId, 'user_sticker', {
      buffer: pngBuf,
      mimetype: 'image/png',
    });
    const mySticker = await mediaAssets.addMySticker(userId, {
      from: 'upload',
      mediaId: userStickerUpload.mediaId,
    });
    const libPack = await mediaAssets.createPack(adminId, {
      name: '小池表情包',
      characterIds: [charId],
      userVisible: true,
      enabled: true,
    });
    const libStickerUpload = await mediaService.upload(
      adminId,
      'sticker_library',
      { buffer: pngBuf, mimetype: 'image/png' },
      { admin: true },
    );
    const libSticker = await mediaAssets.addLibrarySticker(adminId, libPack.packId, {
      mediaId: libStickerUpload.mediaId,
      description: '小池库表情',
      confirmNoRealPersonPortrait: true,
    });
    const presetAvatar = await mediaSystem.putObject({
      ownerUserId: null,
      purpose: 'character_avatar',
      bytes: pngBuf,
      mimeType: 'image/png',
    });

    // APP_ROLE=web 启动时 SocketServer 已长驻占用 1 条真实 LISTEN 连接
    const heldByApp = db.pool.totalCount - db.pool.idleCount;
    expect(heldByApp).toBe(1);

    // 再额外占住 1 条连接（总占用 2/3，严格仅剩 1 条空闲连接），此时任何事务内二次借连接都会立即触发 5 秒超时
    const listener = await db.pool.connect();
    try {
      await listener.query('LISTEN s03_pool_pressure_test');
      expect(db.pool.totalCount - db.pool.idleCount).toBe(2);

      // 1. 发送图片（不带 sizeBytes，需在事务内自动补全字节数）
      const imgAck = await chatUsers.sendMessage(userId, conv1Id, {
        clientMsgId: newId(),
        content: { type: 'image', mediaId: img1.mediaId, width: 32, height: 32 },
      });
      expect(MessageAck.parse(imgAck).message.content).toMatchObject({
        type: 'image',
        mediaId: img1.mediaId,
        sizeBytes: img1.sizeBytes,
      });

      // 2. 发送语音
      const voiceAck = await chatUsers.sendMessage(userId, conv1Id, {
        clientMsgId: newId(),
        content: { type: 'voice', mediaId: voice.mediaId, durationMs: 1000, transcript: null },
      });
      expect(voiceAck.message.content).toMatchObject({ type: 'voice', mediaId: voice.mediaId });

      // 3. 发送自建表情与库内表情（sysreview 补漏点 canSendSticker）
      const userStickerAck = await chatUsers.sendMessage(userId, conv1Id, {
        clientMsgId: newId(),
        content: {
          type: 'sticker',
          source: 'user',
          stickerId: mySticker.stickerId,
          mediaId: mySticker.mediaId,
          description: '自建表情',
        },
      });
      expect(userStickerAck.message.content).toMatchObject({
        type: 'sticker',
        stickerId: mySticker.stickerId,
      });

      const libStickerAck = await chatUsers.sendMessage(userId, conv1Id, {
        clientMsgId: newId(),
        content: {
          type: 'sticker',
          source: 'library',
          stickerId: libSticker.stickerId,
          mediaId: libSticker.mediaId,
          description: '库内表情',
        },
      });
      expect(libStickerAck.message.content).toMatchObject({
        type: 'sticker',
        stickerId: libSticker.stickerId,
      });

      // 4. 非法媒体回滚：不污染消息表且不超时
      const beforeCount = (await new ChatTestQueries(db).messages(conv1Id)).length;
      await expect(
        chatUsers.sendMessage(userId, conv1Id, {
          clientMsgId: newId(),
          content: { type: 'image', mediaId: newId(), width: 32, height: 32 },
        }),
      ).rejects.toThrow(/图片不存在/);
      expect((await new ChatTestQueries(db).messages(conv1Id)).length).toBe(beforeCount);

      // 5. HTTP 批量发多图
      const batchRes = await request(app.getHttpServer())
        .post(`/api/v1/conversations/${conv1Id}/message-batches`)
        .set('Authorization', `Bearer ${userToken}`)
        .send({
          items: [
            {
              clientMsgId: newId(),
              content: { type: 'image', mediaId: img1.mediaId, width: 32, height: 32 },
            },
            {
              clientMsgId: newId(),
              content: { type: 'image', mediaId: img2.mediaId, width: 32, height: 32 },
            },
          ],
        })
        .expect(200);
      expect(batchRes.body.items).toHaveLength(2);

      // 6. 转发含图与语音的消息（覆盖 getTranscript(tx) + postForward 批查元数据）
      const forwardRes = await request(app.getHttpServer())
        .post(`/api/v1/conversations/${conv1Id}/forward`)
        .set('Authorization', `Bearer ${userToken}`)
        .send({
          clientRequestId: newId(),
          mode: 'merged',
          messageIds: [imgAck.message.messageId, voiceAck.message.messageId],
          targetConversationIds: [conv2Id],
        })
        .expect(200);
      expect(forwardRes.body.results).toEqual([
        expect.objectContaining({ ok: true, conversationId: conv2Id }),
      ]);
      const conv2Msgs = await request(app.getHttpServer())
        .get(`/api/v1/conversations/${conv2Id}/messages`)
        .set('Authorization', `Bearer ${userToken}`)
        .expect(200);
      expect(JSON.stringify(conv2Msgs.body.items)).toContain('小池语音转写正文');

      // 7. 设置会话背景图（updateState 内 canUse 传 tx）
      await request(app.getHttpServer())
        .patch(`/api/v1/conversations/${conv1Id}/state`)
        .set('Authorization', `Bearer ${userToken}`)
        .send({ backgroundMediaId: bg.mediaId })
        .expect(200);

      // 8. 事务内校验预设角色头像（stageRequestedPreset -> validateAvatar 传 tx）
      const reqId = newId();
      const staged = await db.transaction((tx) =>
        characterService.stageRequestedPreset(tx, {
          adminId,
          requestId: reqId,
          body: AdminCharacterWrite.parse({
            name: '申请头像小池角色',
            tagline: '小池申请校验',
            intro: '原创成年角色',
            categoryId: 'original',
            birthday: null,
            fanName: null,
            avatar: {
              imageMediaId: presetAvatar.mediaId,
              display: {
                supportColors: [],
                avatarText: null,
                avatarPattern: 'star',
                themeColor: null,
              },
            },
            classification: {
              basis: 'original',
              realPersonKind: null,
              ageSetting: 'adult',
              childAppearance: false,
            },
            fallbackGreetings: ['你好'],
            card: CharacterCard.parse(sampleCard),
          }),
        }),
      );
      expect(staged.revision).toBe(1);
    } finally {
      await listener.query('UNLISTEN s03_pool_pressure_test').catch(() => undefined);
      listener.release();
    }

    // 释放测试占位后恢复为仅 SocketServer 占 1 条，池中余 2 条业务连接供双会话真正并发执行
    expect(db.pool.totalCount - db.pool.idleCount).toBe(1);

    // 9. poolMax=3（余 2 条业务空闲连接）并发在不同会话同时发送附件与表情，互不死锁、零超时
    const [r1, r2] = await Promise.all([
      chatUsers.sendMessage(userId, conv1Id, {
        clientMsgId: newId(),
        content: { type: 'image', mediaId: img2.mediaId, width: 32, height: 32 },
      }),
      chatUsers.sendMessage(userId, conv2Id, {
        clientMsgId: newId(),
        content: {
          type: 'sticker',
          source: 'user',
          stickerId: mySticker.stickerId,
          mediaId: mySticker.mediaId,
          description: '并发自建表情',
        },
      }),
    ]);
    expect(r1.message.seq).toBeGreaterThan(0);
    expect(r2.message.seq).toBeGreaterThan(0);
  }, 30_000);
});
