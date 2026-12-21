<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount } from 'vue';
import Glyph from './Glyph.vue';
const props = defineProps<{
  title: string;
  hint?: string;
  size?: 'xs' | 'sm' | 'lg' | 'xl';
  busy?: boolean;
  silent?: boolean;
}>();
const emit = defineEmits<{ close: [] }>();
const node = ref<HTMLDialogElement>();
let origin: HTMLElement | null = null;
function close() {
  if (!props.busy) emit('close');
}
const out = ref(false);
onMounted(() => {
  origin = document.activeElement as HTMLElement;
  const d = node.value;
  d?.showModal();
  d?.querySelector<HTMLElement>('[data-initial]')?.focus();
});
onBeforeUnmount(() => {
  node.value?.close();
  if (origin?.isConnected) origin.focus({ preventScroll: true });
});
</script>
<template>
  <Teleport to="body"
    ><dialog
      ref="node"
      class="sheet"
      :class="size"
      :aria-label="title"
      @cancel.prevent="close"
      @pointerdown="out = $event.target === node"
      @click.self="out && close()"
    >
      <div class="surface">
        <header v-if="!silent">
          <slot name="leading" />
          <div>
            <small v-if="hint">{{ hint }}</small>
            <h2>{{ title }}</h2>
          </div>
          <slot name="header" /><button
            type="button"
            class="icon"
            aria-label="关闭"
            :disabled="busy"
            @click="close"
          >
            <Glyph name="X" :size="20" />
          </button>
        </header>
        <section class="body"><slot /></section>
        <footer v-if="$slots.footer"><slot name="footer" /></footer>
      </div></dialog
  ></Teleport>
</template>
