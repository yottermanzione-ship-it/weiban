import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { CaretLeft, CheckCircle } from './old-icons.js';
import { BillingEndpoints, IdentityEndpoints, LoginPassword } from '@weiban/contracts';
import { ApiFailure } from '@weiban/client-core';
import { pointsText } from './points.js';
import { useAuth } from '../app/auth.js';
import { api } from '../data/client.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { Dialog } from './toast.js';

/*
 * 注销账号（ACC-06；设计 account-deletion.md）：说明页 → 输入密码 → 完成页。
 * 密码错误（403 invalid_credentials）只提示、不退出登录；只有服务器明确「未登录」（401）时才退出。
 * 不挽留、不倒计时、不显示删除进度。
 */

const deletedItems = [
  '所有聊天记录和 TA 们的记忆',
  '你创建和导入的角色、导入的原始记录',
  '你上传的头像和图片',
  '积分和积分明细',
  '卡片、成就、宠物',
  '经期日记',
  '提醒、心愿清单、每日一问的回答、信件',
  '你在人设广场发布的作品、评论和点赞',
];

export function AccountDeletedPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const [finishing, setFinishing] = useState(false);
  async function finish() {
    setFinishing(true);
    await auth.dismissDeletion();
    navigate('/', { replace: true });
  }
  return (
    <main className="empty deletion-done">
      <CheckCircle size={64} aria-hidden />
      <h1>账号已注销</h1>
      <p className="hint">这个账号的数据正在删除，所有设备都已退出登录</p>
      <button className="primary" disabled={finishing} onClick={() => void finish()}>
        好的
      </button>
    </main>
  );
}

export function AccountDeletionPage() {
  const navigate = useNavigate();
  const auth = useAuth();
  const wallet = useRemote(BillingEndpoints.getWallet);
  const [dialog, setDialog] = useState(false);
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [lockedUntil, setLockedUntil] = useState(0);
  const [uncertain, setUncertain] = useState(false);
  const submitting = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (dialog) input.current?.focus();
  }, [dialog, error]);
  useEffect(() => {
    if (!lockedUntil) return;
    const timer = window.setTimeout(() => setLockedUntil(0), Math.max(0, lockedUntil - Date.now()));
    return () => window.clearTimeout(timer);
  }, [lockedUntil]);
  const balance = wallet.data?.balancePoints ?? 0;

  async function submit() {
    const session = auth.session;
    if (!session || !password || submitting.current || lockedUntil > Date.now() || uncertain)
      return;
    if (!LoginPassword.safeParse(password).success) {
      setError('请输入 1–128 位的登录密码');
      return;
    }
    submitting.current = true;
    setPending(true);
    setError('');
    setPassword('');
    try {
      await api.call(IdentityEndpoints.deleteAccount, {
        body: { password, confirm: 'DELETE' },
        networkOnly: true,
      });
      auth.completeDeletion({ userId: session.user.userId, sessionId: session.session.sessionId });
    } catch (e) {
      if (e instanceof ApiFailure && e.status === 403 && e.code === 'invalid_credentials')
        setError('密码错误');
      else if (e instanceof ApiFailure && e.status === 429) {
        setError(e.message || '尝试次数过多，请稍后再试');
        setLockedUntil(Date.now() + 15 * 60_000);
      } else if (e instanceof ApiFailure && e.outcomeUnknown) {
        setUncertain(true);
        setError(`${e.message}，暂时无法确认注销结果。请先返回，恢复连接后检查登录状态。`);
      } else setError(friendlyError(e));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <main>
      <header className="page-header">
        <button className="text-button" aria-label="返回" onClick={() => navigate(-1)}>
          <CaretLeft size={24} />
        </button>
        <h1>注销账号</h1>
        <span />
      </header>
      <h2 className="deletion-title">注销后，这个账号的全部数据会被删除，无法恢复。</h2>
      <h3 className="section-label">将被删除的内容</h3>
      <ul className="panel deletion-list">
        {deletedItems.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      <div className="panel stack">
        {balance > 0 && (
          <p>
            剩余积分 <strong className="numeric">{pointsText(balance)}</strong> 将作废
          </p>
        )}
        <p className="hint">
          别人已经从人设广场添加的角色属于对方，会保留，作者显示为「已注销用户」。
        </p>
      </div>
      <button className="danger danger-row" disabled={uncertain} onClick={() => setDialog(true)}>
        注销账号
      </button>
      {uncertain && !dialog && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {/* U2（V01）：手写壳换成公共对话框——标题、正文、底部两个等宽按钮；点蒙层不关 */}
      {dialog && (
        <Dialog
          title="输入密码确认注销"
          actions={[
            {
              label: uncertain ? '关闭' : '取消',
              disabled: pending,
              onClick: () => {
                setDialog(false);
                if (!uncertain) setError('');
                setPassword('');
              },
            },
            {
              label: pending ? '正在注销…' : '注销账号',
              tone: 'danger',
              disabled: !password || lockedUntil > 0 || uncertain,
              busy: pending,
              onClick: () => void submit(),
            },
          ]}
        >
          <form
            className="dialog-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <p className="hint">注销后无法恢复。</p>
            <input
              ref={input}
              type="password"
              aria-label="密码"
              placeholder="登录密码"
              autoComplete="current-password"
              disabled={pending || uncertain}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            {error && (
              <small role="alert" className="error">
                {error}
              </small>
            )}
          </form>
        </Dialog>
      )}
    </main>
  );
}
