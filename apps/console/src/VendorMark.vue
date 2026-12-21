<script setup lang="ts">
import { computed } from 'vue';
import { modelBrand } from './brands';
import type { Row } from './ops';
const props = defineProps<{ model: Row; compact?: boolean }>();
const brand = computed(() => modelBrand(props.model));
</script>
<template>
  <span
    v-if="brand"
    class="vendor-mark"
    :class="{ compact }"
    :data-vendor="brand.id"
    :title="brand.name"
    aria-hidden="true"
  >
    <img :src="brand.src" alt="" draggable="false" />
  </span>
  <slot v-else />
</template>
<style scoped>
.vendor-mark {
  --side: 34px;
  display: inline-grid;
  flex: none;
  place-items: center;
  width: var(--side);
  height: var(--side);
  background: #fff;
  border-radius: 30%;
  box-shadow: inset 0 0 0 1px #15322e15;
  overflow: hidden;
  vertical-align: middle;
}
.vendor-mark.compact {
  --side: 23px;
}
.vendor-mark img {
  width: 68%;
  height: 68%;
  object-fit: contain;
  pointer-events: none;
  display: block;
}
.vendor-mark[data-vendor='anthropic'] {
  background: #f5eee6;
}
.vendor-mark[data-vendor='xai'] {
  background: #131519;
}
.vendor-mark[data-vendor='xai'] img {
  filter: invert(1);
}
.vendor-mark:is(
    [data-vendor='weiban'],
    [data-vendor='xiaomi'],
    [data-vendor='abliteration'],
    [data-vendor='typesafe']
  )
  img {
  width: 100%;
  height: 100%;
}
.vendor-mark[data-vendor='typesafe'] {
  border-radius: 50%;
}
</style>
