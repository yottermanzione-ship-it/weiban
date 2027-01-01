/**
 * 多媒体上游适配器（T-071）：语音合成、语音识别、图片生成、联网搜索。
 *
 * - OpenAiCompatibleMediaAdapter：OpenAI 兼容协议（`/audio/speech`、`/audio/transcriptions`、`/images/generations`），
 *   国内多数供应商（阿里云百炼兼容模式、硅基流动、火山等）都提供；联网搜索走博查（bocha_search）`/web-search`。
 *   真实供应商「待配置后验证」。
 * - FakeMediaAdapter：开发 / 测试环境的假上游（目录里 upstreamModelId 以 `fake-` 开头时使用，生产环境不启用）。
 *   计费照常：冻结、结算、用量记录与真实上游完全一样，只是不发网络请求。
 *
 * 安全：密钥只放在 Authorization 头；不跟随重定向；不记录上游原文；响应大小有上限。
 */

import type { WebSearchResultItem } from '@weiban/contracts';
import { speechInstruction, speechRate } from '../domain/speech-text.js';
import { SystemClock } from '../../../platform/index.js';
import { isSafetyPolicyBlock } from './text-adapter.js';
import { deepseekSearch, deepseekFetch, type SearchRequestGate } from './deepseek-tools.js';
import { downloadDashscopeAudio } from './dashscope-audio.js';
import { acquireNativeOpusEncoder, type NativeOpusLease } from './native-opus.js';
import { isMimoAsrModel, mimoAsr } from './mimo-asr.js';
import { isNativeAsrModel, nativeAsr } from './native-asr.js';
import {
  openDashscopeRealtime,
  openFakeRealtime,
  type RealtimeConnection,
  type RealtimeSessionConfig,
} from './dashscope-realtime.js';
import { cloneDashscopeRealtimeVoice, type CloneSampleFile } from './dashscope-voice-clone.js';

export type MediaFailure =
  | 'network_error'
  | 'provider_error'
  | 'rate_limited'
  | 'invalid_key'
  | 'quota_exhausted'
  | 'content_rejected'
  | 'bad_request';

/** Only quantities explicitly reported by the supplier; preserve them even after local failure. */
export type ReportedMediaUsage = { ttsChars?: number; asrSeconds?: number };
export type MediaAdapterResult<T> =
  | { ok: true; value: T; reportedUsage?: ReportedMediaUsage }
  | {
      ok: false;
      category: MediaFailure;
      cause?: 'interrupted';
      zeroCost?: boolean;
      localRateLimit?: boolean;
      reportedUsage?: ReportedMediaUsage;
    };

export interface MediaTarget {
  kind: string;
  baseUrl: string;
  apiKey: string;
  model: string;
}

export type SearchHit = WebSearchResultItem;

interface ImageRequest {
  prompt: string;
  size: string;
  /** 只传线路核准的固定档位，不允许模型自动选择。 */
  quality?: 'standard' | 'low' | 'medium' | 'high';
}

export interface MediaAdapter {
  /** 私人声音要在交付授权前完成异步编码器准备，授权后直接开始发送。 */
  reservePersonalEncoder?: typeof acquireNativeOpusEncoder;
  synthesize(
    t: MediaTarget,
    input: { text: string; voice: string; format: 'ogg_opus' | 'pcm16_24k' | 'wav' },
    reserved?: NativeOpusLease,
  ): Promise<MediaAdapterResult<{ bytes: Uint8Array; mimeType: string; durationMs: number }>>;
  /** 流式合成：逐块返回 PCM16LE 24kHz 单声道。signal 用于打断。 */
  synthesizeStream(
    t: MediaTarget,
    input: { text: string; voice: string },
    signal: AbortSignal,
  ): Promise<MediaAdapterResult<AsyncIterable<Uint8Array>>>;
  transcribe(
    t: MediaTarget,
    input: { bytes: Uint8Array; mimeType: string },
  ): Promise<MediaAdapterResult<{ text: string; asrSeconds?: number }>>;
  generateImage(
    t: MediaTarget,
    input: ImageRequest,
  ): Promise<MediaAdapterResult<{ bytes: Uint8Array; mimeType: string }>>;
  search(
    t: MediaTarget,
    input: {
      query: string;
      maxResults: number;
      needContent?: boolean;
      originalQuestion?: string;
      deadlineAt?: string;
    },
  ): Promise<MediaAdapterResult<{ hits: SearchHit[]; billable?: boolean }>>;
  fetchPage?(
    t: MediaTarget,
    input: { url: string },
  ): Promise<MediaAdapterResult<{ title: string; content: string }>>;
  /** 批 V：实时语音 / Omni 会话（服务端 WebSocket 中转）。就绪后返回连接；密钥只在握手时使用。 */
  openRealtime?(
    t: MediaTarget,
    config: RealtimeSessionConfig,
  ): Promise<MediaAdapterResult<RealtimeConnection>>;
  /** V2：用角色声音样本复刻一个只给 t.model 用的实时通话音色（样本已转码裁剪）。 */
  cloneRealtimeVoice?(
    t: MediaTarget,
    input: { characterId: string; sample: CloneSampleFile },
  ): Promise<MediaAdapterResult<{ voice: string }>>;
}

const MAX_RESPONSE_BYTES = 12_000_000;
const TIMEOUT_MS = 30_000;
const adapterClock = new SystemClock();

function classify(status: number, error: unknown): MediaFailure | null {
  if (status >= 200 && status < 300) return null;
  const code =
    error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : '';
  if (
    ['insufficient_quota', 'insufficient_balance', 'quota_exhausted'].includes(code) ||
    status === 402
  )
    return 'quota_exhausted';
  // 安全策略拦截名单在 text-adapter.ts 唯一定义；data_inspection_failed 是百炼的审核码，只在媒体这里多认一个。
  if (isSafetyPolicyBlock(error) || code === 'data_inspection_failed') return 'content_rejected';
  if (status === 401 || status === 403) return 'invalid_key';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'provider_error';
  return 'bad_request';
}

async function readLimited(response: Response): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function errorOf(response: Response): Promise<MediaFailure> {
  let error: unknown;
  try {
    const bytes = await readLimited(response);
    const payload = bytes
      ? (JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, unknown>)
      : {};
    error = payload?.error;
  } catch {
    // 正文不是 JSON：只按状态码分类。
  }
  return classify(response.status, error) ?? 'provider_error';
}

function url(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`;
}

// 只匹配官方端点和已核对的模型名。中转站可使用相同模型名、不同的流式协议。
function officialOpenAi(t: Omit<MediaTarget, 'apiKey'>, models: ReadonlySet<string>): boolean {
  return (
    t.kind === 'openai_compatible' &&
    models.has(t.model) &&
    new URL(t.baseUrl).href.replace(/\/+$/, '') === 'https://api.openai.com/v1'
  );
}

const OPENAI_SPEECH_MODELS = new Set([
  'tts-1',
  'tts-1-hd',
  'gpt-4o-mini-tts',
  'gpt-4o-mini-tts-2025-03-20',
  'gpt-4o-mini-tts-2025-12-15',
]);

// 根据 Create image 和停用公告，排除已关闭的 1.x 和 chatgpt-image-latest。
const OPENAI_IMAGE_MODELS = new Set([
  'gpt-image-2',
  'gpt-image-2-2026-04-21',
  'gpt-image-2.5-sunburst',
  'gpt-image-2.5-sunburst-2026-09-08',
  'gpt-image-2.5-flare',
  'gpt-image-2.5-flare-2026-09-08',
  'gpt-image-2.6-sunburst',
  'gpt-image-2.6-flare',
]);

/** 网关冻结前和适配器发请求前共用。standard 没有等价档位，省略则变成按图浮动的 auto。 */
export function imageProtocol(
  target: Omit<MediaTarget, 'apiKey'>,
  quality: ImageRequest['quality'],
): 'compatible' | 'openai' | 'unsupported' {
  if (!officialOpenAi(target, OPENAI_IMAGE_MODELS)) return 'compatible';
  return ['low', 'medium', 'high'].includes(quality ?? '') ? 'openai' : 'unsupported';
}

/** 中文约每秒 4 字；用于估算没有时长信息的合成音频时长。 */
export function estimateSpeechMs(text: string): number {
  return Math.max(800, Math.min(300_000, Math.round([...text].length * 250)));
}

/** 生成 PCM16LE 单声道 WAV 文件头 + 数据。 */
export function wavFromPcm(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(pcm.length, 40);
  return new Uint8Array(Buffer.concat([header, Buffer.from(pcm)]));
}

export class OpenAiCompatibleMediaAdapter implements MediaAdapter {
  constructor(private readonly searchGate?: SearchRequestGate) {}
  fetchPage(t: MediaTarget, input: { url: string }) {
    return deepseekFetch(t, input.url, this.searchGate);
  }
  openRealtime(t: MediaTarget, config: RealtimeSessionConfig) {
    return openDashscopeRealtime(t, config);
  }
  cloneRealtimeVoice(t: MediaTarget, input: { characterId: string; sample: CloneSampleFile }) {
    return cloneDashscopeRealtimeVoice(t, input);
  }
  async synthesize(
    t: MediaTarget,
    input: { text: string; voice: string; format: 'ogg_opus' | 'pcm16_24k' | 'wav' },
  ): Promise<MediaAdapterResult<{ bytes: Uint8Array; mimeType: string; durationMs: number }>> {
    try {
      const responseFormat =
        input.format === 'ogg_opus' ? 'opus' : input.format === 'wav' ? 'wav' : 'pcm';
      const response = await fetch(url(t.baseUrl, '/audio/speech'), {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${t.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: t.model,
          input: input.text,
          voice: input.voice,
          response_format: responseFormat,
        }),
      });
      if (!response.ok) return { ok: false, category: await errorOf(response) };
      const bytes = await readLimited(response);
      if (!bytes || bytes.length < 16) return { ok: false, category: 'provider_error' };
      if (input.format === 'pcm16_24k')
        return {
          ok: true,
          value: { bytes, mimeType: 'audio/L16', durationMs: Math.round(bytes.length / 48) },
        };
      return {
        ok: true,
        value: {
          bytes,
          mimeType: input.format === 'wav' ? 'audio/wav' : 'audio/ogg',
          durationMs: estimateSpeechMs(input.text),
        },
      };
    } catch {
      return { ok: false, category: 'network_error' };
    }
  }

  async synthesizeStream(
    t: MediaTarget,
    input: { text: string; voice: string },
    signal: AbortSignal,
  ): Promise<MediaAdapterResult<AsyncIterable<Uint8Array>>> {
    try {
      const official = officialOpenAi(t, OPENAI_SPEECH_MODELS);
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS * 4)]);
      const response = await fetch(url(t.baseUrl, '/audio/speech'), {
        method: 'POST',
        redirect: 'manual',
        signal: requestSignal,
        headers: { Authorization: `Bearer ${t.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: t.model,
          input: input.text,
          voice: input.voice,
          response_format: 'pcm',
          ...(official ? { stream_format: 'audio' } : { stream: true }),
        }),
      });
      if (!response.ok) return { ok: false, category: await errorOf(response) };
      const body = response.body;
      if (!body) return { ok: false, category: 'provider_error' };
      async function* chunks(): AsyncIterable<Uint8Array> {
        const reader = body!.getReader();
        try {
          // fetch 负责中断网络读取，已进入本地缓冲区的 PCM 也不能再交付。
          while (!official || !requestSignal.aborted) {
            const part = await reader.read();
            if (part.done || (official && requestSignal.aborted)) return;
            yield part.value;
          }
        } catch {
          return;
        } finally {
          reader.releaseLock();
        }
      }
      return { ok: true, value: chunks() };
    } catch {
      return { ok: false, category: signal.aborted ? 'bad_request' : 'network_error' };
    }
  }

  async transcribe(
    t: MediaTarget,
    input: { bytes: Uint8Array; mimeType: string },
  ): Promise<MediaAdapterResult<{ text: string; asrSeconds?: number }>> {
    try {
      const form = new FormData();
      const ext = input.mimeType.split('/')[1]?.split(';')[0] ?? 'ogg';
      form.append(
        'file',
        new Blob([Buffer.from(input.bytes)], { type: input.mimeType }),
        `audio.${ext}`,
      );
      form.append('model', t.model);
      form.append('response_format', 'json');
      const response = await fetch(url(t.baseUrl, '/audio/transcriptions'), {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${t.apiKey}` },
        body: form,
      });
      if (!response.ok) return { ok: false, category: await errorOf(response) };
      const bytes = await readLimited(response);
      if (!bytes) return { ok: false, category: 'provider_error' };
      const payload = JSON.parse(Buffer.from(bytes).toString('utf8')) as {
        text?: unknown;
        usage?: { seconds?: unknown };
      };
      if (typeof payload.text !== 'string') return { ok: false, category: 'provider_error' };
      const seconds = payload.usage?.seconds;
      const reported = typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0;
      return {
        ok: true,
        value: { text: payload.text.slice(0, 4000), ...(reported ? { asrSeconds: seconds } : {}) },
      };
    } catch {
      return { ok: false, category: 'network_error' };
    }
  }

  async generateImage(
    t: MediaTarget,
    input: ImageRequest,
  ): Promise<MediaAdapterResult<{ bytes: Uint8Array; mimeType: string }>> {
    try {
      const protocol = imageProtocol(t, input.quality);
      if (protocol === 'unsupported') return { ok: false, category: 'bad_request', zeroCost: true };
      const response = await fetch(url(t.baseUrl, '/images/generations'), {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS * 4),
        headers: { Authorization: `Bearer ${t.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: t.model,
          prompt: input.prompt,
          size: input.size,
          n: 1,
          ...(protocol === 'openai'
            ? { quality: input.quality }
            : { quality: 'standard', response_format: 'b64_json' }),
        }),
      });
      if (!response.ok) return { ok: false, category: await errorOf(response) };
      const bytes = await readLimited(response);
      if (!bytes) return { ok: false, category: 'provider_error' };
      const payload = JSON.parse(Buffer.from(bytes).toString('utf8')) as {
        data?: Array<{ b64_json?: unknown }>;
      };
      const b64 = payload.data?.[0]?.b64_json;
      if (typeof b64 !== 'string') return { ok: false, category: 'provider_error' };
      const image = Buffer.from(b64, 'base64');
      const mimeType =
        image[0] === 0x89 ? 'image/png' : image[0] === 0xff ? 'image/jpeg' : 'image/webp';
      return { ok: true, value: { bytes: new Uint8Array(image), mimeType } };
    } catch {
      return { ok: false, category: 'network_error' };
    }
  }

  async search(
    t: MediaTarget,
    input: {
      query: string;
      maxResults: number;
      needContent?: boolean;
      originalQuestion?: string;
      deadlineAt?: string;
    },
  ): Promise<MediaAdapterResult<{ hits: SearchHit[]; billable?: boolean }>> {
    if (t.kind === 'deepseek_search') return deepseekSearch(t, input, this.searchGate);
    if (input.deadlineAt && Date.parse(input.deadlineAt) <= adapterClock.nowMs())
      return { ok: false, category: 'bad_request', zeroCost: true };
    if (t.kind !== 'bocha_search') return { ok: false, category: 'bad_request', zeroCost: true };
    try {
      const response = await fetch(url(t.baseUrl, '/web-search'), {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(
          input.deadlineAt
            ? Math.max(1, Math.min(TIMEOUT_MS, Date.parse(input.deadlineAt) - adapterClock.nowMs()))
            : TIMEOUT_MS,
        ),
        headers: { Authorization: `Bearer ${t.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: input.query, count: input.maxResults, summary: true }),
      });
      if (!response.ok) return { ok: false, category: await errorOf(response) };
      const bytes = await readLimited(response);
      if (!bytes) return { ok: false, category: 'provider_error' };
      const payload = JSON.parse(Buffer.from(bytes).toString('utf8')) as {
        data?: { webPages?: { value?: Array<Record<string, unknown>> } };
      };
      const hits: SearchHit[] = [];
      for (const v of payload.data?.webPages?.value ?? []) {
        const link = typeof v.url === 'string' ? v.url : '';
        if (!/^https?:\/\//i.test(link)) continue;
        hits.push({
          title: String(v.name ?? '').slice(0, 300),
          url: link.slice(0, 2000),
          snippet: String(v.summary ?? v.snippet ?? '').slice(0, 1000),
          source: typeof v.siteName === 'string' ? v.siteName.slice(0, 200) : null,
          publishedAt: typeof v.datePublished === 'string' ? v.datePublished.slice(0, 40) : null,
        });
        if (hits.length >= input.maxResults) break;
      }
      return { ok: true, value: { hits } };
    } catch {
      return { ok: false, category: 'network_error' };
    }
  }
}

/** 开发 / 测试用假上游：确定性输出，不发网络请求。 */
/** MiMo 语音合成模型名（`mimo-v2.5-tts`、`mimo-v2.5-tts-voiceclone` 等）。 */
const MIMO_TTS_MODEL = /^mimo-[a-z0-9.]*-tts/i;

export function isMimoChatAudioModel(model: string): boolean {
  return MIMO_TTS_MODEL.test(model.trim());
}

/** 从 24kHz 单声道 16 位 WAV 里取出 PCM；格式不符返回 null（不做隐式重采样）。 */
export function pcmFromWav(bytes: Uint8Array, sampleRate: number): Uint8Array | null {
  const view = Buffer.from(bytes);
  if (view.length < 44 || view.toString('ascii', 0, 4) !== 'RIFF') return null;
  if (view.toString('ascii', 8, 12) !== 'WAVE') return null;
  let offset = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  let data: Buffer | null = null;
  while (offset + 8 <= view.length) {
    const id = view.toString('ascii', offset, offset + 4);
    const size = view.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > view.length) break;
    if (id === 'fmt ' && size >= 16) {
      fmt = {
        format: view.readUInt16LE(body),
        channels: view.readUInt16LE(body + 2),
        rate: view.readUInt32LE(body + 4),
        bits: view.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = view.subarray(body, body + size);
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || !data) return null;
  if (fmt.format !== 1 || fmt.bits !== 16 || fmt.channels !== 1 || fmt.rate !== sampleRate)
    return null;
  return new Uint8Array(data);
}

/** Repair only documented completed-stream length sentinels, never arbitrary corrupt WAV lengths. */
export function normalizeDashscopeWav(bytes: Uint8Array): Uint8Array | null {
  const view = Buffer.from(bytes);
  if (
    view.length < 44 ||
    view.toString('ascii', 0, 4) !== 'RIFF' ||
    view.toString('ascii', 8, 12) !== 'WAVE'
  )
    return null;
  const sentinel = (n: number) => n === 0x7fffffbf || n === 0x7fffffff;
  const riff = view.readUInt32LE(4);
  const streaming = sentinel(riff);
  if (!streaming && riff !== view.length - 8) return null;
  if (streaming) view.writeUInt32LE(view.length - 8, 4);
  let foundData = false;
  for (let offset = 12; offset + 8 <= view.length;) {
    let size = view.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (view.toString('ascii', offset, offset + 4) === 'data') {
      if (foundData) return null;
      foundData = true;
      if (sentinel(size) || (streaming && size === riff - (body - 8))) {
        // 部分供应商按流式 RIFF 总长减去前置 chunk 开销写 data 长度：
        // 实测 0x7fffffbf / 0x7fffff9b。只在已识别 RIFF 哨兵且两者精确相符时修复。
        // DashScope 完成后的文件可能只有 data 长度是流式哨兵、RIFF 长度已正确；
        // 旧版同样按实际字节修正，否则会把可用音频判成损坏。
        size = view.length - body;
        view.writeUInt32LE(size, offset + 4);
      }
    }
    if (body + size > view.length) return null;
    offset = body + size + (size % 2);
    if (offset > view.length) return null;
  }
  const pcm = pcmFromWav(view, 24000);
  return foundData && pcm && pcm.length > 0 && pcm.length % 2 === 0 ? view : null;
}

function ttsReceipt(payload: Record<string, unknown>): { reportedUsage?: ReportedMediaUsage } {
  const chars = (payload.usage as { characters?: unknown } | undefined)?.characters;
  return typeof chars === 'number' && Number.isSafeInteger(chars) && chars >= 0
    ? { reportedUsage: { ttsChars: chars } }
    : {};
}

/**
 * MiMo 原生语音合成：走 `/chat/completions` 的 `audio` 字段（旧项目核实过的协议），
 * 不是 OpenAI 的 `/audio/speech`。返回的是 base64 音频，需自行解码。
 *
 * 本函数仅提供WAV/PCM；wrapper在预先取得编码租约后把PCM交给真实Opus编码器，
 * 不把WAV当作OGG。PCM只接受24kHz单声道16位，其余格式不静默重采样。
 */
async function mimoSynthesize(
  t: MediaTarget,
  input: { text: string; voice: string; format: 'ogg_opus' | 'pcm16_24k' | 'wav' },
  signal?: AbortSignal,
): Promise<MediaAdapterResult<{ bytes: Uint8Array; mimeType: string; durationMs: number }>> {
  if (signal?.aborted) return { ok: false, category: 'bad_request', zeroCost: true };
  if (input.format === 'ogg_opus') return { ok: false, category: 'bad_request' };
  try {
    const response = await fetch(url(t.baseUrl, '/chat/completions'), {
      method: 'POST',
      redirect: 'manual',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
        : AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        'api-key': t.apiKey,
        Authorization: `Bearer ${t.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: t.model,
        messages: [
          { role: 'user', content: speechInstruction(input.text) },
          { role: 'assistant', content: input.text },
        ],
        audio: { format: 'wav', voice: input.voice },
      }),
    });
    if (!response.ok) return { ok: false, category: await errorOf(response) };
    const bytes = await readLimited(response);
    if (!bytes) return { ok: false, category: 'provider_error' };
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, unknown>;
    } catch {
      return { ok: false, category: 'provider_error' };
    }
    const choices = payload.choices as Array<{ message?: { audio?: unknown } }> | undefined;
    const audio = (choices?.[0]?.message?.audio ?? payload.audio) as
      { data?: unknown; duration_seconds?: unknown; duration?: unknown } | undefined;
    const base64 = typeof audio?.data === 'string' ? audio.data.trim() : '';
    if (!base64 || base64.length > MAX_RESPONSE_BYTES * 2)
      return { ok: false, category: 'provider_error' };
    const decoded = Buffer.from(base64, 'base64');
    if (decoded.length < 44 || decoded.length > MAX_RESPONSE_BYTES)
      return { ok: false, category: 'provider_error' };
    const seconds = Number(audio?.duration_seconds ?? audio?.duration);
    const durationMs =
      Number.isFinite(seconds) && seconds > 0
        ? Math.round(seconds * 1000)
        : estimateSpeechMs(input.text);
    if (input.format === 'pcm16_24k') {
      const pcm = pcmFromWav(decoded, 24_000);
      if (!pcm) return { ok: false, category: 'bad_request' };
      return {
        ok: true,
        value: { bytes: pcm, mimeType: 'audio/L16', durationMs: Math.round(pcm.length / 48) },
      };
    }
    return {
      ok: true,
      value: { bytes: new Uint8Array(decoded), mimeType: 'audio/wav', durationMs },
    };
  } catch {
    return { ok: false, category: 'network_error' };
  }
}

/**
 * 通义语音合成模型（`qwen-audio-3.0-tts-plus`、`qwen-audio-3.1-tts-flash` 等）。
 * 只有 `qwen-audio-3.0-tts-flash` 及其它未核实的 flash 型号仍按退役拒绝；
 * 不能因为名字里带 `tts-flash` 就把 3.1 一起关掉。
 */
export function isDashscopeTtsTarget(t: MediaTarget): boolean {
  const model = t.model.trim().toLowerCase();
  return (
    t.kind === 'dashscope' &&
    /^qwen-audio-[\d.]+-tts/u.test(model) &&
    (!/tts-flash/u.test(model) || model === 'qwen-audio-3.1-tts-flash')
  );
}

/**
 * 通义百炼原生语音合成：`POST {baseUrl}/services/audio/tts/SpeechSynthesizer`，
 * 返回 `output.audio.url` 再下载音频（旧项目核实过的协议）。3.0 Flash 已退役，
 * 3.1 Flash 沿用同一原生协议（请求显式带 24kHz）。
 */
async function dashscopeSynthesize(
  t: MediaTarget,
  input: { text: string; voice: string; format: 'ogg_opus' | 'pcm16_24k' | 'wav' },
  signal?: AbortSignal,
): Promise<MediaAdapterResult<{ bytes: Uint8Array; mimeType: string; durationMs: number }>> {
  if (signal?.aborted) return { ok: false, category: 'bad_request', zeroCost: true };
  if (input.format === 'ogg_opus') return { ok: false, category: 'bad_request' };
  let reported: { reportedUsage?: ReportedMediaUsage } = {};
  try {
    const response = await fetch(url(t.baseUrl, '/services/audio/tts/SpeechSynthesizer'), {
      method: 'POST',
      redirect: 'manual',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
        : AbortSignal.timeout(TIMEOUT_MS),
      headers: { Authorization: `Bearer ${t.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: t.model,
        input: {
          text: input.text,
          voice: input.voice,
          format: 'wav',
          sample_rate: 24000,
          ...(/^qwen-audio-(?:3\.0-tts-plus|3\.1-tts-flash)$/iu.test(t.model)
            ? { rate: speechRate(input.text) }
            : {}),
        },
      }),
    });
    if (!response.ok) return { ok: false, category: await errorOf(response) };
    const payloadBytes = await readLimited(response);
    if (!payloadBytes) return { ok: false, category: 'provider_error' };
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(Buffer.from(payloadBytes).toString('utf8')) as Record<string, unknown>;
    } catch {
      return { ok: false, category: 'provider_error' };
    }
    reported = ttsReceipt(payload);
    const output = payload.output as { audio?: { url?: unknown } } | undefined;
    const audioUrl = typeof output?.audio?.url === 'string' ? output.audio.url.trim() : '';
    let audio: Uint8Array;
    try {
      audio = await downloadDashscopeAudio(audioUrl);
    } catch {
      // The synthesis POST may already be billable; never report zeroCost or forward the signed URL.
      // A CDN 401/403 is not proof that the provider API key is invalid.
      return { ok: false, category: 'provider_error', ...reported };
    }
    const normalized = normalizeDashscopeWav(audio);
    if (!normalized) return { ok: false, category: 'provider_error', ...reported };
    const pcm = pcmFromWav(normalized, 24_000)!;
    const durationMs = Math.round(pcm.length / 48);
    return {
      ok: true,
      value:
        input.format === 'pcm16_24k'
          ? { bytes: pcm, mimeType: 'audio/L16', durationMs }
          : { bytes: normalized, mimeType: 'audio/wav', durationMs },
      ...reported,
    };
  } catch {
    return { ok: false, category: 'network_error', ...reported };
  }
}

/**
 * 给多媒体适配器加上 MiMo 原生语音合成；其余能力（识别、生图、搜索、决策）原样委托。
 * 只按模型名分流，避免把 OpenAI 兼容线路误当成 MiMo。
 */
export function withMimoChatAudio(inner: MediaAdapter): MediaAdapter {
  const native = (t: MediaTarget) => isMimoChatAudioModel(t.model) || isDashscopeTtsTarget(t);
  /** 百炼已退役的 tts-flash 既不走原生协议，也不能落到 OpenAI 兼容接口上去试。 */
  const retired = (t: MediaTarget) =>
    t.kind === 'dashscope' && /tts-flash/iu.test(t.model) && !isDashscopeTtsTarget(t)
      ? ({ ok: false, category: 'bad_request' } as const)
      : null;
  return {
    reservePersonalEncoder: acquireNativeOpusEncoder,
    synthesize: async (t, i, reserved) => {
      const blocked = retired(t);
      if (blocked) return blocked;
      if (native(t) && i.format === 'ogg_opus') {
        // Reserve the bounded encoder before any potentially billable provider request.
        const acquired = reserved
          ? { ok: true as const, lease: reserved }
          : await acquireNativeOpusEncoder();
        if (!acquired.ok)
          return acquired.reason === 'busy'
            ? { ok: false, category: 'rate_limited', zeroCost: true, localRateLimit: true }
            : { ok: false, category: 'bad_request', zeroCost: true };
        let reported: { reportedUsage?: ReportedMediaUsage } = {};
        try {
          const pcm = isMimoChatAudioModel(t.model)
            ? await mimoSynthesize(t, { ...i, format: 'pcm16_24k' })
            : await dashscopeSynthesize(t, { ...i, format: 'pcm16_24k' });
          if (!pcm.ok) return pcm;
          if (pcm.reportedUsage) reported = { reportedUsage: pcm.reportedUsage };
          const bytes = await acquired.lease.encode(pcm.value.bytes);
          return {
            ok: true,
            value: { bytes, mimeType: 'audio/ogg', durationMs: pcm.value.durationMs },
            ...reported,
          };
        } catch {
          // Already reported supplier units survive a local encoder failure.
          return { ok: false, category: 'provider_error', ...reported };
        } finally {
          if (!reserved) acquired.lease.release();
        }
      }
      return isMimoChatAudioModel(t.model)
        ? mimoSynthesize(t, i)
        : isDashscopeTtsTarget(t)
          ? dashscopeSynthesize(t, i)
          : inner.synthesize(t, i);
    },
    synthesizeStream: async (t, i, signal) => {
      if (signal.aborted) return { ok: false, category: 'bad_request', zeroCost: true };
      const blocked = retired(t);
      if (blocked) return blocked;
      if (!native(t)) return inner.synthesizeStream(t, i, signal);
      const result = isMimoChatAudioModel(t.model)
        ? await mimoSynthesize(t, { text: i.text, voice: i.voice, format: 'pcm16_24k' }, signal)
        : await dashscopeSynthesize(
            t,
            { text: i.text, voice: i.voice, format: 'pcm16_24k' },
            signal,
          );
      if (!result.ok) return result;
      const pcm = result.value.bytes;
      async function* chunks(): AsyncIterable<Uint8Array> {
        for (let offset = 0; offset < pcm.length; offset += 4096) {
          if (signal.aborted) return;
          yield pcm.subarray(offset, Math.min(pcm.length, offset + 4096));
        }
      }
      return {
        ok: true,
        value: chunks(),
        ...(result.reportedUsage ? { reportedUsage: result.reportedUsage } : {}),
      };
    },
    transcribe: (t, i) =>
      // MiMo 走旧版 Chat-Completions 内联音频协议；DashScope 走原生 JSON；
      // 其余模型（含 SiliconFlow 两条）保持 OpenAI 兼容 multipart 路径。
      isMimoAsrModel(t.model)
        ? mimoAsr(t, i)
        : isNativeAsrModel(t.model)
          ? nativeAsr(t, i)
          : inner.transcribe(t, i),
    generateImage: (t, i) => inner.generateImage(t, i),
    search: (t, i) => inner.search(t, i),
    ...(inner.fetchPage
      ? { fetchPage: (t: MediaTarget, i: { url: string }) => inner.fetchPage!(t, i) }
      : {}),
    ...(inner.openRealtime
      ? {
          openRealtime: (t: MediaTarget, c: RealtimeSessionConfig) => inner.openRealtime!(t, c),
        }
      : {}),
    ...(inner.cloneRealtimeVoice
      ? {
          cloneRealtimeVoice: (
            t: MediaTarget,
            i: { characterId: string; sample: CloneSampleFile },
          ) => inner.cloneRealtimeVoice!(t, i),
        }
      : {}),
  };
}

export class FakeMediaAdapter implements MediaAdapter {
  async synthesize(
    _t: MediaTarget,
    input: { text: string; voice: string; format: 'ogg_opus' | 'pcm16_24k' | 'wav' },
  ): Promise<MediaAdapterResult<{ bytes: Uint8Array; mimeType: string; durationMs: number }>> {
    const durationMs = Math.min(estimateSpeechMs(input.text), 60_000);
    if (input.format === 'pcm16_24k')
      return {
        ok: true,
        value: {
          bytes: new Uint8Array(Math.round(durationMs * 48)),
          mimeType: 'audio/L16',
          durationMs,
        },
      };
    // 8 kHz 静音 WAV（假上游不输出真实语音）。
    const pcm = new Uint8Array(Math.round((durationMs / 1000) * 8000) * 2);
    return { ok: true, value: { bytes: wavFromPcm(pcm, 8000), mimeType: 'audio/wav', durationMs } };
  }

  async synthesizeStream(
    _t: MediaTarget,
    input: { text: string; voice: string },
    signal: AbortSignal,
  ): Promise<MediaAdapterResult<AsyncIterable<Uint8Array>>> {
    const total = Math.round(estimateSpeechMs(input.text) * 48);
    async function* chunks(): AsyncIterable<Uint8Array> {
      for (let sent = 0; sent < total && !signal.aborted; sent += 9600) {
        await new Promise<void>((r) => setTimeout(r, 100));
        yield new Uint8Array(Math.min(9600, total - sent));
      }
    }
    return { ok: true, value: chunks() };
  }

  async transcribe(
    _t: MediaTarget,
    input: { bytes: Uint8Array; mimeType: string },
  ): Promise<MediaAdapterResult<{ text: string }>> {
    return {
      ok: true,
      value: {
        text: `（假识别）一段约 ${Math.max(1, Math.round(input.bytes.length / 4000))} 秒的语音`,
      },
    };
  }

  async generateImage(): Promise<MediaAdapterResult<{ bytes: Uint8Array; mimeType: string }>> {
    // 1×1 PNG。
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    return { ok: true, value: { bytes: new Uint8Array(png), mimeType: 'image/png' } };
  }

  async search(): Promise<MediaAdapterResult<{ hits: SearchHit[] }>> {
    // 假上游搜不到结果：调用方按「搜不到就不说具体信息」处理。
    return { ok: true, value: { hits: [] } };
  }

  async openRealtime(
    _t: MediaTarget,
    config: RealtimeSessionConfig,
  ): Promise<MediaAdapterResult<RealtimeConnection>> {
    return { ok: true, value: openFakeRealtime(config) };
  }

  /** 假复刻：按角色与模型给出确定的音色代号，不联网、不收费。 */
  async cloneRealtimeVoice(
    t: MediaTarget,
    input: { characterId: string; sample: CloneSampleFile },
  ): Promise<MediaAdapterResult<{ voice: string }>> {
    if (!input.sample.bytes.length) return { ok: false, category: 'bad_request', zeroCost: true };
    const tag = Buffer.from(`${t.model}|${input.characterId}`).toString('hex').slice(-16);
    return { ok: true, value: { voice: `fake-rt-${tag}` } };
  }
}

/** 开发 / 测试环境下，目录模型的 upstreamModelId 以 fake- 开头时走假上游。 */
export function isFakeModel(upstreamModelId: string, production: boolean): boolean {
  return !production && upstreamModelId.startsWith('fake-');
}
