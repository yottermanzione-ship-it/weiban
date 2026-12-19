<script setup lang="ts">
import { computed, ref } from 'vue';
import type { Row } from './ops';
import { num, money } from './presentation';
const props = defineProps<{ points: Row[]; metric: string }>();
const selected = ref(-1);
const format = (n: number) => (props.metric === 'costMicros' ? money(n) : num(n));
const values = computed(() => props.points.map((p) => Number(p[props.metric]) || 0));
const peak = computed(() => {
  const max = Math.max(1, ...values.value),
    u = 10 ** Math.floor(Math.log10(max));
  return (Math.ceil((max / u) * 2) * u) / 2;
});
const dots = computed(() =>
  values.value.map((n, i, a) => ({
    x: 2 + (696 * i) / Math.max(1, a.length - 1),
    y: 198 - (184 * n) / peak.value,
    n,
  })),
);
const polyline = computed(() => dots.value.map((p) => p.x + ',' + p.y).join(' '));
const current = computed(() => dots.value[selected.value]);
const ticks = computed(() =>
  Array.from(
    new Set(
      Array.from({ length: Math.min(7, props.points.length) }, (_, i) =>
        Math.round((i * (props.points.length - 1)) / 6),
      ),
    ),
  ),
);
function locate(e: PointerEvent) {
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  selected.value = Math.min(
    dots.value.length - 1,
    Math.max(0, Math.round(((e.clientX - rect.left) / rect.width) * (dots.value.length - 1))),
  );
}
function step(dir: number) {
  selected.value = Math.max(0, Math.min(dots.value.length - 1, selected.value + dir));
}
</script>
<template>
  <div class="trend">
    <div class="axis-y">
      <span v-for="n of [4, 3, 2, 1, 0]" :key="n">{{ format((peak * n) / 4) }}</span>
    </div>
    <div
      class="plot"
      role="slider"
      aria-label="逐日查看"
      :aria-valuemin="0"
      :aria-valuemax="dots.length - 1"
      :aria-valuenow="Math.max(0, selected)"
      :aria-valuetext="
        current ? String(points[selected]?.date) + ' ' + format(current.n) : '使用方向键查看数值'
      "
      tabindex="0"
      @keydown.left.prevent="step(-1)"
      @keydown.right.prevent="step(1)"
      @focus="selected = 0"
      @blur="selected = -1"
      @pointermove="locate"
      @pointerdown="locate"
      @pointerleave="selected = -1"
    >
      <svg viewBox="0 0 700 200" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="mist" x1="0" x2="0" y1="0" y2="1">
            <stop stop-color="currentColor" stop-opacity=".21" />
            <stop offset="1" stop-color="currentColor" stop-opacity=".015" />
          </linearGradient>
        </defs>
        <line
          v-for="k in 5"
          :key="k"
          x1="0"
          x2="700"
          :y1="14 + 46 * (k - 1)"
          :y2="14 + 46 * (k - 1)"
          stroke="var(--line)"
          stroke-dasharray="3 4"
          vector-effect="non-scaling-stroke"
        />
        <polygon :points="'2,198 ' + polyline + ' 698,198'" fill="url(#mist)" />
        <polyline
          :points="polyline"
          fill="none"
          stroke="currentColor"
          stroke-width="2.4"
          stroke-linejoin="round"
          vector-effect="non-scaling-stroke"
        />
      </svg>
      <span
        v-for="(p, i) in dots"
        :key="p.x"
        class="plotdot"
        :class="{ last: i === dots.length - 1, marked: i === selected }"
        :style="{ left: p.x / 7 + '%', top: p.y / 2 + '%' }"
      ></span>
      <div v-if="current" class="pointer" :style="{ left: current.x / 7 + '%' }">
        <div :class="{ flip: current.x > 400 }">
          <small>{{ points[selected]?.date }}</small
          ><strong>{{ format(current.n) }}</strong>
        </div>
      </div>
      <div class="axis-x">
        <span v-for="i of ticks" :key="i">{{
          String(points[i]?.date || '')
            .slice(5)
            .replace('-', '/')
        }}</span>
      </div>
    </div>
  </div>
</template>
