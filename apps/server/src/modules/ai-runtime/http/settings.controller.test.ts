import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { ArgumentsHost, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { VoiceEndpoints } from '@weiban/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../../platform/index.js';
import { CompanionSettingsService } from '../application/settings.js';
import { CompanionSettingsController } from './settings.controller.js';

// 实际 Nest 路由和设置服务，登录身份、好友、样本库、模型端口用内存夹具。
describe('个人音色试听 HTTP', () => {
  let app: INestApplication, url: string;
  const userId = randomUUID(),
    characterId = randomUUID(),
    voiceId = randomUUID();
  const path = (id: string = characterId, sampleId: string = voiceId) =>
    '/api/v1/characters/' + id + '/personal-voice/' + sampleId + '/preview';
  const post = (route = path()) => request(url).post(route).set('X-Test-User', userId);
  const info = vi.fn(async (u: string, c: string) =>
    u === userId && c === characterId ? { voiceId } : null,
  );
  const getActiveContactEpoch = vi.fn().mockResolvedValue({ version: 'active' });
  const previewPersonalVoice = vi
    .fn()
    .mockResolvedValue({ ok: true, value: { audioBase64: 'UklGRg==' } });

  beforeAll(async () => {
    const settings = Object.assign(Object.create(CompanionSettingsService.prototype), {
      contacts: { getActiveContactEpoch },
      samples: { info },
      mediaGateway: { previewPersonalVoice },
    });
    const module = await Test.createTestingModule({
      controllers: [CompanionSettingsController],
      providers: [{ provide: CompanionSettingsService, useValue: settings }],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalGuards({
      canActivate(context) {
        const req = context.switchToHttp().getRequest();
        if (req.headers['x-test-user']) req.principal = { userId: req.headers['x-test-user'] };
        return true;
      },
    });
    app.useGlobalFilters({
      catch(error: unknown, host: ArgumentsHost) {
        host
          .switchToHttp()
          .getResponse()
          .status(error instanceof AppError ? error.status : 500)
          .end();
      },
    });
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
  });
  afterAll(async () => {
    await app?.close();
  });

  it('只接受当前用户此角色已保存的编号，拒绝传入文字、样本和额外查询参数', async () => {
    previewPersonalVoice.mockClear();
    await request(url).post(path()).expect(401);
    await post(path(characterId, 'bad-id')).expect(400);
    await post().query({ text: '自定义文本' }).expect(400);
    await post().send({ audioBase64: 'AQID' }).expect(400);
    await post().send('text=hello').expect(400);
    await post().attach('file', Buffer.from('audio'), 'voice.mp3').expect(400);
    await post().set('X-Test-User', randomUUID()).expect(404);
    await post(path(randomUUID())).expect(404);
    await post(path(characterId, randomUUID())).expect(404);
    getActiveContactEpoch.mockResolvedValueOnce(null);
    await post().expect(404);
    expect(previewPersonalVoice).not.toHaveBeenCalled();
  });

  it('按契约返回无缓存响应，供应商不可用、超额和迟到结果单独处理', async () => {
    const res = await post().expect(200).expect('Cache-Control', 'private, no-store');
    expect(VoiceEndpoints.previewPersonalVoice.response.parse(res.body)).toEqual(res.body);
    await post().send({}).expect(200);
    previewPersonalVoice.mockResolvedValueOnce({ ok: false, error: 'rate_limited' });
    await post().expect(429);
    previewPersonalVoice.mockRejectedValueOnce(new Error('unavailable'));
    await post().expect(503);
    info.mockResolvedValueOnce({ voiceId }).mockResolvedValueOnce(null);
    await post().expect(404);
    getActiveContactEpoch
      .mockResolvedValueOnce({ version: 'old' })
      .mockResolvedValueOnce({ version: 'new' });
    await post().expect(404);
  });
});
