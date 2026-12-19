<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { whenVisible } from './freshness';
import { useRuntime } from './runtime';
import { asText, entity, listOf, type Op, type Row, type RequestData } from './ops';
import { num, money, formatTime, percent, explain, brief } from './presentation';
import { range, dayInChina } from './time';
import Trend from './Trend.vue';
import Glyph from './Glyph.vue';
const { backend, jump } = useRuntime();
const total = shallowRef<Record<string, Row>>({}),
  fail = ref<string[]>([]),
  busy = ref(true),
  stamp = ref(''),
  days = ref(7),
  metric = ref('calls');
const eligibleAlerts = computed(() => num(total.value.alerts?.openCount));
const tabs = [
  ['calls', '调用量'],
  ['chargedPoints', '消耗积分'],
  ['costMicros', '采购成本'],
  ['failedCalls', '失败调用'],
] as const;
let request: AbortController | undefined;
const prompt = [
  {
    name: '到账待核',
    id: 'receipts',
    filters: { status: 'review' },
    icon: 'Receipt',
    tone: 'sand',
  },
  { name: '用户工单', id: 'tickets', filters: { status: 'open' }, icon: 'Headset', tone: 'blue' },
  {
    name: '制卡申请',
    id: 'requests',
    filters: { status: 'pending' },
    icon: 'Smile',
    tone: 'lilac',
  },
  {
    name: '广场举报',
    id: 'listReports',
    filters: { status: 'pending' },
    icon: 'Flag',
    tone: 'rose',
  },
  { name: '注销未完成', id: 'listPendingDeletions', filters: {}, icon: 'Archive', tone: 'grey' },
] as const;
const quick = [
  ['userPage', 'Users', '查找用户'],
  ['modelPage', 'Boxes', '模型目录'],
  ['listUpstreams', 'Server', '上游账号'],
  ['directory', 'Shapes', '角色管理'],
  ['listAnnouncements', 'Megaphone', '发布公告'],
  ['issues', 'Activity', '客户端异常'],
] as const;
function shown(key: string, prop: string) {
  return num(total.value[key]?.[prop]);
}
const counts = computed(() => {
  const r = total.value;
  return [
    r.payment ? listOf(r.payment.items).length + (r.payment.nextCursor ? ' +' : '') : '—',
    shown('work', 'openCount'),
    shown('apply', 'pendingCount'),
    shown('report', 'total'),
    shown('deletion', 'total'),
  ];
});
const series = computed(() => {
  const map = new Map(
    listOf(total.value.graph?.rows).map((row) => [
      Array.isArray(row.keys) ? String(row.keys[0]).slice(0, 10) : '',
      row,
    ]),
  );
  return Array.from({ length: days.value }, (_, i) => {
    let date = dayInChina(1 + i - days.value);
    const row = map.get(date);
    return {
      date,
      ...row,
      chargedPoints: row?.chargedPoints ?? Number(row?.chargedMicros || 0) / 10000,
    };
  });
});
const sums = computed(() => entity(total.value.graph?.totals));
const modelNames = computed(
  () =>
    new Map(
      listOf(total.value.directory?.items).map((row) => [
        asText(row, 'modelKey'),
        asText(row, 'displayName'),
      ]),
    ),
);
function category(row: Row) {
  return Array.isArray(row.keys) && typeof row.keys[0] === 'string' ? row.keys[0] : '';
}
function modelName(row: Row) {
  const id = category(row);
  return modelNames.value.get(id) || id.split('/').at(-1) || '未标记';
}
const fraction = computed(() => {
  const x = total.value.wallet;
  if (
    typeof x?.dailyCapMicros !== 'number' ||
    x.dailyCapMicros <= 0 ||
    typeof x.todayCostMicros !== 'number'
  )
    return null;
  return Math.max(0, x.todayCostMicros / x.dailyCapMicros);
});
function summaryAmount(value: unknown) {
  if (typeof value !== 'number' || Math.abs(value) < 10000) return money(value);
  return (
    '¥ ' +
    (value / 1000000).toLocaleString('zh-CN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  );
}
const hot = computed(() =>
  listOf(total.value.rank?.rows)
    .sort((a, b) => Number(b.calls) - Number(a.calls))
    .slice(0, 5),
);
const rates = computed(() => {
  let x = entity(total.value.today?.totals);
  return Number(x.calls) > 0 ? percent(1 - Number(x.failedCalls) / Number(x.calls)) : '—';
});
const alerts = computed(() => listOf(total.value.alerts?.items).slice(0, 4));
const pageNow = computed(() =>
  new Intl.DateTimeFormat('zh-CN', {
    month: 'long',
    day: 'numeric',
    weekday: 'long',
    timeZone: 'Asia/Shanghai',
  }).format(new Date()),
);
async function load(graphOnly = false) {
  request?.abort();
  const ctrl = new AbortController();
  request = ctrl;
  busy.value = true;
  const now = Date.now(),
    period = range(days.value, now),
    problems: string[] = [];
  const jobs: [string, Op, RequestData?][] = [
    [
      'graph',
      'usageSummary',
      { body: { filter: period, groupBy: ['day'], limit: days.value, sort: 'key_asc' } },
    ],
    ['rank', 'usageSummary', { body: { filter: period, groupBy: ['model'], limit: 1000 } }],
  ];
  if (!graphOnly || !stamp.value)
    jobs.push(
      ['directory', 'modelLabels'],
      ['account', 'overview', { query: { view: 'counts' } }],
      ['wallet', 'getPlatformSummary'],
      ['today', 'usageOverview', { body: range(1, now) }],
      ['payment', 'receipts', { query: { limit: 30, status: 'review' } }],
      ['apply', 'requests', { query: { status: 'pending', limit: 1 } }],
      ['work', 'tickets', { query: { status: 'open', limit: 1 } }],
      ['report', 'pendingReportCount'],
      ['deletion', 'pendingDeletionCount'],
      ['tasks', 'modelTaskOverview', { body: { filter: range(1, now) } }],
      ['alerts', 'listAdminAlerts', { query: { status: 'open', view: 'actionable', limit: 4 } }],
    );
  const next: Record<string, Row> = { ...total.value };
  if (graphOnly && stamp.value && fail.value.length) problems.push(...fail.value);
  const queue = [...jobs];
  const worker = async () => {
    let job;
    while (!ctrl.signal.aborted && (job = queue.shift())) {
      const [k, id, input] = job;
      try {
        next[k] = entity(await backend.send(id, { ...input, signal: ctrl.signal }));
      } catch (e) {
        if (!ctrl.signal.aborted) {
          delete next[k];
          if (k !== 'directory') problems.push(explain(e));
        }
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  if (ctrl.signal.aborted) return;
  total.value = next;
  fail.value = [...new Set(problems)];
  busy.value = false;
  if (!graphOnly) stamp.value = new Date().toISOString();
}
function period(n: number) {
  days.value = n;
  load(true);
}
if (!backend.sample)
  whenVisible(
    () => load(),
    () => busy.value,
    60000,
  );
onMounted(() => void load());
onBeforeUnmount(() => request?.abort());
</script>
<template>
  <div class="desk">
    <div class="titleline">
      <div>
        <h1>工作台</h1>
        <span class="subline"
          >{{ pageNow }}<i />{{
            stamp ? '更新于 ' + formatTime(stamp).split(' ').at(-1) : '正在同步'
          }}</span
        >
      </div>
      <div class="toolgroup">
        <button class="btn" :disabled="busy" @click="load()">
          <Glyph name="RefreshCw" :class="{ spin: busy }" :size="15" />刷新</button
        ><button class="primary" @click="jump('tickets', { status: 'open' })">
          <Glyph name="Inbox" />处理工单
        </button>
      </div>
    </div>
    <div v-if="fail.length" class="notice warn" role="status">
      <Glyph name="CircleAlert" />部分数据未能读取，{{ fail[0] }}
      <button class="tlink" @click="load()">重试</button>
    </div>
    <section class="metrics panel" aria-label="运营指标" :aria-busy="busy">
      <button @click="jump('userPage')">
        <div><Glyph name="Users" />注册用户<Glyph name="ArrowUpRight" :size="14" /></div>
        <b>{{ shown('account', 'totalUsers') }}</b
        ><small
          >PRO+ 会员 <strong>{{ shown('account', 'proPlusUsers') }}</strong> · 不含注销中</small
        >
      </button>
      <button @click="jump('userPage', { group: 'expiring' })">
        <div><Glyph name="Clock" />七天内到期<Glyph name="ArrowUpRight" :size="14" /></div>
        <b>{{ shown('account', 'expiringSoonCount') }}</b
        ><small>查看会员名单</small>
      </button>
      <button @click="jump('listUsageRecords', { filter: range(1) })">
        <div><Glyph name="Activity" />今日调用<Glyph name="ArrowUpRight" :size="14" /></div>
        <b>{{ num(entity(total.today?.totals).calls) }}</b
        ><small
          >成功率 <strong class="ink">{{ rates }}</strong></small
        >
      </button>
      <button @click="jump('getPlatformSummary')">
        <div><Glyph name="Wallet" />今日成本<Glyph name="ArrowUpRight" :size="14" /></div>
        <b :title="money(total.wallet?.todayCostMicros)">{{
          summaryAmount(total.wallet?.todayCostMicros)
        }}</b
        ><small class="budget"
          >日预算 {{ summaryAmount(total.wallet?.dailyCapMicros)
          }}<span
            v-if="fraction != null"
            :aria-label="'已用 ' + percent(fraction)"
            class="budget-track"
            :class="{ warning: fraction >= 0.8, exhausted: fraction >= 1 }"
            :title="'已用 ' + percent(fraction)"
            ><i :style="{ width: Math.min(100, fraction * 100) + '%' }" /></span
        ></small>
      </button>
    </section>
    <div class="dashgrid">
      <section class="panel chart-card">
        <header>
          <h2>用量趋势</h2>
          <div class="segmented">
            <button
              v-for="k in [7, 14, 30]"
              :key="k"
              :aria-pressed="days === k"
              :disabled="busy"
              @click="period(k)"
            >
              {{ k }} 天
            </button>
          </div>
        </header>
        <div class="metric-select">
          <select v-model="metric" aria-label="趋势指标">
            <option v-for="[v, t] of tabs" :key="v" :value="v">{{ t }}</option></select
          ><strong>{{
            metric === 'costMicros'
              ? summaryAmount(sums.costMicros)
              : num(
                  metric === 'chargedPoints' &&
                    sums.chargedPoints === undefined &&
                    sums.chargedMicros !== undefined
                    ? Number(sums.chargedMicros) / 10000
                    : sums[metric],
                )
          }}</strong>
        </div>
        <Trend
          v-if="total.graph && listOf(total.graph.rows).length && !busy"
          :points="series"
          :metric="metric"
        />
        <div v-else class="empty chart-space">
          {{ busy ? '正在读取趋势…' : total.graph ? '所选日期还没有用量' : '趋势暂时不可用' }}
        </div>
      </section>
      <section class="panel pending">
        <header>
          <h2>待处理</h2>
          <span class="subline">当前队列</span>
        </header>
        <button v-for="(p, i) of prompt" :key="p.id" @click="jump(p.id, p.filters)">
          <span class="symbol" :class="p.tone"><Glyph :name="p.icon" :size="18" /></span>{{ p.name
          }}<strong>{{ counts[i] }}</strong
          ><Glyph name="ChevronRight" :size="16" />
        </button>
      </section>
      <section class="panel ranking">
        <header>
          <h2>模型调用</h2>
          <button
            class="tlink rescue"
            @click="jump('listModelTasks', { filter: { ...range(1), rescued: true } })"
          >
            今日备用成功 {{ shown('tasks', 'rescued') }}
            <Glyph name="ArrowUpRight" :size="14" /></button
          ><button
            class="tlink"
            @click="jump('usageSummary', { filter: range(days), groupBy: ['model'] })"
          >
            用量分析 <Glyph name="ArrowUpRight" :size="15" />
          </button>
        </header>
        <div class="rankline head">
          <span>模型 · 近 {{ days }} 天</span><span>调用量</span><span>成功率</span
          ><span>成本</span>
        </div>
        <div v-if="!hot.length" class="empty">
          {{ busy ? '正在读取…' : total.rank ? '暂无调用记录' : '暂时无法读取' }}
        </div>
        <button
          v-for="(q, i) in hot"
          :key="String(q.keys)"
          class="rankline"
          :title="category(q) + ' · ' + money(q.costMicros)"
          @click="jump('listUsageRecords', { filter: { ...range(days), modelKeys: q.keys } })"
        >
          <span
            ><i>{{ i + 1 }}</i
            ><span>{{ modelName(q) }}</span></span
          ><span><small class="mobile-caption">调用量 </small>{{ num(q.calls) }}</span
          ><span
            ><small class="mobile-caption">成功率 </small
            >{{ q.calls ? percent(1 - Number(q.failedCalls) / Number(q.calls)) : '—' }}</span
          ><span>{{ summaryAmount(q.costMicros) }}</span>
        </button>
        <p v-if="total.rank?.truncated" class="fine">仅统计已返回的模型</p>
      </section>
      <section class="panel pulse">
        <header>
          <h2>
            运行提醒 <small v-if="eligibleAlerts !== '—'">{{ eligibleAlerts }}</small>
          </h2>
          <button
            class="tlink"
            @click="jump('listAdminAlerts', { status: 'all', view: undefined })"
          >
            查看全部 <Glyph name="ArrowUpRight" :size="15" />
          </button>
        </header>
        <div v-if="!alerts.length" class="empty">
          <Glyph :name="total.alerts ? 'CircleCheck' : 'CloudOff'" :size="24" />{{
            busy ? '正在读取…' : total.alerts ? '暂时没有待处理提醒' : '暂时无法读取'
          }}
        </div>
        <button
          v-for="x in alerts"
          :key="String(x.alertId)"
          class="alert-row"
          @click="jump('listAdminAlerts', { status: 'open', view: 'actionable' })"
        >
          <i :class="{ red: x.severity === 'critical' }" /><span
            >{{ brief(asText(x, 'summary'), 45)
            }}<small>{{ formatTime(x.lastRaisedAt) }}　{{ num(x.occurrences) }} 次</small></span
          >
        </button>
      </section>
    </div>
    <section class="quick">
      <h2>常用操作</h2>
      <div>
        <button v-for="[id, icon, n] in quick" :key="id" @click="jump(id)">
          <Glyph :name="icon" />{{ n }}
        </button>
      </div>
    </section>
  </div>
</template>
