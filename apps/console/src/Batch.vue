<script setup lang="ts">
import { ref, computed, onBeforeUnmount, onMounted } from 'vue';
import { entity, asText, listOf, type Row, type Op } from './ops';
import { requestFor, rowKey, eligible, type BatchChoice } from './bulk';
import { danger, validate, shape } from './schema';
import { useRuntime } from './runtime';
import { explain, titleOf, format } from './presentation';
import Layer from './Layer.vue';
import Field from './Field.vue';
import Glyph from './Glyph.vue';
const props = defineProps<{ choice: BatchChoice; rows: Row[]; id: Op }>(),
  emit = defineEmits<{ close: []; done: []; dirty: [v: boolean] }>();
const { backend } = useRuntime();
const reason = ref(''),
  phrase = ref(''),
  override = ref<unknown>(null),
  problem = ref(''),
  busy = ref(false),
  reading = ref(false),
  reviewed = ref(false),
  finished = ref(false),
  stop = ref(false);
const op = props.choice.op,
  records = props.rows.filter((r) => eligible(props.id, props.choice, r)),
  destructive = ['deleteUser', 'purge', 'deleteUpstream'].includes(op);
const confirmText = op === 'deleteUser' ? '确认注销' : op === 'purge' ? '永久删除' : '确认删除';
const needReason = ['banUser', 'deleteUser', 'setEligibility'].includes(op),
  results = ref<Record<string, string>>({}),
  skipped = ref<Record<string, string>>({}),
  impacts = ref<Record<string, string>>({});
const key = (row: Row) => rowKey(props.id, row);
const planned = computed(() => records.filter((r) => !skipped.value[key(r)]));
const ctrl = new AbortController();
const doneCount = ref(0),
  inFlight = ref(''),
  failed = ref(''),
  onlyAttention = ref(false);
const notStarted = computed(() =>
  Math.max(
    0,
    planned.value.length - doneCount.value - (failed.value ? 1 : 0) - (inFlight.value ? 1 : 0),
  ),
);
const displayed = computed(() =>
  onlyAttention.value
    ? planned.value.filter((r) => failed.value === key(r) || !results.value[key(r)])
    : props.rows,
);
function rowState(r: Row) {
  if (key(r) === failed.value) return 'bad';
  if (!eligible(props.id, props.choice, r) || skipped.value[key(r)]) return 'quiet';
  if (results.value[key(r)]) return 'good';
  return inFlight.value === key(r) ? 'info' : 'quiet';
}
const previewComplete = ref(!['deleteUpstream', 'purge'].includes(op));
async function prepare() {
  if (previewComplete.value) return;
  reading.value = true;
  problem.value = '';
  try {
    if (op === 'deleteUpstream') {
      const ids = records.map(key);
      for (let i = 0; i < ids.length; i += 100) {
        const response = entity(
          await backend.send('upstreamModelReferences', {
            query: { ids: ids.slice(i, i + 100).join(',') },
            signal: ctrl.signal,
          }),
        );
        for (const item of listOf(response.items))
          skipped.value[asText(item, 'upstreamId')] =
            '仍关联 ' + asText(item, 'displayName') + ' 等模型';
      }
    }
    if (op === 'purge') {
      for (const row of records) {
        if (ctrl.signal.aborted) return;
        const o = entity(
          await backend.send('purgeImpact', {
            params: { characterId: key(row) },
            signal: ctrl.signal,
          }),
        );
        if (o.name !== row.name || !o.counts) throw new Error('角色已更改，请刷新列表。');
        const c = entity(o.counts);
        impacts.value[key(row)] =
          '联系人 ' +
          format('contacts', c.contacts) +
          ' · 会话 ' +
          format('conversations', c.conversations) +
          ' · 消息 ' +
          format('messages', c.messages);
      }
    }
    previewComplete.value = true;
  } catch (e) {
    if (!ctrl.signal.aborted) problem.value = explain(e);
  } finally {
    reading.value = false;
  }
}
function verify() {
  if (!previewComplete.value || !planned.value.length) return;
  if (destructive && phrase.value !== confirmText) {
    problem.value = '请核对并输入确认文字。';
    return;
  }
  for (const row of planned.value) {
    const errors = validate(op, requestFor(props.choice, row, reason.value, override.value));
    if (Object.keys(errors).length) {
      problem.value = titleOf(row) + ' · ' + Object.values(errors)[0];
      return;
    }
  }
  problem.value = '';
  reviewed.value = true;
  emit('dirty', true);
}
async function commit() {
  if (
    !reviewed.value ||
    busy.value ||
    finished.value ||
    !previewComplete.value ||
    !planned.value.length
  )
    return;
  busy.value = true;
  for (const row of planned.value) {
    if (stop.value || ctrl.signal.aborted) break;
    inFlight.value = key(row);
    try {
      const data = await backend.send(op, {
        ...requestFor(props.choice, row, reason.value, override.value),
        signal: ctrl.signal,
      });
      results.value[key(row)] = entity(data).status === 'pending_check' ? '等待检查' : '已提交';
      doneCount.value++;
    } catch (e) {
      failed.value = key(row);
      results.value[key(row)] = '需核对 · ' + explain(e, true);
      stop.value = true;
    } finally {
      inFlight.value = '';
    }
  }
  busy.value = false;
  finished.value = true;
  emit('done');
  emit('dirty', false);
}
function close() {
  if (!busy.value) emit('close');
}
onMounted(prepare);
onBeforeUnmount(() => {
  ctrl.abort();
  emit('dirty', false);
});
</script>
<template>
  <Layer :title="'批量' + choice.label" :busy="busy" @close="close">
    <div v-if="busy || finished" class="batch-status" role="status" aria-live="polite">
      <div class="infoline">
        <strong>{{
          busy
            ? stop
              ? '将在当前项后停止'
              : '正在处理'
            : failed
              ? '已中止，请核对结果'
              : notStarted
                ? '已停止'
                : '本批已处理'
        }}</strong>
        <span>{{ doneCount }} / {{ planned.length }}</span>
      </div>
      <progress :value="doneCount" :max="planned.length" aria-label="已收到回执的记录"></progress>
      <div class="batch-totals">
        <span>已提交 {{ doneCount }}</span
        ><span v-if="failed">需核对 1</span
        ><span>{{ finished ? '未执行' : '等待中' }} {{ notStarted }}</span
        ><span v-if="rows.length !== planned.length"
          >已跳过 {{ rows.length - planned.length }}</span
        >
      </div>
      <button
        v-if="finished && (failed || notStarted)"
        class="tlink"
        @click="onlyAttention = !onlyAttention"
      >
        {{ onlyAttention ? '查看全部记录' : '只看需核对和未执行' }}
      </button>
    </div>
    <div v-else class="notice" :class="danger(op) || destructive ? 'warn' : 'neutral'">
      选择 {{ rows.length }} 条，将处理 {{ planned.length }} 条。不符合条件的条目会跳过。
    </div>
    <div v-if="reading" class="notice neutral">正在核对影响范围…</div>
    <div v-if="problem" class="notice bad" role="alert">
      {{ problem }}<button v-if="!previewComplete" class="tlink" @click="prepare">重试核对</button>
    </div>
    <div v-if="needReason && !reviewed" class="fieldgrid">
      <Field
        v-if="op === 'setEligibility'"
        :op="op"
        name="override"
        :spec="shape(op).properties?.override || {}"
        required
        path="body.override"
        v-model="override"
        :errors="{}"
      />
      <label class="prompt"
        >处理原因<textarea
          v-model="reason"
          rows="3"
          maxlength="200"
          placeholder="填写可供复核的原因"
        />
      </label>
    </div>
    <div v-if="op === 'setEligibility' && override == null" class="notice warn">
      将清除人工覆盖，恢复自动判定。
    </div>
    <p v-if="reviewed && needReason" class="notice neutral">{{ reason }}</p>
    <label v-if="destructive && !reviewed" class="prompt"
      >不可撤销。请输入「{{ confirmText }}」<input v-model="phrase" autocomplete="off"
    /></label>
    <div class="batch-list">
      <article v-for="row in displayed" :key="key(row)" :class="'result-' + rowState(row)">
        <div>
          <b>{{ titleOf(row) }}</b
          ><small v-if="row.user">@{{ entity(row.user).username }}</small
          ><small>{{ key(row) }}</small
          ><small v-if="impacts[key(row)]">{{ impacts[key(row)] }}</small>
        </div>
        <span>{{
          skipped[key(row)] ||
          (!eligible(id, choice, row)
            ? '状态不符'
            : results[key(row)] ||
              (finished ? '未执行' : inFlight === key(row) ? '提交中' : '待处理'))
        }}</span>
      </article>
    </div>
    <template #footer>
      <button v-if="busy" class="btn" :disabled="stop" @click="stop = true">
        {{ stop ? '正在停止…' : '当前项后停止' }}
      </button>
      <template v-else-if="!finished"
        ><button class="btn" @click="close">取消</button>
        <button
          v-if="!reviewed"
          class="primary"
          :disabled="!planned.length || reading || !previewComplete"
          @click="verify"
        >
          下一步，核对
        </button>
        <template v-else
          ><button class="btn" @click="reviewed = false">返回</button
          ><button :class="danger(op) || destructive ? 'solid-danger' : 'primary'" @click="commit">
            确认{{ choice.label }} {{ planned.length }} 条
          </button></template
        ></template
      >
      <button v-else class="primary" @click="close"><Glyph name="Check" />完成</button></template
    >
  </Layer>
</template>
<style scoped>
.batch-status {
  display: grid;
  gap: 10px;
  background: var(--soft);
  padding: 16px 18px;
  border-radius: 12px;
  margin-bottom: 16px;
}
.batch-status progress {
  width: 100%;
  height: 7px;
  border-radius: 8px;
  overflow: hidden;
  accent-color: var(--green);
  border: none;
}
.batch-status progress::-webkit-progress-bar {
  background: var(--heavy);
}
.batch-status progress::-webkit-progress-value {
  background: var(--green);
}
.batch-totals {
  display: flex;
  flex-wrap: wrap;
  gap: 7px 16px;
  color: var(--gray);
  font-size: 13px;
}
.batch-status button {
  justify-self: start;
}
.batch-list article.result-bad > span {
  color: var(--danger);
}
.batch-list article.result-good > span {
  color: var(--green);
}
.batch-list article.result-info > span {
  color: var(--blue);
}
</style>
