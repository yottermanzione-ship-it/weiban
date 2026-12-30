/*
 * 积分（docs/refactor/06-old-ui-spec.md 第 6 节）：钱包、充值、积分流水汇总、价目表。
 * 1 元 = 100 积分；界面只用接口下发的 *Points 字段（契约 3.3），格式见 points.ts。
 * 聊天、通话、朋友圈里不出现积分数；消耗在「积分明细」按日期、角色和类别汇总查看。
 */
import { useId, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import {
  BillingEndpoints,
  ScanPaymentEndpoints,
  RECHARGE_MIN_FEN,
  RECHARGE_MAX_FEN,
  ModelAccessEndpoints,
  type LedgerEntry,
  type ModelInfo,
} from '@weiban/contracts';
import { ScanCheckout, paymentBlocker } from './scan-checkout.js';
import { api } from '../data/client.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { useCharacterNames } from '../data/character-names.js';
import { CharacterAvatar } from './character-avatar.js';
import { OldImage } from './old-icons.js';
import {
  EmptyState,
  GroupHeader,
  IconTile,
  MenuGroup,
  MenuRow,
  NavBar,
  TextTabs,
} from './shell-kit.js';
import { InlineAlert } from './toast.js';
import { formatPoints, pointsText, signedPoints, spendCategoryName, yuanText } from './points.js';
import { PointsValue } from './points-display.js';
import { ModelPriceLine } from './models.js';
import { isUserPriceModel } from './model-prices.js';

function dateKey(iso: string) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function localDay(offset = 0) {
  const d = new Date();
  d.setDate(d.getDate() - offset);
  return dateKey(d.toISOString());
}

// ---------- 钱包（6.2） ----------

export function WalletPage() {
  const [paymentHistory, setPaymentHistory] = useState(false);
  const wallet = useRemote(BillingEndpoints.getWallet);
  const today = localDay();
  const usage = useRemote(BillingEndpoints.getUsageSummary, {
    query: { from: today, to: today, groupBy: 'category' },
  });
  const navigate = useNavigate();
  const data = wallet.data;
  const debt = data != null && (data.balancePoints ?? 0) < 0;
  return (
    <main className="wallet-page">
      <NavBar title="积分" fallback="/services" />
      <section className="wallet-card">
        <OldImage name="wechat/membership.webp" size={56} />
        <p className="wallet-label">我的积分</p>
        <strong className={`wallet-number tabular ${data ? '' : 'pending'}`}>
          {data ? <PointsValue value={data.balancePoints} /> : '··'}
        </strong>
        {debt && <span className="low-tag">积分不足</span>}
        {debt && (
          // 3.27（H1 先用后扣、可欠一次）：余额扣成负数后一切付费调用暂停，充值转正后恢复。
          <p className="wallet-held wallet-debt" role="status">
            上次使用超出余额 <PointsValue value={-(data?.balancePoints ?? 0)} />{' '}
            积分。角色的聊天、生态、主动消息等已暂停，充值后积分大于 0 即恢复。
          </p>
        )}
        {data && (data.heldPoints ?? 0) > 0 && (
          <p className="wallet-held">
            其中 <PointsValue value={data.heldPoints} /> 积分处理中
          </p>
        )}
        {data && (data.bonusPoints ?? 0) > 0 && (
          <p className="wallet-held">
            含赠送积分 <PointsValue value={data.bonusPoints} />
            （永久有效，优先使用）
          </p>
        )}
        <button
          type="button"
          className="primary wallet-recharge"
          onClick={() => navigate('/wallet/recharge')}
        >
          充值
        </button>
        <p className="wallet-rate">1 元 = 100 积分</p>
      </section>
      <MenuGroup>
        <MenuRow to="/ledger" label="积分明细" />
        <MenuRow label="扫码付款记录" onClick={() => setPaymentHistory(true)} />
        <MenuRow
          to="/usage"
          label="用量"
          value={usage.data ? `今日 ${pointsText(usage.data.totalPoints)}` : undefined}
        />
        <MenuRow to="/prices" label="AI 模型价格" />
        <MenuRow to="/membership" label="PRO+ 会员" />
      </MenuGroup>
      {wallet.error && (
        <p role="alert" className="notice-bar">
          {wallet.error}
        </p>
      )}
      {paymentHistory && (
        <ScanCheckout
          onClose={() => {
            setPaymentHistory(false);
            wallet.refresh();
          }}
        />
      )}
    </main>
  );
}

// ---------- 充值（6.3） ----------

export function RechargePage() {
  const scan = useRemote(ScanPaymentEndpoints.options, { networkOnly: true });
  const [checkout, setCheckout] = useState<{ fen: number; points: number } | null>(null);
  const options = useRemote(BillingEndpoints.getRechargeOptions, { networkOnly: true });
  const blocker = paymentBlocker(scan);
  const [selected, setSelected] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [validateAmount, setValidateAmount] = useState(false);
  const amountInput = useRef<HTMLInputElement>(null);
  const amountErrorId = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const data = options.data;
  const custom = selected === 'custom';
  const tier = data?.tiers.find((t) => t.tierId === selected) ?? data?.tiers[0];
  const input = amount.trim();
  const [whole = '', decimal = ''] = input.split('.');
  const fen = Number(whole) * 100 + Number(decimal.padEnd(2, '0'));
  const amountError = !input
    ? '请输入充值金额'
    : !/^\d+(\.\d+)?$/.test(input)
      ? '请输入有效的充值金额'
      : decimal.length > 2
        ? '充值金额最多保留两位小数'
        : fen < RECHARGE_MIN_FEN
          ? '最低充值金额为 5 元'
          : fen > RECHARGE_MAX_FEN
            ? '最高充值金额为 10,000 元'
            : '';
  const visibleAmountError = custom && validateAmount ? amountError : '';
  function selectAmount(selection: string) {
    setSelected(selection);
    setValidateAmount(false);
    setError('');
  }
  async function quote() {
    if (pending || !data || options.error || options.loading || blocker) return;
    if (custom && amountError) {
      setValidateAmount(true);
      amountInput.current?.focus();
      return;
    }
    setPending(true);
    setError('');
    try {
      if (custom) {
        const owner = api.ownerKey();
        const result = await api.call(BillingEndpoints.quoteRecharge, { body: { amountFen: fen } });
        if (api.ownerKey() !== owner) return;
        if (result.priceMicros !== fen * 10_000 || result.points !== fen)
          return setError('充值报价有变化，请重新核对金额');
        setCheckout({ fen, points: result.points });
      } else if (tier) {
        const price = tier.priceMicros / 10_000;
        if (
          !Number.isInteger(price) ||
          tier.points !== price ||
          price < RECHARGE_MIN_FEN ||
          price > RECHARGE_MAX_FEN
        )
          return setError('该档位暂时不可用，请使用自定义金额');
        setCheckout({ fen: price, points: tier.points });
      }
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <main className="recharge-page">
      <NavBar title="充值" fallback="/wallet" />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void quote();
        }}
      >
        <p id="recharge-amount-heading" className="recharge-section">
          选择金额
        </p>
        <div className="recharge-tiers" role="group" aria-labelledby="recharge-amount-heading">
          {data?.tiers.map((t) => (
            <button
              key={t.tierId}
              type="button"
              aria-pressed={!custom && t.tierId === tier?.tierId}
              className={`recharge-tier ${!custom && t.tierId === tier?.tierId ? 'on' : ''}`}
              disabled={pending}
              onClick={() => selectAmount(t.tierId)}
            >
              <span className="recharge-points">
                <b>{pointsText(t.points)}</b>
                {t.bonusPoints > 0 && <small>送 {formatPoints(t.bonusPoints)} 积分</small>}
              </span>
              <span className="recharge-price tabular">{yuanText(t.priceMicros)}</span>
            </button>
          ))}
          {custom ? (
            <div className="recharge-custom-entry">
              <label className="recharge-tier recharge-custom on">
                <span>自定义金额</span>
                <span className="recharge-custom-value recharge-price tabular">
                  {amount && <span aria-hidden="true">¥</span>}
                  <input
                    ref={amountInput}
                    inputMode="decimal"
                    enterKeyHint="go"
                    value={amount}
                    disabled={pending}
                    aria-invalid={visibleAmountError ? true : undefined}
                    aria-describedby={visibleAmountError ? amountErrorId : undefined}
                    onChange={(event) => {
                      setAmount(event.target.value);
                      setValidateAmount(false);
                      setError('');
                    }}
                    placeholder="最低5元"
                  />
                </span>
              </label>
              <InlineAlert id={amountErrorId}>{visibleAmountError}</InlineAlert>
            </div>
          ) : (
            <button
              type="button"
              disabled={pending}
              className="recharge-tier recharge-custom"
              onClick={() => {
                // 在点击事件内挂载并聚焦，移动 Safari 才能同时打开数字键盘。
                flushSync(() => selectAmount('custom'));
                amountInput.current?.focus();
              }}
            >
              自定义金额
            </button>
          )}
        </div>
        {options.loading && <p className="empty">正在读取档位…</p>}
        <div className="action-footer">
          <button
            type="submit"
            className="primary full"
            disabled={
              !data ||
              !!options.error ||
              options.loading ||
              pending ||
              !!blocker ||
              (!custom && !tier)
            }
          >
            {pending ? '正在确认金额…' : blocker || '扫码充值'}
          </button>
          {blocker && !scan.loading && !scan.error && (
            <button type="button" className="text-button" onClick={scan.refresh}>
              重新查询
            </button>
          )}
          <p className="recharge-note action-note">
            积分仅用于本应用内的 AI 对话、通话等消耗，不可提现、不可转让。1 元 = 100 积分。
          </p>
        </div>
      </form>
      {(error || options.error || scan.error) && (
        <div role="alert" className="notice-bar">
          <span>{error || options.error || scan.error}</span>
          {(options.error || scan.error) && (
            <button
              type="button"
              className="notice-bar-action"
              onClick={() => {
                if (options.error) options.refresh();
                if (scan.error) scan.refresh();
              }}
            >
              重试
            </button>
          )}
        </div>
      )}
      {checkout !== null && (
        <ScanCheckout
          purchase={{ kind: 'recharge', amountFen: checkout.fen }}
          summary={`充值金额对应 ${pointsText(checkout.points)}`}
          onClose={() => {
            setCheckout(null);
            void api.call(BillingEndpoints.getWallet).catch(() => {});
          }}
        />
      )}
    </main>
  );
}

// ---------- 积分明细（6.4） ----------

const creditLabels: Record<string, string> = {
  admin: '管理员加积分',
  scan_recharge: '扫码充值',
  membership_bonus: '会员赠送',
  signup_bonus: '注册赠送',
};
const typeNames: Record<LedgerEntry['type'], string> = {
  admin_grant: '积分增加',
  admin_deduct: '管理员扣积分',
  charge: '消耗',
  refund: '退还',
  adjustment: '调整',
};

interface LedgerGroup {
  key: string;
  day: string;
  kind: 'charge' | 'single';
  characterId: string | null;
  category: string | null;
  entries: LedgerEntry[];
  points: number;
}

function groupLedger(entries: LedgerEntry[]): Map<string, LedgerGroup[]> {
  const days = new Map<string, LedgerGroup[]>();
  for (const entry of entries) {
    const day = dateKey(entry.createdAt);
    const list = days.get(day) ?? [];
    if (entry.type === 'charge') {
      const key = `${day}|${entry.characterId ?? '-'}|${entry.category ?? '-'}`;
      let group = list.find((g) => g.key === key);
      if (!group) {
        group = {
          key,
          day,
          kind: 'charge',
          characterId: entry.characterId,
          category: entry.category,
          entries: [],
          points: 0,
        };
        list.push(group);
      }
      group.entries.push(entry);
      group.points += entry.points ?? 0;
    } else
      list.push({
        key: entry.entryId,
        day,
        kind: 'single',
        characterId: entry.characterId,
        category: entry.category,
        entries: [entry],
        points: entry.points ?? 0,
      });
    days.set(day, list);
  }
  return days;
}

function dayLabel(day: string) {
  const [, m, d] = day.split('-');
  return `${Number(m)}月${Number(d)}日`;
}

type LedgerFilter = 'all' | 'spend' | 'topup';

function LedgerRows({ filter }: { filter: LedgerFilter }) {
  const [cursor, setCursor] = useState<string>();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const remote = useRemote(BillingEndpoints.listLedger, {
    query: { type: filter, limit: 100, timeZone, ...(cursor ? { cursor } : {}) },
  });
  const [earlier, setEarlier] = useState<typeof remote.data>();
  const entries = useMemo(() => {
    const merged = new Map<string, LedgerEntry>();
    for (const e of earlier?.items ?? []) merged.set(e.entryId, e);
    for (const e of remote.data?.items ?? []) merged.set(e.entryId, e);
    return [...merged.values()];
  }, [earlier, remote.data]);
  const boundary = remote.data ?? earlier;
  const last = entries.at(-1);
  const tailDate = last && dateKey(last.createdAt);
  const characterIds = useMemo(
    () => [...new Set(entries.map((e) => e.characterId).filter((id): id is string => !!id))],
    [entries],
  );
  const names = useCharacterNames(characterIds);
  const days = groupLedger(entries);
  return (
    <>
      {[...days.entries()].map(([day, groups]) => {
        const dailyEntries = groups.flatMap((g) => g.entries);
        const total = boundary?.tailDay?.date === day ? boundary.tailDay : null;
        // Older servers do not report whether the final day continues on the next page.
        const unknownTotal =
          boundary?.tailDay === undefined && !!boundary?.nextCursor && day === tailDate;
        const hasMoreThatDay = !!total || unknownTotal;
        const spent =
          total?.spentPoints ?? dailyEntries.reduce((t, e) => t - Math.min(0, e.points ?? 0), 0);
        const added =
          total?.addedPoints ?? dailyEntries.reduce((t, e) => t + Math.max(0, e.points ?? 0), 0);
        return (
          <section key={day}>
            <GroupHeader
              right={[
                unknownTotal ? '已显示' : '',
                spent > 0 ? `消耗 ${formatPoints(spent)}` : '',
                added > 0 ? `增加 ${formatPoints(added)}` : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            >
              {dayLabel(day)}
              {total && `（已显示 ${dailyEntries.length}/${total.count} 笔）`}
            </GroupHeader>
            <MenuGroup>
              {groups.map((group) => {
                const entry = group.entries[0]!;
                if (group.kind === 'single') {
                  const grant = (entry.points ?? 0) > 0;
                  const title = creditLabels[entry.creditSource ?? ''] ?? typeNames[entry.type];
                  return (
                    <div key={group.key} className="ledger-row-old">
                      {grant ? (
                        <IconTile icon="wechat/add" tint="green" size="md" />
                      ) : (
                        <IconTile icon="wechat/note" tint="orange" size="md" />
                      )}
                      <span className="ledger-text">
                        <span>{title}</span>
                        <small>
                          {entry.note && entry.note !== title ? (
                            entry.note
                          ) : (
                            <>
                              剩余 <PointsValue value={entry.balanceAfterPoints} />
                            </>
                          )}
                        </small>
                      </span>
                      <b className={`tabular ${grant ? 'income' : ''}`}>
                        {signedPoints(entry.points)}
                      </b>
                    </div>
                  );
                }
                const who = group.characterId ? (names[group.characterId] ?? '角色') : '未关联角色';
                const body = (
                  <>
                    {group.characterId ? (
                      <CharacterAvatar id={group.characterId} size={40} radius={4} />
                    ) : (
                      <IconTile icon="wechat/grid" tint="blue" size="md" />
                    )}
                    <span className="ledger-text">
                      <span>
                        {who} · {spendCategoryName(group.category)}
                      </span>
                      <small>
                        {hasMoreThatDay ? '已显示' : '共'} {group.entries.length} 次消耗
                      </small>
                    </span>
                    <b className="tabular">{signedPoints(group.points)}</b>
                  </>
                );
                return (
                  <div key={group.key} className="ledger-row-old">
                    {body}
                  </div>
                );
              })}
            </MenuGroup>
          </section>
        );
      })}
      {!remote.loading && !entries.length && !remote.error && (
        <EmptyState icon="wechat/note" title="还没有积分变动" />
      )}
      {remote.error && (
        <p role="alert" className="notice-bar">
          {remote.error}{' '}
          <button type="button" onClick={remote.refresh}>
            重试
          </button>
        </p>
      )}
      {remote.data?.nextCursor && !remote.error && (
        <div className="pager-row">
          <button
            disabled={remote.loading}
            onClick={() => {
              if (!remote.data?.nextCursor) return;
              setEarlier({ ...remote.data, items: entries });
              setCursor(remote.data.nextCursor);
            }}
          >
            查看更多
          </button>
        </div>
      )}
      {remote.loading && !remote.data && (
        <p className="hint page-note" role="status">
          正在读取积分记录…
        </p>
      )}
    </>
  );
}

export function LedgerPage() {
  const [filter, setFilter] = useState<LedgerFilter>('all');
  return (
    <main className="ledger-page">
      <NavBar title="积分明细" fallback="/wallet" />
      <TextTabs<typeof filter>
        items={[
          { value: 'all' as const, label: '全部' },
          { value: 'spend' as const, label: '消耗' },
          { value: 'topup' as const, label: '增加' },
        ]}
        value={filter}
        onChange={setFilter}
        right="单位：积分"
      />
      <LedgerRows key={JSON.stringify([api.ownerKey(), filter])} filter={filter} />
    </main>
  );
}

// ---------- 价目表（6.5） ----------

export { multiplierText } from './points.js';

export function PricesPage() {
  const models = useRemote(ModelAccessEndpoints.listModels);
  const items = (models.data?.items ?? []).filter(isUserPriceModel);
  // 2026-10-30 用户定：私密模型不再展示给用户，价目表只列聊天模型，不再分私密模式模型一节。
  const chat = items.filter((m) => !m.capabilities.includes('adult_content'));
  const section = (title: string, list: ModelInfo[]) =>
    list.length > 0 && (
      <>
        <GroupHeader>{title}</GroupHeader>
        <MenuGroup>
          {list.map((model) => (
            <MenuRow
              key={model.modelKey}
              label={model.displayName}
              subtitle={
                <>
                  <ModelPriceLine model={model} />
                  {model.available ? '' : ' · 暂不可用'}
                </>
              }
              chevron={false}
            />
          ))}
        </MenuGroup>
      </>
    );
  return (
    <main>
      <NavBar title="AI 模型价格" fallback="/wallet" />
      {section('聊天模型', chat)}
      {chat.some((model) => model.scenarios?.includes('voice_call')) && (
        <p className="hint page-note">
          通话为每分钟估算；实际按语音识别、文本和合成用量结算，不按固定分钟价扣费。
        </p>
      )}
      {models.error && (
        <p role="alert" className="notice-bar">
          {models.error}
        </p>
      )}
    </main>
  );
}
