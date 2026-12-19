<script setup lang="ts">
import { computed } from 'vue';
import { type Op, type Row, entity, asText } from './ops';
import { actor, choice, fen, fieldValue, formatTime, num } from './presentation';

const props = defineProps<{
  op: Op;
  subject: Row;
  draft: Row;
  userId: string;
  payer: Row | null;
  plan?: Row | undefined;
  amountDue: string | null;
  recipient: string;
  sample: boolean;
}>();
const user = computed(() => entity(props.payer?.user));
const previousExpiry = computed(() => entity(user.value.membership).expiresAt);
const ignore = computed(() => props.op === 'matchReceipt' && props.draft.orderId === null);
const deduct = computed(() => props.op === 'adjustBalance' && props.draft.direction === 'deduct');
const expiry = computed(() => props.op === 'changeMembership' && props.draft.expiresAt === null);
const balance = computed(() => fieldValue(entity(props.payer?.account), 'balancePoints'));
const summary = computed(() => {
  const { op, subject, draft } = props;
  switch (op) {
    case 'adjustBalance':
      return {
        title: deduct.value ? '扣减积分' : '增加积分',
        value: (deduct.value ? '−' : '+') + num(draft.points) + ' 积分',
      };
    case 'createOrder':
      return {
        title: choice('planId', draft.planId) + (draft.useFirstPrice ? ' · 首购价' : ' · 原价'),
        value: props.amountDue,
      };
    case 'changeMembership':
      return {
        title: '直接调整会期',
        value: expiry.value ? '取消会期' : formatTime(draft.expiresAt, true),
      };
    default:
      return {
        title:
          choice('channel', subject.channel) +
          ' · ' +
          (ignore.value ? '忽略到账' : op === 'manualReceipt' ? '补登入账' : '关联订单'),
        value: fen(subject.amountFen),
      };
  }
});
const note = computed(() => {
  switch (props.op) {
    case 'adjustBalance':
      return '调整会记入账户流水。';
    case 'createOrder':
      return '将叠加会期，并一次性发放赠送积分。';
    case 'changeMembership':
      return '这次调整不生成付费订单。';
    case 'matchReceipt':
      return ignore.value
        ? '此次忽略不退款，也不会给用户入账。'
        : '确认后将入账，请核实付款人和订单。';
    default:
      return '仅在已收款且没有对应到账记录时补登。';
  }
});
</script>
<template>
  <section class="review bill-review" aria-label="核对本次操作">
    <div class="bill-head" :class="{ debit: deduct || expiry || ignore }">
      <div>
        <strong>{{ summary.title }}</strong
        ><span v-if="sample" class="tag wait">本地体验</span>
      </div>
      <b>{{ summary.value }}</b>
      <small v-if="op === 'adjustBalance' && typeof balance === 'number'"
        >当前余额 {{ num(balance) }} 积分</small
      >
      <small v-if="op === 'createOrder' && plan"
        >会期 {{ plan.months }} 个月 · 另赠 {{ num(plan.bonusPoints) }} 积分</small
      >
      <small v-if="op === 'changeMembership'"
        >原到期时间 {{ previousExpiry ? formatTime(previousExpiry, true) : '无' }}</small
      >
      <small v-if="op === 'matchReceipt'"
        >到账时间 {{ formatTime(subject.observedAt, true) }}</small
      >
    </div>
    <dl>
      <div v-if="payer">
        <dt>用户</dt>
        <dd>
          <strong>{{ actor(user) }}</strong> <span>@{{ user.username }}</span>
        </dd>
      </div>
      <div v-if="recipient && !ignore">
        <dt>入账用户</dt>
        <dd>
          <strong>{{ recipient }}</strong>
        </dd>
      </div>
      <div v-if="!ignore && userId">
        <dt>用户编号</dt>
        <dd class="ref">{{ userId }}</dd>
      </div>
      <div v-if="op === 'manualReceipt'">
        <dt>购买内容</dt>
        <dd>{{ subject.title }}</dd>
      </div>
      <div v-if="draft.orderId">
        <dt>订单编号</dt>
        <dd class="ref">{{ draft.orderId }}</dd>
      </div>
      <div v-if="op === 'matchReceipt'">
        <dt>到账编号</dt>
        <dd class="ref">{{ subject.id }}</dd>
      </div>
      <div v-if="op === 'manualReceipt'">
        <dt>收款凭据</dt>
        <dd class="ref">{{ asText(draft, 'receiptReference') }}</dd>
      </div>
      <div v-if="draft.reason || draft.note">
        <dt>{{ draft.reason ? '原因' : '备注' }}</dt>
        <dd>{{ draft.reason || draft.note }}</dd>
      </div>
    </dl>
    <p>{{ note }}</p>
  </section>
</template>
<style scoped>
.bill-review {
  overflow-wrap: anywhere;
  line-height: 1.55;
}
.bill-head {
  padding: 16px 18px;
  border-radius: 12px;
  background: var(--highlight);
}
.bill-head > div {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.bill-head b {
  font-size: clamp(21px, 4vw, 26px);
  line-height: 1.25;
  letter-spacing: -0.02em;
  color: var(--green);
  display: block;
  margin: 6px 0 2px;
}
.bill-head.debit b {
  color: var(--danger);
}
.bill-head small,
.bill-review dd span {
  color: var(--gray);
  font-size: 13px;
}
.bill-review dl {
  margin: 8px 0 0;
}
.bill-review dl > div {
  display: grid;
  grid-template-columns: minmax(4em, 21%) minmax(0, 1fr);
  gap: 10px;
  padding: 11px 1px;
  border-bottom: 1px solid var(--line2);
  align-items: baseline;
}
.bill-review dt {
  font-size: 13px;
  color: var(--gray);
}
.bill-review dd {
  margin: 0;
  white-space: pre-wrap;
}
.bill-review dd.ref {
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.bill-review p {
  font-size: 13px;
  color: var(--gray);
  margin: 13px 0 0;
}
@media (max-width: 480px) {
  .bill-head {
    padding: 12px 14px;
  }
  .bill-review dl > div {
    padding: 9px 1px;
  }
}
</style>
