/** 浏览器内先检查、混成单声道和去掉文件名等元数据，确认授权后才上传规范 PCM。 */
export function encodePersonalWav(
  buffer: Pick<AudioBuffer, 'sampleRate' | 'length' | 'numberOfChannels' | 'getChannelData'>,
) {
  const n = buffer.length,
    rate = 24000;
  if (
    buffer.sampleRate !== rate ||
    n < 3 * rate ||
    n > 20 * rate ||
    buffer.numberOfChannels < 1 ||
    buffer.numberOfChannels > 8
  )
    throw new Error('请选择 3 到 20 秒的录音');
  const bytes = new ArrayBuffer(44 + n * 2);
  const view = new DataView(bytes);
  const tag = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i));
  };
  tag(0, 'RIFF');
  view.setUint32(4, 36 + n * 2, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, n * 2, true);
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, j) =>
    buffer.getChannelData(j),
  );
  let audible = 0,
    min = 32767,
    max = -32768;
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (const channel of channels) v += channel[i] ?? 0;
    if (!Number.isFinite(v)) throw new Error('录音数据异常，请换一段录音');
    const mixed = Math.max(-1, Math.min(1, v / channels.length));
    const x = Math.round((mixed < 0 ? 32768 : 32767) * mixed);
    if (Math.abs(x) > 160) audible++;
    min = Math.min(min, x);
    max = Math.max(max, x);
    view.setInt16(44 + i * 2, x, true);
  }
  if (audible < rate / 5 || max - min < 480) throw new Error('录音太轻或没有声音，请换一段');
  return new Blob([bytes], { type: 'audio/wav' });
}
export async function prepareVoiceSample(file: File) {
  if (!file.size || file.size > 8 * 1024 * 1024) throw new Error('请选择不超过 8 MB 的录音');
  // 先读时长，避免把几分钟乃至更长的压缩音频一次性展开到手机内存。
  const url = URL.createObjectURL(file);
  const audio = new Audio();
  try {
    const duration = await new Promise<number>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('未能读取录音，请换一段试试')), 8000);
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => {
        window.clearTimeout(timer);
        resolve(audio.duration);
      };
      audio.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error('无法读取，请换成 MP3 或 WAV 录音'));
      };
      audio.src = url;
    });
    if (!Number.isFinite(duration) || duration < 2.9 || duration > 20.15)
      throw new Error('请选择 3 到 20 秒的录音');
  } finally {
    audio.onerror = null;
    audio.onloadedmetadata = null;
    audio.removeAttribute('src');
    audio.load();
    URL.revokeObjectURL(url);
  }
  let decoded: AudioBuffer;
  try {
    const context = new OfflineAudioContext(1, 1, 24000);
    decoded = await context.decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error('无法解码，请换成 MP3 或 WAV 录音');
  }
  return { wav: encodePersonalWav(decoded), seconds: decoded.length / 24000 };
}
