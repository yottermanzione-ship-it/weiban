import type { PhoneAccess, PhoneChallenge } from '@weiban/contracts';

export function phoneCodeNote(access: PhoneAccess, challenge: PhoneChallenge, boundOnly: boolean) {
  if (access.mode === 'demo' && challenge.demoCode) return '本机演练码 ' + challenge.demoCode;
  const sender = access.signature
    ? '微伴验证码由【' + access.signature + '】代发。'
    : '请留意微伴验证码短信。';
  const seconds = challenge.expiresInSeconds;
  const duration = seconds % 60 === 0 ? seconds / 60 + ' 分钟' : seconds + ' 秒';
  return (boundOnly ? '仅已绑定的手机号可收码。' : '') + sender + duration + '内有效，请勿转发。';
}
