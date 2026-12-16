import { describe, expect, it, vi } from 'vitest';
import type {
  IdentityReadPort,
  MediaMetadata,
  MediaReadPort,
  MediaSystemPort,
  PolicyPort,
  SyncPort,
} from '@weiban/contracts';
import { TestClock } from '../../../platform/clock/clock.js';
import type { DbTx } from '../../../platform/db/database.js';
import type { EnvelopeCrypto } from '../../../platform/crypto/envelope.js';
import type { Outbox } from '../../../platform/events/outbox.js';
import type { MediaStickerCheck } from '../../media/index.js';
import type { ChatPetVisitRead } from '../tokens.js';
import type { ChatStore, ConversationRow } from './store.js';
import { ChatWriteService } from './write.js';

const USER_ID = '0199f0a0-0000-7000-8000-000000000001';
const CONV_ID = '0199f0a0-0000-7000-8000-000000000002';
const SENDER_PID = '0199f0a0-0000-7000-8000-000000000003';
const SYS_PID = '0199f0a0-0000-7000-8000-000000000004';
const MEDIA_A = '0199f0a0-0000-7000-8000-000000000010';
const MEDIA_B = '0199f0a0-0000-7000-8000-000000000011';
const STICKER_ID = '0199f0a0-0000-7000-8000-000000000020';

function makeConversationRow(): ConversationRow {
  const now = new Date('2026-12-16T00:00:00.000Z');
  return {
    id: CONV_ID,
    type: 'direct',
    ownerUserId: USER_ID,
    characterId: '0199f0a0-0000-7000-8000-000000000099',
    systemParticipantId: SYS_PID,
    title: null,
    contentScope: 'normal',
    lastSeq: 1,
    archivedAt: null,
    trialExpiresAt: null,
    officialIdentityKey: null,
    createdByCharacterId: null,
    titleCustomized: false,
    groupAvatarMediaId: null,
    replyBatchKey: null,
    replyQuietUntil: null,
    aiStickerFrequency: null,
    previousAiStickerFrequency: null,
    createdAt: now,
    updatedAt: now,
  } as unknown as ConversationRow;
}

function makeFakeTx() {
  let selectCall = 0;
  let seq = 1;
  const selectResults = [
    [{ id: SENDER_PID, conversationId: CONV_ID, kind: 'user', refId: USER_ID, leftAt: null }],
    [],
  ];
  const tx = {
    db: {
      select: vi.fn(() => ({
        from: () => ({
          where: async () => selectResults[selectCall++] ?? [],
        }),
      })),
      update: vi.fn(() => ({
        set: () => ({
          where: () => ({
            returning: async () => [{ ...makeConversationRow(), lastSeq: ++seq }],
          }),
        }),
      })),
      insert: vi.fn(() => ({
        values: (vals: Record<string, unknown>) => ({
          returning: async () => [vals],
        }),
      })),
    },
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
  } as unknown as DbTx;
  return { tx, reset: () => (selectCall = 0) };
}

function makeWriter(overrides?: {
  findUsable?: MediaSystemPort['findUsable'];
  canUse?: MediaSystemPort['canUse'];
  canSendSticker?: MediaStickerCheck['canSendSticker'];
  getMediaMetadata?: MediaReadPort['getMediaMetadata'];
  getMediaMetadataMany?: MediaReadPort['getMediaMetadataMany'];
  getMedia?: MediaReadPort['getMedia'];
}) {
  const sealedContents: unknown[] = [];
  const store = {
    view: vi.fn(async () => ({
      userId: USER_ID,
      state: {
        pinned: false,
        muted: false,
        hidden: false,
        clearedThroughSeq: 0,
        readSeq: 0,
        markedUnread: false,
        backgroundMediaId: null,
      },
      hidden: new Set<string>(),
      scopes: ['normal', 'adult'],
    })),
    message: vi.fn(async (_tx: unknown, _row: unknown, stored: { id: string; seq: number }) => ({
      messageId: stored.id,
      conversationId: CONV_ID,
      seq: stored.seq,
      senderParticipantId: SENDER_PID,
      senderKind: 'user',
      content: { type: 'text', text: 'ok' },
      quote: null,
      status: 'normal',
      scope: 'normal',
      clientMsgId: '0199f0a0-0000-7000-8000-000000000030',
      createdAt: '2026-12-16T00:00:00.000Z',
      recalledAt: null,
    })),
    conversation: vi.fn(async () => ({ conversationId: CONV_ID })),
  } as unknown as ChatStore;

  const crypto = {
    seal: vi.fn(async (_owner: string, _aad: string, plaintext: string) => {
      sealedContents.push(JSON.parse(plaintext));
      return Buffer.from(plaintext);
    }),
  } as unknown as EnvelopeCrypto;

  const metaA: MediaMetadata = {
    mediaId: MEDIA_A,
    purpose: 'chat_image',
    mimeType: 'image/png',
    sizeBytes: 24680,
    width: 800,
    height: 600,
    durationMs: null,
  };
  const metaB: MediaMetadata = {
    mediaId: MEDIA_B,
    purpose: 'chat_image',
    mimeType: 'image/jpeg',
    sizeBytes: 13579,
    width: 400,
    height: 300,
    durationMs: null,
  };

  const media: MediaSystemPort = {
    canUse: overrides?.canUse ?? vi.fn(async () => true),
    findUsable: overrides?.findUsable ?? vi.fn(async (_u, id) => (id === MEDIA_A ? metaA : metaB)),
    readBytes: vi.fn(),
    putObject: vi.fn(),
    copyObject: vi.fn(),
    deleteObject: vi.fn(),
  };
  const stickers: MediaStickerCheck = {
    canSendSticker: overrides?.canSendSticker ?? vi.fn(async () => true),
  };
  const mediaRead: MediaReadPort = {
    getMedia:
      overrides?.getMedia ??
      vi.fn(async () => {
        throw new Error('BUG: 写路径不应调用 getMedia 签发下载链接');
      }),
    getMediaMetadata: overrides?.getMediaMetadata ?? vi.fn(async () => metaA),
    getMediaMetadataMany:
      overrides?.getMediaMetadataMany ??
      vi.fn(async () => ({ [MEDIA_A]: metaA, [MEDIA_B]: metaB })),
  };

  const writer = new ChatWriteService(
    {} as PolicyPort,
    store,
    new TestClock('2026-12-16T00:00:00.000Z'),
    crypto,
    { publish: vi.fn(async () => undefined) } as unknown as Outbox,
    { appendUpdate: vi.fn(async () => 1) } as unknown as SyncPort,
    media,
    stickers,
    mediaRead,
    {} as IdentityReadPort,
    {} as ChatPetVisitRead,
  );

  return { writer, media, stickers, mediaRead, sealedContents };
}

describe('ChatWriteService 写路径事务透传与消除无用链接签发（S03）', () => {
  it('用户发送图片时仅调一次 findUsable(tx) 同时取 sizeBytes，不调 getMedia 签发下载链接', async () => {
    const { writer, media, mediaRead, sealedContents } = makeWriter();
    const { tx } = makeFakeTx();

    const res = await writer.post(tx, makeConversationRow(), {
      conversationId: CONV_ID,
      senderParticipantId: SENDER_PID,
      idempotencyKey: '0199f0a0-0000-7000-8000-000000000031',
      content: { type: 'image', mediaId: MEDIA_A, width: 800, height: 600 },
    });

    expect(res.ok).toBe(true);
    expect(media.findUsable).toHaveBeenCalledWith(USER_ID, MEDIA_A, ['chat_image'], tx);
    expect(mediaRead.getMedia).not.toHaveBeenCalled();
    expect(mediaRead.getMediaMetadata).not.toHaveBeenCalled();
    expect(sealedContents[0]).toMatchObject({ type: 'image', mediaId: MEDIA_A, sizeBytes: 24680 });
  });

  it('大写媒体 UUID 可以查到批量预读的图片，消息保留原始 ID', async () => {
    const { writer, mediaRead, sealedContents } = makeWriter();
    const { tx } = makeFakeTx();
    const mediaId = MEDIA_A.toUpperCase();
    const res = await writer.post(
      tx,
      makeConversationRow(),
      {
        conversationId: CONV_ID,
        senderParticipantId: SENDER_PID,
        idempotencyKey: '0199f0a0-0000-7000-8000-000000000035',
        content: { type: 'image', mediaId, width: 800, height: 600 },
      },
      undefined,
      { chatImages: await mediaRead.getMediaMetadataMany!(USER_ID, [mediaId], tx), chatVoices: {} },
    );
    expect(res.ok).toBe(true);
    expect(sealedContents[0]).toMatchObject({ mediaId, sizeBytes: 24680 });
  });

  it('用户发送语音与表情包时把 tx 透传给 canUse 与 canSendSticker', async () => {
    const { writer, media, stickers, mediaRead } = makeWriter();
    const voiceTx = makeFakeTx();
    const voiceRes = await writer.post(voiceTx.tx, makeConversationRow(), {
      conversationId: CONV_ID,
      senderParticipantId: SENDER_PID,
      idempotencyKey: '0199f0a0-0000-7000-8000-000000000032',
      content: { type: 'voice', mediaId: MEDIA_A, durationMs: 1200, transcript: null },
    });
    expect(voiceRes.ok).toBe(true);
    expect(media.canUse).toHaveBeenCalledWith(USER_ID, MEDIA_A, ['chat_voice'], voiceTx.tx);

    const stickerTx = makeFakeTx();
    const stickerRes = await writer.post(stickerTx.tx, makeConversationRow(), {
      conversationId: CONV_ID,
      senderParticipantId: SENDER_PID,
      idempotencyKey: '0199f0a0-0000-7000-8000-000000000033',
      content: {
        type: 'sticker',
        source: 'library',
        stickerId: STICKER_ID,
        mediaId: MEDIA_A,
        description: '开心',
      },
    });
    expect(stickerRes.ok).toBe(true);
    expect(stickers.canSendSticker).toHaveBeenCalledWith(
      USER_ID,
      { stickerId: STICKER_ID, source: 'library', mediaId: MEDIA_A },
      stickerTx.tx,
    );
    expect(mediaRead.getMedia).not.toHaveBeenCalled();
  });

  it('postForward 合并转发多图时一次批查 getMediaMetadataMany(tx)，去重 ID 且零 getMedia 调用', async () => {
    const { writer, mediaRead } = makeWriter();
    const { tx } = makeFakeTx();

    const res = await writer.postForward(tx, makeConversationRow(), {
      conversationId: CONV_ID,
      senderParticipantId: SENDER_PID,
      idempotencyKey: '0199f0a0-0000-7000-8000-000000000034',
      content: {
        type: 'forwarded_record',
        title: '测试聊天记录',
        items: [
          {
            senderName: '用户',
            senderKind: 'user',
            createdAt: '2026-12-16T00:00:00.000Z',
            content: { type: 'image', mediaId: MEDIA_A, width: 800, height: 600 },
          },
          {
            senderName: '用户',
            senderKind: 'user',
            createdAt: '2026-12-16T00:00:01.000Z',
            content: { type: 'image', mediaId: MEDIA_A.toUpperCase(), width: 800, height: 600 },
          },
          {
            senderName: '用户',
            senderKind: 'user',
            createdAt: '2026-12-16T00:00:02.000Z',
            content: { type: 'image', mediaId: MEDIA_B, width: 400, height: 300 },
          },
        ],
      },
    });

    expect(res.ok).toBe(true);
    expect(mediaRead.getMediaMetadataMany).toHaveBeenCalledTimes(1);
    expect(mediaRead.getMediaMetadataMany).toHaveBeenCalledWith(USER_ID, [MEDIA_A, MEDIA_B], tx);
    expect(mediaRead.getMedia).not.toHaveBeenCalled();
  });
});
