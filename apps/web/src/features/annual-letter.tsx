/**
 * 微伴年度来信前端实现（2026-12）：
 * - AnnualLetterChatBanner：私聊页顶部的轻邀请 / 写信中 / 待拆信 / 失败重试条；
 *   严格只读查询，明确一键点击后才生成，用户拒绝或读完后不再打扰（听从服务端 showInChatPrompt）；
 * - AnnualLetterSettingsRow：聊天信息页 / 角色资料页的安静次级入口；
 * - AnnualLetterPage：纸信排版、称呼落款、发起/可离开/回来后读信、读完回聊天与历年历史页。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  AnnualLetterEndpoints,
  type AnnualLetter,
  type AnnualLetterStateResponse,
} from '@weiban/contracts';
import { useChat } from '../app/chat.js';
import { api } from '../data/client.js';
import { useUpdates } from '../data/updates.js';
import { friendlyError } from '../data/use-remote.js';
import { getChatDraft, setChatDraft } from './chat-drafts.js';
import { copyText } from './copy-text.js';
import { formatPoints } from './points.js';
import { MenuRow, NavBar } from './shell-kit.js';
import { AlertDialog, showToast } from './toast.js';
import './annual-letter.css';

export const ANNUAL_LETTER_DECLINE_LABEL = '不收这封信';

/** 若旧服务端仍下发「先不用了」等临时措辞，前端统一兜底为明确的本年度拒绝语义。 */
export function normalizeDismissLabel(raw: string | null | undefined, year?: number): string {
  if (year !== undefined) return `不收 ${year} 年来信`;
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed === '先不用了' || trimmed === '先收起' || trimmed === '今年不再接收') {
    return ANNUAL_LETTER_DECLINE_LABEL;
  }
  return trimmed;
}

/** 本年度永久拒绝前的二次确认文案，明示本年度不可撤销且保留往年来信。 */
export function declineConfirmCopy(
  year: number,
  friendName: string | null,
): {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
} {
  const who = friendName ? `「${friendName}」` : '这位角色';
  return {
    title: `不收 ${year} 年的信吗？`,
    message: `确认后将无法再请${who}写 ${year} 年的信。此操作不可撤销，往年来信仍会保留。`,
    confirmLabel: '确认不再接收',
    cancelLabel: '先留着',
  };
}

export interface ParsedLetterLayout {
  salutation: string | null;
  paragraphs: string[];
  closingNote: string | null;
  signoff: string | null;
}

const CLOSING_NOTE_RE = /^(?:冬安|岁安|祝好|安好|顺颂|此致|敬礼|新年|岁末|晚安|早安|保重|见字)/u;

function isSalutationLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length >= 1 &&
    trimmed.length <= 24 &&
    /[:：]$/u.test(trimmed) &&
    !/[。！？!?]/u.test(trimmed)
  );
}

function isSignoffLine(line: string, characterName?: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 1 || trimmed.length > 32 || /[。！？!?]/u.test(trimmed)) return false;
  if (/^[—–\-～~]{1,3}\s*\S/u.test(trimmed)) return true;
  const name = characterName?.trim();
  if (name && name.length >= 1) {
    if (trimmed === name) return true;
    if (
      (trimmed.endsWith(name) || trimmed.startsWith(name)) &&
      trimmed.length <= name.length + 10
    ) {
      return true;
    }
  }
  return false;
}

function isClosingNoteLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length >= 2 &&
    trimmed.length <= 10 &&
    !/[，,。！？!?：:；;]/u.test(trimmed) &&
    CLOSING_NOTE_RE.test(trimmed)
  );
}

/**
 * 将来信正文拆分为称呼、正文段落、可选祝颂语与落款，用于真实纸信排版。
 * 不增删正文实词；遇到非标准格式时优雅降级为普通分段。
 */
export function parseLetterLayout(body: string, characterName?: string): ParsedLetterLayout {
  const normalized = body.replace(/\r\n?/g, '\n').trim();
  if (!normalized) {
    return { salutation: null, paragraphs: [], closingNote: null, signoff: null };
  }

  const blocks = normalized.includes('\n\n')
    ? normalized
        .split(/\n{2,}/)
        .map((part) => part.trim())
        .filter(Boolean)
    : normalized
        .split(/\n+/)
        .map((part) => part.trim())
        .filter(Boolean);

  if (blocks.length > 0 && blocks[0]!.includes('\n')) {
    const lines = blocks[0]!.split('\n');
    const first = lines[0]!.trim();
    const rest = lines.slice(1).join('\n').trim();
    if (rest && isSalutationLine(first)) {
      blocks.splice(0, 1, first, rest);
    }
  }

  if (blocks.length > 0 && blocks[blocks.length - 1]!.includes('\n')) {
    const lines = blocks[blocks.length - 1]!.split('\n');
    const last = lines[lines.length - 1]!.trim();
    const rest = lines.slice(0, -1).join('\n').trim();
    if (rest && isSignoffLine(last, characterName)) {
      blocks.splice(blocks.length - 1, 1, rest, last);
    }
  }

  let salutation: string | null = null;
  let signoff: string | null = null;
  let closingNote: string | null = null;

  if (blocks.length >= 2 && isSalutationLine(blocks[0]!)) {
    salutation = blocks.shift()!;
  }

  if (blocks.length >= 2 && isSignoffLine(blocks[blocks.length - 1]!, characterName)) {
    signoff = blocks.pop()!;
    if (blocks.length >= 2 && isClosingNoteLine(blocks[blocks.length - 1]!)) {
      closingNote = blocks.pop()!;
    }
  }

  return {
    salutation,
    paragraphs: blocks,
    closingNote,
    signoff,
  };
}

/** 跳过抬头称呼，提取首句正文作为聊天页“已写好”提示语。 */
export function extractPreviewLine(body: string, maxLength = 64): string {
  const layout = parseLetterLayout(body);
  const raw = (layout.paragraphs[0] ?? body).replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  return raw.length > maxLength ? `${raw.slice(0, maxLength)}…` : raw;
}

/** 按纸信落款习惯格式化中文日期（如「2026 年 12 月 27 日」）。 */
export function formatLetterDate(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      ...(timeZone ? { timeZone } : {}),
    }).formatToParts(date);
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) return `${year} 年 ${month} 月 ${day} 日`;
  } catch {
    // 遇到非法时区时回退到本地日历格式。
  }
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

export function invitationYear(timeZone: string, now = new Date()): number {
  try {
    return Number(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(now));
  } catch {
    return now.getFullYear();
  }
}

/** 年末时间提示：顺应原意「2026 就要结束了」，跨年宽限期自然过渡为「2026 刚过去」。 */
export function seasonKicker(
  year: number,
  span: string,
  nowYear = new Date().getFullYear(),
): string {
  const base = nowYear > year ? `${year} 刚过去` : `${year} 就要结束了`;
  return span === 'short' ? `${base} · 近期相识` : base;
}

/** 将在信纸页留下的回复安全合并到聊天草稿，不覆盖用户原本未发出的内容。 */
export function mergeReplyDraft(existing: string | null | undefined, addition: string): string {
  const next = addition.trim();
  const prev = existing?.trim() ?? '';
  if (!next) return prev;
  if (!prev || prev === next) return next;
  return `${prev}\n${next}`;
}

function spanBadge(span: string): string | null {
  if (span === 'short') return '近期相识';
  return null;
}

function isUserTypingInChat(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.activeElement;
  if (!(el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)) return false;
  return Boolean(el.closest('.wx-chat')) && el.value.trim().length > 0;
}

function useAnnualLetterState(characterId: string, enabled = true) {
  const [data, setData] = useState<AnnualLetterStateResponse | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const mounted = useRef(false);
  const owner = api.ownerKey();
  const active = useCallback(() => mounted.current && owner === api.ownerKey(), [owner]);
  const accept = useCallback(
    (next: AnnualLetterStateResponse) => {
      if (!active() || next.characterId !== characterId) return false;
      ++generation.current;
      setLoading(false);
      setData(next);
      setError('');
      return true;
    },
    [active, characterId],
  );

  const load = useCallback(
    async (silent = false): Promise<AnnualLetterStateResponse | null> => {
      if (!enabled || !characterId) return null;
      const ticket = ++generation.current;
      const fresh = () => ticket === generation.current && active();
      if (!silent) {
        setLoading(true);
        setError('');
      }
      try {
        const result = await api.call(AnnualLetterEndpoints.getState, {
          params: { characterId },
          networkOnly: true,
        });
        if (fresh() && result.characterId === characterId) {
          setData(result);
          setError('');
          return result;
        }
      } catch (err) {
        if (fresh() && !silent) {
          setData(null);
          setError(friendlyError(err));
        }
      } finally {
        if (fresh()) setLoading(false);
      }
      return null;
    },
    [characterId, enabled, active],
  );

  useEffect(() => {
    mounted.current = true;
    void load(false);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  useUpdates((update) => {
    if (update.type !== 'data.changed') return;
    const payload = update.data as { section?: string; characterId?: string | null } | undefined;
    if (
      payload?.section === 'annual_letter' &&
      (!payload.characterId || payload.characterId === characterId)
    ) {
      void load(true);
    }
  });

  // 生成中时轻轮询一次，防止实时通道断开或切后台回来后界面停留在写信中。
  useEffect(() => {
    if (!enabled || data?.status !== 'generating') return;
    const timer = window.setInterval(() => {
      void load(true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [data?.status, enabled, load]);

  return {
    data,
    setData,
    accept,
    loading,
    error,
    reload: () => void load(false),
    refreshSilent: () => load(true),
  };
}

/**
 * 聊天页顶部的轻年度来信提示条。
 * - 只读查询绝不生成或扣费；
 * - 一键直接发起，不弹二次确认框；发起后可留在聊天或离开，写好回来直接拆信；
 * - 拒绝后 showInChatPrompt = false，刷新或重进均不再打扰；
 * - 双击 / 重复点击复用同一幂等请求号并加同步在途锁。
 */
export function AnnualLetterChatBanner({ characterId }: { characterId: string }) {
  return (
    <AnnualLetterChatBannerContent
      characterId={characterId}
      key={api.ownerKey() + ':' + characterId}
    />
  );
}

function AnnualLetterChatBannerContent({ characterId }: { characterId: string }) {
  const navigate = useNavigate();
  const { state: chatState } = useChat();
  const contact = chatState.contacts.find((c) => c.characterId === characterId);
  const { data, accept, refreshSilent } = useAnnualLetterState(characterId, Boolean(characterId));
  const [busy, setBusy] = useState<'request' | 'dismiss' | null>(null);
  const [confirmDismissOpen, setConfirmDismissOpen] = useState(false);
  const [actionError, setActionError] = useState('');
  const [knownName, setKnownName] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const requestIdRef = useRef(crypto.randomUUID());

  const resolvedName =
    data?.invitation?.characterName ??
    data?.currentLetter?.characterName ??
    contact?.remark?.trim() ??
    null;

  useEffect(() => {
    if (resolvedName) setKnownName(resolvedName);
  }, [resolvedName]);

  if (!data || !data.showInChatPrompt) return null;

  const isFailed = data.status === 'failed';
  const isGenerating = data.status === 'generating';
  const isReady = data.status === 'ready' && data.currentLetter !== null;
  const isInvited = data.status === 'invited' && data.invitation !== null;

  if (!isFailed && !isGenerating && !isReady && !isInvited) return null;

  const friendName = resolvedName ?? knownName;

  async function handleRequest(isRetry: boolean) {
    if (inFlightRef.current || busy || !data) return;
    if (isRetry) requestIdRef.current = crypto.randomUUID();
    inFlightRef.current = true;
    setBusy('request');
    setActionError('');
    try {
      const next = await api.call(AnnualLetterEndpoints.request, {
        params: { characterId },
        body: { clientRequestId: requestIdRef.current, year: data.targetYear },
        networkOnly: true,
      });
      if (!accept(next)) return;
      if (next.status === 'ready' && next.currentLetter) {
        if (isUserTypingInChat()) {
          showToast(`${next.currentLetter.characterName} 的信写好了`, 2200, 'info');
        } else {
          navigate(`/characters/${characterId}/annual-letter`);
        }
      }
    } catch (err) {
      const message = friendlyError(err);
      const latest = await refreshSilent();
      if (!latest || latest.status === 'invited') {
        setActionError(message);
      }
    } finally {
      inFlightRef.current = false;
      setBusy(null);
    }
  }

  async function handleDismiss() {
    if (inFlightRef.current || busy || !data) return;
    inFlightRef.current = true;
    setBusy('dismiss');
    setActionError('');
    try {
      const next = await api.call(AnnualLetterEndpoints.dismiss, {
        params: { characterId },
        body: { year: data.targetYear },
        networkOnly: true,
      });
      setConfirmDismissOpen(false);
      if (!accept(next)) return;
      showToast(`已拒收 ${data.targetYear} 年的信`, 1800, 'info');
    } catch (err) {
      setConfirmDismissOpen(false);
      setActionError(friendlyError(err));
    } finally {
      inFlightRef.current = false;
      setBusy(null);
    }
  }

  const declineCopy = declineConfirmCopy(data.targetYear, friendName);
  const declineDialog = confirmDismissOpen ? (
    <AlertDialog
      title={declineCopy.title}
      message={declineCopy.message}
      cancelLabel={declineCopy.cancelLabel}
      confirmLabel={declineCopy.confirmLabel}
      pending={busy === 'dismiss'}
      onCancel={() => setConfirmDismissOpen(false)}
      onConfirm={() => void handleDismiss()}
    />
  ) : null;

  if (isGenerating || busy === 'request') {
    return (
      <section
        className="al-chat-banner al-chat-banner-writing"
        aria-label="正在写年度来信"
        role="status"
      >
        <div className="al-strip-row">
          <div className="al-strip-copy">
            <p className="al-strip-title">
              <span className="al-ink-dot" aria-hidden="true" />
              <span>{friendName ? `${friendName}正在为你写这封信…` : '正在为你写这封信…'}</span>
            </p>
            <p className="al-strip-note">可以先继续聊天或先离开，写好后会留在这里等你拆信。</p>
          </div>
          <Link className="al-text-action" to={`/characters/${characterId}/annual-letter`}>
            去信纸页
          </Link>
        </div>
      </section>
    );
  }

  if (isReady && data.currentLetter) {
    const letter = data.currentLetter;
    const preview = extractPreviewLine(letter.body);
    return (
      <section
        className="al-chat-banner al-chat-banner-ready"
        aria-label={`${letter.year} 年度来信已写好`}
      >
        <div className="al-strip-row">
          <div className="al-strip-copy">
            <p className="al-strip-kicker">{letter.year} 年末来信 · 已写好</p>
            <p className="al-strip-preview">{preview || `${letter.characterName}给你留了一封信`}</p>
          </div>
          <Link
            className="al-btn-primary al-btn-compact"
            to={`/characters/${characterId}/annual-letter`}
          >
            拆信阅读
          </Link>
        </div>
      </section>
    );
  }

  if (isFailed && data.failure) {
    return (
      <>
        <section className="al-chat-banner al-banner-failed" aria-label="年度来信生成未完成">
          <div className="al-strip-invite">
            <p className="al-strip-kicker">{data.targetYear} 年末来信 · 暂未写完</p>
            <p className="al-inline-error" role="alert">
              {actionError || data.failure.message}
            </p>
            {data.cost && <p className="al-strip-note">{data.cost.disclosure}</p>}
            <div className="al-strip-actions">
              {data.failure.retryable && (
                <button
                  type="button"
                  className="al-btn-primary al-btn-compact"
                  disabled={busy !== null}
                  onClick={() => void handleRequest(true)}
                >
                  重试写这封信
                </button>
              )}
              <button
                type="button"
                className="al-text-muted-btn"
                disabled={busy !== null}
                onClick={() => setConfirmDismissOpen(true)}
              >
                {normalizeDismissLabel(null, data.targetYear)}
              </button>
            </div>
          </div>
        </section>
        {declineDialog}
      </>
    );
  }

  if (isInvited && data.invitation) {
    const inv = data.invitation;
    const missingModel = data.eligibilityReason === 'model_not_configured';
    return (
      <>
        <section className="al-chat-banner" aria-label={`${inv.characterName} 的年度来信邀请`}>
          <div className="al-strip-invite">
            <p className="al-strip-kicker">
              {seasonKicker(inv.year, inv.relationshipSpan, invitationYear(data.timeZone))}
            </p>
            <p className="al-strip-greeting">{inv.greeting}</p>
            <p className="al-strip-note">
              {inv.relationshipSpan === 'short'
                ? '只写我们认识后的这段时光 · 不扣积分'
                : '只参考仍可见的普通私聊和记忆 · 不扣积分'}
            </p>
            {actionError && (
              <p className="al-inline-error" role="alert">
                {actionError}
              </p>
            )}
            <div className="al-strip-actions">
              {missingModel ? (
                <span className="al-strip-note">写信通道暂未就绪，稍后再试（当前不扣费）</span>
              ) : (
                <button
                  type="button"
                  className="al-btn-primary al-btn-compact"
                  disabled={busy !== null}
                  onClick={() => void handleRequest(false)}
                >
                  {inv.ctaLabel}
                </button>
              )}
              <button
                type="button"
                className="al-text-muted-btn"
                disabled={busy !== null}
                onClick={() => setConfirmDismissOpen(true)}
              >
                {normalizeDismissLabel(inv.dismissLabel, inv.year)}
              </button>
            </div>
          </div>
        </section>
        {declineDialog}
      </>
    );
  }

  return null;
}

/** 聊天信息页与角色资料页的安静次级入口（有开放资格或有历史来信时展示）。 */
export function AnnualLetterSettingsRow({ characterId }: { characterId: string }) {
  return (
    <AnnualLetterSettingsRowContent
      characterId={characterId}
      key={api.ownerKey() + ':' + characterId}
    />
  );
}

function AnnualLetterSettingsRowContent({ characterId }: { characterId: string }) {
  const { data } = useAnnualLetterState(characterId, Boolean(characterId));
  if (!data) return null;
  const hasPast = data.pastLetters.length > 0;
  const canSee =
    hasPast ||
    data.status === 'invited' ||
    data.status === 'declined' ||
    data.status === 'generating' ||
    data.status === 'failed' ||
    data.status === 'ready';
  if (!canSee) return null;
  const unread = data.currentLetter && !data.currentLetter.readAt;
  const value = unread
    ? '待拆封'
    : data.status === 'generating'
      ? '写信中'
      : data.status === 'failed' && data.failure?.retryable
        ? '可重试'
        : data.status === 'invited'
          ? `${data.targetYear} 可写信`
          : hasPast
            ? `${data.pastLetters.length} 封`
            : undefined;
  return (
    <MenuRow
      to={`/characters/${characterId}/annual-letter`}
      label="年度来信"
      value={value}
      dot={Boolean(unread)}
    />
  );
}

/** 独立年度来信页面：完整纸信阅读、一键发起、可离开回来后读信、读完回聊天与历年历史切换。 */
export function AnnualLetterPage() {
  const { characterId = '' } = useParams();
  return <AnnualLetterReader characterId={characterId} key={api.ownerKey() + ':' + characterId} />;
}

function AnnualLetterReader({ characterId }: { characterId: string }) {
  const navigate = useNavigate();
  const { state } = useChat();
  const contact = state.contacts.find((c) => c.characterId === characterId);
  const { data, setData, accept, loading, error, reload, refreshSilent } = useAnnualLetterState(
    characterId,
    Boolean(characterId),
  );
  const [selectedLetterId, setSelectedLetterId] = useState<string | null>(null);
  const [loadedLetter, setLoadedLetter] = useState<AnnualLetter | null>(null);
  const [letterLoading, setLetterLoading] = useState(false);
  const [letterError, setLetterError] = useState('');
  const [letterReloadNonce, setLetterReloadNonce] = useState(0);
  const [busy, setBusy] = useState<'request' | 'dismiss' | null>(null);
  const [confirmDismissOpen, setConfirmDismissOpen] = useState(false);
  const [actionError, setActionError] = useState('');
  const [replyDraft, setReplyDraft] = useState('');
  const [knownName, setKnownName] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const requestIdRef = useRef(crypto.randomUUID());
  const markedReadRef = useRef(new Set<string>());

  const showCurrentTab =
    data != null &&
    (data.currentLetter !== null ||
      data.status === 'invited' ||
      data.status === 'declined' ||
      data.status === 'generating' ||
      data.status === 'failed');

  // 本年度不可新建（例如不在开放季）但仍有往年来信时，直接展示最近一封往年来信。
  const effectiveSelectedId =
    selectedLetterId !== null
      ? selectedLetterId
      : !showCurrentTab && data && !data.currentLetter && data.pastLetters.length > 0
        ? data.pastLetters[0]!.letterId
        : null;

  const selectedVisible =
    data?.pastLetters.some((item) => item.letterId === effectiveSelectedId) ?? false;
  const activeLetter: AnnualLetter | null =
    effectiveSelectedId === null
      ? (data?.currentLetter ?? null)
      : selectedVisible && loadedLetter?.letterId === effectiveSelectedId
        ? loadedLetter
        : data?.currentLetter?.letterId === effectiveSelectedId
          ? data.currentLetter
          : null;

  // 若用户选中某封往年来信，按 ID 拉完整正文（带账号与角色一致性校验）。
  useEffect(() => {
    if (!effectiveSelectedId || !characterId || !selectedVisible) {
      setLoadedLetter(null);
      setLetterLoading(false);
      setLetterError('');
      return;
    }
    if (data?.currentLetter?.letterId === effectiveSelectedId) {
      setLoadedLetter(data.currentLetter);
      setLetterError('');
      return;
    }
    let active = true;
    const owner = api.ownerKey();
    setLoadedLetter(null);
    setLetterError('');
    setLetterLoading(true);
    void api
      .call(AnnualLetterEndpoints.getLetter, {
        params: { characterId, letterId: effectiveSelectedId },
        networkOnly: true,
      })
      .then((res) => {
        if (
          active &&
          owner === api.ownerKey() &&
          res.letter.letterId === effectiveSelectedId &&
          res.letter.characterId === characterId
        ) {
          setLoadedLetter(res.letter);
        }
      })
      .catch((err) => {
        if (active) setLetterError(friendlyError(err));
      })
      .finally(() => {
        if (active) setLetterLoading(false);
      });
    return () => {
      active = false;
    };
  }, [characterId, data?.currentLetter, effectiveSelectedId, letterReloadNonce, selectedVisible]);

  // 切换阅读信件时清空临时回信输入。
  useEffect(() => {
    setReplyDraft('');
  }, [activeLetter?.letterId]);

  // 拆开未读信时自动标记已读（幂等，不影响阅读；同步熄灭聊天页提醒）。
  useEffect(() => {
    if (!activeLetter || activeLetter.readAt || !characterId) return;
    if (markedReadRef.current.has(activeLetter.letterId)) return;
    markedReadRef.current.add(activeLetter.letterId);
    void api
      .call(AnnualLetterEndpoints.markRead, {
        params: { characterId, letterId: activeLetter.letterId },
      })
      .then(() => {
        const readAt = new Date().toISOString();
        setLoadedLetter((prev) =>
          prev && prev.letterId === activeLetter.letterId ? { ...prev, readAt } : prev,
        );
        setData((prev) =>
          prev
            ? {
                ...prev,
                showInChatPrompt:
                  prev.currentLetter?.letterId === activeLetter.letterId
                    ? false
                    : prev.showInChatPrompt,
                currentLetter:
                  prev.currentLetter?.letterId === activeLetter.letterId
                    ? { ...prev.currentLetter, readAt }
                    : prev.currentLetter,
                pastLetters: prev.pastLetters.map((item) =>
                  item.letterId === activeLetter.letterId ? { ...item, readAt } : item,
                ),
              }
            : prev,
        );
      })
      .catch(() => undefined);
  }, [activeLetter, characterId, setData]);

  async function handleRequest(isRetry: boolean) {
    if (inFlightRef.current || busy || !data || !characterId) return;
    if (isRetry) requestIdRef.current = crypto.randomUUID();
    inFlightRef.current = true;
    setBusy('request');
    setActionError('');
    try {
      const next = await api.call(AnnualLetterEndpoints.request, {
        params: { characterId },
        body: { clientRequestId: requestIdRef.current, year: data.targetYear },
        networkOnly: true,
      });
      if (!accept(next)) return;
      setSelectedLetterId(null);
    } catch (err) {
      const message = friendlyError(err);
      const latest = await refreshSilent();
      if (!latest || latest.status === 'invited') {
        setActionError(message);
      }
    } finally {
      inFlightRef.current = false;
      setBusy(null);
    }
  }

  async function handleDismiss() {
    if (inFlightRef.current || busy || !data || !characterId) return;
    inFlightRef.current = true;
    setBusy('dismiss');
    setActionError('');
    try {
      const next = await api.call(AnnualLetterEndpoints.dismiss, {
        params: { characterId },
        body: { year: data.targetYear },
        networkOnly: true,
      });
      setConfirmDismissOpen(false);
      if (!accept(next)) return;
      showToast(`已拒收 ${data.targetYear} 年的信`, 1800, 'info');
    } catch (err) {
      setConfirmDismissOpen(false);
      setActionError(friendlyError(err));
    } finally {
      inFlightRef.current = false;
      setBusy(null);
    }
  }

  async function handleCopy(body: string) {
    try {
      await copyText(body);
      showToast('已复制信件正文', 1600, 'success');
    } catch {
      showToast('复制失败，请长按手动选择', 2000, 'error');
    }
  }

  function handleReturnToChat() {
    if (!contact?.conversationId) return;
    const trimmed = replyDraft.trim();
    if (trimmed) {
      const owner = api.ownerKey();
      const existing = getChatDraft(owner, contact.conversationId);
      setChatDraft(owner, contact.conversationId, {
        text: mergeReplyDraft(existing?.text, trimmed),
        quoteId: existing?.quoteId ?? null,
      });
    }
    navigate(`/chat/${contact.conversationId}`);
  }

  const fallback = contact?.conversationId ? `/chat/${contact.conversationId}` : '/chat';
  const resolvedFriendName =
    activeLetter?.characterName ??
    data?.invitation?.characterName ??
    contact?.remark?.trim() ??
    data?.pastLetters[0]?.characterName ??
    null;

  useEffect(() => {
    if (resolvedFriendName) setKnownName(resolvedFriendName);
  }, [resolvedFriendName]);

  const friendName = resolvedFriendName ?? knownName;

  const otherPastLetters =
    data?.pastLetters.filter((item) => item.letterId !== data.currentLetter?.letterId) ?? [];
  const showYearTabs =
    data != null &&
    (data.pastLetters.length > 1 || (showCurrentTab && otherPastLetters.length > 0));
  const showHistoryList =
    data != null && data.pastLetters.length > 0 && (data.pastLetters.length > 1 || !activeLetter);

  const layout = activeLetter
    ? parseLetterLayout(activeLetter.body, activeLetter.characterName)
    : null;

  return (
    <main className="al-page">
      <NavBar title="年度来信" fallback={fallback} />
      <div className="al-container">
        {loading && !data && (
          <section className="al-sheet-state" role="status" aria-label="正在读取年度来信">
            <p className="al-writing-title">
              <span className="al-ink-dot" aria-hidden="true" />
              <span>正在展开信笺…</span>
            </p>
          </section>
        )}

        {error && !data && (
          <section className="al-sheet-state">
            <p className="al-inline-error" role="alert">
              {error}
            </p>
            <div className="al-sheet-actions">
              <button type="button" className="al-btn-primary al-btn-compact" onClick={reload}>
                重试加载
              </button>
            </div>
          </section>
        )}

        {data && (
          <>
            {showYearTabs && (
              <div className="al-year-tabs" role="tablist" aria-label="年度切换">
                {showCurrentTab && (
                  <button
                    type="button"
                    role="tab"
                    className="al-year-tab"
                    aria-selected={effectiveSelectedId === null}
                    onClick={() => setSelectedLetterId(null)}
                  >
                    {data.targetYear} 年
                  </button>
                )}
                {otherPastLetters.map((item) => (
                  <button
                    key={item.letterId}
                    type="button"
                    role="tab"
                    className="al-year-tab"
                    aria-selected={effectiveSelectedId === item.letterId}
                    onClick={() => setSelectedLetterId(item.letterId)}
                  >
                    {item.year} 年
                  </button>
                ))}
              </div>
            )}

            {!showCurrentTab && activeLetter && data.status === 'unavailable' && (
              <p className="al-season-quiet-note">
                {data.eligibilityReason === 'outside_season'
                  ? '年度来信在每年 12 月 25 日至次年 1 月 15 日开放新写，往年来信会一直留在这里。'
                  : data.eligibilityReason === 'registration_too_recent'
                    ? '注册超过一个月后，就可以免费写年度来信。往年的来信仍会保留。'
                    : '往年收到的来信会一直留在这里。'}
              </p>
            )}

            {letterLoading && (
              <section className="al-sheet-state" role="status">
                <p className="al-writing-title">
                  <span className="al-ink-dot" aria-hidden="true" />
                  <span>正在展信…</span>
                </p>
              </section>
            )}

            {/* 完整纸信阅读态 */}
            {!letterLoading && activeLetter && layout && (
              <section className="al-reading-wrap">
                <article
                  className="al-letter-sheet"
                  aria-label={`${activeLetter.year} 年度来信正文`}
                >
                  <header className="al-sheet-masthead">
                    <span>
                      {activeLetter.year} 年末来信
                      {spanBadge(activeLetter.relationshipSpan)
                        ? ` · ${spanBadge(activeLetter.relationshipSpan)}`
                        : ''}
                    </span>
                    <span>来自 {activeLetter.characterName}</span>
                  </header>

                  <div className="al-letter-body">
                    {layout.salutation && <p className="al-salutation">{layout.salutation}</p>}

                    <div className="al-letter-paragraphs">
                      {layout.paragraphs.map((para, index) => (
                        <p key={`${activeLetter.letterId}-${index}`}>{para}</p>
                      ))}
                    </div>

                    <footer className="al-signoff">
                      {layout.closingNote && (
                        <p className="al-closing-note">{layout.closingNote}</p>
                      )}
                      <p className="al-signature">
                        {layout.signoff ?? `——${activeLetter.characterName}`}
                      </p>
                      <time className="al-letter-date" dateTime={activeLetter.generatedAt}>
                        {formatLetterDate(activeLetter.generatedAt, activeLetter.timeZone)}
                      </time>
                    </footer>
                  </div>
                </article>

                {contact?.conversationId && (
                  <form
                    className="al-reply-bridge"
                    onSubmit={(event) => {
                      event.preventDefault();
                      handleReturnToChat();
                    }}
                  >
                    <input
                      type="text"
                      className="al-reply-input"
                      value={replyDraft}
                      maxLength={300}
                      placeholder="读完了，回一句带回聊天…"
                      aria-label={`给 ${activeLetter.characterName} 留一句并回到聊天`}
                      onChange={(event) => setReplyDraft(event.target.value)}
                    />
                    <button type="submit" className="al-btn-primary al-btn-compact">
                      {replyDraft.trim() ? '带回聊天' : '回到聊天'}
                    </button>
                  </form>
                )}

                <div className="al-reading-tools">
                  <div className="al-tools-row">
                    <button
                      type="button"
                      className="al-meta-link"
                      onClick={() => void handleCopy(activeLetter.body)}
                    >
                      复制全文
                    </button>
                    {!contact?.conversationId && (
                      <Link className="al-meta-link" to="/chat">
                        回到聊天
                      </Link>
                    )}
                  </div>

                  <details className="al-sheet-footer">
                    <summary>这封信参考了什么</summary>
                    <span>{activeLetter.cutoffNote}</span>
                    <span>
                      依据本年度 {activeLetter.evidenceSummary.activeDays} 个活跃日、
                      {activeLetter.evidenceSummary.monthCount} 个月份中的{' '}
                      {activeLetter.evidenceSummary.fragmentCount} 条可见记忆与对话片段写成。
                    </span>
                    {activeLetter.chargedPoints !== null && activeLetter.chargedPoints > 0 ? (
                      <span>
                        本次实际消耗：{formatPoints(activeLetter.chargedPoints)} 积分
                        {activeLetter.modelKey ? `（${activeLetter.modelKey}）` : ''}
                      </span>
                    ) : (
                      <span>这封信由平台免费提供，未消耗积分。</span>
                    )}
                  </details>
                </div>
              </section>
            )}

            {!letterLoading && effectiveSelectedId !== null && !activeLetter && letterError && (
              <section className="al-sheet-state">
                <p className="al-inline-error" role="alert">
                  {letterError}
                </p>
                <div className="al-sheet-actions">
                  <button
                    type="button"
                    className="al-btn-primary al-btn-compact"
                    onClick={() => setLetterReloadNonce((n) => n + 1)}
                  >
                    重试展信
                  </button>
                </div>
              </section>
            )}

            {/* 目标年度：尚未成信时的写信中 / 邀请 / 失败 / 拒绝 / 不可用态 */}
            {!letterLoading && !activeLetter && !(effectiveSelectedId !== null && letterError) && (
              <section className="al-sheet-state">
                <header className="al-sheet-masthead">
                  <span>
                    {data.invitation
                      ? seasonKicker(
                          data.invitation.year,
                          data.invitation.relationshipSpan,
                          invitationYear(data.timeZone),
                        )
                      : `${data.targetYear} 年末来信`}
                  </span>
                  <span>{friendName ?? '年末来信'}</span>
                </header>

                {data.status === 'generating' || busy === 'request' ? (
                  <div className="al-state-body" role="status">
                    <p className="al-writing-title">
                      <span className="al-ink-dot" aria-hidden="true" />
                      <span>
                        {friendName ? `${friendName}正在为你写这封信…` : '正在为你写这封信…'}
                      </span>
                    </p>
                    <p className="al-state-note">
                      写好后会直接展现在这里。你可以留在这里等，也可以先回到聊天，过一会儿再来拆信。
                    </p>
                    {contact?.conversationId && (
                      <div className="al-sheet-actions">
                        <Link className="al-text-action" to={`/chat/${contact.conversationId}`}>
                          先回聊天
                        </Link>
                      </div>
                    )}
                  </div>
                ) : data.status === 'failed' && data.failure ? (
                  <div className="al-state-body">
                    <p className="al-inline-error" role="alert">
                      {actionError || data.failure.message}
                    </p>
                    {data.invitation && (
                      <p className="al-state-letter">{data.invitation.greeting}</p>
                    )}
                    {data.cost && <p className="al-state-note">{data.cost.disclosure}</p>}
                    <div className="al-sheet-actions">
                      {data.failure.retryable && (
                        <button
                          type="button"
                          className="al-btn-primary al-btn-compact"
                          disabled={busy !== null}
                          onClick={() => void handleRequest(true)}
                        >
                          重试写这封信
                        </button>
                      )}
                      {contact?.conversationId && (
                        <Link className="al-text-muted-link" to={`/chat/${contact.conversationId}`}>
                          回到聊天
                        </Link>
                      )}
                    </div>
                  </div>
                ) : data.status === 'declined' ? (
                  <div className="al-state-body">
                    <p className="al-state-note">
                      你已拒收这位好友的 {data.targetYear}{' '}
                      年来信。此操作不可撤销，往年来信仍会保留。
                    </p>
                    {contact?.conversationId && (
                      <div className="al-sheet-actions">
                        <Link className="al-text-action" to={`/chat/${contact.conversationId}`}>
                          回到聊天
                        </Link>
                      </div>
                    )}
                  </div>
                ) : data.status === 'invited' && data.invitation ? (
                  <div className="al-state-body">
                    <p className="al-state-letter">{data.invitation.greeting}</p>
                    <p className="al-state-note">
                      {data.invitation.evidenceNote} {data.invitation.cost.disclosure}
                    </p>
                    {actionError && (
                      <p className="al-inline-error" role="alert">
                        {actionError}
                      </p>
                    )}
                    <div className="al-sheet-actions">
                      {data.eligibilityReason === 'model_not_configured' ? (
                        <span className="al-state-note">
                          写信通道暂未就绪，稍后再试（当前不扣费）。
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="al-btn-primary al-btn-compact"
                          disabled={busy !== null}
                          onClick={() => void handleRequest(false)}
                        >
                          {data.invitation.ctaLabel}
                        </button>
                      )}
                      <button
                        type="button"
                        className="al-text-muted-btn"
                        disabled={busy !== null}
                        onClick={() => setConfirmDismissOpen(true)}
                      >
                        {normalizeDismissLabel(data.invitation.dismissLabel, data.targetYear)}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="al-state-body">
                    <p className="al-state-note">
                      {data.eligibilityReason === 'outside_season'
                        ? '年度来信在每年 12 月 25 日至次年 1 月 15 日开放，按你所在的时区计算。往年来信仍会保留。'
                        : data.eligibilityReason === 'registration_too_recent'
                          ? '注册超过一个月后，就可以在开放期内请好友写信。不限会员，不扣积分。'
                          : data.eligibilityReason === 'membership_required'
                            ? '注册超过一个月即可免费使用，不限会员。请稍后刷新再试。'
                            : data.eligibilityReason === 'insufficient_history'
                              ? '这一年的普通私聊记录还不够，暂时写不了这封信。'
                              : data.eligibilityReason === 'contact_inactive'
                                ? '这位角色目前不在你的活跃好友列表中，暂时无法发起新的年度来信。'
                                : '年度来信服务当前暂不可用，请稍后再试。'}
                    </p>
                    <div className="al-sheet-actions">
                      {contact?.conversationId && (
                        <Link className="al-text-muted-link" to={`/chat/${contact.conversationId}`}>
                          回到聊天
                        </Link>
                      )}
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* 往年历史来信（多封或当前年度未成信时展示安静细线列表，避免单信重复堆卡片） */}
            {showHistoryList && (
              <section className="al-history-section" aria-label="历年年度来信">
                <h3 className="al-history-heading">历年来信</h3>
                <div className="al-history-list">
                  {data.pastLetters.map((item) => {
                    const isCurrentSelected = activeLetter?.letterId === item.letterId;
                    return (
                      <button
                        key={item.letterId}
                        type="button"
                        className="al-history-item"
                        aria-current={isCurrentSelected ? 'true' : undefined}
                        onClick={() =>
                          setSelectedLetterId(
                            item.letterId === data.currentLetter?.letterId ? null : item.letterId,
                          )
                        }
                      >
                        <div className="al-history-item-head">
                          <strong>
                            {item.year} 年 · {item.characterName}
                          </strong>
                          <small className="al-history-status">
                            {item.readAt ? '已读' : '未读'}
                          </small>
                        </div>
                        <p>{item.preview}</p>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}
            {confirmDismissOpen &&
              (data.status === 'invited' || data.status === 'failed') &&
              (() => {
                const copy = declineConfirmCopy(data.targetYear, friendName);
                return (
                  <AlertDialog
                    title={copy.title}
                    message={copy.message}
                    cancelLabel={copy.cancelLabel}
                    confirmLabel={copy.confirmLabel}
                    pending={busy === 'dismiss'}
                    onCancel={() => setConfirmDismissOpen(false)}
                    onConfirm={() => void handleDismiss()}
                  />
                );
              })()}
          </>
        )}
      </div>
    </main>
  );
}
