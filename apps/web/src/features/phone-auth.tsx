import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  IdentityEndpoints as E,
  PhoneNumberCN,
  type PhoneAccess,
  type PhoneChallenge,
} from '@weiban/contracts';
import { api, localStore } from '../data/client.js';
import { currentDevice } from '../data/device-info.js';
import { useWhiteSurface } from '../data/display-prefs.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { useAuth } from '../app/auth.js';
import { ApiFailure } from '@weiban/client-core';
import { runtimeLogs } from '../data/runtime-logs.js';
import { authFailureReason, authFailureMessage, type AuthFailureStage } from './auth-errors.js';
import { MenuRow, BackArrow, useBack } from './shell-kit.js';
import { OldIcon } from './old-icons.js';
import { showToast } from './toast.js';
import { phoneCodeNote, phoneRetryAt } from './phone-code-note.js';
import './phone-auth.css';

type Enrollment = { username: string; password: string };
export function PhoneSettingsRow() {
  const status = useRemote(E.phoneAccess, { networkOnly: true });
  const enabled = !!status.data && status.data.mode !== 'off';
  const binding = useRemote(E.phoneBinding, { networkOnly: true }, enabled);
  if (!enabled)
    return status.error ? (
      <MenuRow label="手机号" value="重试" onClick={() => status.refresh()} />
    ) : null;
  return (
    <MenuRow
      label="手机号"
      value={
        binding.data?.maskedPhone ??
        (binding.loading ? '读取中…' : binding.error ? '查看' : '去绑定')
      }
      to="/settings/phone"
    />
  );
}

export function PhoneSettingsPage({ required = false }: { required?: boolean } = {}) {
  const auth = useAuth();
  const status = useRemote(E.phoneAccess, { networkOnly: true });
  const access = status.data;
  const binding = useRemote(
    E.phoneBinding,
    { networkOnly: true },
    !!access && access.mode !== 'off',
  );
  const back = useBack('/settings/security');
  useEffect(() => {
    if (required && binding.data?.maskedPhone)
      window.dispatchEvent(new Event('weiban:phone-updated'));
  }, [required, binding.data?.maskedPhone]);
  useWhiteSurface();
  return (
    <main className="auth-page wx-auth wb-phone-settings">
      <div className="wx-auth-top">
        {required ? (
          <button
            className="text-button"
            type="button"
            onClick={() => void auth.logout().catch(() => showToast('退出失败，请重试'))}
          >
            退出登录
          </button>
        ) : (
          <button type="button" className="nav-bar-back" aria-label="返回" onClick={back}>
            <BackArrow />
          </button>
        )}
      </div>
      {status.error || binding.error ? (
        <p role="alert" className="notice-bar">
          {status.error || binding.error}{' '}
          <button
            className="text-button"
            onClick={() => {
              status.refresh();
              binding.refresh();
              if (required) window.dispatchEvent(new Event('weiban:phone-updated'));
            }}
          >
            重试
          </button>
        </p>
      ) : access?.mode === 'off' ? (
        <p className="empty">手机号登录暂未开放</p>
      ) : required && binding.data?.maskedPhone ? (
        <p role="status" className="empty">
          正在更新绑定状态…
          <button
            className="text-button"
            onClick={() => window.dispatchEvent(new Event('weiban:phone-updated'))}
          >
            重试
          </button>
        </p>
      ) : access && binding.data ? (
        <PhoneForm
          key={api.ownerKey() + '|' + (binding.data.maskedPhone ?? '')}
          access={access}
          masked={binding.data.maskedPhone}
          required={required}
        />
      ) : (
        <p className="empty" role="status">
          正在读取手机号…
        </p>
      )}
    </main>
  );
}

export function PhoneLoginPage({
  access,
  back,
  registering,
  enroll,
  passwordLogin,
  recover,
  switchPhoneMode,
}: {
  access: PhoneAccess;
  back: () => void;
  registering: boolean;
  enroll: Enrollment | null;
  passwordLogin: () => void;
  recover: () => void;
  switchPhoneMode: () => void;
}) {
  return (
    <main className="auth-page wx-auth">
      <PhoneForm
        back={back}
        access={access}
        passwordLogin={passwordLogin}
        registering={registering}
        enroll={enroll}
        recover={recover}
        switchPhoneMode={switchPhoneMode}
      />
    </main>
  );
}
function PhoneForm({
  back,
  access,
  masked,
  passwordLogin,
  enroll,
  recover,
  required = false,
  registering = false,
  switchPhoneMode,
}: {
  access: PhoneAccess;
  back?: () => void;
  masked?: string | null;
  passwordLogin?: () => void;
  enroll?: Enrollment | null;
  recover?: () => void;
  required?: boolean;
  registering?: boolean;
  switchPhoneMode?: () => void;
}) {
  const login = !!passwordLogin && !registering && !enroll;
  const unlink = !!masked;
  const navigate = useNavigate();
  const auth = useAuth();
  const owner = api.ownerKey();
  const [phone, setPhone] = useState('');
  const [settingPassword, setSettingPassword] = useState(false);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [proof, setProof] = useState<(PhoneChallenge & { ticket?: string }) | null>(null);
  const [retryAt, setRetryAt] = useState(() => phoneRetryAt(access));
  const expiresAt = useRef(0);
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState<'send' | 'verify' | null>(null);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const mounted = useRef(false);
  const codeInput = useRef<HTMLInputElement>(null);
  const remaining = Math.max(0, Math.ceil((retryAt - now) / 1000));
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!retryAt || retryAt <= Date.now()) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (retryAt <= Date.now()) clearInterval(timer);
    }, 500);
    const onVisible = () => setNow(Date.now());
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [retryAt]);
  const active = () => mounted.current && api.ownerKey() === owner;
  const ready =
    PhoneNumberCN.safeParse(phone).success &&
    (registering || login || !!enroll || password.length > 0);
  const canSubmit = unlink
    ? !!password
    : !!proof && code.length === 6 && (!settingPassword || password.length >= 8);
  async function send() {
    if (!ready || !active() || unlink || inFlight.current || retryAt > Date.now()) return;
    inFlight.current = true;
    setBusy('send');
    setError('');
    setCode('');
    setProof(null);
    try {
      const result = enroll
        ? await api.call(E.requestLoginBinding, { body: { ...enroll, phone } })
        : registering
          ? await api.call(E.requestRegistrationCode, { body: { phone } })
          : login
            ? await api.call(E.requestLoginCode, { body: { phone } })
            : await api.call(E.requestBindCode, { body: { phone, password } });
      if (!active()) return;
      const receivedAt = Date.now();
      setNow(receivedAt);
      expiresAt.current = receivedAt + result.expiresInSeconds * 1000;
      setRetryAt(phoneRetryAt(access, result));
      setProof(result);
      codeInput.current?.focus();
    } catch (e) {
      if (active()) setError(friendlyError(e));
    } finally {
      inFlight.current = false;
      if (active()) setBusy(null);
    }
  }
  function editCode() {
    setSettingPassword(false);
    setPassword('');
    setError('');
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || !active() || !canSubmit) return;
    if (registering && Date.now() >= expiresAt.current) {
      editCode();
      setProof(null);
      setCode('');
      setError('验证码已过期，请重新获取。');
      return;
    }
    if (registering && !settingPassword) {
      setError('');
      setSettingPassword(true);
      return;
    }
    inFlight.current = true;
    setBusy('verify');
    setError('');
    let stage: AuthFailureStage = 'storage_check';
    try {
      if (unlink) await api.call(E.unbindPhone, { body: { password } });
      else if (proof) {
        const body = { challengeId: proof.challengeId, phone, code };
        if (login || registering || enroll) {
          await localStore.ensureWritable();
          stage = 'device';
          const device = await currentDevice();
          if (!active()) return;
          stage = 'request';
          const result = enroll
            ? await api.call(E.bindAndLogin, { body: { ...body, device, ticket: proof.ticket! } })
            : registering
              ? await api.call(E.registerWithPhone, { body: { ...body, password, device } })
              : await api.call(E.loginWithPhone, { body: { ...body, device } });
          if (!active()) return;
          stage = 'session_save';
          await auth.accept(result);
          navigate(result.user.profileCompleted ? '/chat' : '/profile', { replace: true });
          return;
        }
        await api.call(E.bindPhone, { body });
      }
      if (!active()) return;
      window.dispatchEvent(new Event('weiban:phone-updated'));
      showToast(unlink ? '已解除绑定' : '手机号已绑定', 2000, 'success');
      navigate(required ? '/chat' : '/settings/security', { replace: true });
    } catch (e) {
      if (active()) {
        if (login || registering || enroll) {
          if (!(e instanceof ApiFailure)) runtimeLogs.captureAuth(stage, authFailureReason(e));
          if (
            registering &&
            stage === 'request' &&
            e instanceof ApiFailure &&
            e.code === 'bad_request'
          ) {
            editCode();
            setCode('');
          }
          setError(authFailureMessage(e, stage));
        } else setError(friendlyError(e));
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(null);
    }
  }
  return (
    <>
      {back && (
        <div className="wx-auth-top">
          <button
            className="nav-bar-icon"
            type="button"
            aria-label="返回"
            disabled={!!busy}
            onClick={settingPassword ? editCode : back}
          >
            {settingPassword ? <BackArrow /> : <OldIcon name="wechat/close" size={24} />}
          </button>
        </div>
      )}
      <h1 className="wx-auth-title">
        {settingPassword
          ? '设置密码'
          : registering
            ? '手机号注册'
            : login
              ? '手机号登录'
              : unlink
                ? '已绑定手机号'
                : '绑定手机号'}
      </h1>
      <form className="wx-auth-form wb-phone-form" onSubmit={(event) => void submit(event)}>
        {(enroll || required) && (
          <p className="wx-auth-note wb-binding-intro">绑定后继续使用原账号，聊天记录会保留。</p>
        )}
        <div className="wx-auth-fields">
          {settingPassword ? null : unlink ? (
            <div className="wx-auth-field">
              <span>手机号</span>
              {masked}
            </div>
          ) : (
            <label className="wx-auth-field">
              <span>手机号</span>
              <input
                type="tel"
                autoComplete="tel-national"
                placeholder="填写中国大陆手机号"
                inputMode="numeric"
                maxLength={18}
                value={phone}
                readOnly={!!busy}
                onChange={(e) => {
                  const next = e.target.value
                    .replace(/[\s-]/g, '')
                    .replace(/^\+86/, '')
                    .replace(/[^0-9]/g, '')
                    .slice(0, 11);
                  if (phone !== next) {
                    setProof(null);
                    setCode('');
                    setError('');
                    setPhone(next);
                  }
                }}
              />
            </label>
          )}
          {(settingPassword || (!registering && !login && !enroll)) && (
            <label className="wx-auth-field">
              <span>密码</span>
              <input
                type="password"
                autoComplete={registering ? 'new-password' : 'current-password'}
                minLength={registering ? 8 : 1}
                maxLength={128}
                placeholder={registering ? '设置密码，至少 8 位' : '微伴号密码'}
                value={password}
                readOnly={!!busy}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setError('');
                }}
              />
            </label>
          )}
          {!unlink && !settingPassword && (
            <div className="wx-auth-field wb-code-line">
              <label htmlFor="wb-phone-code">验证码</label>
              <input
                id="wb-phone-code"
                ref={codeInput}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="6 位"
                maxLength={6}
                readOnly={busy === 'verify'}
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.replace(/[^0-9]/g, ''));
                  setError('');
                }}
              />
              <button
                type="button"
                className="wb-code-send"
                disabled={!ready || !!busy || remaining > 0}
                onClick={() => void send()}
              >
                {busy === 'send'
                  ? '正在发送…'
                  : remaining > 0
                    ? remaining + (login ? ' 秒后再试' : ' 秒后重发')
                    : proof
                      ? '重新发送'
                      : '发送验证码'}
              </button>
            </div>
          )}
        </div>
        <p className="wx-auth-note" role="status">
          {settingPassword
            ? '设置密码后，也可以用微伴号登录。'
            : unlink
              ? access.bindingPolicy?.required
                ? '解绑后需要重新绑定手机号才能继续使用。好友和聊天记录会保留。'
                : '解绑后只能使用微伴号和密码登录。聊天记录和好友会保留。'
              : proof
                ? phoneCodeNote(access, proof, login)
                : registering
                  ? '下一步设置密码，注册后自动分配微伴号。'
                  : login
                    ? '还没绑定手机号？请先用微伴号登录。'
                    : enroll || required
                      ? null
                      : '验证通过后，就能用短信登录这个微伴号。'}
        </p>
        {access.environment === 'test' && (
          <p className="wx-auth-note">仅用于测试服，不影响正式服账号。</p>
        )}
        {settingPassword ? (
          <button className="wx-auth-link" type="button" disabled={!!busy} onClick={editCode}>
            返回修改手机号或验证码
          </button>
        ) : (
          passwordLogin &&
          !enroll && (
            <button
              type="button"
              className="wx-auth-link"
              disabled={!!busy}
              onClick={passwordLogin}
            >
              用微伴号登录
            </button>
          )
        )}
        {error && (
          <p className="wx-auth-error" role="alert">
            {error}
          </p>
        )}
        <div className="action-footer">
          <button
            type="submit"
            className={'primary wx-auth-submit' + (unlink ? ' wb-phone-unlink' : '')}
            disabled={!!busy || !canSubmit}
          >
            {busy === 'verify'
              ? '请稍候…'
              : registering
                ? settingPassword
                  ? '同意并注册'
                  : '下一步'
                : login
                  ? '同意并登录'
                  : unlink
                    ? '解除绑定'
                    : enroll
                      ? '绑定并登录'
                      : '确认绑定'}
          </button>
          {passwordLogin && !enroll && (access.registration || (login && access.passwordReset)) && (
            <p className="wx-auth-foot action-note">
              {login && access.passwordReset && recover && (
                <>
                  <button type="button" disabled={!!busy} onClick={recover}>
                    找回密码
                  </button>
                  {access.registration && <i aria-hidden />}
                </>
              )}
              {access.registration && switchPhoneMode && (
                <button type="button" disabled={!!busy} onClick={switchPhoneMode}>
                  {registering ? '已有账号，登录' : '注册'}
                </button>
              )}
            </p>
          )}
        </div>
      </form>
    </>
  );
}
