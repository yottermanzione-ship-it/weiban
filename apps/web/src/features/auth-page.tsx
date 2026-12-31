/*
 * 登录 / 注册（总经理 2026-10-14 反馈 1.2：完全照社交应用的「账号密码登录」页）：
 * 左上 ×、居中大标题、「账号 / 密码」两行带分隔线的表单、灰色说明、蓝色文字链接、
 * 「登录后同步最近的聊天记录」勾选、绿色「同意并登录」大按钮、最底「找回密码 | 注册」。
 * 注册 / 登录直接切换，不使用「更多」菜单；手机号登录依服务端配置显示。
 * 总经理 10-14 确认（Q12）：未登录先显示微信那种欢迎页——品牌 + 底部「登录」「注册」两个按钮；登录页左上 × 回到欢迎页。
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { IdentityEndpoints } from '@weiban/contracts';
import { ApiFailure } from '@weiban/client-core';
import { useNavigate } from 'react-router-dom';
import { api, localStore } from '../data/client.js';
import { isPreviewSite } from '../data/preview-site.js';
import { currentDevice } from '../data/device-info.js';
import { useWhiteSurface } from '../data/display-prefs.js';
import { useAuth } from '../app/auth.js';
import { WelcomeLandscape } from './welcome-landscape.js';
import { runtimeLogs } from '../data/runtime-logs.js';
import { authFailureMessage, authFailureReason, type AuthFailureStage } from './auth-errors.js';
import { OldIcon } from './old-icons.js';
import { useRemote } from '../data/use-remote.js';
import { PhonePassword } from './phone-password.js';
import { PhoneLoginPage } from './phone-auth.js';
import { CheckCircle, showComingSoon } from './shell-kit.js';
import { Dialog, showToast } from './toast.js';

export function AuthPage() {
  const [welcome, setWelcome] = useState(true);
  const [phone, setPhone] = useState(true);
  const [enroll, setEnroll] = useState<{ username: string; password: string } | null>(null);
  useEffect(() => {
    if (!enroll) return;
    const clear = () => {
      setEnroll(null);
      setPhone(false);
      setError('请重新输入微伴号和密码');
    };
    const timer = window.setTimeout(clear, 10 * 60 * 1000);
    window.addEventListener('pagehide', clear);
    return () => {
      window.removeEventListener('pagehide', clear);
      window.clearTimeout(timer);
    };
  }, [enroll]);
  const [recovery, setRecovery] = useState(false);
  const phoneStatus = useRemote(IdentityEndpoints.phoneAccess, { networkOnly: true });
  const [register, setRegister] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [sync, setSync] = useState(true);
  const form = useRef<HTMLFormElement>(null);
  // U7：欢迎 / 登录 / 注册都是整页白底，顶部安全区和 theme-color 一起变白，离开时切回灰色。
  useWhiteSurface();
  const auth = useAuth();
  const navigate = useNavigate();
  const switchMode = (next: boolean) => {
    setRegister(next);
    setPhone(true);
    setEnroll(null);
    setError('');
  };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError('');
    const data = new FormData(event.currentTarget);
    const body = {
      username: String(data.get('username') ?? ''),
      password: String(data.get('password') ?? ''),
    };
    let stage: AuthFailureStage = 'storage_check';
    try {
      await localStore.ensureWritable();
      stage = 'device';
      const loginBody = { ...body, device: await currentDevice() };
      stage = 'request';
      const result = register
        ? await api.call(IdentityEndpoints.register, {
            body: loginBody,
          })
        : await api.call(IdentityEndpoints.login, { body: { ...loginBody, kind: 'app' } });
      stage = 'session_save';
      await auth.accept(result);
      navigate(result.user.profileCompleted ? '/chat' : '/profile', { replace: true });
    } catch (e) {
      if (
        !register &&
        stage === 'request' &&
        e instanceof ApiFailure &&
        e.code === 'forbidden' &&
        e.details?.reason === 'phone_binding_required'
      ) {
        form.current?.reset();
        setEnroll(body);
        return;
      }
      setError(authFailureMessage(e, stage));
      if (!(e instanceof ApiFailure)) runtimeLogs.captureAuth(stage, authFailureReason(e));
    } finally {
      setPending(false);
    }
  }
  if (recovery && phoneStatus.data?.passwordReset)
    return (
      <PhonePassword
        access={phoneStatus.data}
        back={() => {
          setRecovery(false);
          switchMode(false);
        }}
      />
    );
  if (!welcome && phone && (!phoneStatus.data || (enroll && phoneStatus.data.mode === 'off')))
    return (
      <main className="auth-page wx-auth">
        <div className="wx-auth-top">
          <button
            type="button"
            className="nav-bar-icon"
            aria-label="返回"
            onClick={() => {
              if (enroll) {
                setEnroll(null);
                setPhone(false);
              } else setWelcome(true);
            }}
          >
            <OldIcon name="wechat/close" size={24} />
          </button>
        </div>
        <h1 className="wx-auth-title">
          {enroll ? '绑定手机号' : register ? '手机号注册' : '手机号登录'}
        </h1>
        <div className="wx-auth-form">
          <p className="wx-auth-note" role="status">
            {phoneStatus.loading ? '正在打开…' : '暂时无法读取登录方式，请检查网络。'}
          </p>
          {!phoneStatus.loading && (
            <button className="wx-auth-link" type="button" onClick={phoneStatus.refresh}>
              重新加载
            </button>
          )}
          <button
            className="wx-auth-link"
            type="button"
            onClick={() => {
              switchMode(false);
              setPhone(false);
            }}
          >
            用微伴号登录
          </button>
        </div>
      </main>
    );
  if (
    !welcome &&
    phone &&
    phoneStatus.data &&
    phoneStatus.data.mode !== 'off' &&
    (!register || phoneStatus.data.registration)
  )
    return (
      <PhoneLoginPage
        access={phoneStatus.data}
        key={enroll ? 'enroll' : register ? 'signup' : 'signin'}
        registering={register}
        enroll={enroll}
        back={() => {
          if (enroll) {
            setEnroll(null);
            setPhone(false);
          } else setWelcome(true);
        }}
        passwordLogin={() => {
          switchMode(false);
          setPhone(false);
        }}
        recover={() => setRecovery(true)}
        switchPhoneMode={() => switchMode(!register)}
      />
    );
  if (welcome)
    return (
      <main className="auth-page wx-welcome">
        <WelcomeLandscape />
        <div className="wx-welcome-brand">
          <img src="/assets/old-ui/brand/icon.png" alt="" width={72} height={72} />
          <strong>{isPreviewSite ? '微伴 · 测试服' : '微伴'}</strong>
          <span>{isPreviewSite ? '首次体验请注册独立的测试账号' : '有 TA 陪你聊天'}</span>
        </div>
        <div className="wx-welcome-actions">
          <button
            type="button"
            className="primary"
            onClick={() => {
              switchMode(false);
              setWelcome(false);
            }}
          >
            登录
          </button>
          <button
            type="button"
            className="wx-welcome-secondary"
            onClick={() => {
              switchMode(true);
              setWelcome(false);
            }}
          >
            注册
          </button>
        </div>
      </main>
    );
  return (
    <main className="auth-page wx-auth">
      <div className="wx-auth-top">
        <button
          type="button"
          className="nav-bar-icon"
          aria-label="返回"
          disabled={pending}
          onClick={() => {
            form.current?.reset();
            setError('');
            setWelcome(true);
          }}
        >
          <OldIcon name="wechat/close" size={24} />
        </button>
      </div>
      <h1 className="wx-auth-title">{register ? '注册微伴号' : '微伴号登录'}</h1>
      <form ref={form} onSubmit={(event) => void submit(event)} className="wx-auth-form">
        <div className="wx-auth-fields">
          <label className="wx-auth-field">
            <span>账号</span>
            <input
              name="username"
              autoComplete="username"
              required
              minLength={4}
              maxLength={32}
              pattern="[A-Za-z0-9_]+"
              placeholder={register ? '设置微伴号' : '请填写微伴号'}
            />
          </label>
          <label className="wx-auth-field">
            <span>密码</span>
            <input
              name="password"
              type="password"
              required
              minLength={register ? 8 : 1}
              maxLength={128}
              autoComplete={register ? 'new-password' : 'current-password'}
              placeholder={register ? '设置密码，至少 8 位' : '请填写密码'}
            />
          </label>
        </div>
        <p className="wx-auth-note">
          {isPreviewSite && register
            ? '测试账号与正式账号分开，请设置独立密码。'
            : register
              ? '微伴号由 4–32 位字母、数字或下划线组成。'
              : '微伴号是注册时设置的账号，由字母、数字或下划线组成。'}
        </p>
        {(!register || (phoneStatus.data?.registration && phoneStatus.data.mode !== 'off')) && (
          <button
            type="button"
            className="wx-auth-link"
            disabled={pending || phoneStatus.loading}
            onClick={() => {
              if (phoneStatus.error) {
                phoneStatus.refresh();
                showToast('正在重新检查短信服务，请稍后再试', 2000, 'info');
                return;
              }
              if (!phoneStatus.data || phoneStatus.data.mode === 'off') {
                showComingSoon();
                return;
              }
              form.current?.reset();
              setPhone(true);
            }}
          >
            {register ? '用手机号注册' : '用手机号登录'}
          </button>
        )}
        {error && (
          <p role="alert" className="wx-auth-error">
            {error}
          </p>
        )}
        <div className="action-footer">
          {!register && (
            <button
              type="button"
              className="wx-auth-check"
              role="checkbox"
              aria-checked={sync}
              onClick={() => setSync(!sync)}
            >
              <CheckCircle checked={sync} size={16} />
              登录后同步最近的聊天记录
            </button>
          )}
          <button className="primary wx-auth-submit" disabled={pending}>
            {pending ? '请稍候…' : register ? '同意并注册' : '同意并登录'}
          </button>
          <p className="wx-auth-foot action-note">
            <button
              type="button"
              disabled={pending || phoneStatus.loading}
              onClick={() => {
                if (phoneStatus.data?.passwordReset && phoneStatus.data.mode !== 'off') {
                  form.current?.reset();
                  setError('');
                  setRecovery(true);
                  return;
                }
                showToast('请联系管理员重置密码', 3000, 'info');
              }}
            >
              找回密码
            </button>
            <i aria-hidden />
            <button type="button" disabled={pending} onClick={() => switchMode(!register)}>
              {register ? '已有账号，登录' : '注册'}
            </button>
          </p>
        </div>
      </form>
      {enroll && (
        <Dialog
          manageFocus
          title="请先绑定手机号"
          actions={[
            { label: '取消', onClick: () => setEnroll(null) },
            {
              label: '去绑定',
              tone: 'primary',
              onClick: () => {
                if (!phoneStatus.data || phoneStatus.data.mode === 'off') phoneStatus.refresh();
                setPhone(true);
              },
            },
          ]}
        >
          <p>好友、聊天记录和积分都会保留。</p>
        </Dialog>
      )}
    </main>
  );
}
