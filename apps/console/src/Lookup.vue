<script setup lang="ts">
import { ref, onBeforeUnmount, computed, watch } from 'vue';
import { entity, asText, listOf, type Op, type Row } from './ops';
import { directoryKey, directoryTitle, useNames } from './directory';
import { brief, explain } from './presentation';
import { useRuntime } from './runtime';
import Glyph from './Glyph.vue';
import VendorMark from './VendorMark.vue';
const props = defineProps<{
  field: string;
  modelValue: string;
  placeholder: string;
  uid: string;
  locked?: boolean;
  lookup: Op;
}>();
const emit = defineEmits<{
  'update:modelValue': [s: string];
  chosen: [s: string, label: string];
}>();
const { backend } = useRuntime();
const shown = ref(false),
  pending = ref(false),
  matches = ref<Row[]>([]),
  error = ref(''),
  keyword = ref(''),
  picked = ref('');
const index = ref(-1);
const key = computed(() => directoryKey(props.lookup));
const names = useNames();
const box = ref<HTMLElement>();
let request: AbortController | undefined, delay: number | undefined;
function describe(x: Row) {
  return directoryTitle(x, props.lookup);
}
function select(x: Row) {
  const id = asText(x, key.value);
  picked.value = describe(x);
  emit('update:modelValue', id);
  emit('chosen', id, picked.value);
  close();
  if (!props.modelValue) picked.value = '';
}
async function load() {
  request?.abort();
  const ctrl = new AbortController();
  request = ctrl;
  error.value = '';
  pending.value = true;
  const q = keyword.value.trim();
  try {
    const input = ['lookupLabels', 'selectableUsers', 'pickCharacter', 'listEntities'].includes(
      props.lookup,
    )
      ? { query: q ? { q } : {} }
      : {};
    const data = entity(await backend.send(props.lookup, { ...input, signal: ctrl.signal }));
    if (ctrl.signal.aborted) return;
    matches.value = listOf(data.items)
      .filter(
        (row) =>
          !!row[key.value] &&
          !row.deletedAt &&
          (!q ||
            [describe(row), asText(row, key.value), asText(row, 'username')]
              .join(' ')
              .toLowerCase()
              .includes(q.toLowerCase()) ||
            !!input.query),
      )
      .slice(0, 80);
    index.value = matches.value.length ? 0 : -1;
  } catch (e) {
    if (!ctrl.signal.aborted) error.value = explain(e);
  } finally {
    if (!ctrl.signal.aborted) pending.value = false;
  }
}
function search() {
  request?.abort();
  matches.value = [];
  index.value = -1;
  pending.value = true;
  window.clearTimeout(delay);
  delay = window.setTimeout(load, 260);
}
function close() {
  shown.value = false;
  index.value = -1;
  pending.value = false;
  request?.abort();
  window.clearTimeout(delay);
}
function open() {
  shown.value = true;
  keyword.value = '';
  void load();
}
function move(step: number) {
  if (!shown.value) return open();
  let n = matches.value.length;
  if (n) {
    index.value = (n + index.value + step) % n;
    box.value
      ?.querySelectorAll('.lookup-option')
      [index.value]?.scrollIntoView({ block: 'nearest' });
  }
}
function enter() {
  if (!shown.value) return open();
  const row = matches.value[index.value];
  if (row && !pending.value && shown.value) select(row);
}
function focusout(e: FocusEvent) {
  if (!box.value?.contains(e.relatedTarget as Node)) close();
}
watch(
  () => props.modelValue,
  async (v, old, onCleanup) => {
    if (!v) {
      picked.value = '';
      return;
    }
    if (old !== undefined && old !== v && !matches.value.some((x) => asText(x, key.value) === v))
      picked.value = '';
    if (!names) return;
    let disposed = false;
    onCleanup(() => {
      disposed = true;
    });
    const map = await names(props.lookup);
    if (!disposed && map.has(v)) picked.value = map.get(v) ?? '';
  },
  { immediate: true },
);
onBeforeUnmount(close);
</script>
<template>
  <div
    class="lookup"
    ref="box"
    @focusout="focusout"
    @keydown.esc="shown && ($event.preventDefault(), $event.stopPropagation(), close())"
  >
    <div class="search-input">
      <Glyph name="Search" :size="16" />
      <input
        :id="uid"
        type="text"
        autocomplete="off"
        role="combobox"
        :aria-expanded="shown"
        :aria-controls="uid + '-values'"
        :aria-activedescendant="shown && index >= 0 ? uid + '-' + index : undefined"
        :disabled="locked"
        :placeholder="placeholder"
        :value="shown ? keyword : modelValue ? picked || modelValue : ''"
        @focus="open"
        @click="!shown && open()"
        @input="
          keyword = ($event.target as HTMLInputElement).value;
          shown = true;
          search();
        "
        @keydown.enter.prevent="!$event.isComposing && enter()"
        @keydown.up.prevent="move(-1)"
        @keydown.down.prevent="move(1)"
      />
      <button
        v-if="modelValue && !locked"
        type="button"
        class="icon"
        aria-label="清除选择"
        @click="
          emit('update:modelValue', '');
          picked = '';
          close();
        "
      >
        <Glyph name="X" :size="15" />
      </button>
    </div>
    <small v-if="picked && modelValue && !shown" class="caption">{{ modelValue }}</small>
    <div
      v-if="shown"
      class="lookup-options"
      :id="uid + '-values'"
      role="listbox"
      @mousedown.prevent
    >
      <p v-if="pending" class="caption">正在查询…</p>
      <p v-else-if="error" class="field-error">{{ error }}</p>
      <p v-else-if="!matches.length" class="caption">没有找到记录，可粘贴完整编号</p>
      <template v-if="!pending"
        ><button
          v-for="(row, i) in matches"
          :id="uid + '-' + i"
          type="button"
          role="option"
          :key="asText(row, key)"
          class="lookup-option"
          :aria-selected="asText(row, key) === modelValue"
          :class="{ current: i === index }"
          @mouseenter="index = i"
          @click="select(row)"
        >
          <VendorMark v-if="lookup === 'modelLabels'" :model="row" compact />
          <span
            >{{ describe(row) }}
            <small v-if="row.nickname && row.username"> @{{ row.username }}</small></span
          ><small>{{ brief(asText(row, key), 22) }}</small>
        </button></template
      >
      <button
        v-if="keyword.trim()"
        type="button"
        class="manual-id"
        @click="
          picked = '';
          emit('update:modelValue', keyword.trim());
          close();
        "
      >
        使用输入的编号 · {{ brief(keyword.trim(), 24) }}
      </button>
    </div>
  </div>
</template>
