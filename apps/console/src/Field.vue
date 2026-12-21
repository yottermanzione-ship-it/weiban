<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue';
import { yuanToMicros } from '@weiban/client-core';
import { asText, entity, textOf, type Row, type Op } from './ops';
import { useRuntime } from './runtime';
import { type FieldSpec, specOf, defaultValue, textOptions, parts, nullable } from './schema';
import { hiddenField, blockedField, caption, hintFor, longText, lookupFor } from './fields';
import { availableOptions } from './model-scenarios';
import { listingLabel } from './model-listing';
import { safeImage, qrData, uploadPurpose } from './attachments';
import { choice, secret, explain, brief } from './presentation';
import { dateField, localIso } from './time';
import { margin } from './pricing';
import Glyph from './Glyph.vue';
import Lookup from './Lookup.vue';
import VendorInput from './VendorInput.vue';
import { multiplePickers, useNames } from './directory';
const props = defineProps<{
  op: Op;
  name: string;
  spec: FieldSpec;
  path: string;
  required?: boolean;
  modelValue: unknown;
  errors: Record<string, string>;
  existing?: boolean;
  readonly?: boolean;
  single?: boolean;
  indexName?: string;
  vendors?: string[];
}>();
const emit = defineEmits<{
  'update:modelValue': [v: unknown];
  invalid: [path: string, message: string];
  loading: [delta: number];
}>();
const uid = useId(),
  { backend } = useRuntime();
const f = computed(() => specOf(props.spec)),
  isArray = computed(() => f.value.type === 'array'),
  isDate = computed(() => f.value.format === 'date' || f.value.format === 'date-time');
const options = computed(() =>
  availableOptions(
    props.op,
    props.name,
    textOptions(isArray.value ? (f.value.items ?? {}) : props.spec),
  ),
);
const nested = computed(() => f.value.type === 'object' && !!f.value.properties);
const complexItems = computed(() => specOf(f.value.items ?? {}));
const arr = computed<unknown[]>(() => (Array.isArray(props.modelValue) ? props.modelValue : []));
const obj = computed(() => entity(props.modelValue));
const locked = computed(
  () => props.readonly || blockedField(props.name, props.op, !!props.existing),
);
const title = computed(() =>
  props.op === 'upsertModel' && props.path === 'body.enabled'
    ? '上架模型'
    : props.indexName || caption(props.name, props.op, props.spec),
);
const content = computed(() => textOf(props.modelValue));
const placeholder = computed(() => hintFor(props.name));
const switchable = computed(
  () =>
    f.value.type === 'boolean' &&
    ((props.required && !nullable(props.spec)) ||
      (props.path.startsWith('body.') &&
        !nullable(props.spec) &&
        typeof props.modelValue === 'boolean' &&
        props.spec.const === undefined)),
);
const simple = computed(() => !isArray.value && !nested.value);
const error = computed(() => props.errors[props.path] || message.value);
const childErrors = computed(() =>
  Object.keys(props.errors).some((k) => k.startsWith(props.path + '.')),
);
const lookup = computed(() =>
  props.single ? undefined : lookupFor(props.name, props.op, props.path),
);
const multi = computed(() =>
  isArray.value && !locked.value ? multiplePickers[props.name] : undefined,
);
const names = useNames(),
  pickedNames = ref(new Map<string, string>());
watch(
  multi,
  async (op) => {
    if (op && names && props.modelValue) {
      const map = await names(op);
      if (op === multi.value) pickedNames.value = new Map([...map, ...pickedNames.value]);
    }
  },
  { immediate: true },
);
function pushId(id: string) {
  if (id && !arr.value.includes(id)) set([...arr.value, id]);
}
const purpose = computed(() => (props.single ? '' : uploadPurpose(props.op, props.name)));
const clearing = computed(() =>
  nullable(props.spec) ? null : props.required ? defaultValue(props.spec) : undefined,
);
const money = computed(() =>
  props.name.endsWith('Fen') ? 100 : props.name.endsWith('Micros') ? 1000000 : 0,
);
const isNum = computed(() => ['number', 'integer'].includes(String(f.value.type)));
const digits = computed(() => (money.value === 100 ? 2 : money.value === 1000000 ? 6 : 0));
const raw = computed(
  () =>
    !!f.value.$ref ||
    (f.value.type === 'object' && !nested.value) ||
    (!f.value.type && !f.value.enum && !f.value.anyOf && f.value.const === undefined),
);
const message = ref(''),
  pending = ref(false);
const collapsed = ref(false);
const freeText = ref<string | null>(null);
const emptyObject = computed(() => !props.required || nullable(props.spec));
const nonEmpty = computed(() => props.modelValue !== undefined && props.modelValue !== null);
const stringList = computed(
  () =>
    isArray.value &&
    !options.value.length &&
    complexItems.value.type === 'string' &&
    !complexItems.value.format &&
    !['modelKeys', 'imageMediaIds', 'selfReferenceMediaIds'].includes(props.name),
);
const showLong = computed(() => longText(props.name, f.value));
const numValue = computed(() =>
  typeof props.modelValue === 'number'
    ? money.value
      ? (props.modelValue / money.value).toFixed(digits.value).replace(/\.?0+$/, '') || '0'
      : String(props.modelValue)
    : '',
);
const itemSpec = computed<FieldSpec>(() => f.value.items ?? { type: 'string' });
const objectChildren = computed(() =>
  parts(props.spec).filter(([k]) => !hiddenField(props.op, k, props.name)),
);
const routePrices = computed(
  () =>
    props.name === 'costRates' &&
    props.path.startsWith('body.routes.') &&
    f.value.propertyNames?.enum,
);
function costRate(k: string, value: string) {
  try {
    if (!value.trim()) patch(k, undefined);
    else patch(k, yuanToMicros(value));
    invalid('');
  } catch (e) {
    invalid(explain(e));
  }
}
function calc(o: unknown) {
  const data = entity(o);
  return margin(data.priceMicros, data.costMicros);
}
function itemChildren() {
  return parts(itemSpec.value).filter(
    ([k]) =>
      !(
        ['createPriceVersion', 'updatePriceDraft'].includes(props.op) &&
        props.name === 'items' &&
        ['points', 'costPoints'].includes(k)
      ),
  );
}
const subHead = computed(() => (props.name === 'thresholds' ? '第' : ''));
function set(v: unknown) {
  if (locked.value) return;
  if (message.value) invalid('');
  emit('update:modelValue', v);
}
function invalid(msg: string) {
  message.value = msg;
  emit('invalid', props.path, msg);
}
function patch(k: string, v: unknown) {
  const copy = { ...obj.value };
  if (v === undefined) delete copy[k];
  else copy[k] = v;
  set(copy);
}
function numInput(value: string) {
  if (!value.trim()) return set(nullable(props.spec) ? null : undefined);
  if (!money.value) {
    if (!Number.isFinite(Number(value))) return invalid('请输入有效数字');
    return set(Number(value));
  }
  try {
    if (digits.value === 2 && /\.\d{3}/.test(value)) throw new Error('金额最多两位小数');
    const micros = yuanToMicros(value);
    set(digits.value === 2 ? micros / 10000 : micros);
  } catch (e) {
    invalid(explain(e));
  }
}
function words(v: string) {
  if (v === '') return set(nullable(props.spec) ? null : props.required ? '' : undefined);
  set(v);
}
function jsonInput(v: string) {
  freeText.value = v;
  try {
    if (!v.trim()) return set(clearing.value);
    set(JSON.parse(v));
  } catch {
    invalid('内容格式不正确，请检查引号和括号');
  }
}
function toggleOption(item: unknown, add: boolean) {
  const a = [...arr.value].filter((x) => x !== item);
  if (add) a.push(item);
  set(a);
}
function changeArray(i: number, x: unknown) {
  const a = [...arr.value];
  a[i] = x;
  set(a);
}
const page = ref(0),
  chunk = 20;
const shown = computed(() =>
  arr.value
    .slice(page.value * chunk, (page.value + 1) * chunk)
    .map((o, i) => ({ o, i: i + page.value * chunk })),
);
const removals = ref<number[]>([]);
const prices = computed(
  () => props.name === 'items' && ['createPriceVersion', 'updatePriceDraft'].includes(props.op),
);
function dropSelected() {
  if (!removals.value.length || removals.value.length >= arr.value.length) return;
  const remove = new Set(removals.value);
  set(arr.value.filter((_, i) => !remove.has(i)));
  removals.value = [];
  page.value = 0;
}
function add() {
  page.value = Math.floor(arr.value.length / chunk);
  set([...arr.value, defaultValue(itemSpec.value, true, true)]);
}
function remove(i: number) {
  removals.value = [];
  const a = [...arr.value];
  a.splice(i, 1);
  if (page.value * chunk >= a.length) page.value = Math.max(page.value - 1, 0);
  set(a.length || props.required ? a : undefined);
}
function fileLabel(o: unknown, i: number) {
  return (
    asText(o, 'name') ||
    asText(o, 'displayName') ||
    asText(o, 'upstreamModelId') ||
    asText(o, 'modelKey') ||
    choice('unit', asText(o, 'unit') || asText(o, 'planId')) ||
    '第 ' + (i + 1) + ' 项'
  );
}
let ac: AbortController | undefined;
async function upload(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || pending.value || locked.value) return;
  ac = new AbortController();
  pending.value = true;
  emit('loading', 1);
  try {
    const value =
      purpose.value === 'qr'
        ? await qrData(file)
        : asText(
            await backend.send('adminUpload', {
              query: { purpose: purpose.value },
              file,
              signal: ac.signal,
            }),
            'mediaId',
          );
    if (!value) throw new Error('没有收到素材编号');
    set(isArray.value ? [...arr.value, value] : value);
  } catch (e) {
    if (!ac.signal.aborted) invalid(explain(e));
  } finally {
    pending.value = false;
    emit('loading', -1);
  }
}
function updateDate(v: string) {
  if (!v) return set(nullable(props.spec) ? null : undefined);
  try {
    set(f.value.format === 'date-time' ? localIso(v) : v);
  } catch {
    invalid('请检查日期和时间');
  }
}
const fixedArray = computed(() => ['plans', 'thresholds', 'levels'].includes(props.name));
function choosePick(v: string) {
  set(v || clearing.value);
}
const selectionValue = computed(() => (props.modelValue == null ? '' : String(props.modelValue)));
watch(childErrors, (v) => {
  if (v) collapsed.value = false;
});
onBeforeUnmount(() => {
  ac?.abort();
  if (message.value) emit('invalid', props.path, '');
});
</script>

<template>
  <div
    v-if="!hiddenField(op, name)"
    class="field"
    :class="{
      compound: !simple,
      off: locked,
      'has-error': error || childErrors,
      checkbox: switchable,
      expand: showLong || !simple || purpose || raw,
    }"
    :data-field="path"
  >
    <template v-if="nested">
      <div class="group-top">
        <button type="button" :aria-expanded="!collapsed" @click="collapsed = !collapsed">
          <Glyph :name="collapsed ? 'ChevronRight' : 'ChevronDown'" :size="15" />{{ title
          }}<i v-if="required">*</i>
        </button>
        <button
          v-if="emptyObject && !locked"
          class="tlink"
          type="button"
          @click="
            set(nonEmpty ? clearing : defaultValue(spec, true, true));
            collapsed = false;
          "
        >
          {{ nonEmpty ? '清除' : '设置' }}
        </button>
      </div>
      <div v-if="!collapsed && nonEmpty" class="fieldgrid inset">
        <Field
          v-for="[k, s] in objectChildren"
          :key="k"
          :op="op"
          :spec="s"
          :required="f.required?.includes(k)"
          :path="path + '.' + k"
          :name="k"
          :model-value="obj[k]"
          :readonly="locked"
          :existing="existing"
          :errors="errors"
          @invalid="(p, m) => emit('invalid', p, m)"
          @loading="(d) => emit('loading', d)"
          @update:model-value="patch(k, $event)"
        />
      </div>
    </template>
    <template v-else>
      <div class="field-head">
        <label :for="uid">{{ title }}<i v-if="required && !locked">*</i></label>
        <button
          v-if="
            !locked &&
            nonEmpty &&
            nullable(spec) &&
            !isDate &&
            !(f.type === 'boolean') &&
            modelValue !== '' &&
            (!simple || raw)
          "
          class="subtle"
          type="button"
          @click="
            set(null);
            freeText = null;
          "
        >
          清空
        </button>
        <span
          class="caption"
          v-if="showLong && !secret(name) && f.maxLength && f.maxLength < 100000"
          >{{ content.length }} / {{ f.maxLength }}</span
        >
      </div>
      <template v-if="purpose">
        <div class="file-control">
          <img
            v-if="purpose === 'qr' && safeImage(content)"
            :src="safeImage(content)"
            alt="已选收款码"
          />
          <label v-if="!locked" class="btn"
            ><Glyph name="Upload" :size="15" />{{
              pending ? '上传中…' : !!content && !isArray ? '更换文件' : '上传文件'
            }}<input
              type="file"
              :accept="
                purpose === 'qr'
                  ? 'image/jpeg,image/png'
                  : purpose === 'voice_sample'
                    ? 'audio/*'
                    : 'image/*'
              "
              class="sr"
              :disabled="pending"
              @change="upload"
          /></label>
          <button
            v-if="!locked && content && purpose === 'qr'"
            type="button"
            class="tlink danger"
            @click="set('')"
          >
            移除
          </button>
        </div>
      </template>
      <template v-if="purpose === 'qr'"></template>
      <fieldset v-else-if="isArray && options.length" class="chips">
        <legend class="sr">{{ title }}</legend>
        <label v-for="o of options" :key="String(o)" :class="{ on: arr.includes(o) }"
          ><input
            type="checkbox"
            :checked="arr.includes(o)"
            :disabled="locked"
            @change="toggleOption(o, ($event.target as HTMLInputElement).checked)"
          />{{ choice(name, o) }}</label
        >
      </fieldset>
      <div v-else-if="multi" class="multipick">
        <div v-if="arr.length" class="picked-names">
          <button
            v-for="(v, i) of arr"
            :key="i"
            type="button"
            :title="textOf(v)"
            :aria-label="'移除 ' + (pickedNames.get(textOf(v)) || textOf(v))"
            @click="remove(i)"
          >
            {{ pickedNames.get(textOf(v)) || brief(v, 24) }}<Glyph name="X" :size="13" />
          </button>
        </div>
        <Lookup
          v-if="!f.maxItems || arr.length < f.maxItems"
          :field="name"
          :model-value="''"
          :placeholder="'搜索并添加' + title.replace(/列表$/, '')"
          :uid="uid"
          :lookup="multi"
          @update:model-value="pushId"
          @chosen="(id, t) => pickedNames.set(id, t)"
        />
      </div>
      <textarea
        v-else-if="stringList"
        :id="uid"
        :value="freeText ?? arr.join('\n')"
        :disabled="locked"
        rows="3"
        placeholder="每行一项"
        @input="
          (v) => {
            const s = (v.target as HTMLTextAreaElement).value;
            freeText = s;
            set(
              s
                .split(/\r?\n/)
                .map((x) => x.trim())
                .filter(Boolean),
            );
          }
        "
      />
      <div v-else-if="isArray" class="repeat">
        <div v-if="prices && arr.length > 1" class="infoline">
          <label class="checkline"
            ><input
              type="checkbox"
              :checked="removals.length === arr.length"
              @change="
                removals = ($event.target as HTMLInputElement).checked ? arr.map((_, i) => i) : []
              "
            />选择全部 {{ arr.length }} 项</label
          ><button
            type="button"
            class="btn danger"
            :disabled="!removals.length || removals.length >= arr.length"
            @click="dropSelected"
          >
            移除所选 {{ removals.length }} 项
          </button>
        </div>
        <div
          v-for="{ o, i } of shown"
          :key="i + '-' + arr.length"
          class="repeat-row"
          :class="{ horizontal: complexItems.type !== 'object' }"
        >
          <input
            v-if="prices"
            type="checkbox"
            class="select-price"
            v-model="removals"
            :value="i"
            :aria-label="'选择第 ' + (i + 1) + ' 项价格'"
          />
          <div v-if="complexItems.type === 'object'" class="repeat-box">
            <details
              :open="
                arr.length <= 3 ||
                !o ||
                !!Object.keys(errors).find((k) => k.startsWith(path + '.' + i + '.'))
              "
            >
              <summary>
                {{ fileLabel(o, i)
                }}<small v-if="name === 'items' && entity(o).unit"
                  >{{ choice('unit', entity(o).unit) }} · {{ calc(o).difference }}</small
                ><Glyph name="ChevronDown" :size="16" />
              </summary>
              <div class="fieldgrid">
                <Field
                  v-for="[k, s] in itemChildren()"
                  :key="k"
                  :op="op"
                  :name="k"
                  :path="path + '.' + i + '.' + k"
                  :spec="s"
                  :model-value="entity(o)[k]"
                  :required="complexItems.required?.includes(k)"
                  :errors="errors"
                  :readonly="locked"
                  :existing="existing"
                  @update:model-value="changeArray(i, { ...entity(o), [k]: $event })"
                  @invalid="(p, m) => emit('invalid', p, m)"
                  @loading="(d) => emit('loading', d)"
                />
              </div>
              <div
                v-if="name === 'items' && entity(o).unit"
                class="price-calc"
                :class="calc(o).tone"
              >
                单价差 {{ calc(o).difference }}　售价 / 成本 {{ calc(o).ratio }}　每 1 元成本差价
                {{ calc(o).rate }}
              </div>
            </details>
          </div>
          <Field
            v-else
            :op="op"
            single
            :name="name"
            :index-name="subHead ? subHead + (i + 1) + '级' : String(i + 1)"
            :path="path + '.' + i"
            :spec="itemSpec"
            :model-value="o"
            required
            :errors="errors"
            :readonly="locked"
            @update:model-value="changeArray(i, $event)"
            @invalid="(p, m) => emit('invalid', p, m)"
            @loading="(d) => emit('loading', d)"
          />
          <button
            v-if="!locked && !fixedArray"
            class="icon danger"
            type="button"
            :aria-label="'移除第 ' + (i + 1) + ' 项'"
            @click="remove(i)"
          >
            <Glyph name="Trash2" :size="15" />
          </button>
        </div>
        <div v-if="arr.length > chunk" class="pager">
          <button class="icon" type="button" :disabled="!page" @click="page--">
            <Glyph name="ChevronLeft" /></button
          >第 {{ page + 1 }} 页 · {{ arr.length }} 项<button
            type="button"
            class="icon"
            :disabled="(page + 1) * chunk >= arr.length"
            @click="page++"
          >
            <Glyph name="ChevronRight" />
          </button>
        </div>
        <button
          v-if="!locked && !fixedArray && (!f.maxItems || arr.length < f.maxItems)"
          type="button"
          class="btn add"
          @click="add"
        >
          <Glyph name="Plus" :size="15" />添加{{ title }}
        </button>
      </div>
      <div v-else-if="routePrices" class="fieldgrid route-prices">
        <small class="expand">每项按人民币元填写，留空沿用价目表。</small
        ><label v-for="k in routePrices" :key="String(k)"
          >{{ choice('unit', k)
          }}<input
            type="number"
            step="0.000001"
            min="0"
            :value="typeof obj[String(k)] === 'number' ? Number(obj[String(k)]) / 1000000 : ''"
            @change="costRate(String(k), ($event.target as HTMLInputElement).value)"
        /></label>
      </div>
      <textarea
        v-else-if="raw"
        :id="uid"
        class="mono"
        placeholder="填写结构化内容，使用 JSON 格式"
        :disabled="locked"
        :value="freeText ?? (nonEmpty ? JSON.stringify(modelValue, null, 2) : '')"
        rows="5"
        @input="jsonInput(($event.target as HTMLTextAreaElement).value)"
      />
      <Lookup
        v-else-if="lookup && !locked"
        :field="name"
        :model-value="content"
        :placeholder="placeholder"
        :uid="uid"
        :lookup="lookup"
        @update:model-value="choosePick"
      />
      <select
        v-else-if="options.length"
        :id="uid"
        :disabled="locked"
        :value="selectionValue"
        @change="
          (v) => {
            const k = (v.target as HTMLSelectElement).value;
            set(options.find((t) => String(t) === k) ?? (nullable(spec) ? null : undefined));
          }
        "
      >
        <option v-if="!required || nullable(spec) || !nonEmpty" value="">
          {{ !required ? '不限或未设置' : '请选择' }}
        </option>
        <option v-for="o of options" :key="String(o)" :value="String(o)">
          {{ op === 'modelPage' && name === 'status' ? listingLabel(o) : choice(name, o) }}
        </option>
      </select>
      <select
        v-else-if="f.type === 'boolean' && !switchable"
        :id="uid"
        :value="selectionValue"
        :disabled="locked"
        @change="
          (v) => {
            const k = (v.target as HTMLSelectElement).value;
            set(k === '' ? clearing : k === 'true');
          }
        "
      >
        <option value="">未指定</option>
        <option value="true">是</option>
        <option value="false">否</option>
      </select>
      <button
        v-else-if="f.type === 'boolean'"
        type="button"
        :id="uid"
        role="switch"
        :aria-label="title"
        class="toggle"
        :aria-checked="!!modelValue"
        :disabled="locked"
        @click="set(!modelValue)"
      >
        <span />
      </button>
      <div v-else-if="op === 'banAuthor' && name === 'until'" class="ban-expiry">
        <label class="checkline"
          ><input
            type="checkbox"
            :checked="modelValue === 'permanent'"
            :disabled="locked"
            @change="(e) => set((e.target as HTMLInputElement).checked ? 'permanent' : undefined)"
          />永久限制发布</label
        >
        <input
          v-if="modelValue !== 'permanent'"
          :id="uid"
          type="datetime-local"
          step="1"
          :disabled="locked"
          :value="dateField(modelValue, true)"
          @change="updateDate(($event.target as HTMLInputElement).value)"
        />
      </div>
      <input
        v-else-if="isDate"
        :id="uid"
        :type="f.format === 'date-time' ? 'datetime-local' : 'date'"
        :step="f.format === 'date-time' ? 1 : undefined"
        :disabled="locked"
        :value="dateField(modelValue, f.format === 'date-time')"
        @change="updateDate(($event.target as HTMLInputElement).value)"
      />
      <input
        v-else-if="isNum"
        :id="uid"
        type="number"
        :step="money || f.type === 'number' ? 'any' : 1"
        :min="f.minimum == null ? undefined : f.minimum / (money || 1)"
        :max="f.maximum == null ? undefined : f.maximum / (money || 1)"
        :value="numValue"
        :disabled="locked || f.const !== undefined"
        :placeholder="placeholder"
        @input="numInput(($event.target as HTMLInputElement).value)"
      />
      <VendorInput
        v-else-if="vendors && name === 'vendorName' && op === 'upsertModel'"
        :uid="uid"
        :value="content"
        :values="vendors"
        :disabled="locked"
        @change="words"
      />
      <textarea
        v-else-if="showLong && !secret(name)"
        :id="uid"
        :disabled="locked"
        :value="content"
        :rows="['text', 'body', 'content', 'presetPrompt'].includes(name) ? 5 : 3"
        :placeholder="placeholder"
        @input="words(($event.target as HTMLTextAreaElement).value)"
      />
      <input
        v-else
        :id="uid"
        :type="secret(name) ? 'password' : 'text'"
        :autocomplete="secret(name) ? 'new-password' : 'off'"
        :spellcheck="false"
        :disabled="locked || f.const !== undefined"
        :value="content"
        :placeholder="placeholder"
        @input="words(($event.target as HTMLInputElement).value)"
      />
    </template>
    <span v-if="error" class="field-error" role="alert">{{ error }}</span>
  </div>
</template>
