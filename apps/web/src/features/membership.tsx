/*
 * 3.17 会员 v5（docs/refactor/16-membership-v5.md §3、§5、§6）：PRO+ 价格与权益对照页。
 * - 会员报价与扫码收款分别确认，查不到支付方式时保留权益和报价。
 * - 权益对照是星野式两列 Free / PRO+ 逐行打勾。
 * - 总经理 10-19 明确：不放任何诱导开通的文案（不渲染「还差 N」「立即开通享…」之类），只如实列出两档区别。
 * - 记忆数字读批 B 的记忆分档参数（MemoryTierEndpoints.plans，后台「系统 › 记忆分档」可调）；读不到时按 16 号 §5.3 默认显示。
 * - 10-25（会员 v6）：角色制作免费次数不再「终身 + 每周」叠加——免费用户终身 N 次、PRO+ 每周 N 次，
 *   数字都读 RoleRequestEndpoints.getConfig（后台「制作申请 › 价格与开关」）；用完后按 pointsCost 积分/次。
 * - 10-25（会员 v6.1）：按总经理要求只改显示——去掉「需积分」小标签和表格下方两段规则说明；
 *   积分计费、免费次数、试用与会员权限都没变。
 */
import { useState } from 'react';
import {
  MembershipEndpoints,
  ScanPaymentEndpoints,
  MembershipOfferEndpoints,
  MemoryTierEndpoints,
  RoleRequestEndpoints,
  type MembershipPlan,
  type MemoryTierLimits,
} from '@weiban/contracts';
import { useRemote } from '../data/use-remote.js';
import { MenuGroup, MenuRow, NavBar } from './shell-kit.js';
import { ScanCheckout, paymentBlocker } from './scan-checkout.js';
import { formatPoints } from './points.js';

const yuan = (fen: number) => String(fen / 100);

function dateText(iso: string) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 记忆分档默认值（16 号 §5.3），接口读不到时用。 */
const DEFAULT_FREE: MemoryTierLimits = {
  residentLimit: 3,
  libraryLimit: 30,
  summaryDays: 7,
  retrieveLimit: 3,
  recallDays: 7,
};
const DEFAULT_PRO: MemoryTierLimits = {
  residentLimit: 16,
  libraryLimit: null,
  summaryDays: null,
  retrieveLimit: 8,
  recallDays: null,
};
const days = (n: number | null, all: string) => (n === null ? all : `最近 ${n} 天`);

type Cell = string | boolean;
interface Row {
  label: string;
  free: Cell;
  pro: Cell;
}

function CellView({ value }: { value: Cell }) {
  if (value === true)
    return (
      <span className="benefit-yes" aria-label="有">
        ✓
      </span>
    );
  if (value === false)
    return (
      <span className="benefit-no" aria-label="无">
        —
      </span>
    );
  return (
    <span className="benefit-text">
      {value.split(' / ').map((line) => (
        <span key={line} className="benefit-line">
          {line}
        </span>
      ))}
    </span>
  );
}

export function MembershipPage() {
  const scan = useRemote(ScanPaymentEndpoints.options, { networkOnly: true });
  const blocker = paymentBlocker(scan);
  const offer = useRemote(MembershipOfferEndpoints.getOffer, { networkOnly: true });
  const membership = useRemote(MembershipEndpoints.get);
  const roleConfig = useRemote(RoleRequestEndpoints.getConfig);
  const tiers = useRemote(MemoryTierEndpoints.plans);
  const mf = tiers.data?.free ?? DEFAULT_FREE;
  const mp = tiers.data?.proPlus ?? DEFAULT_PRO;
  const [picked, setPicked] = useState<{ plan: MembershipPlan; price: number } | null>(null);
  const data = offer.data;
  const member = data?.membership ?? membership.data;
  const pro = member?.tier === 'pro_plus';
  const rc = roleConfig.data;
  const life = rc?.lifetimeFreeCount ?? 3;
  const weekly = rc?.proPlusWeeklyFreeCount ?? 3;

  const rows: Row[] = [
    { label: '角色聊天', free: true, pro: true },
    { label: '群聊', free: false, pro: true },
    { label: '语音通话', free: true, pro: true },
    { label: '切换模型', free: true, pro: true },
    {
      label: '常驻重要事实',
      free: `${mf.residentLimit} 条`,
      pro: `${mp.residentLimit} 条`,
    },
    {
      label: '重要事实库 /角色',
      free: mf.libraryLimit === null ? '不限' : `${mf.libraryLimit} 条`,
      pro: mp.libraryLimit === null ? '全部已存条目' : `${mp.libraryLimit} 条`,
    },
    {
      label: '历史往事回顾',
      free: days(mf.summaryDays, '全部'),
      pro: days(mp.summaryDays, '不限时间范围'),
    },
    {
      label: '每次补充相关事实',
      free: `${mf.retrieveLimit} 条`,
      pro: `${mp.retrieveLimit} 条`,
    },
    { label: '角色生态', free: false, pro: true },
    { label: '好感度加成', free: false, pro: true },
    // 3.25（G1-7）：从未充值且非会员的账号，好感度最高到「亲密好友」；充值或开通会员后解除。
    { label: '好感度最高阶段', free: '亲密好友', pro: '伴侣' },
    {
      // 10-25（会员 v6）：免费列就是终身 N 次；PRO+ 只看本周 N 次，不再叠加终身次数。
      label: '角色制作',
      free: `${life} 次`,
      pro: `每周 ${weekly} 次`,
    },
  ];

  return (
    <main className="membership-page">
      <NavBar title="PRO+ 会员" fallback="/me" />
      <section className="membership-status">
        <strong>
          {!member
            ? membership.loading || offer.loading
              ? '正在查询会员状态…'
              : '暂时无法确认会员状态'
            : pro
              ? 'PRO+ 会员'
              : '免费用户'}
        </strong>
        <p>
          {pro && member?.expiresAt ? (
            `有效期至 ${dateText(member.expiresAt)}`
          ) : (
            <>
              <span className="phrase">所有 AI 回复按积分计费，</span>
              <span className="phrase">开通即送积分</span>
            </>
          )}
        </p>
      </section>

      <p className="recharge-section">PRO+ 价格</p>
      <div className="recharge-tiers">
        {data?.plans.map((plan) => {
          const first =
            (data.firstPurchaseAvailableByPlan?.[plan.planId] ?? data.firstPurchaseAvailable) &&
            plan.firstPriceFen < plan.priceFen;
          return (
            <button
              key={plan.planId}
              type="button"
              className="recharge-tier"
              disabled={!!blocker || !!offer.error || offer.loading}
              onClick={() => setPicked({ plan, price: first ? plan.firstPriceFen : plan.priceFen })}
            >
              <span className="recharge-points">
                <b>{plan.name}</b>
                <small>送 {formatPoints(plan.bonusPoints)} 积分</small>
              </span>
              <span className="membership-price">
                <span className="recharge-price">
                  ¥{yuan(first ? plan.firstPriceFen : plan.priceFen)}
                </span>
                {first && <s className="hint">¥{yuan(plan.priceFen)}</s>}
                {first && <small className="hint">每档首购价</small>}
              </span>
            </button>
          );
        })}
      </div>
      {(blocker || offer.error) && (
        <div className="notice-bar" role="status">
          {offer.error ? '暂时无法读取会员价格' : blocker}
          {!scan.loading && !offer.loading && (
            <button
              type="button"
              className="notice-bar-action"
              onClick={() => {
                scan.refresh();
                offer.refresh();
                membership.refresh();
              }}
            >
              重试
            </button>
          )}
        </div>
      )}
      <p className="hint page-note membership-notes">
        <span>会员可叠加续期。</span>
        <span>赠送积分开通即到账，</span>
        <span>会员到期后仍可使用。</span>
        <span>扣费时优先使用赠送积分。</span>
      </p>

      <p className="recharge-section">权益对照</p>
      <div className="benefit-table" role="table" aria-label="免费与 PRO+ 权益对照">
        <div className="benefit-row benefit-head" role="row">
          <span role="columnheader">权益</span>
          <span role="columnheader">免费</span>
          <span role="columnheader">PRO+</span>
        </div>
        {rows.map((row) => (
          <div className="benefit-row" role="row" key={row.label}>
            <span role="cell" className="benefit-label">
              {row.label}
            </span>
            <span role="cell">
              <CellView value={row.free} />
            </span>
            <span role="cell">
              <CellView value={row.pro} />
            </span>
          </div>
        ))}
      </div>

      <MenuGroup>
        <MenuRow
          to="/settings/plugins"
          label="微信与 QQ 接入"
          subtitle="公开渠道免费账号也能绑定，聊天按积分计费"
        />
      </MenuGroup>
      {roleConfig.error && (
        <p role="alert" className="notice-bar">
          {roleConfig.error}
        </p>
      )}
      {picked && (
        <ScanCheckout
          purchase={{ kind: 'membership', planId: picked.plan.planId }}
          summary={`PRO+ ${picked.plan.name} · ¥${yuan(picked.price)}`}
          onClose={() => {
            setPicked(null);
            offer.refresh();
            membership.refresh();
          }}
        />
      )}
    </main>
  );
}
