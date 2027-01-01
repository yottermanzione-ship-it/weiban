import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { AppError } from '../../../platform/index.js';

export const SAMPLE_RATE = 24000;
export const MAX_PERSONAL_WAV = 44 + SAMPLE_RATE * 2 * 20;
export const MAX_PERSONAL_MP3 = 128000;
const ffmpeg = '/usr/bin/ffmpeg';
let active = 0;

export async function personalVoiceEncoderReady() {
  return access(ffmpeg, constants.X_OK).then(
    () => true,
    () => false,
  );
}

/** 浏览器离线解码后只收这一种规范 WAV。忽略文件名，不把任意容器交给服务端解码器。 */
export function personalVoicePcm(wav: Buffer) {
  const n = wav.length - 44;
  if (
    n < 3 * SAMPLE_RATE * 2 ||
    wav.length > MAX_PERSONAL_WAV ||
    n % 2 !== 0 ||
    wav.toString('latin1', 0, 4) !== 'RIFF' ||
    wav.readUInt32LE(4) !== n + 36 ||
    wav.toString('latin1', 8, 16) !== 'WAVEfmt ' ||
    wav.readUInt32LE(16) !== 16 ||
    wav.readUInt16LE(20) !== 1 ||
    wav.readUInt16LE(22) !== 1 ||
    wav.readUInt32LE(24) !== SAMPLE_RATE ||
    wav.readUInt32LE(28) !== SAMPLE_RATE * 2 ||
    wav.readUInt16LE(32) !== 2 ||
    wav.readUInt16LE(34) !== 16 ||
    wav.toString('latin1', 36, 40) !== 'data' ||
    wav.readUInt32LE(40) !== n
  )
    throw new AppError('bad_request', '请选择 3 到 20 秒的清晰录音');
  const pcm = wav.subarray(44);
  // 只做最基本的过静/近直流检查，不宣称识别人声或授权人。
  let audible = 0,
    min = 32767,
    max = -32768;
  for (let i = 0; i < pcm.length; i += 2) {
    const sample = pcm.readInt16LE(i);
    if (Math.abs(sample) > 160) audible++;
    min = Math.min(min, sample);
    max = Math.max(max, sample);
  }
  if (audible < SAMPLE_RATE / 5 || max - min < 480)
    throw new AppError('bad_request', '录音太轻或没有声音，请换一段');
  return { pcm, durationMs: Math.round((n * 1000) / (SAMPLE_RATE * 2)) };
}

export async function encodePersonalVoice(wav: Buffer, executable = ffmpeg) {
  const { pcm, durationMs } = personalVoicePcm(wav);
  if (active >= 2) throw new AppError('rate_limited', '正在处理其他录音，请稍后重试');
  active++;
  try {
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(
        executable,
        [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-protocol_whitelist',
          'pipe',
          '-f',
          's16le',
          '-ar',
          String(SAMPLE_RATE),
          '-ac',
          '1',
          '-i',
          'pipe:0',
          '-map_metadata',
          '-1',
          '-vn',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '48k',
          '-write_xing',
          '0',
          '-id3v2_version',
          '0',
          '-f',
          'mp3',
          'pipe:1',
        ],
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'ignore'],
          timeout: 10000,
          killSignal: 'SIGKILL',
        },
      );
      const chunks: Buffer[] = [];
      let total = 0;
      const fail = () =>
        reject(new AppError('service_unavailable', '自定义音色暂不可用，请稍后再试'));
      child.on('error', fail);
      child.stdin.on('error', () => {
        child.kill('SIGKILL');
        fail();
      });
      child.stdout.on('error', () => {
        child.kill('SIGKILL');
        fail();
      });
      child.stdout.on('data', (b: Buffer) => {
        total += b.length;
        if (total > MAX_PERSONAL_MP3) {
          child.kill('SIGKILL');
          return;
        }
        chunks.push(b);
      });
      child.once('close', (code) => {
        if (code !== 0 || total < durationMs * 5 || total > MAX_PERSONAL_MP3) return fail();
        resolve(Buffer.concat(chunks));
      });
      child.stdin.end(pcm);
    });
    return { bytes, durationMs };
  } finally {
    active--;
  }
}
