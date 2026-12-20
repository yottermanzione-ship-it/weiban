<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  provide,
  ref,
  shallowRef,
  watch,
} from 'vue';
import { CONTRACT_VERSION } from '@weiban/contracts';
import { areas, pages, pageById, aliases, areaLabel, type Area } from './sections';
import { type Gateway, type Manager, runtimeKey, aborting } from './runtime';
import { names, type Op, type Row } from './ops';
import { extraActions } from './details';
import { explain } from './presentation';
import { clearExpired } from './drafts';
import Login from './Login.vue';
import Desk from './Desk.vue';
import Workspace from './Workspace.vue';
import Glyph from './Glyph.vue';
import Mark from './Mark.vue';
import administratorAvatar from './weiban-admin.png';
import Layer from './Layer.vue';
const props = defineProps<{ gateway: Gateway }>();
const backend = props.gateway;
const account = shallowRef<Manager | null>(null),
  initial = ref(true),
  ending = ref(false),
  authIssue = ref(''),
  version = ref('');
const defaultPage: Op | 'desk' = 'desk';
function getRoute(): Op | 'desk' {
  const hash = location.hash.slice(1);
  const prev = location.pathname.replace(/^\/+|\/+$/g, '');
  if (hash) return pageById(hash)?.id || defaultPage;
  if (prev === 'usage') {
    const v = new URLSearchParams(location.search).get('view');
    if (v === 'records') return 'listUsageRecords';
    if (v === 'tasks') return 'listModelTasks';
  }
  if (prev === 'model') {
    const tab = new URLSearchParams(location.search).get('tab');
    if (tab === 'upstreams') return 'listUpstreams';
    if (tab === 'settings') return 'getScenarioSettings';
    if (tab === 'ranking') return 'getLeaderboardStatus';
  }
  return Object.hasOwn(aliases, prev) ? (aliases[prev] ?? defaultPage) : defaultPage;
}
const section = ref<Op | 'desk'>(getRoute()),
  filter = shallowRef<Row>({}),
  params = shallowRef<Row>({});
const current = computed(() => pageById(section.value)),
  area = computed<Area>(() => current.value?.area ?? 'desk');
const nav = computed(() => {
  const all = pages.filter((x) => x.area === area.value);
  return [...new Set(all.map((x) => x.group))].map((label) => ({
    label,
    entries: all.filter((x) => x.group === label),
  }));
});
const sheet = ref<'find' | 'nav' | 'me' | ''>(''),
  keyword = ref(''),
  selected = ref(0);
const toast = ref(''),
  toastType = ref('ok'),
  revision = ref(0),
  dirty = ref(false);
const appearance = ref<'light' | 'dark' | 'system'>('system');
const media = matchMedia('(prefers-color-scheme: dark)'),
  prefersNight = ref(media.matches);
const night = computed(
  () => appearance.value === 'dark' || (appearance.value === 'system' && prefersNight.value),
);
function system() {
  prefersNight.value = media.matches;
}
try {
  const s = localStorage.getItem('wb-console-appearance');
  if (s === 'light' || s === 'dark') appearance.value = s;
} catch {
  /* 使用系统外观 */
}
watch(night, (v) => (document.documentElement.dataset.appearance = v ? 'dark' : 'light'), {
  immediate: true,
});
watch(appearance, (v) => {
  try {
    localStorage.setItem('wb-console-appearance', v);
  } catch {
    /* 不影响本次选择 */
  }
});
let timer: number | undefined,
  healthTimer: number | undefined,
  authEpoch = 0;
function flash(text: string, type: 'ok' | 'warn' = 'ok') {
  toast.value = text;
  toastType.value = type;
  window.clearTimeout(timer);
  timer = window.setTimeout(() => (toast.value = ''), type === 'ok' ? 3200 : 5500);
}
function mayLeave() {
  return !dirty.value || window.confirm('还有内容未保存，确定放弃并离开吗？');
}
function navigate(id: Op | 'desk', filters: Row = {}, args: Row = {}, pop = false) {
  if (!mayLeave()) {
    if (pop) history.replaceState(null, '', '#' + section.value);
    return;
  }
  dirty.value = false;
  sheet.value = '';
  keyword.value = '';
  filter.value = filters;
  params.value = args;
  section.value = id;
  revision.value++;
  if (!pop && location.hash !== '#' + id) location.hash = id;
  window.scrollTo(0, 0);
  nextTick(() => document.getElementById('work')?.focus({ preventScroll: true }));
}
function jump(id: Op | 'desk', filters: Row = {}, args: Row = {}) {
  navigate(id, filters, args);
}
function reload() {
  if (!mayLeave()) return;
  dirty.value = false;
  revision.value++;
}
function goBack() {
  const next = getRoute();
  if (next !== section.value) navigate(next, {}, {}, true);
}
function visitGroup(g: Area) {
  jump(pages.find((x) => x.area === g)?.id ?? 'desk');
}
provide(runtimeKey, { backend, jump, flash, reload, managerId: () => account.value?.userId || '' });
const searchIndex = pages.map((page) => {
  const labels = [
    ...new Set([
      ...page.commands,
      ...page.actions,
      ...(extraActions[page.id] || []),
      ...(page.edit ? [page.edit] : []),
    ]),
  ].map((v) => names[v]);
  return { ...page, labels };
});
const found = computed(() => {
  const needle = keyword.value.trim().toLocaleLowerCase();
  const synonyms: Record<string, string> = {
    userPage: '账号 查用户 封禁 密码 会员 加积分',
    receipts: '支付 微信 支付宝 收款',
    listTopups: '充值 积分记录',
    issues: '报错 日志 网络错误',
    tickets: '反馈 用户投诉',
    directory: '人设 档案 卡片 上架',
    requests: '制卡申请',
    listUpstreams: '密钥 API 供应商 渠道',
    getGatewayLimits: '系统设置 并发',
    getLeaderboardStatus: '排行榜 同步',
    listScenarioModes: '预设',
    modelPage: '导入 定价 上架 下架 启用 停用',
    getModelsDevStatus: 'models.dev 汇率',
    plans: 'PRO+ 套餐 订阅',
    listAdminAlerts: '通知 告警 异常',
    usageSummary: '消耗 统计 成本',
  };
  return searchIndex
    .filter(
      (x) =>
        !needle ||
        [x.title, areaLabel(x.area), x.group, synonyms[x.id], x.id, ...x.labels]
          .join(' ')
          .toLocaleLowerCase()
          .includes(needle),
    )
    .map((page) => ({
      ...page,
      match:
        needle && !page.title.toLocaleLowerCase().includes(needle)
          ? page.labels.find((k) => k.toLocaleLowerCase().includes(needle))
          : undefined,
    }))
    .sort(
      (a, b) =>
        Number(b.title === needle) - Number(a.title === needle) ||
        Number(!!b.match) - Number(!!a.match),
    );
});
watch(keyword, () => {
  selected.value = 0;
});
function move(step: number) {
  const count = found.value.length;
  if (count) {
    selected.value = (selected.value + step + count) % count;
    nextTick(() =>
      document.getElementById('hit' + selected.value)?.scrollIntoView({ block: 'nearest' }),
    );
  }
}
function openSearch() {
  sheet.value = 'find';
  selected.value = 0;
  keyword.value = '';
}
function enter() {
  const x = found.value[selected.value];
  if (x) jump(x.id);
}
function key(e: KeyboardEvent) {
  if (
    account.value &&
    (e.ctrlKey || e.metaKey) &&
    e.key.toLowerCase() === 'k' &&
    !document.querySelector('dialog[open]')
  ) {
    e.preventDefault();
    openSearch();
  }
}
function unload(e: BeforeUnloadEvent) {
  if (dirty.value) {
    e.preventDefault();
    e.returnValue = true;
  }
}
async function check() {
  const stamp = authEpoch;
  if (!account.value || document.hidden) return;
  try {
    const v = await backend.health();
    if (stamp === authEpoch) version.value = v;
  } catch {
    /* 状态检查不能阻止业务操作 */
  }
}
function opened(m: Manager) {
  if (!backend.sample)
    try {
      clearExpired(localStorage);
    } catch {
      /* 隐私窗口不可用 */
    }
  authEpoch++;
  account.value = m;
  authIssue.value = '';
  void check();
  window.clearInterval(healthTimer);
  healthTimer = window.setInterval(check, 180000);
}
function closeSession(text = '') {
  authEpoch++;
  dirty.value = false;
  account.value = null;
  sheet.value = '';
  keyword.value = '';
  filter.value = {};
  params.value = {};
  version.value = '';
  toast.value = '';
  authIssue.value = text;
  window.clearInterval(healthTimer);
}
async function logOut() {
  if (ending.value || !mayLeave()) return;
  ending.value = true;
  try {
    await backend.signOut();
    closeSession();
  } catch {
    closeSession('本地已退出，请核对服务端会话状态。');
  } finally {
    ending.value = false;
  }
}
watch(
  [section, account],
  () => {
    document.title =
      (account.value ? current.value?.title || '工作台' : '管理员登录') + ' · 微伴管理中心';
  },
  { immediate: true },
);
onMounted(async () => {
  backend.onEnd?.(() => closeSession('登录已过期，请重新登录。'));
  window.addEventListener('hashchange', goBack);
  window.addEventListener('keydown', key);
  window.addEventListener('beforeunload', unload);
  document.addEventListener('visibilitychange', check);
  media.addEventListener('change', system);
  try {
    const m = await backend.restore();
    if (m) opened(m);
  } catch (e) {
    if (!aborting(e)) authIssue.value = explain(e);
  } finally {
    initial.value = false;
  }
});
onBeforeUnmount(() => {
  window.removeEventListener('hashchange', goBack);
  window.removeEventListener('keydown', key);
  window.removeEventListener('beforeunload', unload);
  document.removeEventListener('visibilitychange', check);
  media.removeEventListener('change', system);
  window.clearTimeout(timer);
  window.clearInterval(healthTimer);
});
</script>
<template>
  <div v-if="initial" class="starting"><Glyph class="spin" name="Loader" /> 正在核对登录状态</div>
  <Login v-else-if="!account" :gateway="gateway" :reason="authIssue" @start="opened" />
  <template v-else>
    <header class="mast">
      <div class="mast-inner">
        <button class="mini menu-btn" aria-label="打开导航" @click="sheet = 'nav'">
          <Glyph name="Menu" :size="21" />
        </button>
        <button class="product" aria-label="微伴工作台" @click="jump('desk')"><Mark />微伴</button>
        <nav aria-label="主导航" class="primary-nav">
          <button
            v-for="g in areas"
            :key="g.key"
            :aria-current="area === g.key ? 'page' : undefined"
            @click="visitGroup(g.key)"
          >
            {{ g.title }}
          </button>
        </nav>
        <div class="mast-tools">
          <span v-if="gateway.sample" class="sample">本地体验</span
          ><button class="quickfind" aria-label="查找功能" @click="openSearch">
            <Glyph name="Search" /><span>查找</span><kbd>Ctrl K</kbd>
          </button>
          <button
            class="mini appearance"
            aria-label="切换明暗模式"
            @click="appearance = night ? 'light' : 'dark'"
          >
            <Glyph :name="night ? 'Sun' : 'Moon'" :size="18" />
          </button>
          <button
            class="mini"
            aria-label="运行提醒"
            @click="jump('listAdminAlerts', { status: 'open' })"
          >
            <Glyph name="Bell" :size="19" />
          </button>
          <button class="avatar" aria-label="管理账户" @click="sheet = 'me'">
            <img :src="administratorAvatar" alt="" width="34" height="34" />
          </button>
        </div>
      </div>
    </header>
    <div v-if="version && version !== CONTRACT_VERSION" role="alert" class="notice warn center">
      服务端版本 {{ version }}，当前页面 {{ CONTRACT_VERSION }}。请先保存工作，再刷新核对。
    </div>
    <div class="layout" :class="{ inside: current }">
      <aside v-if="current" class="sidenav">
        <h2>{{ areaLabel(area) }}</h2>
        <section v-for="group in nav" :key="group.label">
          <h3>{{ group.label }}</h3>
          <button
            v-for="item in group.entries"
            :key="item.id"
            :aria-current="item.id === section ? 'page' : undefined"
            @click="jump(item.id)"
          >
            <Glyph :name="item.icon" />{{ item.title }}
          </button>
        </section>
      </aside>
      <main id="work" tabindex="-1">
        <button v-if="current" class="path" @click="sheet = 'nav'">
          {{ areaLabel(area) }}<Glyph name="ChevronRight" :size="14" />{{ current.group }}
          <Glyph name="ChevronDown" :size="14" />
        </button>
        <Workspace
          v-if="current"
          :key="section + revision"
          :page="current"
          :filters="filter"
          :params="params"
          @dirty="dirty = $event"
        />
        <Desk v-else :key="revision" />
      </main>
    </div>
    <Layer v-if="sheet === 'find'" silent title="查找功能" size="sm" @close="sheet = ''">
      <div class="findbox">
        <Glyph name="Search" :size="20" /><input
          v-model="keyword"
          data-initial
          placeholder="输入页面或功能名称"
          aria-label="搜索功能"
          @keydown.down.prevent="move(1)"
          @keydown.up.prevent="move(-1)"
          @keydown.enter.prevent="!$event.isComposing && enter()"
        /><button class="icon" aria-label="关闭" @click="sheet = ''"><Glyph name="X" /></button>
      </div>
      <div class="results">
        <button
          v-for="(hit, i) in found"
          :id="'hit' + i"
          :key="hit.id"
          :class="{ current: i === selected }"
          @click="jump(hit.id)"
        >
          <Glyph :name="hit.icon" /> <span>{{ hit.title }}</span
          ><small>{{ areaLabel(hit.area) }} / {{ hit.match || hit.group }}</small>
        </button>
        <p v-if="!found.length" class="empty">没找到相关功能</p>
      </div>
    </Layer>
    <Layer v-if="sheet === 'nav'" title="全部功能" @close="sheet = ''">
      <div class="mobile-menu">
        <button class="btn" @click="jump('desk')"><Glyph name="Home" />工作台</button>
        <section v-for="a in areas.slice(1)" :key="a.key">
          <h3>{{ a.title }}</h3>
          <div>
            <button
              v-for="t in pages.filter((x) => x.area === a.key)"
              :key="t.id"
              :aria-current="t.id === section ? 'page' : undefined"
              @click="jump(t.id)"
            >
              <Glyph :name="t.icon" />{{ t.title }}
            </button>
          </div>
        </section>
      </div>
    </Layer>
    <Layer v-if="sheet === 'me'" title="当前账户" size="xs" @close="sheet = ''">
      <div class="identity">
        <span class="avatar"><img :src="administratorAvatar" alt="" width="34" height="34" /></span>
        <div>
          <strong>{{ account.username }}</strong
          ><small>{{ gateway.sample ? '体验环境 · 仅有示例数据' : '管理员' }}</small>
        </div>
      </div>
      <div class="appearance-setting">
        <p>外观</p>
        <div class="segmented">
          <button
            v-for="item in ['light', 'dark', 'system'] as const"
            :key="item"
            :aria-pressed="appearance === item"
            @click="appearance = item"
          >
            {{ { light: '浅色', dark: '深色', system: '跟随系统' }[item] }}
          </button>
        </div>
      </div>
      <p v-if="gateway.sample" class="fine">体验中的修改只保留在当前页面，刷新即可还原。</p>
      <template #footer
        ><button class="btn danger wide" :disabled="ending" @click="logOut">
          <Glyph name="LogOut" />退出登录
        </button></template
      ></Layer
    >
  </template>
  <Teleport to="body"
    ><div v-if="toast" role="status" class="toast" :class="toastType">
      <Glyph :name="toastType === 'ok' ? 'CircleCheck' : 'CircleAlert'" />{{ toast }}
    </div></Teleport
  >
</template>
