import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAiCompatibleMediaAdapter, withMimoChatAudio } from './media-adapter.js';

const adapter = withMimoChatAudio(new OpenAiCompatibleMediaAdapter());
const target = {
  kind: 'openai_compatible',
  baseUrl: 'https://api.openai.com/v1/',
  apiKey: 'offline',
  model: 'gpt-4o-mini-tts',
};
const input = { text: '你好', voice: 'alloy' };
const pcm = Uint8Array.of(0, 255, 1, 128, 4, 0);

function audioResponse() {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(pcm.slice(0, 3));
        controller.enqueue(pcm.slice(3));
        controller.close();
      },
    }),
  );
}

async function collect(audio: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of audio) chunks.push(chunk);
  return chunks;
}

afterEach(() => vi.restoreAllMocks());

describe('OpenAI 兼容语音合成', () => {
  it.each([
    'tts-1',
    'tts-1-hd',
    'gpt-4o-mini-tts',
    'gpt-4o-mini-tts-2025-03-20',
    'gpt-4o-mini-tts-2025-12-15',
  ])('官方 %s 取原始 PCM 流，跨块字节保持不变', async (model) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(audioResponse());
    const result = await adapter.synthesizeStream(
      { ...target, model },
      input,
      new AbortController().signal,
    );
    if (!result.ok) throw new Error(result.category);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/audio/speech');
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      model,
      input: input.text,
      voice: input.voice,
      response_format: 'pcm',
      stream_format: 'audio',
    });
    const chunks = await collect(result.value);
    expect(chunks).toHaveLength(2);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(pcm));
  });

  it.each([
    { baseUrl: 'https://api.openai.com.example.invalid/v1' },
    { baseUrl: 'https://relay.invalid/v1' },
    { baseUrl: 'https://api.openai.com:8443/v1' },
    { model: 'gpt-4o-mini-tts-custom' },
  ])('其他线路保留 stream=true，配置 %j', async (patch) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(audioResponse());
    const t = { ...target, ...patch };
    const result = await adapter.synthesizeStream(t, input, new AbortController().signal);
    if (!result.ok) throw new Error(result.category);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: t.model,
      input: input.text,
      voice: input.voice,
      response_format: 'pcm',
      stream: true,
    });
    expect(Buffer.concat(await collect(result.value))).toEqual(Buffer.from(pcm));
  });

  it.each(['cancel', 'timeout'])('首块后 %s，停止交付已缓冲的剩余字节', async (reason) => {
    const timeout = new AbortController();
    const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    const controller = new AbortController();
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(audioResponse());
    const result = await adapter.synthesizeStream(target, input, controller.signal);
    if (!result.ok) throw new Error(result.category);
    expect(timer).toHaveBeenCalledWith(120_000);
    const iterator = result.value[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ done: false, value: pcm.slice(0, 3) });
    if (reason === 'cancel') controller.abort();
    else timeout.abort();
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect((await iterator.next()).done).toBe(true);
  });

  it('普通合成仍取完整的指定格式', async () => {
    const bytes = new Uint8Array(48).fill(1);
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(bytes));
    const result = await adapter.synthesize(target, { ...input, format: 'pcm16_24k' });
    expect(result).toEqual({ ok: true, value: { bytes, mimeType: 'audio/L16', durationMs: 1 } });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: target.model,
      input: input.text,
      voice: input.voice,
      response_format: 'pcm',
    });
  });
});
