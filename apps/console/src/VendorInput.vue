<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { canonicalVendor } from './brands';
import VendorMark from './VendorMark.vue';
import Glyph from './Glyph.vue';
const props = defineProps<{ uid: string; value: string; values: string[]; disabled?: boolean }>();
const emit = defineEmits<{ change: [name: string] }>();
const id = useId(),
  open = ref(false),
  filtered = ref(false),
  cursor = ref(-1);
const choices = computed(() => {
  const q = filtered.value ? props.value.trim().toLowerCase() : '';
  return props.values.filter(
    (v) => !q || v.toLowerCase().includes(q) || canonicalVendor(v) === canonicalVendor(q),
  );
});
function show(filter: boolean) {
  filtered.value = filter;
  open.value = true;
  cursor.value = -1;
}
function close() {
  open.value = false;
  cursor.value = -1;
}
function move(step: number) {
  if (!open.value) show(false);
  const n = choices.value.length;
  if (!n) return;
  cursor.value = cursor.value < 0 ? (step > 0 ? 0 : n - 1) : (cursor.value + step + n) % n;
  document.getElementById(id + '-' + cursor.value)?.scrollIntoView({ block: 'nearest' });
}
function pick(name?: string) {
  if (name) emit('change', name);
  close();
}
function blur(e: FocusEvent) {
  if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) close();
}
</script>
<template>
  <div
    class="vendors"
    @focusout="blur"
    @keydown.esc="
      (e) => {
        if (open) {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }
    "
  >
    <div class="choose-vendor">
      <VendorMark compact :model="{ vendorName: value }" />
      <input
        :id="uid"
        type="text"
        role="combobox"
        aria-autocomplete="list"
        autocomplete="off"
        :aria-expanded="open"
        :aria-controls="id"
        :aria-activedescendant="cursor < 0 ? undefined : id + '-' + cursor"
        :disabled="disabled"
        :value="value"
        placeholder="选择厂商或直接输入"
        @click="show(false)"
        @input="
          emit('change', ($event.target as HTMLInputElement).value);
          show(true);
        "
        @keydown.down.prevent="move(1)"
        @keydown.up.prevent="move(-1)"
        @keydown.enter.prevent="!$event.isComposing && pick(choices[cursor])"
      />
      <button
        type="button"
        class="icon"
        :disabled="disabled"
        aria-label="选择厂商"
        :aria-expanded="open"
        @click="open ? close() : show(false)"
      >
        <Glyph name="ChevronDown" :size="15" />
      </button>
    </div>
    <div v-if="open" class="vendor-options" :id="id" role="listbox" aria-label="模型厂商">
      <button
        v-for="(v, i) in choices"
        :key="v"
        :id="id + '-' + i"
        type="button"
        role="option"
        :aria-selected="v === value"
        :class="{ current: cursor === i }"
        @mousedown.prevent
        @click="pick(v)"
      >
        <VendorMark compact :model="{ vendorName: v }" />{{ v }}
        <Glyph v-if="v === value" name="Check" :size="14" />
      </button>
      <small v-if="!choices.length">保留输入的厂商名称</small>
    </div>
  </div>
</template>
<style scoped>
.vendors {
  position: relative;
  min-width: 0;
}
.choose-vendor {
  display: flex;
  align-items: center;
  position: relative;
}
.choose-vendor .vendor-mark {
  position: absolute;
  left: 10px;
  pointer-events: none;
}
.choose-vendor input {
  width: 100%;
  padding-right: 40px;
}
.choose-vendor .vendor-mark + input {
  padding-left: 41px;
}
.choose-vendor .icon {
  position: absolute;
  right: 3px;
}
.vendor-options {
  position: absolute;
  inset: calc(100% + 4px) 0 auto;
  max-height: min(220px, 40dvh);
  overflow: auto;
  z-index: 8;
  background: var(--card);
  border: 1px solid var(--line);
  box-shadow: 0 7px 24px #142d431e;
  border-radius: 10px;
  padding: 5px;
}
.vendor-options button {
  display: flex;
  width: 100%;
  padding: 8px;
  min-height: 40px;
  gap: 9px;
  align-items: center;
  justify-content: flex-start;
  border-radius: 6px;
  overflow-wrap: anywhere;
  text-align: left;
}
.vendor-options button:is(.current, :hover, [aria-selected='true']) {
  background: var(--tint);
  color: var(--green);
}
.vendor-options small {
  display: block;
  padding: 8px;
}
</style>
