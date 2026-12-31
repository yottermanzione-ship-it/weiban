import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { IdentityEndpoints, type AuthResponse } from '@weiban/contracts';
import { sessionOwner } from '@weiban/client-core';
import { api, localStore } from '../data/client.js';
import { useRemote } from '../data/use-remote.js';
import { AnnouncementDialog } from './initial-prompts.js';

const changed = 'weiban:phone-updated';
const reminderKey = 'ui:phone-binding-reminder';

// 当前阶段由服务器给出。客户端只安排复查，不以设备时钟决定登录权限。
export function usePhonePolicy(session: AuthResponse | null) {
  const normal = session?.user.role === 'user';
  const status = useRemote(IdentityEndpoints.phoneAccess, { networkOnly: true }, normal, changed);
  const policy = normal && status.data?.mode !== 'off' ? status.data?.bindingPolicy : undefined;
  const link = useRemote(IdentityEndpoints.phoneBinding, { networkOnly: true }, !!policy, changed);
  const { refresh: refreshStatus } = status;
  const { refresh: refreshLink } = link;
  useEffect(() => {
    if (!normal) return;
    const refresh = () => {
      if (document.hidden) return;
      refreshStatus();
      if (policy) refreshLink();
    };
    // 前台跨过截止时间或从其他设备完成绑定，回到页面立即复查。
    const timer =
      policy && !policy.required
        ? window.setTimeout(
            refresh,
            Math.min(86400000, Math.max(1000, policy.secondsUntilRequired * 1000)),
          )
        : undefined;
    window.addEventListener('online', refresh);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('online', refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [normal, policy, refreshStatus, refreshLink]);
  const missing = !!policy && link.data?.maskedPhone === null;
  return {
    checking: !!policy?.required && !link.data && !link.error,
    required: !!policy?.required && (missing || (!link.data && !!link.error)),
    notice: missing && !policy?.required && !link.error ? policy?.requiredAt : undefined,
  };
}

export function PhoneNotice({ session, deadline }: { session: AuthResponse; deadline: string }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let active = true;
    void localStore
      .get(reminderKey)
      .catch(() => undefined)
      .then((value) => {
        if (active && api.owns(sessionOwner(session))) setOpen(value !== deadline);
      });
    return () => {
      active = false;
    };
  }, [session, deadline]);
  if (!open) return null;
  const dismiss = (bind: boolean) => {
    const owner = sessionOwner(session);
    if (!api.owns(owner)) return;
    setOpen(false);
    void localStore.setOwned(owner, reminderKey, deadline).catch(() => {});
    if (bind) navigate('/settings/phone');
  };
  const date = new Intl.DateTimeFormat('zh-CN', {
    month: 'long',
    day: 'numeric',
    timeZone: 'Asia/Shanghai',
  }).format(new Date(deadline));
  return (
    <AnnouncementDialog
      title="请绑定手机号"
      actions={[
        { label: '稍后再说', onClick: () => dismiss(false) },
        { label: '去绑定', tone: 'primary', onClick: () => dismiss(true) },
      ]}
    >
      <p>{date}起需绑定手机号。绑定后仍可用密码登录。</p>
      <p>也可稍后前往「账号与安全」绑定。</p>
    </AnnouncementDialog>
  );
}
