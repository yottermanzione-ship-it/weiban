import type { PhoneAccess, PhoneChallenge } from '@weiban/contracts';

export function phoneCodeNote(access: PhoneAccess, challenge: PhoneChallenge, boundOnly: boolean) {
  if (access.mode === 'demo' && challenge.demoCode) return '本机演练码 ' + challenge.demoCode;
  const sender =
    access.signature && access.signature !== '微伴'
      ? '微伴验证码由【' + access.signature + '】代发。'
      : '请留意微伴验证码短信。';
  const seconds = challenge.expiresInSeconds;
  const duration = seconds % 60 === 0 ? seconds / 60 + ' 分钟' : seconds + ' 秒';
  return (boundOnly ? '仅已绑定的手机号可收码。' : '') + sender + duration + '内有效，请勿转发。';
}

// 测试站只有一个授权号码，所有用途共用同一发码间隔。只在当前页面记时间。
let nextTestSend = 0;
export function phoneRetryAt(access: PhoneAccess, challenge?: PhoneChallenge) {
  if (!challenge) return access.environment === 'test' ? nextTestSend : 0;
  const deadline = Date.now() + challenge.resendAfterSeconds * 1000;
  if (access.environment === 'test') nextTestSend = deadline;
  return deadline;
}
