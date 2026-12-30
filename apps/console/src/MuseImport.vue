<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { MusePublicBatch, PublicUpdateAdminEndpoints } from '@weiban/contracts';
import { useRuntime } from './runtime';
import { explain } from './presentation';
import Layer from './Layer.vue';
const emit = defineEmits<{ done: []; close: []; dirty: [v: boolean] }>();
const { backend, flash, managerId } = useRuntime();
const owner = managerId();
const text = ref(''),
  error = ref(''),
  busy = ref(false),
  reading = ref(false);
const control = new AbortController();
const labels = { new_work: '作品', award: '获奖', event: '公开活动' };
const valid = () => !control.signal.aborted && managerId() === owner;
const batch = computed(() => {
  if (!text.value.trim()) return null;
  try {
    const draft = MusePublicBatch.parse(JSON.parse(text.value));
    for (const item of draft.items) {
      const source = new URL(item.sourceUrl);
      if (
        source.username ||
        source.password ||
        source.hash ||
        source.port ||
        !source.hostname.includes('.') ||
        /^\d+\.\d+\.\d+\.\d+$/.test(source.hostname) ||
        /(?:access[_-]?key|session|token|password|secret|signature|api[_-]?key)=/i.test(
          source.search,
        ) ||
        (item.endDate && item.endDate < item.startDate)
      )
        return null;
    }
    return draft;
  } catch {
    return null;
  }
});
function demo() {
  if (!backend.sample) return;
  text.value = JSON.stringify(
    {
      characterId: '0199f0a0-0000-7000-8000-000000009012',
      characterName: '林溪',
      items: [
        {
          kind: 'event',
          content: '电影《雨中的信》将在发行方账号举行线上创作分享会。',
          startDate: '2027-01-02',
          effectiveDate: '2026-12-30',
          sourceUrl: 'https://events.example.org/press/2',
        },
        {
          kind: 'new_work',
          content: '短片《穿过冬日的风》正式上线。',
          startDate: '2026-12-25',
          effectiveDate: '2026-12-25',
          sourceUrl: 'https://events.example.org/press/1',
        },
      ],
    },
    null,
    2,
  );
}
async function load(event: Event) {
  const el = event.currentTarget as HTMLInputElement,
    file = el.files?.[0];
  el.value = '';
  if (!file || busy.value || reading.value || !valid()) return;
  reading.value = true;
  error.value = '';
  text.value = '';
  try {
    if (file.size > 65536) throw Error();
    const value = await file.text();
    if (valid()) text.value = value;
  } catch {
    error.value = '请使用小于 64 KB 的 UTF-8 JSON 文件';
  } finally {
    reading.value = false;
  }
}
async function submit() {
  if (!batch.value || busy.value || reading.value || !valid()) return;
  busy.value = true;
  error.value = '';
  try {
    const response = await backend.send('submitMuse', {
      body: batch.value,
      signal: control.signal,
    });
    const result = PublicUpdateAdminEndpoints.submitMuse.response.parse(response);
    if (!valid()) return;
    flash('新增 ' + result.created + ' 条待审核资料，跳过 ' + result.duplicates + ' 条重复资料。');
    emit('done');
  } catch (e) {
    if (valid()) error.value = explain(e, true);
  } finally {
    busy.value = false;
  }
}
watch(text, (value) => {
  error.value = '';
  emit('dirty', !!value.trim());
});
onBeforeUnmount(() => {
  control.abort();
  emit('dirty', false);
});
</script>
<template>
  <Layer size="lg" title="导入 Muse 稿件" hint="公开动态" :busy="busy" @close="emit('close')">
    <p class="notice neutral">
      每批只录一位角色，最多 12
      条。核对公开来源和日期。禁止提交私人行踪、交通和住宿。提交只进入待审核列表。
    </p>
    <div class="grid-tools">
      <label class="btn"
        >选择 JSON 文件<input
          class="sr"
          type="file"
          accept=".json,application/json"
          :disabled="busy || reading"
          @change="load"
      /></label>
      <button
        v-if="backend.sample"
        type="button"
        class="tlink"
        :disabled="busy || reading"
        @click="demo"
      >
        填入两条示例
      </button>
    </div>
    <label class="muse-field"
      >粘贴稿件
      <textarea
        v-model="text"
        :disabled="busy || reading"
        data-initial
        rows="6"
        maxlength="65536"
        placeholder="一位角色的编号、公开名称和活动资料"
        spellcheck="false"
      ></textarea>
    </label>
    <p v-if="error" class="notice bad" role="alert">{{ error }}</p>
    <p v-else-if="text.trim() && !batch" role="alert" class="notice bad">
      请检查角色编号与名称、日期、稿件格式和 HTTPS 原文链接。
    </p>
    <section v-if="batch" aria-label="稿件预览">
      <h3>{{ batch.characterName }} · {{ batch.items.length }} 条</h3>
      <small class="fine">{{ batch.characterId }}</small>
      <ol class="muse-preview">
        <li v-for="(item, index) in batch.items" :key="index">
          <strong
            >{{ labels[item.kind] }} · {{ item.startDate
            }}{{ item.endDate ? ' 至 ' + item.endDate : '' }}</strong
          >
          <p>{{ item.content }}</p>
          <small>生效日 {{ item.effectiveDate }} · </small>
          <span v-if="backend.sample" class="fine">示例来源</span>
          <a v-else class="tlink" :href="item.sourceUrl" target="_blank" rel="noopener noreferrer"
            >核对来源 ↗</a
          >
        </li>
      </ol>
    </section>
    <template #footer>
      <button class="btn" :disabled="busy" @click="emit('close')">取消</button>
      <button class="primary" :disabled="!batch || busy || reading" @click="submit">
        {{ busy ? '正在提交…' : '提交待审核' }}
      </button>
    </template>
  </Layer>
</template>
<style scoped>
.muse-field {
  display: grid;
  gap: 8px;
  margin: 14px 0;
}
.muse-field textarea {
  resize: vertical;
  width: 100%;
  min-height: 110px;
  font-size: 14px;
  line-height: 1.55;
}
.muse-preview {
  padding-left: 22px;
}
.muse-preview li {
  padding: 10px 0;
  overflow-wrap: anywhere;
}
.muse-preview p {
  margin: 4px 0;
  line-height: 1.55;
}
</style>
