import { expect, it } from 'vitest';
import { PublicMomentPhotos } from '../../media/index.js';
import type { MediaReadPort } from '@weiban/contracts';
import type { MediaService } from '../../media/index.js';
import { ChatPhotoService } from './chat-photo.js';
import { sceneChoices } from '../domain/scene-photo.js';
import { photoCaption, photoPromptText } from '../domain/photo-marker.js';

it('按真实场景选公开图，只有模型决定发送才注册，身份、图源不伪装成微博', async () => {
  const saved = new Map<string, Uint8Array>();
  const gallery = new PublicMomentPhotos({
    findReady: async (id: string) =>
      saved.has(id) ? { purpose: 'card_template', ownerId: null } : null,
    storePublicMomentPhoto: async (id: string, b: Uint8Array) => {
      saved.set(id, b);
    },
  } as unknown as MediaService);
  const read = {
    getMedia: async (_u: string, mediaId: string) => ({
      mediaId,
      mimeType: 'image/webp',
      purpose: 'card_template',
      sizeBytes: saved.get(mediaId)?.length,
      width: 720,
      height: 960,
    }),
  };
  const chat = new ChatPhotoService(
    { shareable: async () => [] },
    read as unknown as MediaReadPort,
    undefined,
    gallery,
  );
  const base = {
    userId: 'demo',
    characterId: 'demo',
    policy: { isMinor: false, romanceAllowed: false, isRealPerson: false },
    received: new Set<string>(),
  };
  const offer = await chat.offer({ ...base, userText: '突然想吃一份饺子' });
  expect(offer?.scene).toBe('dumplings');
  expect(saved.size).toBe(0);
  expect(await chat.content('u', 'c', offer!.mediaId, 'cappuccino')).toBeNull();
  expect(await chat.content('u', 'c', offer!.mediaId, offer!.scene)).toMatchObject({
    type: 'image',
    mediaId: offer!.mediaId,
  });
  expect(saved.size).toBe(1);
  expect(
    await chat.offer({ ...base, userText: '想吃饺子了', received: new Set([offer!.mediaId]) }),
  ).toMatchObject({ scene: 'blue-dumplings' });
  const hint = photoPromptText({ offer: offer!, withSticker: false });
  expect(hint).toContain('不编造');
  expect(hint).not.toContain('微博');
  expect(photoCaption(offer!).description).not.toContain('微博');
  for (const topic of [
    '卡布奇诺',
    '炒饭',
    '想看海',
    '晚霞',
    '湖边',
    '红苹果',
    '多肉',
    '下午茶',
    '瀑布',
  ]) {
    const next = await chat.offer({ ...base, userText: topic });
    expect(next?.scene, topic).toBeTruthy();
    const match = await gallery.confirmChatPhoto(next!.scene!, next!.mediaId);
    expect(match?.license).toBe('CC0-1.0');
  }
  expect(await gallery.confirmChatPhoto('../fake', offer!.mediaId)).toBeNull();
  expect(await chat.offer({ ...base, userText: '我过敏不能吃饺子' })).toBeNull();
});
it('保留自拍、微博、无关场景及拒绝发图的边界', () => {
  expect(sceneChoices('你上周的微博是不是海边拍的')).toBeNull();
  expect(sceneChoices('不要给我发饺子图片')).toEqual([]);
  expect(sceneChoices('我的苹果手机坏了')).toEqual([]);
  expect(sceneChoices('发张你本人的自拍')).toBeNull();
  expect(sceneChoices('总算开完会了')).toBeNull();
  expect(sceneChoices('晚饭吃什么')).toContain('fried-rice');
});
