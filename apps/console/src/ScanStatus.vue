<script setup lang="ts">
import { onBeforeUnmount, onMounted, shallowRef, watch } from 'vue';
import type { z } from 'zod';
import { endpoints } from './ops';
import { useRuntime } from './runtime';
import { whenVisible } from './freshness';
import { choice, formatTime } from './presentation';
import Glyph from './Glyph.vue';

const props = defineProps<{ paused: boolean; membership: boolean; hint: string }>();
const { backend, jump } = useRuntime();
// 与用户端下单前的判断同源。档位和会员报价里的 paymentEnabled 是旧客户端兼容值。
const schema = endpoints.scanStatus.response;
type Snapshot = z.infer<typeof schema> & { checkedAt: string };
const state = shallowRef<Snapshot | 'loading' | 'unknown'>('loading');
let active: AbortController | undefined;

function invalidate() {
  active?.abort();
  state.value = navigator.onLine ? 'loading' : 'unknown';
}
async function refresh() {
  active?.abort();
  const request = new AbortController();
  active = request;
  if (state.value === 'unknown') state.value = 'loading';
  try {
    const data = await backend.send('scanStatus', {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
    });
    if (!request.signal.aborted)
      state.value = { ...schema.parse(data), checkedAt: new Date().toISOString() };
  } catch {
    if (!request.signal.aborted) state.value = 'unknown';
  }
}
if (backend.sample) {
  onMounted(refresh);
} else {
  const request = whenVisible(refresh, () => props.paused, 30_000);
  watch(
    () => props.paused,
    (paused) => {
      if (paused) invalidate();
      else request();
    },
  );
  onMounted(() => {
    window.addEventListener('offline', invalidate);
    document.addEventListener('visibilitychange', invalidate);
    if (!navigator.onLine) invalidate();
    request();
  });
  onBeforeUnmount(() => {
    window.removeEventListener('offline', invalidate);
    document.removeEventListener('visibilitychange', invalidate);
  });
}
onBeforeUnmount(() => active?.abort());
</script>

<template>
  <section class="scan-status" aria-label="收款状态">
    <div class="scan-heading">
      <h3>收款状态</h3>
      <small v-if="typeof state !== 'string'" class="caption">
        查询于 {{ formatTime(state.checkedAt, true).split(' ').at(-1) }}
      </small>
    </div>
    <div role="status">
      <p v-if="state === 'loading'" class="caption">正在查询收款状态…</p>
      <div v-else-if="state === 'unknown'" class="notice warn">
        暂时无法确认收款状态
        <button type="button" class="tlink" @click="refresh">重试</button>
      </div>
      <template v-else>
        <dl>
          <div>
            <dt>扫码收款</dt>
            <dd>
              <span class="tag" :class="state.enabled ? 'good' : 'quiet'">{{
                state.enabled ? '已开启' : '未开启'
              }}</span>
            </dd>
          </div>
          <div>
            <dt>收款设备</dt>
            <dd>
              <span class="tag" :class="state.monitorOnline ? 'good' : 'wait'">{{
                state.monitorOnline ? '在线' : '离线'
              }}</span>
            </dd>
          </div>
          <div>
            <dt>已配置渠道</dt>
            <dd>{{ state.channels.map((v) => choice('channel', v)).join('、') || '未配置' }}</dd>
          </div>
        </dl>
        <p v-if="state.enabled && !state.monitorOnline" class="notice warn">
          到账监控未连接，暂时无法创建扫码订单。
        </p>
        <p v-else-if="state.enabled && !state.channels.length" class="notice warn">
          尚未配置收款码，暂时无法创建扫码订单。
        </p>
      </template>
    </div>
    <div class="scan-links">
      <button type="button" class="tlink" @click="jump('collectionSettings')">
        收款设置 <Glyph name="ArrowUpRight" :size="14" />
      </button>
      <button type="button" class="tlink" @click="jump('devices')">
        查看收款设备 <Glyph name="ArrowUpRight" :size="14" />
      </button>
    </div>
    <details>
      <summary>
        <span>「{{ membership ? '联系管理员开通' : '联系管理员充值' }}」提示文案</span>
        <Glyph name="ChevronDown" :size="15" />
      </summary>
      <p>{{ hint || '未填写，使用系统默认提示。' }}</p>
    </details>
  </section>
</template>

<style scoped>
.scan-status {
  margin-top: 22px;
  border-top: 1px solid var(--line);
}
.scan-heading,
.scan-links,
summary {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 14px;
}
.scan-heading {
  justify-content: space-between;
  padding: 18px 0 16px;
}
h3 {
  font-size: 16px;
}
dl {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
}
dl > div + div {
  border-left: 1px solid var(--line);
  padding-left: clamp(16px, 3vw, 36px);
}
dt,
summary {
  color: var(--gray);
  font-size: 13px;
}
dd {
  display: flex;
  align-items: center;
  min-height: 26px;
  margin-top: 6px;
  font-weight: 500;
}
.scan-links {
  margin: 12px 0;
  gap: 6px 22px;
}
.notice {
  margin: 12px 0 0;
  align-items: center;
  flex-wrap: wrap;
}
details {
  border-top: 1px solid var(--line2);
  padding-top: 10px;
}
summary {
  min-height: 32px;
  gap: 6px;
  justify-content: flex-start;
  list-style: none;
  cursor: pointer;
}
summary > svg:last-child {
  margin-left: 0;
}
details p {
  margin: 6px 0 4px;
  padding: 12px 14px;
  border-radius: 9px;
  background: var(--soft);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
@media (max-width: 600px) {
  dl {
    grid-template-columns: 1fr;
    gap: 12px;
  }
  dl > div {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  dl > div + div {
    border: 0;
    padding: 0;
  }
  dd {
    margin: 0;
  }
}
</style>
