import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { NavBar } from './shell-kit.js';
import { BillingEndpoints, IdentityEndpoints, LoginPassword } from '@weiban/contracts';
import { ApiFailure, sameOwner, sessionOwner } from '@weiban/client-core';
import { formatPoints } from './points.js';
import { useAuth } from '../app/auth.js';
import { api, localStore } from '../data/client.js';
import { deletionAttemptEnded, holdDeletionAttempt } from '../data/deletion-attempt.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { Dialog } from './toast.js';

/*
 * 注销账号（ACC-06；设计 account-deletion.md）：说明页 → 输入密码 → 完成页。
 * 密码错误（403 invalid_credentials）只提示、不退出登录；只有服务器明确「未登录」（401）时才退出。
 * 不挽留、不倒计时、不显示删除进度。
 */

const inProgress = '上次注销请求仍在处理。请等它结束后，再检查登录状态。';
const checkAgain = '请先检查上次注销的结果。';

export function AccountDeletionPage() {
  const navigate = useNavigate();
  const auth = useAuth();
  const wallet = useRemote(BillingEndpoints.getWallet, { networkOnly: true });
  const [dialog, setDialog] = useState(false);
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [lockedUntil, setLockedUntil] = useState(0);
  const [loadingIntent, setLoadingIntent] = useState(true);
  const [uncertain, setUncertain] = useState(false);
  const [checking, setChecking] = useState(false);
  const checkedAttempt = useRef<string>(undefined);
  const submitting = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const userId = auth.session?.user.userId;
  const sessionId = auth.session?.session.sessionId;
  useEffect(() => {
    if (!userId || !sessionId) return;
    const owner = { userId, sessionId };
    let active = true;
    void localStore
      .deletionIntent()
      .then(async (intent) => {
        if (!intent || !sameOwner(intent, owner)) return;
        const ended = await deletionAttemptEnded(intent);
        if (!active || submitting.current || !api.owns(owner) || !sameOwner(intent, owner)) return;
        setUncertain(true);
        setError(ended ? '暂时无法确认注销结果。请先检查登录状态。' : inProgress);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingIntent(false);
      });
    return () => {
      active = false;
    };
  }, [userId, sessionId]);
  useEffect(() => {
    if (dialog) input.current?.focus();
  }, [dialog, error]);
  useEffect(() => {
    if (!lockedUntil) return;
    const timer = window.setTimeout(() => setLockedUntil(0), Math.max(0, lockedUntil - Date.now()));
    return () => window.clearTimeout(timer);
  }, [lockedUntil]);
  const balance = wallet.data?.balancePoints;
  const canConfirm = !wallet.loading && !wallet.error && balance !== undefined;

  async function checkStatus() {
    if (!auth.session || checking) return;
    const owner = sessionOwner(auth.session);
    setChecking(true);
    checkedAttempt.current = undefined;
    try {
      const intent = await localStore.deletionIntent();
      const prior = intent && sameOwner(intent, owner) ? intent : undefined;
      // A 200 only authorizes retrying the same attempt if it had already stopped before the read.
      const ended = !prior || (await deletionAttemptEnded(prior));
      await api.call(IdentityEndpoints.me, { networkOnly: true });
      if (!api.owns(owner)) return;
      const current = await localStore.deletionIntent();
      if (!api.owns(owner)) return;
      if (
        !ended ||
        current?.attempt !== intent?.attempt ||
        (prior?.active && !(await localStore.updateDeletion(prior.attempt, { active: false })))
      ) {
        setUncertain(true);
        setError(!ended ? inProgress : checkAgain);
        return;
      }
      checkedAttempt.current = prior?.attempt;
      setUncertain(false);
      setError('当前登录仍有效。如需继续注销，请重新输入密码确认。');
    } catch (error) {
      setError(`${friendlyError(error)}，暂时无法确认注销结果。`);
    } finally {
      setChecking(false);
    }
  }

  async function submit() {
    const session = auth.session;
    if (
      !session ||
      !canConfirm ||
      !password ||
      submitting.current ||
      loadingIntent ||
      checking ||
      lockedUntil > Date.now() ||
      uncertain
    )
      return;
    if (!LoginPassword.safeParse(password).success) {
      setError('请输入 1–128 位的登录密码');
      return;
    }
    submitting.current = true;
    setPending(true);
    setError('');
    setPassword('');
    const owner = sessionOwner(session);
    const attempt = crypto.randomUUID();
    let prepared = false;
    let release: (() => void) | undefined;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    window.addEventListener('pagehide', cancel);
    try {
      release = await holdDeletionAttempt(attempt, cancel);
      if (!api.owns(owner)) throw new ApiFailure('session_changed', '登录状态已改变', 0);
      const claim = await localStore.beginDeletion(owner, attempt, checkedAttempt.current);
      if (claim === 'session_changed') throw new ApiFailure(claim, '登录状态已改变', 0);
      if (claim === 'pending') {
        const previous = await localStore.deletionIntent();
        const live =
          previous && sameOwner(previous, owner) && !(await deletionAttemptEnded(previous));
        setUncertain(true);
        setError(live ? inProgress : checkAgain);
        return;
      }
      prepared = true;
      await api.call(IdentityEndpoints.deleteAccount, {
        body: { password, confirm: 'DELETE' },
        networkOnly: true,
        signal: controller.signal,
      });
      auth.completeDeletion(owner);
    } catch (e) {
      const unknown = e instanceof ApiFailure && e.outcomeUnknown;
      if (prepared)
        await localStore
          .updateDeletion(attempt, unknown ? { active: false } : null)
          .catch(() => {});
      if (e instanceof ApiFailure && e.status === 403 && e.code === 'invalid_credentials')
        setError('密码错误');
      else if (e instanceof ApiFailure && e.status === 429) {
        setError(e.message || '尝试次数过多，请稍后再试');
        setLockedUntil(Date.now() + 15 * 60_000);
      } else if (unknown) {
        setUncertain(true);
        setError(`${e.message}，暂时无法确认注销结果。请先返回，恢复连接后检查登录状态。`);
      } else
        setError(
          prepared || e instanceof ApiFailure
            ? friendlyError(e)
            : '本机暂时无法保存注销状态，请稍后再试',
        );
    } finally {
      window.removeEventListener('pagehide', cancel);
      release?.();
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <main className="deletion-page">
      <NavBar title="注销账号" onBack={() => navigate(-1)} />
      <h2 className="deletion-title">
        <span className="phrase">注销将删除账号数据，</span>
        <span className="phrase">且无法恢复。</span>
      </h2>
      <h3 className="section-label">将被删除的内容</h3>
      <ul className="panel deletion-list">
        <li>所有聊天记录和 TA 们的记忆</li>
        <li>
          你创建和导入的角色、<span className="phrase">导入的原始记录</span>
        </li>
        <li>你上传的头像和图片</li>
        <li>积分和积分明细</li>
        <li>卡片、成就、宠物</li>
        <li>经期日记</li>
        <li>
          提醒、心愿清单、信件和<span className="phrase">每日一问的回答</span>
        </li>
        <li>
          在广场发布的作品、<span className="phrase">评论和点赞</span>
        </li>
      </ul>
      <div className="panel stack">
        {!canConfirm &&
          !uncertain &&
          (wallet.loading ? (
            <p role="status">正在核对剩余积分…</p>
          ) : (
            <p role="alert">
              无法确认剩余积分，请重新读取后再注销。{' '}
              <button type="button" className="text-button" onClick={wallet.refresh}>
                重试
              </button>
            </p>
          ))}
        {canConfirm && balance > 0 && (
          <p>
            剩余积分 <strong className="numeric phrase">{formatPoints(balance)}</strong>，
            <span className="phrase">注销后将作废</span>
          </p>
        )}
        <p className="hint">
          他人已从广场添加的角色仍会保留，作者显示为<span className="phrase">「已注销用户」。</span>
        </p>
      </div>
      <button
        className="danger danger-row"
        disabled={loadingIntent || uncertain || !canConfirm}
        onClick={() => canConfirm && setDialog(true)}
      >
        注销账号
      </button>
      {uncertain && !dialog && (
        <>
          <p role="alert" className="error">
            {error}
          </p>
          <button type="button" disabled={checking} onClick={() => void checkStatus()}>
            检查登录状态
          </button>
        </>
      )}
      {/* U2（V01）：手写壳换成公共对话框——标题、正文、底部两个等宽按钮；点蒙层不关 */}
      {dialog && (
        <Dialog
          title="输入密码确认注销"
          manageFocus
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
              disabled: !password || lockedUntil > 0 || uncertain || !canConfirm,
              busy: pending,
              onClick: () => void submit(),
            },
          ]}
        >
          <form
            className="dialog-form deletion-password"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <p className="hint">
              {!uncertain && !canConfirm ? '余额暂时无法核对，请返回重试。' : '注销后无法恢复。'}
            </p>
            <input
              ref={input}
              type="password"
              aria-label="密码"
              aria-invalid={error === '密码错误' || undefined}
              aria-describedby={error ? 'deletion-password-error' : undefined}
              placeholder="登录密码"
              autoComplete="current-password"
              disabled={pending || uncertain}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            {error && (
              <small id="deletion-password-error" role="alert" className="error">
                {error}
              </small>
            )}
          </form>
        </Dialog>
      )}
    </main>
  );
}
