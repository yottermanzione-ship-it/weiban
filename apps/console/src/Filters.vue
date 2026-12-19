<script setup lang="ts">
import { provideNames } from './directory';
import { computed, ref } from 'vue';
import { one, type Row } from './ops';
import type { Screen } from './sections';
import { queryParts } from './details';
import { parts, shape, validate, baseFilter } from './schema';
import Layer from './Layer.vue';
import Field from './Field.vue';
provideNames();
const props = defineProps<{ page: Screen; filters: Row; params: Row }>();
const emit = defineEmits<{ close: []; apply: [filters: Row, params: Row] }>();
const f = ref(one(props.filters)),
  p = ref(one(props.params)),
  errors = ref<Record<string, string>>({}),
  issues = ref<Record<string, string>>({});
const query = queryParts(props.page.id),
  params = shape(props.page.id, 'params');
const first = computed(
  () => Object.values(errors.value)[0] || Object.values(issues.value).find(Boolean),
);
function apply() {
  const data = one(f.value);
  const check = validate(props.page.id, { params: p.value, [query.side]: data });
  errors.value = check;
  if (!first.value) emit('apply', data, one(p.value));
}
function report(k: string, v: string) {
  issues.value[k] = v;
}
function reset() {
  f.value = baseFilter(props.page.id);
  p.value = {};
  errors.value = {};
  issues.value = {};
}
</script>
<template>
  <Layer :title="'筛选 · ' + page.title" @close="emit('close')">
    <form id="filters" class="fieldgrid" @submit.prevent="apply">
      <Field
        v-for="[k, s] of parts(params)"
        :key="k"
        :op="page.id"
        :name="k"
        :spec="s"
        :path="'params.' + k"
        :model-value="p[k]"
        :required="params.required?.includes(k)"
        :errors="errors"
        @update:model-value="
          p[k] = $event;
          errors = {};
        "
        @invalid="report"
      />
      <Field
        v-for="[k, s] of query.filters"
        :key="k"
        :op="page.id"
        :name="k"
        :spec="s"
        :path="query.side + '.' + k"
        :model-value="f[k]"
        :required="query.schema.required?.includes(k)"
        :errors="errors"
        @update:model-value="
          f[k] = $event;
          errors = {};
        "
        @invalid="report"
      />
      <p v-if="first" class="notice bad expand">{{ first }}</p>
    </form>
    <template #footer
      ><button class="btn" @click="reset">重置条件</button
      ><button class="primary" type="submit" form="filters">应用筛选</button></template
    >
  </Layer>
</template>
