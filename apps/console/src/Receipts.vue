<script setup lang="ts">
import { ref, shallowRef, computed, onBeforeUnmount, onMounted } from 'vue';
import { asText, entity, listOf, type Row } from './ops';
import { receiptChanged } from './verification';
import { actor, fen, formatTime, choice, explain, redact } from './presentation';
import { useRuntime } from './runtime';
import Glyph from './Glyph.vue';
const props = defineProps<{ row: Row; target: unknown }>();
const emit = defineEmits<{
  pick: [id: unknown, reason: string, who: string, userId?: string];
  ready: [ok: boolean];
}>();
const { backend } = useRuntime(),
  controller = new AbortController();
const orders = shallowRef<Row[]>([]),
  labels = shallowRef<Record<string, string>>({}),
  cursor = ref(''),
  pending = ref(true),
  error = ref(''),
  note = ref(''),
  show = ref(false);
const receiptId = computed(() => asText(props.row, 'receiptId') || asText(props.row, 'id'));
async function read() {
  emit('ready', false);
  if (!receiptId.value) {
    error.value = '未找到到账编号，请刷新记录。';
    pending.value = false;
    return;
  }
  pending.value = true;
  error.value = '';
  try {
    const result = entity(
      await backend.send('receiptDetails', {
        params: { receiptId: receiptId.value },
        query: { cursor: cursor.value || undefined, limit: 25 },
        signal: controller.signal,
      }),
    );
    if (receiptChanged(props.row, entity(result.receipt)))
      throw Error('到账状态、渠道或金额已变，请刷新核对。');
    const candidates = entity(result.candidates),
      next = listOf(candidates.items);
    note.value = redact(asText(result, 'noticeText'));
    const ids = [...new Set(next.map((x) => asText(x, 'userId')).filter(Boolean))];
    if (ids.length) {
      const data = entity(
        await backend.send('lookupLabels', {
          query: { ids: ids.join(',') },
          signal: controller.signal,
        }),
      );
      labels.value = {
        ...labels.value,
        ...Object.fromEntries(listOf(data.items).map((r) => [asText(r, 'userId'), actor(r)])),
      };
    }
    orders.value = cursor.value ? [...orders.value, ...next] : next;
    cursor.value = asText(candidates, 'nextCursor');
    emit('ready', true);
  } catch (e) {
    if (!controller.signal.aborted) {
      orders.value = [];
      note.value = '';
      cursor.value = '';
      emit('pick', undefined, '', '');
      error.value = explain(e);
    }
  } finally {
    pending.value = false;
  }
}
function pick(row: Row) {
  const id = asText(row, 'id'),
    userId = asText(row, 'userId'),
    who = labels.value[userId];
  emit(
    'pick',
    id,
    '已核对收款时间、渠道和金额，关联到账与应用订单',
    [who, '用户 ' + userId, '订单 ' + id].filter(Boolean).join(' · '),
    userId,
  );
}
onMounted(read);
onBeforeUnmount(() => controller.abort());
</script>
<template>
  <div class="receipts">
    <div class="infoline">
      <strong>{{ choice('channel', row.channel) }} {{ fen(row.amountFen) }}</strong
      ><span>{{ formatTime(row.observedAt, true) }}</span>
    </div>
    <button v-if="note" type="button" class="tlink" @click="show = !show">
      {{ show ? '隐藏通知' : '查看收款通知' }}
    </button>
    <div v-if="show" class="notice">{{ note }}</div>
    <h3>同渠道、同金额的订单</h3>
    <p v-if="pending" class="fine">正在查找候选…</p>
    <div v-if="error" class="notice bad">
      {{ error }} <button type="button" class="tlink" @click="read()">重试</button>
    </div>
    <p v-if="!orders.length && !pending && !error" class="muted">
      没有合适的订单，可以关闭后再核对。
    </p>
    <button
      type="button"
      v-for="item in orders"
      :key="String(item.id)"
      class="receipt-option"
      :aria-pressed="target === item.id"
      :disabled="pending || !!error"
      @click="pick(item)"
    >
      <Glyph :name="target === item.id ? 'CircleCheck' : 'CircleDot'" /><span
        ><b>{{ labels[asText(item, 'userId')] || '未找到昵称' }} · {{ item.title }}</b
        ><small>用户 {{ item.userId }}</small
        ><small>订单 {{ item.id }}</small
        ><small
          >{{ formatTime(item.createdAt, true) }} · {{ choice('status', item.status) }}</small
        ></span
      ><strong>{{ fen(item.amountFen) }}</strong>
    </button>
    <button v-if="cursor" type="button" class="tlink" @click="read" :disabled="pending">
      更多候选
    </button>
    <button
      type="button"
      class="receipt-option"
      :disabled="pending || !!error"
      :aria-pressed="target === null"
      @click="emit('pick', null, '', '忽略本次到账')"
    >
      <Glyph :name="target === null ? 'CircleCheck' : 'CircleDot'" />忽略这笔到账
    </button>
  </div>
</template>
