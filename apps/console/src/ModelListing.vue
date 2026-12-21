<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { ApiFailure } from '@weiban/client-core';
import { asText, entity, type Row } from './ops';
import { explain } from './presentation';
import { useRuntime } from './runtime';
import {
  checkListingResult,
  conflictSummary,
  listingImpact,
  listingWrite,
  unchangedListing,
} from './model-listing';
import Layer from './Layer.vue';
import VendorMark from './VendorMark.vue';
import Glyph from './Glyph.vue';

const props = defineProps<{ row: Row }>();
const emit = defineEmits<{ close: []; refresh: [current?: Row]; dirty: [value: boolean] }>();
const { backend } = useRuntime();
const ac = new AbortController();
const { signal } = ac;
const params = { modelKey: props.row.modelKey };
const listing = !props.row.enabled;
const action = listing ? '上架' : '下架';
const detail = shallowRef<Row>();
const busy = ref(false);
const issue = ref('');
const issueTitle = ref('本次未提交。');
const references = ref('');
const model = computed(() => detail.value ?? props.row);
const read = async () => entity(await backend.send('modelDetail', { params, signal }));

async function load() {
  try {
    const current = await read();
    if (signal.aborted) return;
    listingWrite(props.row, current);
    if (!listing) {
      // 这个接口只统计现有引用。固定私密模型不允许预览删除，需要单独提示。
      try {
        const impact = await backend.send('previewDeleteModels', {
          body: { modelKeys: [params.modelKey] },
          signal,
        });
        references.value = listingImpact(current, entity(impact));
      } catch {
        if (signal.aborted) return;
        const config = await backend.send('getScenarioSettings', { signal }).catch(() => null);
        if (asText(config, 'fixed.private') === params.modelKey)
          references.value = '这是平台固定的私密模型。下架会影响私密模式，请先在「场景推荐」核对。';
      }
    }
    if (!signal.aborted) detail.value = current;
  } catch (e) {
    if (!signal.aborted) issue.value = explain(e);
  }
}

async function confirm() {
  if (busy.value || issue.value || !detail.value) return;
  busy.value = true;
  emit('dirty', true);
  let stage: 'before' | 'write' | 'verify' = 'before';
  try {
    const fresh = await read();
    if (signal.aborted) return;
    unchangedListing(detail.value, fresh);
    const body = listingWrite(detail.value, fresh);
    stage = 'write';
    const result = await backend.send('upsertModel', { params, body, signal });
    stage = 'verify';
    if (signal.aborted) return;
    const receipt = entity(result);
    checkListingResult(detail.value, receipt);
    const current = await read();
    if (signal.aborted) return;
    checkListingResult(detail.value, current, receipt);
    emit('refresh', current);
  } catch (e) {
    if (signal.aborted) return;
    if (stage === 'write' && e instanceof ApiFailure && e.status === 409) {
      issueTitle.value = '操作结果待核对，请勿重复提交。';
      const current = await read().catch(() => ({}));
      if (!signal.aborted) issue.value = conflictSummary(detail.value, current);
      return;
    }
    if (
      stage === 'write' &&
      e instanceof ApiFailure &&
      [400, 403, 404, 422, 429].includes(e.status)
    )
      issueTitle.value = '未能' + action + '。';
    else if (stage !== 'before') issueTitle.value = '操作结果待核对，请勿重复提交。';
    issue.value = explain(e, stage === 'write');
  } finally {
    busy.value = false;
    if (!signal.aborted) emit('dirty', false);
  }
}
function close() {
  if (busy.value) return;
  if (issue.value) emit('refresh');
  else emit('close');
}
onMounted(load);
onBeforeUnmount(() => ac.abort());
</script>
<template>
  <Layer :title="action + '模型'" size="sm" :busy="busy" @close="close">
    <template #leading><VendorMark :model="model" /></template>
    <div class="model-identity">
      <strong>{{ model.displayName }}</strong>
      <code>{{ model.modelKey }}</code>
    </div>
    <div v-if="issue" role="alert" class="notice warn">
      <div>
        <b>{{ issueTitle }}</b>
        <p>{{ issue }}</p>
      </div>
    </div>
    <div v-else-if="!detail" role="status" class="muted">
      <Glyph name="Loader" class="spin" /> 正在核对模型…
    </div>
    <template v-else>
      <p v-if="listing">上架后，原有选择会保留。请先核对中转站价格、用户售价和线路是否可用。</p>
      <template v-else>
        <p>下架后，用户将无法选用此模型。已选用的用户需换用其他模型，或等待重新上架。</p>
        <div class="notice neutral">
          {{ references || '暂时无法统计引用，请留意已使用此模型的场景和角色。' }}
        </div>
      </template>
      <p class="note">只更改上架状态，保留价格、线路和历史记录。</p>
    </template>
    <template #footer>
      <button v-if="issue" type="button" class="primary" @click="close">刷新目录</button>
      <template v-else>
        <button type="button" data-initial class="btn" :disabled="busy" @click="close">取消</button>
        <button
          type="button"
          :class="listing ? 'primary' : 'solid-danger'"
          :disabled="busy || !detail"
          @click="confirm"
        >
          {{ busy ? '正在核对…' : '确认' + action }}
        </button>
      </template>
    </template>
  </Layer>
</template>
<style scoped>
.model-identity {
  display: grid;
  gap: 4px;
  overflow-wrap: anywhere;
  margin-bottom: 16px;
}
.model-identity strong {
  font-size: 17px;
}
.model-identity code {
  font: 13px/1.55 var(--mono);
  color: var(--gray);
}
p {
  margin: 0 0 14px;
  line-height: 1.65;
}
.note {
  color: var(--muted);
  font-size: 13px;
  margin: 14px 0 0;
}
.notice p {
  margin: 5px 0 0;
}
</style>
