<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import { entity, type Row } from './ops';
import { explain } from './presentation';
import { upstreamFromPage, upstreamMatches } from './upstream-switch';
import { useRuntime } from './runtime';
import Layer from './Layer.vue';
const props = defineProps<{ row: Row }>();
const emit = defineEmits<{ close: []; refresh: [saved?: Row]; dirty: [busy: boolean] }>();
const { backend } = useRuntime();
const ctrl = new AbortController(),
  signal = ctrl.signal;
const next = props.row.enabled === false;
const action = next ? '启用' : '停用';
const busy = ref(false),
  issue = ref('');
function close() {
  if (busy.value) return;
  if (issue.value) emit('refresh');
  else emit('close');
}
async function confirm() {
  if (busy.value || issue.value || typeof props.row.enabled !== 'boolean') return;
  busy.value = true;
  emit('dirty', true);
  let sent = false;
  try {
    const list = entity(await backend.send('listUpstreams', { signal }));
    if (signal.aborted) return;
    upstreamFromPage(props.row, list, !next);
    sent = true;
    const result = entity(
      await backend.send('updateUpstream', {
        params: { upstreamId: props.row.upstreamId },
        body: { enabled: next },
        signal,
      }),
    );
    if (signal.aborted) return;
    if (!upstreamMatches(props.row, result, next)) throw Error('返回的账号或启用状态不一致。');
    emit('refresh', result);
  } catch (e) {
    if (!signal.aborted)
      issue.value = sent
        ? '结果待核对，请先刷新账号列表，勿重复提交。'
        : '本次未提交。' + explain(e);
  } finally {
    busy.value = false;
    if (!signal.aborted) emit('dirty', false);
  }
}
onBeforeUnmount(() => ctrl.abort());
</script>
<template>
  <Layer size="xs" :title="action + '上游账号'" :busy="busy" @close="close">
    <div class="identity">
      <strong>{{ row.name }}</strong
      ><small>{{ row.provider }} {{ row.maskedKey }}</small>
    </div>
    <p v-if="issue" role="alert" class="notice warn">{{ issue }}</p>
    <p v-else-if="next">恢复该账号的调用分配。仍在冷却或测试未通过的账号可能暂时无法使用。</p>
    <p v-else>
      新请求将不再分配到这个账号。没有其他可用线路的模型可能暂时无法调用。账号、密钥和线路配置都会保留。
    </p>
    <template #footer>
      <button v-if="issue" class="primary" type="button" @click="close">刷新账号列表</button>
      <template v-else>
        <button type="button" class="btn" data-initial :disabled="busy" @click="close">取消</button>
        <button
          type="button"
          :class="next ? 'primary' : 'solid-danger'"
          :disabled="busy"
          @click="confirm"
        >
          {{ busy ? '正在核对…' : '确认' + action }}
        </button>
      </template>
    </template>
  </Layer>
</template>
<style scoped>
.identity {
  flex-wrap: wrap;
  overflow-wrap: anywhere;
}
p {
  line-height: 1.7;
  margin: 14px 0 0;
}
</style>
