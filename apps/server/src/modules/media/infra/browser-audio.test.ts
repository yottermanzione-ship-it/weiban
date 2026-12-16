import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaService } from '../application/media.js';
import { MediaController } from '../http/media.controller.js';

const native = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  ...native,
}));
import {
  BrowserAudioTranscoder,
  clearCompatibleBrowserAudioCache,
  compatibleBrowserAudio,
  needsCompatibleAudio,
} from './browser-audio.js';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1';
const DESKTOP =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15';
const ogg = () => ({ body: Buffer.from('OggS-synthetic-test-audio'), mimeType: 'audio/ogg' });
const mp3 = () => Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200)]);
function processStub() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  native.spawn.mockReturnValueOnce(child);
  return child;
}
afterEach(() => {
  clearCompatibleBrowserAudioCache();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('签名下载后的浏览器语音兼容', () => {
  it('覆盖iOS18.1、主屏幕、iOS其他浏览器及桌面Safari，只转换Ogg音频', () => {
    for (const ua of [
      IPHONE,
      IPHONE.replace('Version/18.1 ', ''),
      IPHONE.replace('Version/18.1', 'CriOS/130.0'),
      DESKTOP,
    ]) {
      expect(needsCompatibleAudio('audio/ogg', ua)).toBe(true);
      expect(needsCompatibleAudio('image/webp', ua)).toBe(false);
      expect(needsCompatibleAudio('audio/mpeg', ua)).toBe(false);
      expect(needsCompatibleAudio('audio/wav', ua)).toBe(false);
    }
    for (const ua of [
      '',
      'Mozilla/5.0 Android AppleWebKit Chrome/130.0 Safari/537.36 WeibanShell/3.0.0',
      DESKTOP.replace('Version/18.1', 'Chrome/130.0'),
    ]) {
      expect(needsCompatibleAudio('audio/ogg', ua)).toBe(false);
    }
  });

  it('兼容播放只走本机内存管道，原语音不变；其他客户端不启动转码', async () => {
    const original = ogg();
    const child = processStub();
    const result = compatibleBrowserAudio(original, IPHONE);
    expect(native.spawn).toHaveBeenCalledWith(
      '/usr/bin/ffmpeg',
      expect.arrayContaining([
        '-protocol_whitelist',
        'pipe',
        '-f',
        'ogg',
        '-i',
        'pipe:0',
        '-f',
        'mp3',
        'pipe:1',
      ]),
      { shell: false, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    expect(child.stdin.read().equals(original.body)).toBe(true);
    child.stdout.emit('data', mp3());
    child.emit('close', 0, null);
    expect(await result).toEqual({ body: mp3(), mimeType: 'audio/mpeg' });
    expect(original).toEqual(ogg());
    native.spawn.mockClear();
    expect(await compatibleBrowserAudio(original, 'Android Chrome/130')).toBe(original);
    expect(native.spawn).not.toHaveBeenCalled();
  });

  it('转码失败不伪装成功，不向用户或日志回传诊断内容', async () => {
    const child = processStub();
    const result = compatibleBrowserAudio(ogg(), IPHONE);
    const check = expect(result).rejects.toMatchObject({
      code: 'service_unavailable',
      message: '语音暂时无法播放，请稍后重试',
    });
    child.stderr.emit('data', Buffer.from('SYNTHETIC_PRIVATE_AUDIO_METADATA'));
    child.emit('close', 1, null);
    await check;
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('限制并发、超时和输出大小，结束后释放处理名额', async () => {
    vi.useFakeTimers();
    const first = processStub();
    const a = compatibleBrowserAudio(ogg(), IPHONE);
    const second = processStub();
    const b = compatibleBrowserAudio(ogg(), IPHONE);
    const checkA = expect(a).rejects.toMatchObject({ code: 'service_unavailable' });
    const checkB = expect(b).rejects.toMatchObject({ code: 'service_unavailable' });
    await expect(compatibleBrowserAudio(ogg(), IPHONE)).rejects.toMatchObject({
      code: 'rate_limited',
    });
    first.stdout.emit('data', Buffer.alloc(6 * 1024 * 1024 + 1));
    await checkA;
    await vi.advanceTimersByTimeAsync(12_001);
    await checkB;
    expect(first.kill).toHaveBeenCalled();
    expect(second.kill).toHaveBeenCalled();
    const third = processStub();
    const c = compatibleBrowserAudio(ogg(), IPHONE);
    third.stdout.emit('data', mp3());
    third.emit('close', 0, null);
    expect((await c).mimeType).toBe('audio/mpeg');
  });

  it('S13：同媒体并发转码单飞合并，2 名 iOS 用户并发分段探测不触发 429', async () => {
    const child1 = processStub();
    const child2 = processStub();
    const audio1 = { ...ogg(), cacheKey: 'media-1:v1' };
    const audio2 = { ...ogg(), cacheKey: 'media-2:v1' };

    // 两个媒体的分段请求及桌面播放同时到达，合计 5 个请求。
    const p1a = compatibleBrowserAudio(audio1, IPHONE);
    const p1b = compatibleBrowserAudio(audio1, IPHONE);
    const p1c = compatibleBrowserAudio(audio1, DESKTOP);
    const p2a = compatibleBrowserAudio(audio2, IPHONE);
    const p2b = compatibleBrowserAudio(audio2, IPHONE);

    // 仅启动 2 个 ffmpeg 进程（每个不同媒体对象 1 个）
    expect(native.spawn).toHaveBeenCalledTimes(2);

    // 此时第 3 个不同媒体对象仍受 MAX_ACTIVE=2 保护报 429
    await expect(
      compatibleBrowserAudio({ ...ogg(), cacheKey: 'media-3:v1' }, IPHONE),
    ).rejects.toMatchObject({ code: 'rate_limited' });

    const out1 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200, 0x11)]);
    const out2 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200, 0x22)]);
    child1.stdout.emit('data', out1);
    child1.emit('close', 0, null);
    child2.stdout.emit('data', out2);
    child2.emit('close', 0, null);

    const [r1a, r1b, r1c, r2a, r2b] = await Promise.all([p1a, p1b, p1c, p2a, p2b]);
    expect(r1a.body.equals(out1)).toBe(true);
    expect(r1b.body.equals(out1)).toBe(true);
    expect(r1c.body.equals(out1)).toBe(true);
    expect(r2a.body.equals(out2)).toBe(true);
    expect(r2b.body.equals(out2)).toBe(true);

    // 同一音频后续顺序请求直接命中短时内存缓存，不再启动 ffmpeg
    const cached = await compatibleBrowserAudio(audio1, IPHONE);
    expect(cached.body.equals(out1)).toBe(true);
    expect(native.spawn).toHaveBeenCalledTimes(2);
    // 返回副本与缓存隔离：外部改写返回 Buffer 不污染缓存
    cached.body.fill(0xff);
    const cachedAgain = await compatibleBrowserAudio(audio1, IPHONE);
    expect(cachedAgain.body.equals(out1)).toBe(true);
  });

  it('Safari 探测与后续正文共享一次转码，每个分段包括缓存命中仍须授权', async () => {
    const download = vi.fn(async (_id: string, token: string) => {
      if (token === 'expired') throw new Error('expired');
      return { ...ogg(), cacheKey: 'role-voice:1' };
    });
    const controller = new MediaController({ download } as unknown as MediaService);
    const send = async (start: number, end: number, token: string) => {
      const request = {
        headers: { range: `bytes=${start}-${end}` },
        range: () => Object.assign([{ start, end }], { type: 'bytes' }),
      };
      const response = { status: vi.fn(), setHeader: vi.fn(), end: vi.fn() };
      await controller.content(
        { mediaId: 'role-voice' },
        { token },
        '*/*',
        IPHONE,
        request as unknown as Request,
        response as unknown as Response,
      );
      expect(response.status).toHaveBeenCalledWith(206);
      expect(response.setHeader).toHaveBeenCalledWith(
        'Content-Range',
        `bytes ${start}-${end}/${mp3().length}`,
      );
      expect(response.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
      expect(response.end).toHaveBeenCalledWith(mp3().subarray(start, end + 1));
    };
    const child = processStub();
    const probe = send(0, 1, 'probe');
    await Promise.resolve();
    child.stdout.emit('data', mp3());
    child.emit('close', 0, null);
    await probe;
    await expect(send(2, mp3().length - 1, 'expired')).rejects.toThrow('expired');
    await send(2, mp3().length - 1, 'body');
    expect(download).toHaveBeenCalledTimes(3);
    expect(native.spawn).toHaveBeenCalledTimes(1);
  });

  it('S13：不同版本键不冲突；TTL 到期自动失效并重新转码', async () => {
    vi.useFakeTimers();
    const transcoder = new BrowserAudioTranscoder({ ttlMs: 30_000, maxCacheBytes: 1024 * 1024 });
    const c1 = processStub();
    const outV1 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200, 0x31)]);
    const p1 = transcoder.convert(ogg(), IPHONE, { cacheKey: 'media-x:v1', nowMs: 1_000 });
    c1.stdout.emit('data', outV1);
    c1.emit('close', 0, null);
    expect((await p1).body.equals(outV1)).toBe(true);
    expect(transcoder.stats()).toMatchObject({ entries: 1, bytes: outV1.length });

    // 同 media 不同版本键：不误命中旧版本缓存
    const c2 = processStub();
    const outV2 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200, 0x32)]);
    const p2 = transcoder.convert(ogg(), IPHONE, { cacheKey: 'media-x:v2', nowMs: 2_000 });
    c2.stdout.emit('data', outV2);
    c2.emit('close', 0, null);
    expect((await p2).body.equals(outV2)).toBe(true);
    expect(native.spawn).toHaveBeenCalledTimes(2);

    // TTL 未到时通过 nowMs 命中缓存
    const hit = await transcoder.convert(ogg(), IPHONE, { cacheKey: 'media-x:v1', nowMs: 30_999 });
    expect(hit.body.equals(outV1)).toBe(true);
    expect(native.spawn).toHaveBeenCalledTimes(2);

    // TTL 到期（nowMs 达到 31_000）触发淘汰并重新转码
    const c3 = processStub();
    const p3 = transcoder.convert(ogg(), IPHONE, { cacheKey: 'media-x:v1', nowMs: 31_000 });
    c3.stdout.emit('data', outV1);
    c3.emit('close', 0, null);
    await p3;
    expect(native.spawn).toHaveBeenCalledTimes(3);

    // 定时器到期自动清净内存缓存
    await vi.advanceTimersByTimeAsync(30_001);
    expect(transcoder.stats()).toMatchObject({ entries: 0, bytes: 0 });
  });

  it('S13：严格有界总字节上限按 LRU 淘汰，单条超限不落缓存且失败转码不污染缓存', async () => {
    const out = (fill: number, len = 200) =>
      Buffer.concat([Buffer.from('ID3'), Buffer.alloc(len, fill)]);
    const transcoder = new BrowserAudioTranscoder({ ttlMs: 45_000, maxCacheBytes: 420 });

    // 写入 A（203B）与 B（203B），合计 406B <= 420B
    for (const [key, fill] of [
      ['a:v1', 1],
      ['b:v1', 2],
    ] as const) {
      const child = processStub();
      const p = transcoder.convert(ogg(), IPHONE, { cacheKey: key });
      child.stdout.emit('data', out(fill));
      child.emit('close', 0, null);
      await p;
    }
    expect(transcoder.stats()).toMatchObject({ entries: 2, bytes: 406 });

    // 命中 A 刷新其 LRU 顺序，随后写入 C（203B），应淘汰 B 而保留 A 与 C
    await transcoder.convert(ogg(), IPHONE, { cacheKey: 'a:v1' });
    const childC = processStub();
    const pC = transcoder.convert(ogg(), IPHONE, { cacheKey: 'c:v1' });
    childC.stdout.emit('data', out(3));
    childC.emit('close', 0, null);
    await pC;
    expect(transcoder.stats()).toMatchObject({ entries: 2, bytes: 406 });
    expect(native.spawn).toHaveBeenCalledTimes(3);

    // A 与 C 均命中缓存
    await transcoder.convert(ogg(), IPHONE, { cacheKey: 'a:v1' });
    await transcoder.convert(ogg(), IPHONE, { cacheKey: 'c:v1' });
    expect(native.spawn).toHaveBeenCalledTimes(3);

    // B 已被淘汰，再次请求触发重新转码
    const childB2 = processStub();
    const pB2 = transcoder.convert(ogg(), IPHONE, { cacheKey: 'b:v1' });
    childB2.stdout.emit('data', out(2));
    childB2.emit('close', 0, null);
    await pB2;
    expect(native.spawn).toHaveBeenCalledTimes(4);

    // 单条输出超过 maxCacheBytes 时仍正常返回，但不写入缓存、总字节不超限
    const childHuge = processStub();
    const huge = out(9, 500);
    const pHuge = transcoder.convert(ogg(), IPHONE, { cacheKey: 'huge:v1' });
    childHuge.stdout.emit('data', huge);
    childHuge.emit('close', 0, null);
    expect((await pHuge).body.equals(huge)).toBe(true);
    expect(transcoder.stats().bytes).toBeLessThanOrEqual(420);

    // 失败转码：合并的并发调用全部拒绝、不入缓存，随后重试可成功
    const childFail = processStub();
    const f1 = transcoder.convert(ogg(), IPHONE, { cacheKey: 'flaky:v1' });
    const f2 = transcoder.convert(ogg(), IPHONE, { cacheKey: 'flaky:v1' });
    const check1 = expect(f1).rejects.toMatchObject({ code: 'service_unavailable' });
    const check2 = expect(f2).rejects.toMatchObject({ code: 'service_unavailable' });
    childFail.emit('close', 1, null);
    await Promise.all([check1, check2]);
    expect(transcoder.stats()).toMatchObject({ inFlight: 0, active: 0 });

    const childRetry = processStub();
    const pRetry = transcoder.convert(ogg(), IPHONE, { cacheKey: 'flaky:v1' });
    childRetry.stdout.emit('data', out(7));
    childRetry.emit('close', 0, null);
    expect((await pRetry).body.equals(out(7))).toBe(true);
    transcoder.clear();
  });
});
