import { useEffect, useState, useSyncExternalStore } from 'react';
import type { PhoneAccess, PhoneChallenge } from '@weiban/contracts';

export function phoneCodeNote(access: PhoneAccess, challenge: PhoneChallenge) {
  if (access.mode === 'demo' && challenge.demoCode) return '本机演练码 ' + challenge.demoCode;
  const sender =
    access.signature && access.signature !== '微伴'
      ? '微伴验证码由【' + access.signature + '】代发。'
      : '微伴验证码 ';
  const seconds = challenge.expiresInSeconds;
  const duration = seconds % 60 === 0 ? seconds / 60 + ' 分钟' : seconds + ' 秒';
  return sender + duration + '内有效。';
}

// 只保存发送状态和时间。即使表单已卸载，也要处理迟到的发送回执。
function createSendInterval() {
  let until: number | 'pending' = 0;
  const listeners = new Set<() => void>();
  function update(next: typeof until) {
    until = next;
    for (const listener of listeners) listener();
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => until,
    async request<T extends PhoneChallenge>(issue: () => Promise<T>) {
      if (until === 'pending' || until > Date.now()) return;
      update('pending');
      try {
        const result = await issue();
        update(Date.now() + result.resendAfterSeconds * 1000);
        return result;
      } catch (error) {
        update(0);
        throw error;
      }
    },
  };
}

// 测试站只有一个授权号码，跨页面和用途共用间隔。其他环境只限当前表单。
const testInterval = createSendInterval();
export function usePhoneSend(access: PhoneAccess) {
  const [local] = useState(createSendInterval);
  const store = access.environment === 'test' ? testInterval : local;
  const until = useSyncExternalStore(store.subscribe, store.snapshot);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (until === 'pending' || !until) return;
    const tick = () => {
      const instant = Date.now();
      setNow(instant);
      if (instant >= until) clearInterval(timer);
    };
    const timer = setInterval(tick, 500);
    tick();
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [until]);
  return {
    request: store.request,
    sending: until === 'pending',
    remaining: until === 'pending' ? 0 : Math.max(0, Math.ceil((until - now) / 1000)),
  };
}
