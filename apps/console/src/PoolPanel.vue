<script setup lang="ts">
import { ref, shallowRef, onMounted, onBeforeUnmount } from 'vue';
import { FreePoolBinding, FreeChatReviewQueue } from '@weiban/contracts';
import { useRuntime } from './runtime';
import Layer from './Layer.vue';
import { formatTime } from './presentation';
const props = defineProps<{ review: boolean }>();
const emit = defineEmits<{ close: []; done: [] }>();
const { backend, flash, managerId } = useRuntime();
const owner = managerId();
const pending = ref(false);
const key = ref<HTMLInputElement>();
const status = shallowRef<FreePoolBinding>();
const items = shallowRef<ReturnType<typeof FreeChatReviewQueue.parse>['items']>([]);
const selected = ref('');
const amount = ref('');
const problem = ref('');
const ac = new AbortController();
const money = (fen: number) => (fen / 100).toFixed(2);
function valid() {
  return !ac.signal.aborted && owner === managerId() && !backend.sample;
}
async function action(run: () => Promise<void>) {
  if (pending.value || !valid()) return;
  pending.value = true;
  problem.value = '';
  try {
    await run();
  } catch {
    if (valid()) problem.value = '暂未完成。请重新读取当前状态，核对后再试。';
  } finally {
    pending.value = false;
  }
}
async function load() {
  if (key.value) key.value.value = '';
  if (props.review) {
    const result = FreeChatReviewQueue.parse(
      await backend.send('freeChatReviews', { signal: ac.signal }),
    );
    if (valid()) items.value = result.items;
  } else {
    const result = FreePoolBinding.parse(
      await backend.send('getFreeChatPool', { signal: ac.signal }),
    );
    if (valid()) status.value = result;
  }
}
async function configure() {
  if (!key.value || !valid() || pending.value) return;
  const apiKey = key.value.value.trim();
  key.value.value = '';
  if (!/^freellmapi-[a-zA-Z0-9._~-]{8,480}$/u.test(apiKey)) {
    problem.value = '请输入完整的聚合服务密钥';
    return;
  }
  await action(async () => {
    const result = FreePoolBinding.parse(
      await backend.send('provisionFreeChat', {
        body: { apiKey, preparedRevision: status.value?.preparedRevision },
        signal: ac.signal,
      }),
    );
    if (!valid()) return;
    status.value = result;
    flash('已验证并保存。正式站尚未开放免费模型', 'ok');
  });
}
function start(entryId: string) {
  selected.value = entryId;
  amount.value = '';
  problem.value = '';
}
async function decide(entryId: string, recorded: number, recharge: boolean) {
  const value = amount.value.trim();
  if (!/^\d{1,7}(?:\.\d{1,2})?$/u.test(value)) {
    problem.value = '请填写金额，最多保留两位小数';
    return;
  }
  const confirmedFen = Math.round(Number(value) * 100);
  if (
    confirmedFen > recorded &&
    !(recharge && confirmedFen === 500 && recorded >= 490 && recorded < 500)
  ) {
    problem.value = recharge
      ? '确认金额不能超过补账金额，五元档差额除外'
      : '会员实收金额不能超过订单标价';
    return;
  }
  await action(async () => {
    await backend.send('decideFreeChatReview', {
      body: { entryId, confirmedFen },
      signal: ac.signal,
    });
    if (!valid()) return;
    selected.value = '';
    amount.value = '';
    flash('已核对，未改动积分余额', 'ok');
    await load();
  });
}
onMounted(() => void action(load));
onBeforeUnmount(() => {
  ac.abort();
  if (key.value) key.value.value = '';
});
</script>

<template>
  <Layer
    :title="review ? '免费资格核对' : 'V1 Free'"
    :busy="pending"
    :size="review ? 'lg' : 'sm'"
    @close="emit('close')"
  >
    <div class="pool">
      <template v-if="review">
        <p>
          这里只列未满 5 元、无法自动确认的人工入账。确认实际收到的钱，赠送或补偿记 0
          元。操作不增减积分。
        </p>
        <p v-if="!pending && !items.length && !problem">没有需要核对的入账。</p>
        <article v-for="r in items" :key="r.entryId">
          <div>
            <strong>{{ r.username || r.userId }}</strong> · {{ formatTime(r.createdAt) }} · 已确认
            ¥{{ money(r.creditedFen) }}
          </div>
          <p>{{ r.note || '无备注' }}</p>
          <div class="row">
            <span
              >{{ r.kind === 'membership' ? '会员订单标价' : '本次入账折合' }} ¥{{
                money(r.recordedFen)
              }}</span
            >
            <button
              v-if="selected !== r.entryId"
              class="btn"
              :disabled="pending"
              @click="start(r.entryId)"
            >
              核对
            </button>
            <template v-else>
              <label
                >计入金额（元）<input
                  v-model="amount"
                  inputmode="decimal"
                  maxlength="10"
                  placeholder="请填实收金额"
              /></label>
              <button
                class="btn"
                v-if="r.kind === 'recharge' && r.recordedFen >= 490 && r.recordedFen < 500"
                @click="amount = '5.00'"
              >
                按五元档
              </button>
              <button class="btn" @click="amount = '0.00'">不计入</button>
              <button
                class="primary"
                :disabled="pending"
                @click="decide(r.entryId, r.recordedFen, r.kind === 'recharge')"
              >
                确认这笔
              </button>
              <button class="btn" :disabled="pending" @click="selected = ''">取消</button>
            </template>
          </div>
        </article>
      </template>
      <template v-else-if="status">
        <strong>{{
          status.configured ? (status.verified ? '已验证并保存' : '已登记，待核验') : '待绑定'
        }}</strong>
        <p>此处只验证密钥并加密保存。正式用户暂时看不到该模型，现有定价和收款不变。</p>
        <label
          >FreeLLMAPI 密钥<input
            ref="key"
            type="password"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            placeholder="保存后不回显"
            maxlength="500"
        /></label>
        <div class="row">
          <button class="primary" :disabled="pending" @click="configure">验证并保存</button>
        </div>
      </template>
      <p v-if="problem" role="alert">{{ problem }}</p>
    </div>
    <template #footer
      ><button class="btn" :disabled="pending" @click="action(load)">重新读取</button
      ><button class="btn" :disabled="pending" @click="emit('done')">完成</button></template
    >
  </Layer>
</template>
<style scoped>
.pool {
  display: grid;
  gap: 12px;
  overflow-wrap: anywhere;
  line-height: 1.6;
}
.pool p {
  margin: 0;
}
.pool label {
  display: grid;
  gap: 6px;
  flex: 1;
  min-width: 150px;
}
.pool input {
  min-width: 0;
  width: 100%;
}
.pool article {
  display: grid;
  gap: 8px;
  padding: 14px 0;
  border-top: 1px solid var(--line);
}
.pool .row {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}
.pool [role='alert'] {
  color: var(--danger);
}
</style>
