<script setup lang="ts">
import { computed } from 'vue';
import { names, type Op, type Row } from './ops';
import { rowKey, selectable as allowed } from './bulk';
import { canDo, danger } from './schema';
import { titleOf } from './presentation';
import { columnTitle, nextOrder, sortPairs, type Order } from './ordering';
import type { Screen } from './sections';
import Cell from './Cell.vue';
import Glyph from './Glyph.vue';
const props = defineProps<{
  page: Screen;
  rows: Row[];
  cols: string[];
  labels: Record<string, string>;
  selectable: boolean;
  selection: string[];
  order?: Order;
  paged: boolean;
  updating: boolean;
}>();
const emit = defineEmits<{
  open: [row: Row];
  listing: [row: Row];
  action: [id: Op, row: Row];
  select: [v: Row[]];
  sort: [key: string];
}>();
const serverSort = sortPairs(props.page.id);
const header = (k: string) => columnTitle(props.page.id, k);
const smallLabels: Record<string, string> = {
  'account.balancePoints': '余额',
  'account.spentLast30DaysPoints': '消耗',
  pointsPerReply: '单条积分',
  displayMultiplier: '倍率',
  todayCalls: '调用',
  todayCostMicros: '成本',
  lastTestedAt: '测试',
  enabled: '启用',
  totalCount: '发生次数',
};
const compactSorts = Object.keys(serverSort);
const icon = (k: string) =>
  props.order?.column !== k ? 'ArrowUpDown' : props.order.asc ? 'ArrowUp' : 'ArrowDown';
function direction(k: string, asc: boolean) {
  if (k === 'acknowledgedAt') return asc ? '待处理在前' : '已处理在前';
  if (k.endsWith('At')) return asc ? '最早在前' : '最晚在前';
  return asc ? '升序' : '降序';
}
function hint(k: string) {
  const scope = serverSort[k] || !props.paged ? '全部结果' : '仅当前页';
  const current = props.order?.column === k ? direction(k, props.order.asc) + '，' : '';
  return scope + ' · ' + current + '点击切换为' + direction(k, nextOrder(k, props.order).asc);
}
const rid = (item: Row) => rowKey(props.page.id, item);
const available = computed(() => props.rows.filter((x) => allowed(props.page.id, x)));
const picked = computed(() => new Set(props.selection));
const marked = computed(
  () => !!available.value.length && available.value.every((r) => picked.value.has(rid(r))),
);
const can = (r: Row) =>
  props.page.actions.find(
    (a) =>
      canDo(a, r) &&
      !danger(a) &&
      ![
        'matchReceipt',
        'manualReceipt',
        'triggerSearch',
        'testModel',
        'testUpstream',
        'createUpstreamBill',
        'deviceState',
        'previewDeleteModels',
        'acknowledgeAdminAlert',
        'restoreWork',
        'setEligibility',
        'activatePriceVersion',
      ].includes(a),
  );
const compact: Partial<Record<Op, string>> = {
  updateUpstream: '编辑',
  upsertModel: '配置',
  retryDeletion: '重试注销',
  updatePriceDraft: '改价',
  updatePack: '编辑',
  updateArenaName: '校正名称',
  updateVersionPolicy: '版本策略',
  legacyRestore: '恢复',
  setDefaultVoice: '默认音色',
  listUpstreamModels: '模型列表',
  deviceState: '设备状态',
  lookupModelsDev: '参考价',
  createOrder: '开通续费',
};
const numeric = (k: string) =>
  /Points$|Micros$|Fen$|Count$|^(?:points|calls|months|affectedUsers|avgLatencyMs|latencyMs|occurrences|totalTokens|pointsPerReply|displayMultiplier|rank|relativeRank|suggestedRank)$/.test(
    k,
  );
</script>
<template>
  <nav v-if="compactSorts.length" class="compact-sorts" aria-label="列表排序">
    <button
      v-for="k in compactSorts"
      :key="k"
      type="button"
      :class="{ current: order?.column === k }"
      :aria-description="hint(k)"
      :title="hint(k)"
      @click="emit('sort', k)"
    >
      {{ smallLabels[k] || header(k) }}<Glyph :name="icon(k)" :size="13" />
    </button>
  </nav>
  <div
    class="grid-wrap"
    :class="{
      'users-wrap': page.id === 'userPage',
      'models-wrap': page.id === 'modelPage',
      'upstreams-wrap': page.id === 'listUpstreams',
    }"
    :aria-busy="updating"
  >
    <table
      class="records"
      :class="{
        'user-records': page.id === 'userPage',
        'model-records': page.id === 'modelPage',
        'upstream-records': page.id === 'listUpstreams',
      }"
    >
      <thead>
        <tr>
          <th v-if="selectable" class="check">
            <input
              type="checkbox"
              :aria-label="marked ? '取消本页' : '选择本页'"
              :checked="marked"
              :disabled="updating || !available.length"
              :indeterminate="!marked && rows.some((x) => picked.has(rid(x)))"
              @change="emit('select', available)"
            />
          </th>
          <th
            v-for="c in cols"
            :key="c"
            :data-column="c"
            :class="{ numeric: numeric(c) }"
            :aria-sort="order?.column === c ? (order.asc ? 'ascending' : 'descending') : undefined"
          >
            <button
              type="button"
              :class="{ 'server-sort': !!serverSort[c] }"
              :title="hint(c)"
              :aria-label="header(c)"
              :aria-description="hint(c)"
              :aria-disabled="updating && !serverSort[c] ? true : undefined"
              @click="emit('sort', c)"
            >
              <template
                v-if="
                  ((page.id === 'modelPage' && c !== 'enabled') || page.id === 'listUpstreams') &&
                  smallLabels[c]
                "
              >
                <span class="full-title">{{ header(c) }}</span>
                <span class="compact-title">{{ smallLabels[c] }}</span> </template
              ><template v-else>{{ header(c) }}</template
              ><Glyph :name="icon(c)" :size="13" />
            </button>
          </th>
          <th class="grid-actions">操作</th>
        </tr>
      </thead>
      <tbody :inert="updating">
        <tr
          v-for="(r, i) of rows"
          :key="rid(r) || i"
          @click="emit('open', r)"
          :class="{ picked: selectable && picked.has(rid(r)) }"
        >
          <td v-if="selectable" class="check" @click.stop>
            <input
              type="checkbox"
              :disabled="!allowed(page.id, r)"
              :aria-label="'选择 ' + titleOf(r)"
              :checked="picked.has(rid(r))"
              @change="emit('select', [r])"
            />
          </td>
          <td
            v-for="(c, j) in cols"
            :key="c"
            :data-caption="c === 'user.lastActiveAt' ? '最近活跃' : header(c)"
            :class="{ identifier: j === 0, numeric: numeric(c), 'time-cell': c.endsWith('At') }"
          >
            <button v-if="j === 0" class="record-link" @click.stop="emit('open', r)">
              <Cell :row="r" :column="c" primary :labels="labels" />
            </button>
            <Cell v-else :row="r" :column="c" :labels="labels" />
          </td>
          <td class="grid-actions">
            <div>
              <button
                v-if="can(r)"
                class="tlink"
                :aria-label="names[can(r)!]"
                @click.stop="emit('action', can(r)!, r)"
              >
                <template v-if="compact[can(r)!]"
                  ><span class="full-title">{{ names[can(r)!] }}</span
                  ><span class="compact-title">{{ compact[can(r)!] }}</span></template
                ><template v-else>{{ names[can(r)!] }}</template>
              </button>
              <button v-else class="tlink" @click.stop="emit('open', r)">详情</button>
              <button
                v-if="page.id === 'modelPage' && !r.deletedAt && typeof r.enabled === 'boolean'"
                type="button"
                class="tlink listing"
                :class="{ delist: r.enabled }"
                :aria-description="String(r.modelKey)"
                @click.stop="emit('listing', r)"
              >
                {{ r.enabled ? '下架' : '上架' }}
              </button>
              <button
                v-if="
                  page.id === 'listUpstreams' &&
                  r.upstreamId &&
                  !r.deletedAt &&
                  typeof r.enabled === 'boolean'
                "
                type="button"
                class="tlink listing"
                :disabled="updating"
                :class="{ delist: r.enabled }"
                :aria-description="String(r.name)"
                @click.stop="emit('listing', r)"
              >
                {{ r.enabled ? '停用' : '启用' }}
              </button>
              <button
                v-if="can(r)"
                class="icon"
                :aria-label="'更多操作 · ' + titleOf(r)"
                @click.stop="emit('open', r)"
              >
                <Glyph name="Ellipsis" />
              </button>
            </div>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
<style scoped>
.records th > .server-sort svg {
  opacity: 0.78;
}
.records th[aria-sort] button svg {
  color: currentColor;
  opacity: 1;
}
.records tbody[inert] {
  pointer-events: none;
}
.listing.delist {
  color: var(--warn);
}
:is(.upstream-records, .model-records) .grid-actions > div {
  gap: 12px;
}
:is(.upstream-records, .model-records) .grid-actions .tlink {
  min-width: 36px;
  min-height: 36px;
  white-space: nowrap;
}
@media (min-width: 706px) {
  .upstreams-wrap {
    container-type: inline-size;
  }
  .upstream-records {
    table-layout: fixed;
  }
  .upstream-records th[data-column='status'] {
    width: 10%;
  }
  .upstream-records th[data-column='enabled'] {
    width: 10%;
  }
  .upstream-records th[data-column='provider'] {
    width: 11%;
  }
  .upstream-records th[data-column='todayCalls'] {
    width: 10%;
  }
  .upstream-records th[data-column='todayCostMicros'] {
    width: 11%;
  }
  .upstream-records th[data-column='lastTestedAt'] {
    width: 13%;
  }
  .upstream-records td:not(.check, .grid-actions),
  .upstream-records th:not(.check, .grid-actions) {
    padding-inline: 8px;
  }
  .upstream-records :deep(.tag) {
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .upstream-records td:not(.identifier) :deep(.value-lines > span) {
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .upstream-records .grid-actions {
    width: 180px;
    min-width: 180px;
  }
  @container (max-width: 999px) {
    .upstream-records .grid-actions {
      width: 122px;
      min-width: 0;
      padding-inline: 5px;
    }
    .upstream-records .grid-actions > div {
      gap: 4px;
    }
    .upstream-records .check {
      width: 30px;
      min-width: 0;
      padding-left: 8px;
    }
    .upstream-records .full-title,
    .upstream-records :deep(.face) {
      display: none;
    }
    .upstream-records .compact-title {
      display: inline;
    }
    .upstream-records th[data-column='status'],
    .upstream-records th[data-column='enabled'] {
      width: 78px;
    }
    .upstream-records th[data-column='todayCalls'] {
      width: 56px;
    }
    .upstream-records th[data-column='todayCostMicros'] {
      width: 75px;
    }
    .upstream-records th[data-column='lastTestedAt'] {
      width: 74px;
    }
    .upstream-records th > button {
      gap: 3px;
    }
    .upstream-records td:not(.check, .grid-actions),
    .upstream-records th:not(.check, .grid-actions) {
      padding-inline: 4px;
    }
    .upstream-records :deep(.tag) {
      padding-inline: 5px;
    }
    .upstream-records :deep(.tag::before) {
      flex-shrink: 0;
    }
  }
  .models-wrap {
    container-type: inline-size;
  }
  .model-records {
    table-layout: fixed;
  }
  .model-records th[data-column='enabled'] {
    width: 96px;
  }
  .model-records th[data-column='scenarios'] {
    width: 12%;
  }
  .model-records th[data-column='pointsPerReply'] {
    width: 139px;
  }
  .model-records th[data-column='displayMultiplier'] {
    width: 103px;
  }
  .model-records th[data-column='availability'] {
    width: 112px;
  }
  .model-records .grid-actions {
    width: 172px;
  }
  .model-records :deep(.tag) {
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .model-records :deep(.tag::before) {
    flex-shrink: 0;
  }
  .model-records td:not(.check, .grid-actions),
  .model-records th:not(.check, .grid-actions) {
    padding-inline: 9px;
  }
  @container (max-width:949px) {
    .model-records th[data-column='enabled'] {
      width: 84px;
    }
    .model-records th[data-column='scenarios'] {
      width: 84px;
    }
    .model-records th[data-column='pointsPerReply'] {
      width: 86px;
    }
    .model-records th[data-column='displayMultiplier'] {
      width: 64px;
    }
    .model-records th[data-column='availability'] {
      width: 90px;
    }
    .model-records .grid-actions {
      width: 120px;
      padding-inline: 5px;
    }
    .model-records .grid-actions > div {
      gap: 4px;
    }
    .model-records td:not(.check, .grid-actions),
    .model-records th:not(.check, .grid-actions) {
      padding-inline: 5px;
    }
    .model-records .full-title,
    .model-records :deep(.face) {
      display: none;
    }
    .model-records .compact-title {
      display: inline;
    }
    .model-records :deep(.vendor-mark) {
      --side: 24px;
    }
    .model-records :deep(.data-value) {
      gap: 6px;
    }
    .model-records .check {
      width: 30px;
      min-width: 0;
      padding-left: 8px;
    }
    .model-records th > button {
      gap: 3px;
    }
    .model-records :deep(.tag) {
      padding-inline: 5px;
    }
  }
  .user-records {
    table-layout: fixed;
    min-width: 924px;
  }
  .user-records th[data-column='account.balancePoints'] {
    width: 115px;
  }
  .user-records th[data-column='user.membership'] {
    width: 96px;
  }
  .user-records th[data-column='account.spentLast30DaysPoints'] {
    width: 126px;
  }
  .user-records th[data-column='user.lastActiveAt'],
  .user-records th[data-column='user.createdAt'] {
    width: 153px;
  }
  .user-records td:not(.check, .grid-actions),
  .user-records th:not(.check, .grid-actions) {
    padding-inline: 10px;
  }
  .users-wrap {
    container-type: inline-size;
  }
  @container (max-width: 923px) {
    .user-records {
      min-width: 0;
    }
    .user-records th[data-column='account.balancePoints'] {
      width: 83px;
    }
    .user-records th[data-column='user.membership'] {
      width: 66px;
    }
    .user-records th[data-column='account.spentLast30DaysPoints'] {
      width: 102px;
    }
    .user-records th[data-column='user.lastActiveAt'],
    .user-records th[data-column='user.createdAt'] {
      width: clamp(92px, 22cqi - 50px, 145px);
    }
    .user-records td:not(.check, .grid-actions),
    .user-records th:not(.check, .grid-actions) {
      padding-inline: 5px;
    }
    .user-records th[data-column='user.lastActiveAt'] {
      padding-left: 10px;
    }
    .user-records th > button {
      gap: 4px;
    }
    .user-records .check {
      width: 32px;
      min-width: 0;
      padding-left: 9px;
    }
    .user-records .grid-actions {
      width: 95px;
      padding-inline: 5px;
    }
    .user-records .grid-actions > div {
      gap: 2px;
    }
    .user-records td {
      font-size: 13px;
    }
    .user-records .time-cell :deep(.value-lines > span) {
      white-space: normal;
    }
    .user-records :deep(.tag) {
      padding-inline: 5px;
    }
  }
  @container (max-width: 739px) {
    .user-records :deep(.face) {
      display: none;
    }
  }
}
.compact-sorts,
.compact-title {
  display: none;
}
@media (max-width: 705px) {
  :is(.upstream-records, .model-records) td.identifier {
    padding-right: 0;
  }
  :is(.upstream-records, .model-records) td.grid-actions {
    position: static;
    grid-column: 1/-1;
    width: 100%;
    padding-top: 4px;
    border-top: 1px solid var(--line2);
  }
  :is(.upstream-records, .model-records) .grid-actions > div {
    gap: 16px;
  }
  :is(.upstream-records, .model-records) .grid-actions .tlink {
    font-size: 14px;
    min-width: 48px;
    min-height: 42px;
  }
  :is(.upstream-records, .model-records) .grid-actions .icon {
    width: 42px;
    height: 42px;
  }
  .compact-sorts {
    display: flex;
    flex-wrap: wrap;
    gap: 0 8px;
    padding: 0 12px;
    background: var(--soft);
    border-top: 1px solid var(--line);
  }
  .compact-sorts button {
    flex: 1 0 auto;
    min-height: 42px;
    gap: 4px;
    font-size: 13px;
    color: var(--gray);
  }
  .compact-sorts button.current {
    color: var(--green);
    font-weight: 600;
  }
  .compact-sorts button:not(.current) svg {
    color: var(--dim);
  }
}
@media (max-width: 600px) {
  .full-title {
    display: none;
  }
  .compact-title {
    display: inline;
  }
}
</style>
