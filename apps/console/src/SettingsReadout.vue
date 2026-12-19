<script setup lang="ts">
import { computed } from 'vue';
import { entity, listOf, textOf, type Op, type Row } from './ops';
import { choice, format, formatTime, label, num, fen, money } from './presentation';
import { safeImage } from './attachments';
import { useRuntime } from './runtime';
import { modelForm } from './model-scenarios';
import Glyph from './Glyph.vue';
import Facts from './Facts.vue';

const props = defineProps<{ id: Op; data: Row }>();
const { jump } = useRuntime();
const heading: Partial<Record<Op, string>> = {
  plans: '在售方案',
  getRechargeOptions: '充值金额与积分',
  collectionSettings: '扫码收款',
  getFamiliarityStages: '好感度阶段',
  memory: '记忆容量对比',
  getGatewayLimits: '请求与故障保护',
  getRequestRules: '角色制作额度',
  getPostpaidSettings: '先用后付',
  ecosystem: '每日唤醒',
  publicSettings: '公开动态检索',
  getScenarioSettings: '场景分配',
  getDisplayMultiplierSettings: '展示价格的参照模型',
};
const dataEnabled = computed(() =>
  props.id === 'collectionSettings'
    ? props.data.enabled && props.data.cutoverConfirmed
    : props.id === 'getRequestRules'
      ? props.data.enabled
      : props.id === 'publicSettings'
        ? props.data.autoSearchEnabled
        : undefined,
);
const keys = ['residentLimit', 'libraryLimit', 'retrieveLimit', 'summaryDays', 'recallDays'];
const modelGroups = ['recommended', 'internal', 'fixed'];
const assignments = computed(() => modelForm('updateScenarioSettings', props.data));
const actions = computed(() =>
  Array.isArray(props.data.disabledActions) ? props.data.disabledActions : [],
);
const fields = computed(() => Object.entries(props.data));
const stages = computed(() => (Array.isArray(props.data.thresholds) ? props.data.thresholds : []));
const pointName = (i: number) =>
  Array.isArray(props.data.stageNames) ? textOf(props.data.stageNames[i]) : '';
const freq = (value: unknown) => num(entity(value).min) + ' – ' + num(entity(value).max);
const hour = (n: unknown) => (typeof n === 'number' ? String(n).padStart(2, '0') + ':00' : '—');
const limits = [
  {
    icon: 'Users',
    title: '单个用户',
    a: 'perUserConcurrency',
    b: 'perUserRpm',
    unitA: '并发请求',
    unitB: '每分钟请求',
  },
  {
    icon: 'Shield',
    title: '上游自动暂停',
    a: 'failureThreshold',
    b: 'cooldownSeconds',
    unitA: '连续失败次数',
    unitB: '冷却秒数',
  },
  {
    icon: 'Search',
    title: '每日搜索次数',
    a: 'searchCandidatesPerUserDay',
    b: 'searchCandidatesGlobalDay',
    unitA: '每位用户',
    unitB: '全站',
  },
];
const limit = (k: string) =>
  props.data[k] === null && ['perUserConcurrency', 'perUserRpm'].includes(k)
    ? '不限'
    : num(props.data[k]);
const qr = ['wechatQr', 'alipayQr'];
</script>
<template>
  <header>
    <h2>{{ heading[id] || '当前配置' }}</h2>
    <span v-if="dataEnabled !== undefined" class="tag" :class="dataEnabled ? 'good' : 'quiet'">{{
      dataEnabled ? '已启用' : '未启用'
    }}</span>
    <small v-else-if="data.updatedAt" class="muted"
      >上次修改 {{ formatTime(data.updatedAt, true) }}</small
    >
    <span v-else-if="id === 'getRechargeOptions'" class="caption"
      >1 元 = {{ num(data.pointsPerYuan) }} 积分</span
    >
    <button v-else-if="id === 'getGatewayLimits'" class="tlink" @click="jump('listUpstreams')">
      查看上游账号 <Glyph name="ArrowUpRight" :size="15" />
    </button>
  </header>
  <template v-if="id === 'getGatewayLimits'">
    <div class="limits">
      <section v-for="g of limits" :key="g.a">
        <h3>
          <span><Glyph :name="g.icon" :size="19" /></span>{{ g.title }}
        </h3>
        <div>
          <div>
            <small>{{ g.unitA }}</small
            ><strong>{{ limit(g.a) }}</strong>
          </div>
          <div>
            <small>{{ g.unitB }}</small
            ><strong>{{ limit(g.b) }}</strong>
          </div>
        </div>
      </section>
    </div>
    <p class="caption">上游账号达到连续失败次数后会暂停，冷却结束后再试。</p>
  </template>
  <template v-else-if="id === 'plans'">
    <div class="plans">
      <div v-for="tier in listOf(data.plans)" :key="String(tier.planId)">
        <h3>{{ tier.name || choice('planId', tier.planId) }} · {{ num(tier.months) }} 个月</h3>
        <b>{{ fen(tier.priceFen) }}</b
        ><small>首购 {{ fen(tier.firstPriceFen) }} · 赠 {{ num(tier.bonusPoints) }} 积分</small>
      </div>
    </div>
    <Facts :data="data" :omit="['plans', 'contactHint']" />
  </template>
  <template v-else-if="id === 'getRechargeOptions'">
    <div class="matrix">
      <div class="matrix-row head"><span>档位</span><span>支付金额</span><span>到账积分</span></div>
      <div class="matrix-row" v-for="t in listOf(data.tiers)" :key="String(t.tierId)">
        <span>{{ t.tierId }}</span
        ><span>{{ money(t.priceMicros) }}</span
        ><strong>{{ num(t.points) }}</strong>
      </div>
    </div>
  </template>
  <template v-else-if="id === 'collectionSettings'">
    <div class="received-codes">
      <details v-for="(k, i) in qr" :key="k">
        <summary>
          <Glyph name="QrCode" :size="23" /><span
            >{{ i ? '支付宝' : '微信' }}收款码<small>{{
              !data[k] ? '未配置' : '展开查看'
            }}</small></span
          >
        </summary>
        <img v-if="safeImage(data[k])" :src="safeImage(data[k])" :alt="label(k)" />
        <p v-else class="caption">{{ data[k] ? '图片无法预览' : '请在编辑配置里上传收款码。' }}</p>
      </details>
    </div>
    <div class="infoline">
      <span>切换收款账户</span><span>{{ data.cutoverConfirmed ? '已确认隔离' : '尚未确认' }}</span>
    </div>
  </template>
  <template v-else-if="id === 'memory'">
    <div class="matrix">
      <div class="matrix-row head">
        <span>使用范围</span><span>免费用户</span><span>PRO+ 会员</span>
      </div>
      <div v-for="k of keys" :key="k" class="matrix-row">
        <span>{{ label(k) }}</span
        ><span>{{ num(entity(data.free)[k]) }}</span
        ><strong>{{ num(entity(data.proPlus)[k]) }}</strong>
      </div>
    </div>
    <Facts :data="data" :omit="['free', 'proPlus', 'updatedAt']" />
  </template>
  <template v-else-if="id === 'getFamiliarityStages'">
    <div class="stages">
      <div v-for="(n, i) in stages" :key="i">
        <div>
          <span>{{ i + 1 }}</span
          ><strong>{{ pointName(i) }}</strong>
        </div>
        <div class="track">
          <i :style="{ width: (Number(n) * 100) / Math.max(1, Number(stages.at(-1))) + '%' }" />
        </div>
        <span>{{ num(n) }} 点</span>
      </div>
    </div>
    <p class="caption">
      每级按累计点数计算。未充值的非会员用户与未成年设定角色最高到第
      {{ num(data.freeCeilingLevel) }} 级。
    </p>
  </template>
  <template v-else-if="id === 'ecosystem'">
    <div class="infoline">
      <span>当地活跃时段</span
      ><b
        >{{ hour(entity(data.wakeWindow).startHour) }} –
        {{ hour(entity(data.wakeWindow).endHour) }}</b
      >
    </div>
    <div class="matrix">
      <div v-for="(pair, k) in entity(data.levels)" :key="k" class="matrix-row pair">
        <span>{{ label(String(k)) }}</span
        ><strong>{{ freq(pair) }} 次 / 天</strong>
      </div>
    </div>
    <div class="infoline"><span>判断模型</span><b>跟随角色当前聊天模型</b></div>
    <div class="infoline">
      <span>单次判断输出上限</span><b>{{ num(data.decisionMaxOutputTokens) }} tokens</b>
    </div>
    <div class="infoline">
      <span>停用动作</span
      ><span>{{
        actions.length ? actions.map((v) => choice('actionKey', v)).join('、') : '无'
      }}</span>
    </div>
  </template>
  <template v-else-if="id === 'getScenarioSettings'">
    <section v-for="g in modelGroups" :key="g" class="group-lines">
      <h3>{{ label(g) }}</h3>
      <div v-if="!Object.keys(entity(assignments[g])).length" class="caption">尚未指定</div>
      <div class="matrix-row pair" v-for="(v, k) in entity(assignments[g])" :key="k">
        <span>{{ label(String(k)) }}</span
        ><button v-if="v" class="tlink" @click="jump('modelPage', { q: textOf(v) })">
          {{ v }}<Glyph name="ArrowUpRight" :size="14" /></button
        ><span v-else>未指定</span>
      </div>
    </section>
  </template>
  <template v-else-if="id === 'getDisplayMultiplierSettings'">
    <button
      v-if="data.baseModelKey"
      class="tlink link-model"
      @click="jump('modelPage', { q: textOf(data.baseModelKey) })"
    >
      <Glyph name="Boxes" />{{ data.baseModelKey }}<Glyph name="ArrowUpRight" />
    </button>
    <p v-else class="caption">尚未指定基准模型</p>
  </template>
  <template v-else>
    <div
      class="matrix-row pair"
      v-for="[k, v] in fields.filter(
        ([k]) => !['updatedAt', 'autoSearchEnabled', 'enabled'].includes(k),
      )"
      :key="k"
    >
      <span>{{ label(k) }}</span
      ><strong>{{ format(k, v, true) }}</strong>
    </div>
  </template>
</template>
<style scoped>
.matrix {
  margin: 16px 0;
  border: 1px solid var(--line);
  border-radius: 11px;
  overflow: hidden;
}
.matrix-row {
  display: grid;
  grid-template-columns: minmax(0, 1.1fr) repeat(2, minmax(0, 1fr));
  align-items: center;
  gap: 12px;
  text-align: right;
  padding: 14px 16px;
  line-height: 1.5;
}
.matrix-row + .matrix-row {
  border-top: 1px solid var(--line2);
}
.matrix-row > span:first-child {
  text-align: left;
  color: var(--gray);
}
.matrix-row.head {
  background: var(--soft);
  color: var(--gray);
  font-size: 13px;
}
.matrix-row strong {
  font-weight: 600;
}
.matrix-row.pair {
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 2fr);
  padding-inline: 0;
}
.matrix .matrix-row.pair {
  padding-inline: 16px;
}
.matrix-row > * {
  overflow-wrap: anywhere;
  min-width: 0;
}
.matrix-row .tlink {
  white-space: normal;
  text-align: right;
  justify-self: end;
}
.group-lines {
  padding: 14px 0 2px;
}
.group-lines h3 {
  color: var(--fg);
  padding-bottom: 5px;
  font-size: 15px;
}
.link-model {
  font-size: 18px;
  margin: 20px 0 8px;
  overflow-wrap: anywhere;
  white-space: normal;
}
.limits {
  display: grid;
  gap: 14px;
  grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr));
  padding: 12px 0 16px;
}
.limits section {
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 18px;
}
.limits h3 {
  display: flex;
  gap: 10px;
  align-items: center;
  font-size: 15px;
}
.limits h3 span {
  display: grid;
  place-items: center;
  background: var(--tint);
  color: var(--green);
  width: 36px;
  height: 36px;
  border-radius: 11px;
}
.limits section:nth-child(2) h3 span {
  background: var(--blue-bg);
  color: var(--blue);
}
.limits section:nth-child(3) h3 span {
  background: var(--lilac-bg);
  color: var(--lilac);
}
.limits section > div {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin: 20px 0 0;
}
.limits small {
  display: block;
  color: var(--muted);
  font-size: 13px;
}
.limits strong {
  display: block;
  margin-top: 5px;
  font-weight: 600;
  font-size: 23px;
  letter-spacing: -0.5px;
  overflow-wrap: anywhere;
}
.received-codes {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(230px, 100%), 1fr));
  gap: 12px;
  padding: 10px 0;
}
.received-codes details {
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 16px;
}
.received-codes summary {
  display: flex;
  gap: 14px;
  align-items: center;
  list-style: none;
}
.received-codes small {
  display: block;
  color: var(--muted);
  font-weight: 400;
}
.received-codes img {
  display: block;
  width: 175px;
  max-width: 100%;
  margin: 14px auto;
}
.stages {
  padding: 10px 0 12px;
}
.stages > div {
  display: grid;
  grid-template-columns: minmax(90px, 1fr) 2fr minmax(72px, 1fr);
  gap: 16px;
  align-items: center;
  padding: 10px 0;
  text-align: right;
}
.stages > div > div:first-child {
  display: flex;
  align-items: center;
  gap: 10px;
  text-align: left;
}
.stages > div > div > span {
  display: grid;
  place-items: center;
  background: var(--tint);
  color: var(--green);
  font-weight: 600;
  width: 26px;
  flex-shrink: 0;
  aspect-ratio: 1;
  border-radius: 50%;
}
.track {
  background: var(--soft);
  height: 7px;
  border-radius: 4px;
  overflow: hidden;
}
.track i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--green);
}
@media (max-width: 600px) {
  .matrix-row,
  .matrix .matrix-row.pair {
    font-size: 13px;
    padding: 12px 10px;
    gap: 6px;
  }
  .limits section {
    padding: 14px;
  }
  .limits section > div {
    margin-top: 12px;
  }
  .limits strong {
    font-size: 20px;
  }
  .stages > div {
    gap: 8px;
    font-size: 13px;
  }
}
</style>
