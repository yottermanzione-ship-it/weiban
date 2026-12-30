import { expect, it } from 'vitest';
import { encodePersonalWav } from '../src/features/voice-sample.js';

it('清晰录音编码成定长 PCM，非有限样本和恒定电平不能通过试听前检查', async () => {
  const data = Float32Array.from({ length: 72000 }, (_, i) => 0.4 * Math.sin(i * 0.04));
  const encode = () =>
    encodePersonalWav({
      sampleRate: 24000,
      length: data.length,
      numberOfChannels: 1,
      getChannelData: () => data,
    });
  const wav = encode();
  expect(wav.size).toBe(144044);
  expect(wav.type).toBe('audio/wav');
  expect(new TextDecoder().decode(await wav.slice(0, 4).arrayBuffer())).toBe('RIFF');
  data.fill(0.5);
  expect(encode).toThrow('太轻');
  for (const bad of [Number.NaN, Infinity, -Infinity]) {
    data[3] = bad;
    expect(encode).toThrow('录音数据异常');
  }
});
