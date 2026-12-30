import { useEffect, useRef, useState } from 'react';
import {
  ScanPaymentEndpoints as E,
  type ScanChannel,
  type ScanOrder,
  type ScanPurchase,
} from '@weiban/contracts';
import { ApiFailure } from '@weiban/client-core';
import { api } from '../data/client.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { copyText } from './copy-text.js';
import { AlertDialog, Dialog } from './toast.js';
import { saveImageFile } from '../data/shell-files.js';
import './scan-checkout.css';
export const scanOrderStatus: Record<ScanOrder['status'], string> = {
  pending: '等待到账',
  paid: '已到账',
  cancelled: '已取消',
  expired: '已过期',
  review: '待人工核对',
};
const money = (fen: number) => (fen / 100).toFixed(2);
function priceChange(order: ScanOrder) {
  if (order.amountFen === order.baseFen) return null;
  if (order.kind === 'membership') return '本单已减去零头，会员权益不变。';
  if (order.amountFen > order.baseFen) {
    return `5 元档多人同时付款，本单多付 ${money(order.amountFen - order.baseFen)} 元，多得 ${order.points - order.baseFen} 积分。不接受可在付款前取消。`;
  }
  if (order.amountFen < 500 && order.points === 500)
    return '本单已减去零头，仍到账 500 积分。请按上方金额付款。';
  return '本单已减去零头，按建单时显示的金额和积分到账。';
}
// 支付能力只认扫码服务当前返回的三个条件，充值档位的旧 paymentEnabled 不参与判断。
export function paymentBlocker(scan: {
  loading: boolean;
  error?: string;
  data?: { enabled: boolean; monitorOnline: boolean; channels: readonly ScanChannel[] };
}): string {
  if (scan.loading) return '正在确认支付方式…';
  if (scan.error || !scan.data) return '暂时无法确认支付方式';
  if (!scan.data.enabled) return '在线支付暂未开放';
  if (!scan.data.channels.length) return '暂时没有可用支付方式';
  if (!scan.data.monitorOnline) return '收款设备暂时离线';
  return '';
}
const orderError = (error: unknown) =>
  error instanceof ApiFailure && error.outcomeUnknown
    ? `${error.message}，订单结果待确认。请先查看订单记录。`
    : friendlyError(error);

export function formatScanCountdown(
  expiresAt: string,
  nowMs: number,
): { remainingSec: number; label: string } {
  const target = Date.parse(expiresAt);
  const remainingSec = Number.isFinite(target)
    ? Math.max(0, Math.ceil((target - nowMs) / 1000))
    : 0;
  const minutes = String(Math.floor(remainingSec / 60)).padStart(2, '0');
  const seconds = String(remainingSec % 60).padStart(2, '0');
  return { remainingSec, label: `${minutes}:${seconds}` };
}

/** No payment acknowledgement writes: refresh only queries server-owned settlement. */
export function ScanCheckout({
  purchase,
  summary,
  onClose,
}: {
  purchase?: ScanPurchase;
  summary?: string;
  onClose(): void;
}) {
  const options = useRemote(E.options, { networkOnly: true });
  const recent = useRemote(E.list, { query: { limit: 10 }, networkOnly: true });
  const blocker = paymentBlocker(options);
  const [order, setOrder] = useState<ScanOrder | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const requestId = useRef<Partial<Record<ScanChannel, string>>>({});
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const pendingOrders = recent.data?.items.filter((r) => r.status === 'pending') ?? [];
  // Existing orders stay explicit in history. Opening a different product must not
  // silently replace the current purchase with an earlier order.
  const showing = order;
  const showingId = showing?.id;
  const showingStatus = showing?.status;
  useEffect(() => {
    if (showingStatus !== 'pending') setConfirmCancel(false);
  }, [showingId, showingStatus]);
  useEffect(() => {
    if (!showingId || showingStatus !== 'pending') return;
    let active = true;
    let pollTimer = 0;
    let tickTimer = 0;
    const pollOnce = () => {
      void api
        .call(E.get, { params: { orderId: showingId }, networkOnly: true })
        .then((value) => {
          if (active) {
            setOrder(value);
            setError('');
          }
        })
        .catch((e) => {
          if (active) setError(friendlyError(e));
        });
    };
    const startTimers = () => {
      window.clearInterval(pollTimer);
      window.clearInterval(tickTimer);
      pollTimer = window.setInterval(() => {
        if (document.visibilityState === 'visible') pollOnce();
      }, 5000);
      tickTimer = window.setInterval(() => {
        if (document.visibilityState === 'visible') setNowMs(Date.now());
      }, 1000);
    };
    const stopTimers = () => {
      window.clearInterval(pollTimer);
      window.clearInterval(tickTimer);
      pollTimer = 0;
      tickTimer = 0;
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        setNowMs(Date.now());
        pollOnce();
        startTimers();
      } else {
        stopTimers();
      }
    };
    setNowMs(Date.now());
    if (document.visibilityState === 'visible') startTimers();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      stopTimers();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [showingId, showingStatus]);
  async function create(channel: ScanChannel) {
    if (
      busy ||
      !purchase ||
      blocker ||
      !recent.data ||
      recent.loading ||
      recent.error ||
      !options.data?.channels.includes(channel) ||
      pendingOrders.some((r) => r.channel === channel)
    )
      return;
    setBusy(true);
    setError('');
    const clientOrderId = (requestId.current[channel] ??= crypto.randomUUID());
    try {
      const value = await api.call(E.create, {
        body: { channel, clientOrderId, purchase },
        networkOnly: true,
      });
      if (live.current) setOrder(value);
    } catch (e) {
      if (live.current) {
        setError(orderError(e));
        recent.refresh();
      }
    } finally {
      if (live.current) setBusy(false);
    }
  }
  async function update(cancel = false) {
    if (!showing || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.call(cancel ? E.cancel : E.get, {
        params: { orderId: showing.id },
        networkOnly: true,
      });
      if (live.current) setOrder(result);
    } catch (e) {
      if (live.current) setError(cancel ? orderError(e) : friendlyError(e));
    } finally {
      if (live.current) setBusy(false);
    }
  }
  async function saveQr() {
    if (
      !showing?.qr ||
      saving ||
      showing.status !== 'pending' ||
      !(Date.now() < Date.parse(showing.expiresAt))
    )
      return;
    setSaving(true);
    setSaveNotice('');
    try {
      const [header, encoded] = showing.qr.split(',');
      const mime = header?.includes('image/png') ? 'image/png' : 'image/jpeg';
      const bytes = Uint8Array.from(atob(encoded!), (c) => c.charCodeAt(0));
      const result = await saveImageFile(
        new Blob([bytes], { type: mime }),
        `weiban-payment-${showing.channel}.${mime === 'image/png' ? 'png' : 'jpg'}`,
      );
      if (live.current)
        setSaveNotice(
          result === 'saved'
            ? '收款码已保存，请用付款应用识别，并填写本订单的准确金额。'
            : result === 'started'
              ? '已发起保存；也可长按收款码或截图后识别。请按本订单准确金额付款。'
              : '已取消保存',
        );
    } catch {
      if (live.current) setSaveNotice('保存未完成，请长按收款码或截图后识别。');
    } finally {
      if (live.current) setSaving(false);
    }
  }
  const countdown = showing ? formatScanCountdown(showing.expiresAt, nowMs) : null;
  // A delayed status poll must not keep a reusable static collection code on screen.
  const mayPay = showing?.status === 'pending' && !!countdown && countdown.remainingSec > 0;
  const adjustment = showing ? priceChange(showing) : null;
  return (
    <>
      <Dialog
        title={showing ? showing.title : purchase ? '选择扫码付款方式' : '扫码付款记录'}
        actions={[
          { label: '关闭', onClick: onClose },
          ...(showing?.status === 'pending'
            ? [{ label: '查询到账', tone: 'primary' as const, busy, onClick: () => void update() }]
            : []),
        ]}
      >
        <div className="scan-checkout">
          {showing ? (
            <>
              <p role="status">{scanOrderStatus[showing.status]}</p>
              <div className="scan-amount-row">
                <p className="scan-amount">¥{money(showing.amountFen)}</p>
                {mayPay && (
                  <button
                    type="button"
                    className="scan-copy-btn"
                    onClick={() => {
                      if (Date.now() < Date.parse(showing.expiresAt))
                        void copyText(money(showing.amountFen));
                    }}
                  >
                    复制金额
                  </button>
                )}
              </div>
              <p>
                {showing.kind === 'recharge'
                  ? `到账 ${showing.points} 积分`
                  : `开通后赠送 ${showing.points} 积分`}
              </p>
              {showing.status === 'pending' && !mayPay && (
                <p role="alert">付款时间已到，请勿继续付款。已付款请查询到账。</p>
              )}
              {mayPay && (
                <>
                  {adjustment && <p className="hint">{adjustment}</p>}
                  <img
                    className="scan-qr"
                    src={showing.qr}
                    alt={`${showing.channel === 'wechat' ? '微信' : '支付宝'}收款码`}
                  />
                  <div className="scan-actions-row">
                    <button type="button" disabled={saving} onClick={() => void saveQr()}>
                      {saving ? '正在保存…' : '保存收款码'}
                    </button>
                    <button type="button" disabled={busy} onClick={() => setConfirmCancel(true)}>
                      尚未付款，取消订单
                    </button>
                  </div>
                  {saveNotice && <p role="status">{saveNotice}</p>}
                  <p>
                    用{showing.channel === 'wechat' ? '微信' : '支付宝'}
                    扫码或识别图片，务必支付上面的准确金额。
                  </p>
                  <p className="hint scan-countdown">
                    {countdown && countdown.remainingSec > 0
                      ? `剩余 ${countdown.label}（有效至 ${new Date(showing.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })}）`
                      : `有效至 ${new Date(showing.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })}（已到时，请点“查询到账”确认）`}
                    ；请勿重复付款。付款后自动到账，也可点“查询到账”。
                  </p>
                </>
              )}
              {showing.status === 'paid' && <p>已入账，请关闭查看积分或会员。</p>}
              {['expired', 'cancelled', 'review'].includes(showing.status) && (
                <p>请勿继续向这笔订单付款。已经付款但未入账时，请联系管理员核对。</p>
              )}
              <p className="hint">订单编号：{showing.id}</p>
              {!purchase && (
                <button type="button" onClick={() => setOrder(null)}>
                  返回付款记录
                </button>
              )}
            </>
          ) : (
            <>
              {(recent.loading || options.loading) && <p>正在查询付款状态…</p>}
              {purchase && summary && <p className="scan-summary">{summary}</p>}
              {purchase?.kind === 'recharge' && purchase.amountFen === 500 && !blocker && (
                <p className="hint">
                  多人同时付款时，5 元档实付 4.90～5.10 元。至少到账 500 积分，超过 5 元每多付 1
                  分多得 1 积分。请先核对金额再付款。
                </p>
              )}
              {purchase && pendingOrders.length > 0 && (
                <p className="hint">
                  另有未完成的付款订单，可选择空闲渠道购买当前商品。已付款请勿取消或重复付款；原订单可在下方“最近付款记录”查看。
                </p>
              )}
              {purchase && blocker && !options.loading && <p role="status">{blocker}</p>}
              {((purchase && blocker && !options.loading) || recent.error) && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    options.refresh();
                    recent.refresh();
                  }}
                >
                  重新查询
                </button>
              )}
              {purchase &&
                !blocker &&
                options.data?.channels.map((channel) => (
                  <button
                    className="primary full"
                    type="button"
                    key={channel}
                    disabled={
                      busy ||
                      !recent.data ||
                      recent.loading ||
                      !!recent.error ||
                      pendingOrders.some((r) => r.channel === channel) ||
                      !options.data?.enabled ||
                      !options.data.monitorOnline
                    }
                    onClick={() => void create(channel)}
                  >
                    {pendingOrders.some((r) => r.channel === channel)
                      ? `${channel === 'wechat' ? '微信' : '支付宝'}已有待付款订单`
                      : channel === 'wechat'
                        ? '微信扫码付款'
                        : '支付宝扫码付款'}
                  </button>
                ))}
              {recent.data?.items.length ? (
                <details open={!purchase || pendingOrders.length > 0}>
                  <summary>最近付款记录</summary>
                  {recent.data.items.map((r) => (
                    <button
                      className="scan-record"
                      type="button"
                      key={r.id}
                      onClick={() => setOrder(r)}
                    >
                      {r.title} ¥{money(r.amountFen)} · {scanOrderStatus[r.status]}
                    </button>
                  ))}
                </details>
              ) : !recent.loading && !recent.error && !purchase ? (
                <p>还没有扫码付款记录</p>
              ) : null}
            </>
          )}
          {(error || options.error || recent.error) && (
            <p role="alert" className="error">
              {error || options.error || recent.error}
            </p>
          )}
        </div>
      </Dialog>
      {confirmCancel && mayPay && (
        <AlertDialog
          title="确认取消订单？"
          message="如已付款请勿取消，可点查询到账核实状态；确认尚未付款再取消订单。"
          cancelLabel="暂不取消"
          confirmLabel="确认取消"
          pending={busy}
          onCancel={() => setConfirmCancel(false)}
          onConfirm={() => {
            setConfirmCancel(false);
            void update(true);
          }}
        />
      )}
    </>
  );
}
