<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { names, type Op, type Row } from './ops';
import { rowKey, selectable as allowed } from './bulk';
import { canDo, danger } from './schema';
import { fieldValue, format, label, titleOf } from './presentation';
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
}>();
const emit = defineEmits<{
  open: [row: Row];
  action: [id: Op, row: Row];
  select: [v: Row[]];
  sort: [key: string];
}>();
const heading = ref(''),
  asc = ref(true);
const serverSort = computed<Partial<Record<string, string>>>(() =>
  props.page.id === 'userPage'
    ? {
        'user.createdAt': 'registered',
        'account.balancePoints': 'balance',
        'user.lastActiveAt': 'active',
        'account.spentLast30DaysPoints': 'spent',
      }
    : props.page.id === 'modelPage'
      ? { displayName: 'name', pointsPerReply: 'reply', displayMultiplier: 'multiplier' }
      : {},
);
function sort(k: string) {
  asc.value = heading.value === k ? !asc.value : true;
  heading.value = k;
  let s = serverSort.value[k];
  if (s)
    emit(
      'sort',
      s === 'registered' ? (asc.value ? 'oldest' : 'newest') : s + (asc.value ? '_asc' : '_desc'),
    );
}
const displayed = computed(() => {
  const a = heading.value;
  if (!a || serverSort.value[a]) return props.rows;
  const two = (x: Row, y: Row) => {
    const l = fieldValue(x, a),
      r = fieldValue(y, a);
    return (
      (typeof l === 'number' && typeof r === 'number'
        ? l - r
        : format(a, l).localeCompare(format(a, r), 'zh-Hans', { numeric: true })) *
      (asc.value ? 1 : -1)
    );
  };
  return [...props.rows].sort(two);
});
const rid = (item: Row) => rowKey(props.page.id, item);
const available = computed(() => displayed.value.filter((x) => allowed(props.page.id, x)));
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
const header = (c: string) =>
  (
    ({
      user: '用户',
      'user.createdAt': '注册时间',
      name: '名称',
      displayName: props.page.id === 'modelPage' ? '模型名称' : '名称',
      title: props.page.id === 'issues' ? '问题' : '标题',
      priceFen: '实付金额',
      pointsPerReply: '每条约需（积分）',
      amountFen: '金额',
      keys: '分组',
      items: '明细数量',
      userId: '用户',
      acknowledgedAt: '处理状态',
      text: props.page.id === 'tickets' ? '工单内容' : '内容',
      categoryId: '分类',
      roleName: '申请角色',
      createdAt: props.page.id === 'userPage' ? '注册时间' : '创建时间',
    }) as Record<string, string>
  )[c] || label(c);
const numeric = (k: string) =>
  /Points$|Micros$|Fen$|Count$|^(?:points|calls|months|affectedUsers|avgLatencyMs|latencyMs|occurrences|totalTokens|pointsPerReply|displayMultiplier|rank|relativeRank|suggestedRank)$/.test(
    k,
  );
watch(
  () => props.page.id,
  () => {
    heading.value = '';
  },
);
</script>
<template>
  <div class="grid-wrap">
    <table class="records">
      <thead>
        <tr>
          <th v-if="selectable" class="check">
            <input
              type="checkbox"
              :aria-label="marked ? '取消本页' : '选择本页'"
              :checked="marked"
              :disabled="!available.length"
              :indeterminate="!marked && rows.some((x) => picked.has(rid(x)))"
              @change="emit('select', available)"
            />
          </th>
          <th
            v-for="c in cols"
            :key="c"
            :class="{ numeric: numeric(c) }"
            :aria-sort="heading === c ? (asc ? 'ascending' : 'descending') : undefined"
          >
            <button @click="sort(c)" :title="serverSort[c] ? '按全部结果排序' : '按当前页排序'">
              {{ header(c) }}
              <Glyph
                :name="heading === c ? (asc ? 'ArrowUp' : 'ArrowDown') : 'ArrowUpDown'"
                :size="13"
              />
            </button>
          </th>
          <th class="grid-actions">操作</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="(r, i) of displayed"
          :key="i"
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
            :data-caption="header(c)"
            :class="{ identifier: j === 0, numeric: numeric(c) }"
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
.compact-title {
  display: none;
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
