<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onBeforeUnmount, watch } from 'vue';
import { asText, entity, listOf, type Row } from './ops';
import { explain, brief } from './presentation';
import { validate, editSeed } from './schema';
import { modelWrite } from './pricing';
import { parseOffers, quoteImport, importData, discardSuggestion, type Offer } from './imports';
import { useRuntime } from './runtime';
import Layer from './Layer.vue';
import VendorMark from './VendorMark.vue';
import { vendorOptions } from './model-assist';
import VendorInput from './VendorInput.vue';
import Glyph from './Glyph.vue';
const emit = defineEmits<{ done: []; dirty: [v: boolean]; close: [] }>();
const { backend } = useRuntime();
const rows = ref<Offer[]>([]),
  upstreams = ref<Row[]>([]),
  known = ref<string[]>([]),
  upstream = ref(''),
  error = ref(''),
  phase = ref<'list' | 'verify' | 'saving' | 'done'>('list'),
  pending = ref(true),
  at = ref(0),
  offset = ref(0),
  ready = ref(false);
const ac = new AbortController();
const existing = computed(() => new Set(known.value));
const chosen = computed(() => rows.value.filter((x) => x.checked && !x.done));
const updates = computed(() => chosen.value.filter((x) => existing.value.has(x.key)));
const missingPrice = (o: Offer) => o.retail.cache == null || (!!o.cost && o.cost.cache == null);
const incomplete = computed(() => chosen.value.filter(missingPrice));
function showIncomplete() {
  const first = incomplete.value[0];
  if (!first) return;
  offset.value = Math.max(0, Math.floor(rows.value.indexOf(first) / 20) * 20);
  nextTick(() => {
    const row = document.querySelector<HTMLDetailsElement>(
      '.import-row[data-index="' + first.index + '"]',
    );
    if (!row) return;
    row.open = true;
    row.scrollIntoView({ block: 'start' });
    row.querySelector<HTMLInputElement>('[aria-invalid=true]')?.focus({ preventScroll: true });
  });
}
function template() {
  const example = {
    models: [
      {
        vendor: 'example',
        model: 'example-chat',
        retail_prices_cny_per_mtok: { input: 6, output: 12, cache: 0.8 },
        supplier_lowest_prices_cny_per_mtok: { input: 3, output: 6, cache: 0.4 },
      },
    ],
  };
  const link = document.createElement('a');
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(example, null, 2)], { type: 'application/json' }),
  );
  link.href = url;
  link.download = '模型导入示例.json';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const overview = computed(() =>
  phase.value === 'list' ? rows.value : generated.value.map((item) => item.o),
);
const view = computed(() => overview.value.slice(offset.value, offset.value + 20));
const generated = ref<{ o: Offer; data: Row }[]>([]);
function close() {
  if (
    phase.value === 'saving' ||
    (rows.value.length && phase.value !== 'done' && !confirm('放弃这次导入预览吗？'))
  )
    return;
  emit('close');
}
const timeBands = ref<string[]>([]),
  acknowledge = ref(false);
function flag(o: Offer) {
  discardSuggestion(o);
}
const vendors = ref(vendorOptions([]));
async function init() {
  try {
    const [a, b] = await Promise.all([
      backend.send('listUpstreams', { signal: ac.signal }),
      backend.send('listCatalog', { signal: ac.signal }),
    ]);
    upstreams.value = listOf(entity(a).items).filter((r) => !r.deletedAt);
    known.value = listOf(entity(b).items).map((x) => asText(x, 'modelKey'));
    vendors.value = vendorOptions(listOf(entity(b).items));
    ready.value = true;
  } catch (e) {
    error.value = explain(e);
  } finally {
    pending.value = false;
  }
}
async function resolvePrices(items: Offer[]) {
  pending.value = true;
  for (let i = 0; i < items.length; i += 150) {
    if (ac.signal.aborted) return;
    const batch = items.slice(i, i + 150);
    try {
      const result = entity(
        await backend.send('lookupModelsDev', {
          body: { items: batch.map((o) => ({ name: o.upstreamName, vendor: o.vendor })) },
          signal: ac.signal,
        }),
      );
      const matches = listOf(result.items);
      for (const [j, o] of batch.entries()) {
        const hit = matches[j];
        if (o.match) {
          const checked = o.checked;
          discardSuggestion(o);
          o.checked = checked;
        }
        if (!hit || hit.name !== o.upstreamName || !hit.match) {
          o.hint = '未匹配，请手动核价';
          continue;
        }
        const candidate = entity(hit.match);
        if (!candidate.exact || Number(candidate.alternatives || 0) > 0 || o.verify) {
          o.hint =
            '候选 · ' +
            asText(candidate, 'providerName') +
            ' / ' +
            asText(candidate, 'modelId') +
            '，请核对后再采用';
          o.match = candidate;
        } else quoteImport(o, candidate);
      }
    } catch {
      for (const o of batch) o.hint = '参考价不可用，请核对';
    }
  }
  pending.value = false;
}
async function upload(event: Event) {
  const el = event.target as HTMLInputElement,
    file = el.files?.[0];
  el.value = '';
  if (!file) return;
  if (file.size > 6000000) {
    error.value = '文件超过 6 MB，请分批导入。';
    return;
  }
  try {
    rows.value = parseOffers(await file.text());
    error.value = '';
    offset.value = 0;
    await resolvePrices(rows.value);
  } catch (e) {
    error.value = e instanceof SyntaxError ? '请选择有效的模型 JSON 文件。' : explain(e);
  }
}
async function prepare() {
  if (!chosen.value.length || pending.value) return;
  if (incomplete.value.length) return showIncomplete();
  pending.value = true;
  error.value = '';
  timeBands.value = [];
  acknowledge.value = false;
  const plan = [];
  const seen = new Set<string>();
  try {
    for (const o of chosen.value) {
      if (ac.signal.aborted) return;
      if (seen.has(o.key)) throw Error('文件内模型编号重复，请核对 ' + o.key);
      seen.add(o.key);
      if (!o.name.trim() || !o.upstreamName.trim() || !o.vendor.trim())
        throw Error('请补齐第 ' + o.index + ' 项的名称');
      const old = existing.value.has(o.key)
        ? entity(
            await backend.send('modelDetail', { params: { modelKey: o.key }, signal: ac.signal }),
          )
        : undefined;
      if (!old && !upstream.value) throw Error('请选择新模型的上游。');
      if (old && !old.catalogRevision) throw Error('模型版本不明确，请先刷新目录。');
      const draft = importData(o, upstream.value, old);
      const data = modelWrite(draft, old ? editSeed('upsertModel', old) : {}, !old);
      if (old?.hasTimeBands && (data.rates || data.costRates || data.serviceRates))
        timeBands.value.push(o.key);
      const errors = validate('upsertModel', { params: { modelKey: o.key }, body: data });
      if (Object.keys(errors).length)
        throw Error('第 ' + o.index + ' 项 · ' + Object.values(errors)[0]);
      plan.push({ o, data });
    }
    generated.value = plan;
    phase.value = 'verify';
    offset.value = 0;
  } catch (e) {
    error.value = explain(e);
  } finally {
    pending.value = false;
  }
}
async function commit() {
  if (phase.value !== 'verify' || (timeBands.value.length && !acknowledge.value)) return;
  phase.value = 'saving';
  at.value = 0;
  for (const item of generated.value) {
    if (ac.signal.aborted) break;
    try {
      await backend.send('upsertModel', {
        params: { modelKey: item.o.key },
        body: item.data,
        signal: ac.signal,
      });
      item.o.done = true;
      item.o.info = '已保存';
    } catch (e) {
      item.o.error = explain(e, true);
      error.value = '已在第 ' + item.o.index + ' 项停止，请核对目录后再处理剩余记录。';
      break;
    }
    at.value++;
  }
  if (at.value < generated.value.length) {
    for (const item of generated.value.slice(at.value + 1)) item.o.info = '未执行';
    offset.value = Math.floor(at.value / 20) * 20;
  } else offset.value = 0;
  phase.value = 'done';
  emit('done');
}
watch(
  () => rows.value.length > 0 && phase.value !== 'done',
  (v) => emit('dirty', v),
);
onMounted(init);
onBeforeUnmount(() => {
  ac.abort();
  emit('dirty', false);
});
</script>
<template>
  <Layer size="xl" title="批量导入模型" :busy="phase === 'saving'" @close="close">
    <p class="notice neutral">
      沿用模型 JSON
      文件。新增模型默认停用，已有模型保留线路和启用状态，仅更新核对过的定价和目录信息。价格单位为元
      / 百万令牌。
    </p>
    <div class="notice bad" role="alert" v-if="error">{{ error }}</div>
    <div v-if="phase === 'list'" class="grid-tools">
      <button type="button" class="tlink" @click="template">
        下载模板 <Glyph name="Download" :size="15" />
      </button>
      <label class="btn"
        ><Glyph name="Upload" />选择 JSON 文件<input
          class="sr"
          type="file"
          accept=".json"
          :disabled="pending || !ready"
          @change="upload"
      /></label>
      <select v-model="upstream" aria-label="新模型使用的上游">
        <option value="">选择新模型上游</option>
        <option v-for="x of upstreams" :key="String(x.upstreamId)" :value="x.upstreamId">
          {{ x.name }}
        </option>
      </select>
      <button v-if="rows.length" :disabled="pending" class="btn" @click="resolvePrices(rows)">
        重查参考价
      </button>
      <span v-if="pending" class="fine">正在读取…</span>
    </div>
    <div v-if="phase === 'list' && rows.length" class="checkline">
      <input
        type="checkbox"
        :disabled="pending"
        :checked="rows.every((x) => x.checked)"
        aria-label="全选导入项"
        @change="rows.forEach((x) => (x.checked = ($event.target as HTMLInputElement).checked))"
      />全选 {{ rows.length }} 项<span class="flex-space" />选中 {{ chosen.length }} 项
    </div>
    <div v-if="phase === 'list' && !pending && incomplete.length" class="notice warn">
      {{ incomplete.length }} 个选中模型缺少缓存读取价。<button
        type="button"
        class="tlink"
        @click="showIncomplete"
      >
        定位缺项
      </button>
    </div>
    <div v-if="phase === 'verify'" class="notice warn">
      将新增 {{ chosen.length - updates.length }} 个并修改
      {{ updates.length }} 个模型。价格修改可能即时生效，请逐项核实。
    </div>
    <div v-if="phase === 'verify' && timeBands.length" class="notice bad">
      <details open>
        <summary>将覆盖 {{ timeBands.length }} 个模型的分时计价</summary>
        <div v-for="name in timeBands" :key="name">{{ name }}</div>
        <label class="checkline"
          ><input v-model="acknowledge" type="checkbox" />确认把修改的计费项替换成全天价格</label
        >
      </details>
    </div>
    <p v-if="phase === 'done' || phase === 'saving'" class="caption">
      已保存 {{ at }} / {{ generated.length }} 项<template
        v-if="phase === 'done' && at < generated.length"
      >
        · 需核对 1 · 未执行 {{ generated.length - at - 1 }}</template
      >
    </p>
    <div class="import-list">
      <details v-for="o in view" :key="o.index" :data-index="o.index" class="import-row">
        <summary>
          <input
            v-if="phase === 'list'"
            type="checkbox"
            v-model="o.checked"
            :disabled="pending"
            :aria-label="'选择 ' + o.key"
            @click.stop
          />
          <VendorMark
            compact
            :model="{ modelKey: o.key, vendorName: o.vendor, upstreamModelId: o.upstreamName }"
          />
          <span class="value-lines"
            ><b>{{ o.name }}</b
            ><small>{{ o.vendor }} · {{ brief(o.key, 42) }}</small></span
          >
          <span
            class="tag"
            :class="
              o.done ? 'good' : o.error || missingPrice(o) ? 'bad' : o.verify ? 'wait' : 'quiet'
            "
            >{{
              o.info ||
              (o.error
                ? '待核对'
                : missingPrice(o)
                  ? '缺缓存价'
                  : o.verify
                    ? '需核价'
                    : existing.has(o.key)
                      ? '更新'
                      : '新增')
            }}</span
          ><span>{{ o.retail.input }} / {{ o.retail.output }}</span
          ><Glyph name="ChevronDown" />
        </summary>
        <fieldset :disabled="phase !== 'list' || pending" class="fieldgrid">
          <label>模型键<input v-model.trim="o.key" @change="flag(o)" /></label>
          <label>显示名<input v-model.trim="o.name" @change="flag(o)" /></label>
          <div class="field">
            <label :for="'vendor-import-' + o.index">厂商</label>
            <VendorInput
              :uid="'vendor-import-' + o.index"
              :value="o.vendor"
              :values="vendors"
              :disabled="phase !== 'list' || pending"
              @change="
                (value) => {
                  o.vendor = value;
                  flag(o);
                }
              "
            />
          </div>
          <label>上游模型名<input v-model.trim="o.upstreamName" @change="flag(o)" /></label>
          <p class="expand caption">
            {{ o.hint }} {{ o.error }}
            <button
              type="button"
              v-if="o.match && o.hint.startsWith('候选')"
              class="tlink"
              @click="quoteImport(o, o.match)"
            >
              采用候选的缓存比例与能力
            </button>
          </p>
          <template v-for="(r, i) in [o.retail, o.cost]" :key="i"
            ><template v-if="r"
              ><h3 class="expand">{{ i ? '采购价' : '售价' }}</h3>
              <label
                v-for="(k, j) in [
                  'input',
                  'output',
                  'cache',
                  'cacheWrite5m',
                  'cacheWrite1h',
                ] as const"
                :key="j"
                >{{ ['输入', '输出', '缓存读取', '短缓存写入', '长缓存写入'][j]
                }}<input
                  type="number"
                  step="any"
                  min="0"
                  :aria-invalid="k === 'cache' && r[k] == null"
                  :placeholder="k === 'cache' ? '必填，元 / 百万令牌' : ''"
                  :value="r[k]"
                  @change="
                    (e) => {
                      const value = (e.target as HTMLInputElement).value;
                      Object.assign(r, { [k]: value === '' ? null : Number(value) });
                    }
                  "
              /></label>
              <button type="button" v-if="r.cache == null" class="tlink" @click="r.cache = r.input">
                缓存读取按输入价计
              </button>
            </template></template
          >
          <template v-if="!existing.has(o.key)"
            ><label>上下文上限<input v-model.number="o.context" type="number" min="1" /></label
            ><label>最大输出<input v-model.number="o.maxOutput" type="number" min="1" /></label
            ><label class="checkline"><input type="checkbox" v-model="o.vision" />支持图片</label
            ><label class="checkline"
              ><input type="checkbox" v-model="o.enabled" />导入后启用</label
            ></template
          >
        </fieldset>
      </details>
    </div>
    <div v-if="overview.length > 20" class="pager">
      <button :disabled="offset === 0" class="btn" @click="offset -= 20">上一页</button>第
      {{ offset / 20 + 1 }} 页<button
        class="btn"
        :disabled="offset + 20 >= overview.length"
        @click="offset += 20"
      >
        下一页
      </button>
    </div>
    <template #footer
      ><button
        v-if="phase === 'verify'"
        class="btn"
        @click="
          phase = 'list';
          offset = 0;
        "
      >
        返回</button
      ><button v-else class="btn" :disabled="phase === 'saving'" @click="close">
        {{ phase === 'done' ? '完成' : '取消' }}
      </button>
      <button
        v-if="phase === 'list'"
        class="primary"
        :disabled="pending || !chosen.length"
        @click="prepare"
      >
        {{ incomplete.length ? '先补齐缓存价' : '核对选中项' }}</button
      ><button
        v-if="phase === 'verify'"
        class="primary"
        :disabled="timeBands.length > 0 && !acknowledge"
        @click="commit"
      >
        确认导入 {{ chosen.length }} 项
      </button></template
    >
  </Layer>
</template>
