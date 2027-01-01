import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  bindingRestriction,
  clearBindingRestriction,
  watchPhoneBinding,
} from '../data/phone-binding.js';
import { useNavigate } from 'react-router-dom';
import { IdentityEndpoints, type AuthResponse } from '@weiban/contracts';
import { sessionOwner } from '@weiban/client-core';
import { api, localStore } from '../data/client.js';
import { useRemote } from '../data/use-remote.js';
import { AnnouncementDialog } from './initial-prompts.js';

const changed = 'weiban:phone-updated';
const reminderKey = 'ui:phone-binding-reminder';
const tabKey = 'weiban:phone-reminder-dismissed:v1';
let dismissed = '';

// 立即换页可能中断 IndexedDB 事务。标签页只记当前会话和提醒日期，不参与是否强制绑定的判断。
function alreadyDismissed(marker: string) {
  if (dismissed === marker) return true;
  try {
    return sessionStorage.getItem(tabKey) === marker;
  } catch {
    return false;
  }
}

// 当前阶段由服务器给出。客户端只安排复查，不以设备时钟决定登录权限。
export function usePhonePolicy(session: AuthResponse | null) {
  const normal = session?.user.role === 'user';
  const owner = normal ? session.user.userId + ':' + session.session.sessionId : '';
  const read = () => bindingRestriction(owner);
  const forced = useSyncExternalStore(watchPhoneBinding, read, read);
  const status = useRemote(
    IdentityEndpoints.phoneAccess,
    { networkOnly: true, timeoutMs: 3500 },
    normal,
    changed,
  );
  const policy = normal && status.data?.mode !== 'off' ? status.data?.bindingPolicy : undefined;
  const link = useRemote(
    IdentityEndpoints.phoneBinding,
    { networkOnly: true, timeoutMs: 8000 },
    !!policy,
    changed,
  );
  const { refresh: refreshStatus } = status;
  const { refresh: refreshLink } = link;
  useEffect(() => {
    if (!forced) return;
    // 4403/403 前发出的请求即使迟到，也不能解除限制。只有通知之后的新绑定查询可以。
    let stale = false;
    let request: AbortController | undefined;
    const verify = () => {
      if (api.ownerKey() !== owner || bindingRestriction(owner) !== forced) return;
      request?.abort();
      const check = new AbortController();
      request = check;
      void api
        .call(IdentityEndpoints.phoneBinding, { networkOnly: true, signal: check.signal })
        .then((result) => {
          if (!stale && !check.signal.aborted && api.ownerKey() === owner && result.maskedPhone) {
            refreshLink();
            refreshStatus();
            clearBindingRestriction(owner, forced);
          }
        })
        .catch(() => {
          /* 断网保留绑定页和重试按钮 */
        });
    };
    verify();
    window.addEventListener(changed, verify);
    window.addEventListener('online', verify);
    window.addEventListener('focus', verify);
    return () => {
      stale = true;
      request?.abort();
      window.removeEventListener(changed, verify);
      window.removeEventListener('online', verify);
      window.removeEventListener('focus', verify);
    };
  }, [owner, forced, refreshLink, refreshStatus]);
  useEffect(() => {
    if (!normal) return;
    const refresh = () => {
      if (document.hidden || (!policy && window.navigator?.onLine === false)) return;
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
    // 普通会话在首次查询期间暂停启动。拿不到策略仍沿用原离线行为，明确的绑定限制优先。
    checking:
      !forced &&
      normal &&
      ((!status.data && !status.error) || (!!policy?.required && !link.data && !link.error)),
    retry: () => {
      if (policy) refreshLink();
      else refreshStatus();
    },
    required: !!forced || (!!policy?.required && (missing || (!link.data && !!link.error))),
    notice: !forced && missing && !policy?.required && !link.error ? policy?.requiredAt : undefined,
  };
}

export function PhoneNotice({ session, deadline }: { session: AuthResponse; deadline: string }) {
  const navigate = useNavigate();
  const marker = JSON.stringify([session.user.userId, session.session.sessionId, deadline]);
  const [visibleMarker, setVisibleMarker] = useState('');
  useEffect(() => {
    if (alreadyDismissed(marker)) return;
    let active = true;
    void localStore
      .get(reminderKey)
      .catch(() => undefined)
      .then((value) => {
        if (active && api.owns(sessionOwner(session)) && !alreadyDismissed(marker)) {
          setVisibleMarker(value !== deadline ? marker : '');
        }
      });
    return () => {
      active = false;
    };
  }, [session, deadline, marker]);
  if (visibleMarker !== marker) return null;
  const dismiss = (bind: boolean) => {
    const owner = sessionOwner(session);
    if (!api.owns(owner)) return;
    dismissed = marker;
    try {
      sessionStorage.setItem(tabKey, marker);
    } catch {
      // 禁用标签页存储时仍可使用内存和账号本地库。
    }
    setVisibleMarker('');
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
      initialFocus="dialog"
      title="绑定手机号"
      actions={[
        { label: '稍后再说', onClick: () => dismiss(false) },
        { label: '去绑定', tone: 'primary', onClick: () => dismiss(true) },
      ]}
    >
      <p className="dialog-copy wb-bind-notice">{date}起，未绑定将无法继续使用。</p>
    </AnnouncementDialog>
  );
}
