<script setup lang="ts">
import { ref, computed, onBeforeUnmount, onMounted } from 'vue';
import { type Row, entity, listOf, asText } from './ops';
import { money, num, choice, explain, downloadTable } from './presentation';
import { margin } from './pricing';
import { useRuntime } from './runtime';
import Layer from './Layer.vue';
import Glyph from './Glyph.vue';
import VendorMark from './VendorMark.vue';
const props = defineProps<{ price: Row }>();
defineEmits<{ close: [] }>();
const { backend } = useRuntime(),
  ctrl = new AbortController();
const items = listOf(props.price.items),
  models = ref<Row[]>([]),
  problem = ref(''),
  loading = ref(true),
  term = ref(''),
  mode = ref('all'),
  page = ref(1);
const index = computed(() => new Map(models.value.map((x) => [x.modelKey, x])));
const data = computed(() => {
  const rows = items.map((x) => {
    const m = index.value.get(x.modelKey),
      extra = margin(x.priceMicros, x.costMicros);
    const band = entity(x.band);
    return {
      displayName: m?.displayName || x.modelKey,
      modelKey: x.modelKey,
      enabled: m?.enabled,
      unit: choice('unit', x.unit),
      band: band.name ? band.name + ' ' + String(band.start) + '–' + String(band.end) : '全天',
      priceMicros: x.priceMicros,
      costMicros: x.costMicros,
      pointsPerReply: m?.pointsPerReply,
      displayMultiplier: m?.displayMultiplier,
      priceToCost: extra.ratio,
      ...extra,
    };
  });
  const priced = new Set(rows.map((x) => x.modelKey));
  for (const m of models.value)
    if (m.enabled && !priced.has(m.modelKey))
      rows.push({
        displayName: m.displayName,
        modelKey: m.modelKey,
        enabled: true,
        unit: '未定价',
        band: '—',
        priceMicros: undefined,
        costMicros: undefined,
        displayMultiplier: m.displayMultiplier,
        pointsPerReply: undefined,
        difference: '未定价',
        rate: '—',
        ratio: '—',
        tone: 'wait',
        priceToCost: '—',
      });
  return rows;
});
const filtered = computed(() =>
  data.value.filter(
    (x) =>
      (!term.value ||
        [x.displayName, x.modelKey, x.unit]
          .join(' ')
          .toLowerCase()
          .includes(term.value.toLowerCase())) &&
      (mode.value === 'all' ||
        (mode.value === 'missing' && x.priceMicros === undefined) ||
        (mode.value === 'loss' && x.tone === 'bad') ||
        (mode.value === 'free' && x.costMicros === 0)),
  ),
);
const visible = computed(() => filtered.value.slice((page.value - 1) * 40, page.value * 40));
async function refresh() {
  problem.value = '';
  loading.value = true;
  try {
    const result = entity(await backend.send('listModels', { signal: ctrl.signal }));
    models.value = listOf(result.items);
    if (listOf(result.issues).length) problem.value = '部分模型数据格式异常，已显示可校验部分。';
  } catch (e) {
    if (!ctrl.signal.aborted) problem.value = explain(e);
  } finally {
    loading.value = false;
  }
}
function download() {
  downloadTable(
    '价目表-' + asText(props.price, 'versionLabel'),
    [
      'displayName',
      'modelKey',
      'unit',
      'band',
      'priceMicros',
      'costMicros',
      'priceToCost',
      'difference',
      'rateDifference',
      'pointsPerReply',
      'displayMultiplier',
    ],
    filtered.value.map((x) => ({ ...x, rateDifference: x.rate })),
  );
}
onMounted(refresh);
onBeforeUnmount(() => ctrl.abort());
</script>
<template>
  <Layer size="xl" title="售价与成本" :hint="asText(price, 'versionLabel')" @close="$emit('close')">
    <div class="grid-tools edge">
      <label class="search-input"
        ><Glyph name="Search" /><input
          type="search"
          v-model.trim="term"
          placeholder="模型或计价单位"
          aria-label="按模型或单位查找"
          @input="page = 1" /></label
      ><select v-model="mode" aria-label="价差状态" @change="page = 1">
        <option value="all">全部明细</option>
        <option value="loss">低于采购价</option>
        <option value="missing">已启用但缺价</option>
        <option value="free">零成本</option>
      </select>
      <div class="flex-space" />
      <button class="btn" :disabled="!filtered.length" @click="download">
        <Glyph name="Download" />导出
      </button>
    </div>
    <p class="fine">
      逐项对比此版本相同单位、相同时段的售价和采购价。每条估算与展示倍率取自当前目录，不代表本草稿生效后的金额。
    </p>
    <div v-if="problem" class="notice warn">
      {{ problem }} <button class="tlink" @click="refresh">重试</button>
    </div>
    <div class="price-table">
      <div v-if="loading" class="empty">读取模型口径…</div>
      <div v-else-if="!visible.length" class="empty">没有符合条件的明细</div>
      <template v-else
        ><article v-for="(x, i) in visible" :key="i" class="price-row">
          <div class="data-value">
            <VendorMark compact :model="index.get(x.modelKey) ?? x" />
            <span>
              <b>{{ x.displayName }}</b
              ><small>{{ x.unit }} · {{ x.band }}</small>
            </span>
          </div>
          <div>
            <small>售价 / 成本</small>{{ money(x.priceMicros) }} / {{ money(x.costMicros) }}
          </div>
          <div>
            <small>单价差</small><span class="tag" :class="x.tone">{{ x.difference }}</span>
          </div>
          <div><small>每 1 元成本差价</small>{{ x.rate }}</div>
          <div>
            <small>每条积分 / 倍率</small>{{ num(x.pointsPerReply) }} /
            {{ num(x.displayMultiplier) }}
          </div>
        </article></template
      >
    </div>
    <template #footer
      ><span class="caption">{{ filtered.length }} 条明细</span><span class="flex-space" /><button
        class="btn"
        :disabled="page === 1"
        @click="page--"
      >
        上一页</button
      ><button class="btn" :disabled="page * 40 >= filtered.length" @click="page++">下一页</button
      ><button class="primary" @click="$emit('close')">完成</button></template
    >
  </Layer>
</template>
