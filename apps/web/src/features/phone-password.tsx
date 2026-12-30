import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  IdentityEndpoints as E,
  PhoneNumberCN,
  type PhoneAccess,
  type PhoneChallenge,
} from '@weiban/contracts';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../app/auth.js';
import { api } from '../data/client.js';
import { useWhiteSurface } from '../data/display-prefs.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { BackArrow, MenuRow, useBack } from './shell-kit.js';
import { showToast } from './toast.js';
import './phone-auth.css';

export function ChangePasswordRow() {
  const status = useRemote(E.phoneAccess, { networkOnly: true });
  return status.data?.passwordReset && status.data.mode !== 'off' ? (
    <MenuRow label="修改密码" to="/settings/password" />
  ) : (
    <MenuRow
      label="修改密码"
      value={status.loading ? '读取中…' : '暂未开放'}
      onClick={() => status.refresh()}
    />
  );
}

export function ChangePasswordPage() {
  const access = useRemote(E.phoneAccess, { networkOnly: true });
  const binding = useRemote(E.phoneBinding, { networkOnly: true }, !!access.data?.passwordReset);
  const back = useBack('/settings/security');
  const navigate = useNavigate();
  useWhiteSurface();
  if (access.data?.passwordReset && binding.data?.maskedPhone)
    return (
      <PhonePassword
        key={api.ownerKey() + '|' + binding.data.maskedPhone}
        access={access.data}
        masked={binding.data.maskedPhone}
        back={back}
      />
    );
  return (
    <main className="auth-page wx-auth">
      <div className="wx-auth-top">
        <button type="button" className="nav-bar-back" aria-label="返回" onClick={back}>
          <BackArrow />
        </button>
      </div>
      <h1 className="wx-auth-title">修改密码</h1>
      <div className="wx-auth-form">
        {access.error || binding.error ? (
          <p className="wx-auth-error" role="alert">
            暂时无法读取绑定状态。
            <button
              className="text-button"
              onClick={() => {
                access.refresh();
                binding.refresh();
              }}
            >
              重试
            </button>
          </p>
        ) : !access.data || (access.data.passwordReset && !binding.data) ? (
          <p className="wx-auth-note">正在读取手机号…</p>
        ) : !access.data.passwordReset ? (
          <p className="wx-auth-note">暂未开放手机号验证。</p>
        ) : (
          <>
            <p className="wx-auth-note">请先绑定手机号，方便确认是你本人在修改密码。</p>
            <button className="wx-auth-link" onClick={() => navigate('/settings/phone')}>
              去绑定手机号
            </button>
          </>
        )}
      </div>
    </main>
  );
}

export function PhonePassword({
  back,
  access,
  masked,
}: {
  back: () => void;
  access: PhoneAccess;
  masked?: string;
}) {
  const auth = useAuth();
  const navigate = useNavigate();
  const signedIn = !!masked;
  const owner = api.ownerKey();
  const form = useRef<HTMLFormElement>(null);
  const active = () => !!form.current && owner === api.ownerKey();
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState('');
  const [challenge, setChallenge] = useState<PhoneChallenge | null>(null);
  const [ticket, setTicket] = useState<{ ticket: string; until: number } | null>(null);
  const [deadline, setDeadline] = useState(0);
  const [now, setNow] = useState(Date.now);
  const remaining = Math.max(0, Math.ceil((deadline - now) / 1000));
  const valid = PhoneNumberCN.safeParse(phone).success;
  const ready = ticket
    ? password.length >= 8 && confirmation.length >= 8
    : challenge && code.length === 6;
  function restart() {
    setTicket(null);
    setChallenge(null);
    setCode('');
    setPassword('');
    setConfirmation('');
  }
  useEffect(() => {
    if (!ticket && !deadline) return;
    const tick = () => {
      const instant = Date.now();
      setNow(instant);
      if (deadline && instant >= deadline) setDeadline(0);
      if (ticket && instant >= ticket.until && !locked.current) {
        restart();
        setError('验证已过期，请重新获取验证码。');
      }
    };
    const timer = setInterval(tick, 500);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [deadline, ticket]);
  async function action(send: boolean) {
    if (
      !active() ||
      locked.current ||
      !valid ||
      (send ? !!ticket || deadline > Date.now() : !ready)
    )
      return;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      if (send) {
        setCode('');
        setChallenge(null);
        const data = await api.call(signedIn ? E.requestChangeCode : E.requestPasswordCode, {
          body: { phone },
        });
        if (!active()) return;
        setChallenge(data);
        const instant = Date.now();
        setNow(instant);
        setDeadline(instant + data.resendAfterSeconds * 1000);
        form.current?.querySelector<HTMLInputElement>('[autocomplete="one-time-code"]')?.focus();
      } else if (challenge && !ticket) {
        const proof = await api.call(signedIn ? E.verifyChangeCode : E.verifyPasswordCode, {
          body: { phone, challengeId: challenge.challengeId, code },
        });
        if (!active()) return;
        setCode('');
        setTicket({ ticket: proof.ticket, until: Date.now() + proof.validSeconds * 1000 });
      } else if (challenge && ticket) {
        if (password !== confirmation) {
          setError('两次输入的密码不一致，请再确认。');
          return;
        }
        if (ticket.until <= Date.now()) {
          restart();
          setError('验证已过期，请重新获取验证码。');
          return;
        }
        await api.call(signedIn ? E.changePhonePassword : E.resetPhonePassword, {
          body: {
            phone,
            challengeId: challenge.challengeId,
            ticket: ticket.ticket,
            password,
            confirmation,
          },
        });
        if (!active()) return;
        restart();
        if (signedIn) {
          await auth.logout();
          navigate('/', { replace: true });
        } else back();
        showToast('密码已修改，请重新登录', 3000, 'success');
      }
    } catch (e) {
      if (active()) setError(friendlyError(e));
    } finally {
      locked.current = false;
      if (active()) setBusy(false);
    }
  }
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void action(false);
  };
  return (
    <main className="auth-page wx-auth wb-phone-settings">
      <div className="wx-auth-top">
        <button
          type="button"
          className="nav-bar-back"
          aria-label="返回"
          disabled={busy}
          onClick={() => {
            if (ticket) {
              restart();
              setError('');
            } else back();
          }}
        >
          <BackArrow />
        </button>
      </div>
      <h1 className="wx-auth-title">
        {ticket ? '设置新密码' : signedIn ? '修改密码' : '找回密码'}
      </h1>
      <form className="wx-auth-form wb-phone-form" onSubmit={submit} ref={form}>
        <div
          className={ticket ? 'wx-auth-fields wb-password-pair' : 'wx-auth-fields'}
          key={ticket ? 'password' : 'verify'}
        >
          {ticket ? (
            <>
              <label className="wx-auth-field">
                <span>新密码</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  placeholder="至少 8 位"
                  minLength={8}
                  maxLength={128}
                  value={password}
                  readOnly={busy}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setError('');
                  }}
                />
              </label>
              <label className="wx-auth-field">
                <span>确认密码</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  placeholder="再输入一次新密码"
                  minLength={8}
                  maxLength={128}
                  value={confirmation}
                  readOnly={busy}
                  onChange={(e) => {
                    setConfirmation(e.target.value);
                    setError('');
                  }}
                />
              </label>
            </>
          ) : (
            <>
              <label className="wx-auth-field">
                <span>手机号</span>
                <input
                  type="tel"
                  autoComplete="tel-national"
                  maxLength={18}
                  inputMode="numeric"
                  placeholder="填写已绑定的手机号"
                  value={phone}
                  readOnly={busy}
                  onChange={(e) => {
                    const n = e.target.value
                      .replace(/[\s-]/g, '')
                      .replace(/^\+86/, '')
                      .replace(/\D/g, '')
                      .slice(0, 11);
                    if (n !== phone) {
                      restart();
                      setPhone(n);
                      setError('');
                    }
                  }}
                />
              </label>
              <div className="wx-auth-field wb-code-line">
                <label htmlFor="phone-recovery-code">验证码</label>
                <input
                  id="phone-recovery-code"
                  autoComplete="one-time-code"
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  placeholder="6 位"
                  value={code}
                  readOnly={busy}
                  onChange={(e) => {
                    setCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                    setError('');
                  }}
                />
                <button
                  className="wb-code-send"
                  type="button"
                  disabled={busy || !valid || remaining > 0}
                  onClick={() => void action(true)}
                >
                  {remaining > 0 ? remaining + ' 秒后再试' : challenge ? '重新发送' : '发送验证码'}
                </button>
              </div>
            </>
          )}
        </div>
        <p className="wx-auth-note" role="status">
          {ticket
            ? '修改成功后，所有设备都需要重新登录。'
            : challenge
              ? access.mode === 'demo' && challenge.demoCode
                ? '本机演练码 ' + challenge.demoCode
                : '仅已绑定的手机号可收到验证码，5 分钟内有效。'
              : masked
                ? '请验证绑定的手机号 ' + masked + '。'
                : '请使用绑定这个账号的手机号验证身份。'}
        </p>
        {error && (
          <p className="wx-auth-error" role="alert">
            {error}
          </p>
        )}
        <div className="action-footer">
          <button type="submit" className="primary wx-auth-submit" disabled={busy || !ready}>
            {busy ? '请稍候…' : ticket ? '确认修改' : '下一步'}
          </button>
        </div>
      </form>
    </main>
  );
}
