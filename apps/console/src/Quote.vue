<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue';
import { entity, listOf, asText, type Row } from './ops';
import { num, explain } from './presentation';
import { useRuntime } from './runtime';
import Glyph from './Glyph.vue';
import VendorMark from './VendorMark.vue';
import { catalogReference, exactQuote } from './model-assist';
const props = defineProps<{
  draft: Row;
  catalog: Row[];
  catalogState: 'loading' | 'ready' | 'failed';
  creating: boolean;
  selectedKey?: string;
}>();
const browsing = ref(false);
const catalogQuery = ref('');
const catalogModels = computed(() =>
  props.catalog.filter(
    (r) =>
      r.upstreamModelId &&
      r.modelKey !== 'voice/cascade-call' &&
      !r.deletedAt &&
      [r.displayName, r.vendorName, r.modelKey, r.upstreamModelId]
        .join(' ')
        .toLowerCase()
        .includes(catalogQuery.value.toLowerCase().trim()),
  ),
);
const reference = computed(() =>
  catalogReference(props.catalog, asText(props.draft, 'upstreamModelId').trim(), props.selectedKey),
);
const duplicate = computed(() => props.creating && reference.value.row);
const pendingCatalog = computed(() => props.creating && props.catalogState === 'loading');
const missingCatalog = computed(() => props.creating && props.catalogState === 'failed');
const needsVendor = computed(
  () =>
    props.creating &&
    (missingCatalog.value || reference.value.count > 0) &&
    !asText(props.draft, 'vendorName').trim(),
);
const quoteBlocked = computed(() => pendingCatalog.value || needsVendor.value);
const emit = defineEmits<{
  fill: [key: string, value: Row];
  pick: [id: string, catalogKey?: string];
}>();
const { backend } = useRuntime();
const source = ref<Row | null>(null),
  error = ref(''),
  busy = ref(false),
  models = ref<Row[]>([]),
  query = ref('');
const key = computed(() =>
  JSON.stringify([
    props.draft.upstreamModelId,
    props.draft.vendorName,
    props.draft.upstreamId,
    quoteBlocked.value,
    props.selectedKey,
  ]),
);
const amounts = computed(() => entity(source.value?.priceCny));
function use(field: 'rates' | 'costRates') {
  const a = amounts.value;
  if (typeof a.input !== 'number' || typeof a.output !== 'number') return;
  const data: Row = { input: a.input, output: a.output };
  if (typeof a.cacheRead === 'number') data.cache = a.cacheRead;
  if (typeof a.cacheWrite === 'number') data.cacheWrite5m = a.cacheWrite;
  emit('fill', field, data);
}
let probe: AbortController | undefined;
let autoTimer: number | undefined;
function reset() {
  window.clearTimeout(autoTimer);
  probe?.abort();
  busy.value = false;
  source.value = null;
  error.value = '';
}
watch(
  key,
  () => {
    reset();
    if (!quoteBlocked.value && asText(props.draft, 'upstreamModelId').trim().length >= 2)
      autoTimer = window.setTimeout(() => void fetchInfo('rates'), 400);
  },
  { immediate: true, flush: 'sync' },
);
watch(
  () => props.draft.upstreamId,
  () => {
    models.value = [];
  },
);
onBeforeUnmount(reset);
async function fetchInfo(mode: 'models' | 'rates') {
  if (mode === 'rates' && quoteBlocked.value) return;
  reset();
  const c = new AbortController();
  probe = c;
  busy.value = true;
  try {
    const isMap = mode === 'models';
    const result = entity(
      isMap
        ? await backend.send('listUpstreamModels', {
            params: { upstreamId: props.draft.upstreamId },
            signal: c.signal,
          })
        : await backend.send('lookupModelsDev', {
            body: {
              items: [
                { name: props.draft.upstreamModelId, vendor: props.draft.vendorName || undefined },
              ],
            },
            signal: c.signal,
          }),
    );
    if (c.signal.aborted) return;
    const rows = listOf(result.items);
    if (isMap) {
      models.value = rows;
      if (!rows.length) error.value = '此上游没有返回模型名。';
    } else if (!rows[0]?.match || rows[0].name !== props.draft.upstreamModelId)
      error.value = '未找到唯一参考价，请核对厂商和上游模型名。';
    else source.value = entity(rows[0].match);
  } catch (e) {
    if (!c.signal.aborted) error.value = explain(e);
  } finally {
    if (!c.signal.aborted) busy.value = false;
  }
}
function select(v: string, catalogKey?: string) {
  browsing.value = false;
  catalogQuery.value = '';
  emit('pick', v, catalogKey);
  models.value = [];
  query.value = '';
}
const conflicts = computed(
  () => props.creating && props.catalog.some((r) => r.modelKey === props.draft.modelKey),
);
const found = computed(() =>
  models.value
    .filter((x) => asText(x, 'id').toLowerCase().includes(query.value.toLowerCase()))
    .slice(0, 100),
);
</script>
<template>
  <div class="quote">
    <small v-if="creating" class="caption"
      >选择或输入上游模型名，可自动补齐厂商和名称。手动填写的内容会保留。</small
    >
    <span v-if="conflicts" class="field-error" role="alert"
      >模型标识已存在，请改用不同的标识，或回目录配置已有模型。</span
    >
    <div class="inline-options">
      <button
        v-if="creating && catalog.length"
        type="button"
        class="btn"
        :aria-expanded="browsing"
        @click="browsing = !browsing"
      >
        <Glyph name="Boxes" :size="16" />从已有型号选择
      </button>
      <button
        type="button"
        class="btn"
        :disabled="!draft.upstreamId || busy"
        @click="fetchInfo('models')"
      >
        <Glyph name="Server" />获取上游列表</button
      ><button
        type="button"
        class="btn"
        :disabled="!draft.upstreamModelId || quoteBlocked || busy"
        @click="fetchInfo('rates')"
      >
        <Glyph name="Search" />查询参考价
      </button>
    </div>
    <div v-if="creating && browsing" class="quote-models">
      <input
        v-model="catalogQuery"
        type="search"
        aria-label="查找已有型号"
        placeholder="搜索厂商、型号或上游名称"
      />
      <div>
        <button
          v-for="m in catalogModels"
          :key="String(m.modelKey)"
          type="button"
          @click="select(String(m.upstreamModelId), String(m.modelKey))"
        >
          <VendorMark :model="m" compact />
          <span class="value-lines"
            ><span>{{ m.displayName }}</span
            ><small>{{ m.vendorName }} · {{ m.upstreamModelId }}</small></span
          >
        </button>
        <small v-if="!catalogModels.length">没有找到。可输入新的上游模型名。</small>
      </div>
    </div>
    <small v-if="pendingCatalog && draft.upstreamModelId" role="status" class="caption"
      >正在核对已有型号…</small
    >
    <small v-else-if="missingCatalog" role="status" class="caption"
      >目录读取失败，请手填模型信息，指定厂商后可查参考价。</small
    >
    <small v-else-if="needsVendor" class="caption" role="status">{{
      duplicate
        ? '请先选择厂商或输入英文厂商名，再查询参考价。'
        : '有多个同名型号，请从已有型号中选择，或指定厂商。'
    }}</small>
    <small v-if="duplicate && !draft.modelKey" class="caption"
      >已有「{{
        duplicate.displayName
      }}」。要增加备用线路，请在原模型的「线路与限制」配置。若要另建模型，请另填标识。</small
    >
    <div v-if="models.length && !browsing" class="quote-models">
      <input
        v-model="query"
        type="search"
        aria-label="搜索上游模型"
        placeholder="搜索并填入模型名"
      />
      <div>
        <button v-for="m in found" :key="String(m.id)" type="button" @click="select(String(m.id))">
          <VendorMark compact :model="{ modelKey: m.id }" />
          {{ m.id }}
        </button>
      </div>
    </div>
    <span v-if="busy" class="caption" role="status">正在查询…</span>
    <span v-else-if="error" class="caption">{{ error }}</span>
    <div v-if="source" class="quote-result">
      <div class="identity">
        <VendorMark
          compact
          :model="{ vendorName: source.providerName, modelKey: source.modelId }"
        />
        <strong>{{ source.providerName }} · {{ source.name || source.modelId }}</strong>
        <small v-if="source.modelId !== draft.upstreamModelId"
          >参考型号 {{ source.modelId }}，不更改实际调用名</small
        >
        <small
          >{{ exactQuote(asText(draft, 'vendorName'), source) ? '精确匹配' : '请核对候选' }} · 元 /
          百万令牌</small
        >
      </div>
      <div class="inline-options">
        输入 {{ num(amounts.input) }}　输出 {{ num(amounts.output) }}　缓存
        {{ num(amounts.cacheRead) }}
      </div>
      <div class="inline-options">
        <button
          type="button"
          class="tlink"
          :disabled="amounts.input == null || amounts.output == null"
          @click="use('rates')"
        >
          填入售价</button
        ><button
          type="button"
          class="tlink"
          :disabled="amounts.input == null || amounts.output == null"
          @click="use('costRates')"
        >
          填入采购价
        </button>
      </div>
    </div>
  </div>
</template>
