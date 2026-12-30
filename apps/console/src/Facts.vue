<script setup lang="ts">
import { computed, ref } from 'vue';
import { PriceUnit } from '@weiban/contracts';
import { entity } from './ops';
import { label, format, routeCost, secret, titleOf, redact } from './presentation';
import { safeImage } from './attachments';
import { readableURL } from './details';
import Glyph from './Glyph.vue';
const props = withDefaults(
  defineProps<{
    data: unknown;
    level?: number;
    field?: string;
    omit?: string[];
    expanded?: boolean;
  }>(),
  { level: 0, field: '', expanded: false },
);
const entries = computed(() =>
  Object.entries(entity(props.data)).filter(
    ([k, v]) =>
      v !== undefined &&
      !(k === 'sourceUrl' && typeof v === 'string' && v.startsWith('urn:uuid:')) &&
      !secret(k) &&
      !props.omit?.includes(k) &&
      !['noticeText', 'authorizationHeader', 'accessToken', 'refreshToken'].includes(k),
  ),
);
const object = (v: unknown) =>
  !!v && typeof v === 'object' && (!Array.isArray(v) || v.some((i) => i && typeof i === 'object'));
const show = ref(15);
const limit = computed(() => (Array.isArray(props.data) ? props.data.slice(0, show.value) : []));
const copied = ref('');
async function copy(v: unknown, k: string) {
  try {
    await navigator.clipboard.writeText(String(v));
    copied.value = k;
    window.setTimeout(() => {
      copied.value = '';
    }, 1300);
  } catch {
    copied.value = '';
  }
}
function text(k: string, v: unknown) {
  if (props.field === 'costRates' && PriceUnit.safeParse(k).success) return routeCost(v);
  const s = format(k, v, true);
  return /error|diagnostic|message|url|baseUrl|stack|endpoint/i.test(k) ? redact(s) : s;
}
</script>
<template>
  <div v-if="Array.isArray(data)" class="object-stack">
    <span v-if="!data.length" class="caption">暂无记录</span>
    <details
      v-for="(v, i) in limit"
      :key="i"
      :open="data.length === 1 || (expanded && i === 0)"
      class="fact-group"
    >
      <summary>
        {{ i + 1 }}　{{ titleOf(entity(v)) }}<Glyph name="ChevronDown" :size="15" />
      </summary>
      <Facts :data="v" :level="level + 1" />
    </details>
    <button v-if="show < data.length" type="button" class="tlink" @click="show += 20">
      显示更多 · 余 {{ data.length - show }} 项
    </button>
  </div>
  <dl v-else-if="object(data)" class="facts">
    <template v-for="[k, v] of entries" :key="k">
      <div v-if="object(v)" class="nested-fact">
        <details
          :open="
            (level < 1 &&
              ['user', 'account', 'issue', 'config', 'receipt', 'membership', 'order'].includes(
                k,
              )) ||
            (expanded && level === 0)
          "
        >
          <summary>
            {{ k === 'order' && entity(v).orderId ? '会员订单' : label(k)
            }}<small v-if="Array.isArray(v)">{{ v.length }}</small
            ><Glyph name="ChevronDown" :size="16" />
          </summary>
          <Facts :data="v" :field="k" :level="level + 1" />
        </details>
      </div>
      <div v-else>
        <dt>{{ label(k) }}</dt>
        <dd>
          <img
            v-if="safeImage(v) && !k.toLowerCase().includes('audio') && k !== 'sampleUrl'"
            class="detail-image"
            :src="safeImage(v)"
            :alt="label(k)"
          />
          <audio
            v-else-if="k === 'sampleUrl' && safeImage(v)"
            controls
            preload="none"
            :src="safeImage(v)"
          ></audio>
          <a
            v-else-if="(k === 'url' || k === 'sourceUrl') && readableURL(v)"
            :href="readableURL(v)"
            target="_blank"
            rel="noopener noreferrer"
            >{{ text(k, v) }}</a
          >
          <template v-else>{{ text(k, v) }}</template>
          <button
            v-if="
              v &&
              (k.endsWith('Id') ||
                k === 'id' ||
                k === 'modelKey' ||
                k === 'fingerprint' ||
                k === 'pairCode')
            "
            type="button"
            class="icon copy"
            :aria-label="'复制' + label(k)"
            @click="copy(v, k)"
          >
            <Glyph :name="copied === k ? 'Check' : 'Copy'" :size="14" />
          </button>
        </dd>
      </div>
    </template>
    <div v-if="!entries.length"><dt>暂无明细</dt></div>
  </dl>
  <p v-else>{{ text(field, data) }}</p>
</template>
