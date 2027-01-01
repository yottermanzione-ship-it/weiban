<script setup lang="ts">
import { ref, shallowRef, onMounted, onBeforeUnmount } from 'vue';
import { FreeChatOverview, FreeChatReviewQueue } from '@weiban/contracts';
import { useRuntime } from './runtime';
import Layer from './Layer.vue';
import { formatTime } from './presentation';
const props = defineProps<{ review: boolean }>();
const emit = defineEmits<{ close: []; done: [] }>();
const { backend, flash, managerId } = useRuntime();
const owner = managerId();
const pending = ref(false);
const key = ref<HTMLInputElement>();
const status = shallowRef<FreeChatOverview>();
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
    const result = FreeChatOverview.parse(
      await backend.send('getFreeChatPool', { signal: ac.signal }),
    );
    if (valid()) status.value = result;
  }
}
async function activatePrepared() {
  const preparedRevision = status.value?.preparedRevision;
  if (!preparedRevision) return;
  await action(async () => {
    const result = FreeChatOverview.parse(
      await backend.send('activatePreparedFreeChat', {
        body: { preparedRevision },
        signal: ac.signal,
      }),
    );
    if (!valid()) return;
    status.value = result;
    flash('已核验并启用当前环境的线路', 'ok');
  });
}
async function configure() {
  if (!key.value || !valid() || pending.value) return;
  const apiKey = key.value.value.trim();
  key.value.value = '';
  if (!/^freellmapi-[a-zA-Z0-9._~-]{8,480}$/u.test(apiKey)) {
    problem.value = '请输入完整的聚合服务密钥';
    return;
  }
  const prepared = status.value?.preparedRevision;
  const activeRevision = status.value?.activeRevision;
  await action(async () => {
    if (prepared) {
      await backend.send('prepareFreeChat', {
        body: { apiKey, preparedRevision: prepared },
        signal: ac.signal,
      });
      if (!valid()) return;
      await load();
      if (valid()) flash('已更新登记，线路仍处于停用状态', 'ok');
      return;
    }
    const result = FreeChatOverview.parse(
      await backend.send('provisionFreeChat', {
        body: { apiKey, activeRevision },
        signal: ac.signal,
      }),
    );
    if (!valid()) return;
    status.value = result;
    flash(
      activeRevision ? '密钥已更换，免费聊天开关保持原状' : '已保存，当前环境的免费聊天已开启',
      'ok',
    );
  });
}
async function toggle() {
  const current = status.value?.settings;
  if (!current) return;
  await action(async () => {
    const result = FreeChatOverview.parse(
      await backend.send('setFreeChatPool', {
        body: { ...current, enabled: !current.enabled, dailyLimit: 0 },
        signal: ac.signal,
      }),
    );
    if (valid()) status.value = result;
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
        <strong
          >{{ status.settings.enabled ? '已开启' : '未开启' }} · 今日调用
          {{ status.used }} 次</strong
        >
        <p>
          普通角色单聊可发文字或图片。累计充值和购买会员满 5 元可选用。每次 0
          积分，不设每日次数上限。
        </p>
        <p v-if="status.preparedRevision">
          本环境已登记密钥。启用后，符合条件的用户可以自行选择 V1
          Free，搜索也会优先使用免费线路。原有价格不变。
        </p>
        <p v-else-if="status.activeRevision">
          更换密钥不会改变免费聊天开关。线路暂停时，请单独点击恢复。
        </p>
        <p v-else>
          验证通过后启用本环境的免费模型和搜索优先线路。保留原有模型价格，不会替用户切换聊天模型。
        </p>
        <div class="row" v-if="status.preparedRevision">
          <button type="button" class="primary" :disabled="pending" @click="activatePrepared">
            核验并启用已登记线路
          </button>
        </div>
        <label
          >{{ status.preparedRevision ? '更换密钥（可选）' : 'FreeLLMAPI 密钥'
          }}<input
            ref="key"
            type="password"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            placeholder="只用于当前环境，保存后不回显"
            maxlength="500"
        /></label>
        <div class="row">
          <button
            :class="status.preparedRevision ? 'btn' : 'primary'"
            :disabled="pending"
            @click="configure"
          >
            {{ status.preparedRevision || status.activeRevision ? '验证并更换密钥' : '验证并启用' }}
          </button>
          <button
            v-if="status.settings.modelKeys.length && !status.preparedRevision"
            class="btn"
            :disabled="pending"
            @click="toggle"
          >
            {{ status.settings.enabled ? '暂停免费聊天' : '恢复免费聊天' }}
          </button>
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
