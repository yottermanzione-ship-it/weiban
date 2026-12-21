<script setup lang="ts">
import { computed } from 'vue';
import { asText, entity, type Row } from './ops';
import { fieldValue, cellText, actor, choice, format, tone, brief } from './presentation';
import { safeImage } from './attachments';
import Glyph from './Glyph.vue';
import VendorMark from './VendorMark.vue';
const props = defineProps<{
  row: Row;
  column: string;
  primary?: boolean;
  labels: Record<string, string>;
}>();
const value = computed(() => fieldValue(props.row, props.column));
const item = computed(() => entity(props.row.user ?? props.row));
const display = computed(() => cellText(props.row, props.column, props.labels, value.value));
const subtitle = computed(() => {
  const r = props.row;
  if (props.column === 'user')
    return asText(item.value, 'username')
      ? '@' + asText(item.value, 'username')
      : brief(r.userId ?? r.reporterUserId);
  if (props.column === 'userId' && display.value !== brief(r.userId, 13))
    return brief(r.userId, 16);
  if (props.column === 'displayName')
    return asText(r, 'vendorName') && r.modelKey
      ? asText(r, 'vendorName') + ' · ' + asText(r, 'modelKey')
      : asText(r, 'entityKey');
  if (props.column === 'title' && r.fingerprint) return asText(r, 'lastVersion');
  if (props.column === 'name' && r.maskedKey) return brief(r.maskedKey, 24);
  if (props.column === 'name' && r.characterId) return choice('format', r.format);
  if (props.column === 'name' && r.paired) return brief(r.id);
  if (props.column === 'channel' && r.amountFen) return brief(r.id);
  if (props.column === 'roleName') return actor(r) || brief(r.userId);
  if (props.column === 'text' && r.ticketId) return brief(r.ticketId, 17);
  return '';
});
const pill = computed(() =>
  [
    'status',
    'kind',
    'severity',
    'enabled',
    'published',
    'ledgerConsistent',
    'renewal',
    'listed',
    'online',
    'paired',
    'isBuiltin',
    'acknowledgedAt',
    'user.membership',
    'active',
    'state',
    'availability',
    'userVisible',
    'inStore',
    'listenerConnected',
  ].includes(props.column),
);
const style = computed(() => {
  let v = value.value;
  if (props.column === 'acknowledgedAt') v = v ? 'resolved' : 'open';
  else if (props.column === 'availability') v = entity(v).available;
  else if (props.column === 'user.membership') v = entity(v).tier;
  return tone(v);
});
const picture = computed(() =>
  props.column === 'name' ? safeImage(props.row.avatarUrl ?? props.row.url) : '',
);
const hue = computed(() => {
  let s = display.value;
  return ['mint', 'lilac', 'sand', 'blue', 'rose'][
    Math.abs((s.codePointAt(0) || 0) + (s.codePointAt(s.length - 1) || 0)) % 5
  ];
});
const isNumber = computed(() => typeof value.value === 'number');
const showAvatar = computed(
  () =>
    props.primary &&
    ['user', 'name', 'displayName', 'nickname', 'username', 'roleName', 'userId'].includes(
      props.column,
    ),
);
</script>
<template>
  <span v-if="pill && display !== '—'" class="tag" :class="style" :title="display">{{
    display
  }}</span>
  <span
    v-else
    class="data-value"
    :class="{ primaryvalue: primary, number: isNumber }"
    :title="format(column, value, true)"
  >
    <img v-if="picture" class="face" alt="" :src="picture" />
    <VendorMark v-else-if="primary && column === 'displayName' && row.modelKey" :model="row">
      <span class="face" :class="hue">{{ display.slice(0, 1).toUpperCase() }}</span>
    </VendorMark>
    <VendorMark
      v-else-if="column === 'modelKey' || column === 'lastModel'"
      :model="{ modelKey: value }"
      compact
    />
    <span v-else-if="showAvatar" class="face" :class="hue">{{
      display.slice(0, 1).toUpperCase()
    }}</span>
    <span
      v-else-if="primary && column === 'channel'"
      class="symbol"
      :class="value === 'wechat' ? 'mint' : 'blue'"
      ><Glyph name="Wallet"
    /></span>
    <span class="value-lines"
      ><span>{{ display }}</span
      ><small v-if="subtitle">{{ subtitle }}</small></span
    >
    <span v-if="column === 'user' && item.ban" class="tag bad">已封禁</span></span
  >
</template>
