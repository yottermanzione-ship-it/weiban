<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue';
import { entity, listOf, asText, type Row } from './ops';
import { num, explain } from './presentation';
import { useRuntime } from './runtime';
import Glyph from './Glyph.vue';
const props = defineProps<{ draft: Row }>();
const emit = defineEmits<{ fill: [key: string, value: Row]; pick: [id: string] }>();
const { backend } = useRuntime();
const source = ref<Row | null>(null),
  error = ref(''),
  busy = ref(false),
  models = ref<Row[]>([]),
  query = ref('');
const key = computed(() =>
  [asText(props.draft, 'upstreamModelId'), asText(props.draft, 'vendorName')].join('::'),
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
function reset() {
  probe?.abort();
  busy.value = false;
  source.value = null;
  error.value = '';
}
watch(key, reset);
watch(
  () => props.draft.upstreamId,
  () => {
    models.value = [];
    reset();
  },
);
onBeforeUnmount(reset);
async function fetchInfo(mode: 'models' | 'rates') {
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
    } else if (!rows[0]?.match) error.value = '没有匹配的参考价，请核对厂商和上游模型名。';
    else source.value = entity(rows[0].match);
  } catch (e) {
    if (!c.signal.aborted) error.value = explain(e);
  } finally {
    if (!c.signal.aborted) busy.value = false;
  }
}
function select(v: string) {
  emit('pick', v);
  models.value = [];
  query.value = '';
}
const found = computed(() =>
  models.value
    .filter((x) => asText(x, 'id').toLowerCase().includes(query.value.toLowerCase()))
    .slice(0, 100),
);
</script>
<template>
  <div class="quote">
    <div class="inline-options">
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
        :disabled="!draft.upstreamModelId || busy"
        @click="fetchInfo('rates')"
      >
        <Glyph name="Search" />查询参考价
      </button>
    </div>
    <div v-if="models.length" class="quote-models">
      <input
        v-model="query"
        type="search"
        aria-label="搜索上游模型"
        placeholder="搜索并填入模型名"
      />
      <div>
        <button v-for="m in found" :key="String(m.id)" type="button" @click="select(String(m.id))">
          {{ m.id }}
        </button>
      </div>
    </div>
    <span v-if="error" class="caption">{{ error }}</span>
    <div v-if="source" class="quote-result">
      <div class="identity">
        <strong>{{ source.providerName }} · {{ source.name || source.modelId }}</strong>
        <small
          >{{ source.exact && !source.alternatives ? '精确匹配' : '请核对候选' }} · 元 /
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
