import { expect, it } from 'vitest';
import type { Voice } from '@weiban/contracts';
import {
  decodePersonalPreviewWav,
  encodePersonalWav,
  isDedicatedVoiceSelected,
  resolveDedicatedVoice,
} from '../src/features/voice-sample.js';

const sampleVoice = (voiceId: string, name: string, enabled = true): Voice => ({
  voiceId,
  name,
  tags: [],
  sampleMediaId: null,
  sampleUrl: null,
  enabled,
});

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

it('专属音色严格按 dedicatedVoiceId 识别，不把通用音色当专属，兼容旧绑定配对项', () => {
  const qwen = sampleVoice('0199f0a0-0000-7000-8000-000000001001', '千问 / 林溪');
  const mimo = sampleVoice('0199f0a0-0000-7000-8000-000000001002', 'MIMO / 林溪');
  const disabled = sampleVoice('0199f0a0-0000-7000-8000-000000001003', '停用音色', false);
  const personalId = '0199f0a0-0000-7000-8000-000000009999';

  // 缺 dedicatedVoiceId 或为 null 时，即使 items 里有通用音色也视为无专属
  expect(resolveDedicatedVoice({ items: [qwen] })).toBeNull();
  expect(resolveDedicatedVoice({ items: [qwen], dedicatedVoiceId: null })).toBeNull();
  expect(isDedicatedVoiceSelected(null, { items: [qwen], dedicatedVoiceId: null }, null)).toBe(
    false,
  );
  expect(
    isDedicatedVoiceSelected(qwen.voiceId, { items: [qwen], dedicatedVoiceId: null }, null),
  ).toBe(false);

  // dedicatedVoiceId 指向禁用或不存在的项也视为无专属
  expect(
    resolveDedicatedVoice({ items: [disabled], dedicatedVoiceId: disabled.voiceId }),
  ).toBeNull();
  expect(resolveDedicatedVoice({ items: [qwen], dedicatedVoiceId: mimo.voiceId })).toBeNull();

  // 有专属代表项时，null、代表项本身、同角色已绑定对端项均视为选中专属；个人录音优先判为自定义
  const paired = { items: [qwen, mimo], dedicatedVoiceId: qwen.voiceId };
  expect(resolveDedicatedVoice(paired)).toEqual(qwen);
  expect(isDedicatedVoiceSelected(null, paired, null)).toBe(true);
  expect(isDedicatedVoiceSelected(qwen.voiceId, paired, null)).toBe(true);
  expect(isDedicatedVoiceSelected(mimo.voiceId, paired, null)).toBe(true);
  expect(isDedicatedVoiceSelected(personalId, paired, personalId)).toBe(false);
  expect(isDedicatedVoiceSelected(personalId, paired, null)).toBe(false);
});

it('合成试听返回的 Base64 WAV 解码为 audio/wav Blob，空串与坏编码报错', async () => {
  const b64 = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=';
  const blob = decodePersonalPreviewWav(`  ${b64}\n`);
  expect(blob.type).toBe('audio/wav');
  expect(blob.size).toBe(44);
  expect(new TextDecoder().decode(await blob.slice(0, 4).arrayBuffer())).toBe('RIFF');
  expect(() => decodePersonalPreviewWav('   ')).toThrow('试听音频为空');
  expect(() => decodePersonalPreviewWav('***not-base64***')).toThrow('试听音频格式异常');
});
