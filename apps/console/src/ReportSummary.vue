<script setup lang="ts">
import { computed } from 'vue';
import { asText, entity, listOf, textOf, type Op, type Row } from './ops';
import { choice, formatTime, money, num, percent, redact } from './presentation';
import { readableURL } from './details';
import Glyph from './Glyph.vue';
const props = defineProps<{ id: Op; report: Row; source: Row }>();
const arena = computed(() => props.id === 'getLeaderboardStatus');
const budget = computed(() => props.id === 'getPlatformSummary');
const snapshot = computed(() => (arena.value ? entity(props.report.snapshot) : props.report));
const sourceInfo = computed(() =>
  props.report.source ? entity(props.report.source) : props.source,
);
const lastGood = computed(() => asText(snapshot.value, 'fetchedAt'));
const problem = computed(() => !!props.report.lastError || props.report.lastOutcome === 'failed');
const status = computed(() => {
  if (problem.value) return '同步失败';
  if (!lastGood.value) return '暂无有效数据';
  if (arena.value && props.report.lastOutcome)
    return choice('lastOutcome', props.report.lastOutcome);
  return '有可用数据';
});
const link = computed(() => readableURL(snapshot.value.sourceUrl || sourceInfo.value.url));
const count = computed(
  () => listOf(props.report.matched).length + listOf(props.report.unmatched).length,
);
const remaining = computed(() => {
  const { todayCostMicros: cost, dailyCapMicros: cap } = props.report;
  return typeof cost === 'number' && typeof cap === 'number' && cap > 0 ? cost / cap : null;
});
</script>
<template>
  <section class="panel setting-card source-info">
    <header>
      <h2>{{ arena ? '自动同步概况' : budget ? '当前预算' : '参考报价库' }}</h2>
      <span v-if="!budget" class="tag" :class="problem ? 'bad' : lastGood ? 'good' : 'quiet'">{{
        status
      }}</span>
      <span
        v-else-if="remaining != null"
        class="tag"
        :class="remaining >= 1 ? 'bad' : remaining >= 0.8 ? 'wait' : 'good'"
        >今日已用 {{ percent(remaining) }}</span
      >
    </header>
    <div v-if="problem" class="notice warn" role="status">
      <Glyph name="CircleAlert" />
      <span
        >{{ lastGood ? '仍在使用上次成功的数据。' : '暂无可用数据。'
        }}{{ redact(textOf(report.lastError)) }}</span
      >
    </div>
    <div class="major">
      <template v-if="arena">
        <div>
          <small>有效榜单条目</small><b>{{ num(snapshot.entries) }}</b>
        </div>
        <div>
          <small>站内已匹配</small
          ><b
            >{{ num(listOf(report.matched).length)
            }}<span> / {{ num(report.eligibleCount ?? count) }}</span></b
          >
        </div>
        <div>
          <small>数据日期</small
          ><b>{{ textOf(snapshot.publishedAt || sourceInfo.asOf).slice(0, 10) || '—' }}</b>
        </div>
      </template>
      <template v-else-if="budget">
        <div>
          <small>今日成本</small><b>{{ money(report.todayCostMicros) }}</b>
        </div>
        <div>
          <small>日预算</small><b>{{ money(report.dailyCapMicros) }}</b>
        </div>
        <div>
          <small>平台账户余额</small><b>{{ money(report.platformAccountBalanceMicros) }}</b>
        </div>
      </template>
      <template v-else>
        <div>
          <small>收录模型</small><b>{{ num(report.modelCount) }}</b>
        </div>
        <div>
          <small>厂商数量</small><b>{{ num(report.providerCount) }}</b>
        </div>
        <div>
          <small>美元兑人民币</small><b>{{ num(report.usdCnyRate, 6) }}</b>
        </div>
      </template>
    </div>
    <div v-if="!budget" class="source-meta">
      <a v-if="link" class="tlink" :href="link" target="_blank" rel="noopener noreferrer"
        >{{ arena ? sourceInfo.label || 'Arena 原榜' : 'models.dev'
        }}<Glyph name="ArrowUpRight" :size="14"
      /></a>
      <span
        ><span>最近尝试</span
        >{{ report.lastAttemptAt ? formatTime(report.lastAttemptAt, true) : '暂无' }}</span
      >
      <span
        ><span>{{ arena ? '有效榜单抓取于' : '最近更新' }}</span
        >{{ lastGood ? formatTime(lastGood, true) : '暂无' }}</span
      >
    </div>
    <div v-if="arena && snapshot.totalRows != null" class="caption source-note">
      来源共 {{ num(snapshot.totalRows) }} 行<span v-if="snapshot.method">
        · {{ choice('method', snapshot.method) }}</span
      >
    </div>
  </section>
  <h2 v-if="budget" class="detail-heading">各上游近 30 天成本</h2>
</template>
<style scoped>
.major {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  padding: 13px 0 4px;
  gap: 20px;
}
.major > div + div {
  border-left: 1px solid var(--line);
  padding-left: clamp(18px, 3vw, 38px);
}
.major small {
  display: block;
  font-size: 13px;
  color: var(--muted);
}
.major b {
  display: block;
  font-size: clamp(19px, 1.9vw, 26px);
  font-weight: 600;
  letter-spacing: -0.55px;
  margin-top: 6px;
  overflow-wrap: anywhere;
  line-height: 1.3;
}
.major b span {
  font-weight: 500;
  color: var(--muted);
  font-size: 16px;
}
.source-meta {
  display: flex;
  align-items: center;
  gap: 9px 24px;
  flex-wrap: wrap;
  color: var(--gray);
  font-size: 13px;
  margin: 18px 0 0;
}
.source-meta span span {
  color: var(--muted);
  margin-right: 8px;
}
.source-meta > a {
  margin-right: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: normal;
  overflow-wrap: anywhere;
}
.source-meta > a svg {
  flex: none;
}
.detail-heading {
  margin: 26px 0 14px;
}
.source-note {
  margin-top: 9px;
}
@media (max-width: 720px) {
  .major {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 15px;
  }
  .major > div:nth-child(3) {
    grid-column: 1/-1;
    display: flex;
    gap: 12px;
    align-items: center;
    border: none;
    padding-left: 0;
    justify-content: space-between;
  }
  .major > div:nth-child(3) b {
    margin: 0;
    font-size: 16px;
  }
  .source-meta {
    display: grid;
    font-size: 12px;
    border-top: 1px solid var(--line);
    padding-top: 14px;
    margin-top: 12px;
  }
  .source-meta > span {
    display: flex;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 3px;
  }
  .source-meta > a {
    order: 3;
  }
}
</style>
