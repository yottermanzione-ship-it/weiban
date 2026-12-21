<script setup lang="ts">
import { ref, computed, shallowRef, onMounted, onBeforeUnmount } from 'vue';
import { type Op, type Row, entity, listOf, textOf, asText, names } from './ops';
import { detailArgs, extraActions, uniqueId } from './details';
import { safeImage } from './attachments';
import { canDo, danger } from './schema';
import { format, explain, actor, titleOf, formatTime, redact, num } from './presentation';
import type { Screen } from './sections';
import { useRuntime } from './runtime';
import Layer from './Layer.vue';
import VendorMark from './VendorMark.vue';
import Facts from './Facts.vue';
import Glyph from './Glyph.vue';
const props = defineProps<{ row: Row; page: Screen; op?: Op }>(),
  emit = defineEmits<{ close: []; pricing: []; listing: [row: Row]; action: [op: Op, row: Row] }>();
const { backend, jump } = useRuntime(),
  ac = new AbortController();
const method = props.op ?? props.page.detail;
const raw = shallowRef<unknown>(props.row),
  pending = ref(false),
  issue = ref(''),
  err = ref(''),
  next = ref(''),
  labels = ref<Record<string, string>>({});
const data = computed(() => entity(raw.value)),
  active = computed(() => ({ ...props.row, ...data.value }));
const record = computed(() => method === 'ticketDetail' || method === 'requestDetail');
const rows = computed(() => listOf(Array.isArray(raw.value) ? raw.value : data.value.items));
const chunks = computed(() => Array.isArray(raw.value) || Array.isArray(data.value.items));
const subject = computed(() =>
  method === 'userDetail'
    ? actor(active.value.user)
    : method === 'receiptDetails'
      ? asText(active.value, 'purchaseTitle') || '收款详情'
      : method === 'getIssue'
        ? asText(data.value.issue, 'title') || '异常详情'
        : props.op
          ? names[props.op]
          : titleOf(active.value),
);
const actions = computed(() =>
  props.op
    ? []
    : [...new Set([...props.page.actions, ...(extraActions[props.page.id] ?? [])])].filter((a) =>
        canDo(a, active.value),
      ),
);
const commands = computed(() =>
  actions.value.filter(
    (a) =>
      !(a === 'deleteSticker' && props.page.id === 'listPacks') &&
      !(a === 'getWorkVersion' && versions.value.length),
  ),
);
const versions = computed(() => (method === 'getWork' ? listOf(data.value.versions) : []));
const locked = computed(() => pending.value || !!issue.value);
const linkedId = computed(
  () =>
    asText(active.value, 'userId') ||
    asText(active.value, 'authorUserId') ||
    asText(active.value, 'reporterUserId'),
);
const history = computed(() => listOf(data.value.replies ?? data.value.history));
const managedAccount = computed(() => method === 'userDetail');
const accountLinks: Partial<Record<Op, string>> = {
  listAccountLedger: 'Receipt',
  userLogs: 'Activity',
  getOffer: 'Crown',
  changeMembership: 'CalendarDays',
};
const accountSecurity = computed(() => commands.value.slice(2).filter((k) => !accountLinks[k]));
const historyName = (row: Row) =>
  row.from === 'admin'
    ? '管理员回复'
    : row.from === 'user'
      ? '用户补充'
      : asText(row, 'operatorName') || '回复';
const media = computed(() =>
  listOf(data.value.images ?? data.value.referenceImages)
    .map((r) => safeImage(r.url))
    .filter(Boolean),
);
const hide = computed(() =>
  method === 'getWork'
    ? ['versions']
    : method === 'receiptDetails'
      ? ['noticeText']
      : method === 'userDetail'
        ? ['userId']
        : method === 'getOffer'
          ? ['paymentEnabled']
          : method === 'modelDetail'
            ? ['defaultFor']
            : method === 'ticketDetail' || method === 'requestDetail'
              ? ['replies', 'history', 'text', 'adminMessage', 'note', 'referenceText', 'roleName']
              : [],
);
async function load(more = false) {
  if (!method) return;
  pending.value = true;
  err.value = '';
  issue.value = '';
  try {
    const input = detailArgs(method, props.row);
    if (method === 'listAccountLedger')
      input.query = { cursor: more ? next.value : undefined, limit: 30 };
    if (method === 'listTaskAttempts' && more) input.body = { ...input.body, cursor: next.value };
    if (method === 'receiptDetails' && more) input.query = { cursor: next.value };
    const result = await backend.send(method, { ...input, signal: ac.signal });
    if (ac.signal.aborted) return;
    let value = entity(result);
    let n = asText(value, 'nextCursor');
    if (method === 'receiptDetails') n = asText(value.candidates, 'nextCursor');
    if (more && method === 'receiptDetails')
      value = {
        ...value,
        candidates: {
          ...entity(value.candidates),
          items: [
            ...listOf(entity(data.value.candidates).items),
            ...listOf(entity(value.candidates).items),
          ],
        },
      };
    else if (more) value = { ...value, items: [...rows.value, ...listOf(value.items)] };
    raw.value = more ? value : result;
    next.value = n;
    const id = asText(props.row, 'userId');
    if (id && method !== 'userDetail' && !props.row.nickname) {
      try {
        let u = entity(
          await backend.send('lookupLabels', { query: { ids: id }, signal: ac.signal }),
        );
        labels.value = Object.fromEntries(
          listOf(u.items).map((i) => [asText(i, 'userId'), actor(i)]),
        );
      } catch {
        /* 编号仍可核对 */
      }
    }
  } catch (e) {
    if (!ac.signal.aborted) {
      if (more) err.value = explain(e);
      else issue.value = explain(e);
    }
  } finally {
    pending.value = false;
  }
}
function run(op: Op, row = active.value) {
  emit('action', op, row);
}
const expiry = computed(() => entity(entity(data.value.user).membership));
const isRole = computed(() => method === 'getCharacter');
onMounted(() => load());
onBeforeUnmount(() => ac.abort());
</script>
<template>
  <Layer
    :title="
      managedAccount
        ? '用户详情'
        : method === 'ticketDetail'
          ? '工单详情'
          : method === 'requestDetail'
            ? '制作申请'
            : subject
    "
    :hint="op ? page.title : managedAccount || record ? undefined : uniqueId(row)"
    :size="isRole || op === 'legacyDetail' ? 'lg' : undefined"
    @close="emit('close')"
  >
    <template v-if="method === 'modelDetail' || page.id === 'getLeaderboardStatus'" #leading>
      <VendorMark :model="active" />
    </template>
    <div v-if="issue" class="notice bad" role="alert">
      {{ issue }}<button class="tlink" @click="load()">重新读取</button>
    </div>
    <div v-else-if="pending && !next" class="empty">
      <Glyph name="Loader" class="spin" />读取详情…
    </div>
    <template v-else>
      <div v-if="method === 'userDetail'" class="profile">
        <div class="identity">
          <span class="face face-lg">{{ actor(data.user).at(0) }}</span>
          <div>
            <h2>{{ actor(data.user) }}</h2>
            <small
              >@{{ entity(data.user).username }} ·
              {{ expiry.tier === 'pro_plus' ? 'PRO+ 会员' : '免费用户' }}</small
            >
          </div>
          <span class="tag" :class="entity(data.user).ban ? 'bad' : 'good'">{{
            entity(data.user).ban ? '已封禁' : format('status', entity(data.user).status)
          }}</span>
        </div>
        <div class="pairs">
          <div>
            可用积分<b>{{
              num(
                entity(data.account).balancePoints ??
                  Number(entity(data.account).balanceMicros) / 10000,
              )
            }}</b>
          </div>
          <div>
            近 30 天消耗<b>{{
              num(
                entity(data.account).spentLast30DaysPoints ??
                  Number(entity(data.account).spentLast30DaysMicros) / 10000,
              )
            }}</b>
          </div>
        </div>
      </div>
      <div v-else-if="record" class="story">
        <div class="identity">
          <span class="face support-icon">{{ (actor(data) || '用').at(0) }}</span>
          <div>
            <b>{{ actor(data) || labels[linkedId] || '用户' }}</b
            ><small
              >{{ formatTime(data.createdAt, true) }} · {{ format('status', data.status) }}</small
            >
          </div>
          <button v-if="linkedId" class="tlink" @click="jump('userPage', { q: linkedId })">
            查看用户 <Glyph name="ArrowUpRight" :size="14" />
          </button>
        </div>
        <div class="request-body">
          <div class="request-type" v-if="data.kind || data.sourceWork">
            {{ data.sourceWork || format('kind', data.kind)
            }}<template v-if="data.category"> · {{ format('category', data.category) }}</template>
          </div>
          <h3 v-if="data.roleName">{{ data.roleName }}</h3>
          <p v-if="data.text || data.referenceText">{{ data.text || data.referenceText }}</p>
          <p v-if="data.note">{{ data.note }}</p>
          <div v-if="media.length" class="request-images">
            <a
              v-for="(url, i) of media"
              :key="i"
              :href="url"
              target="_blank"
              rel="noopener noreferrer"
              ><img :src="url" :alt="'附件 ' + (i + 1)"
            /></a>
          </div>
        </div>
        <div v-if="history.length" class="history">
          <div v-for="(h, i) of history" :key="i">
            <small
              >{{ formatTime(h.createdAt ?? h.at, true) }}　{{
                h.status ? format('status', h.status) : historyName(h)
              }}</small
            >
            <p>{{ h.text || h.message }}</p>
          </div>
        </div>
        <p v-else-if="data.adminMessage">{{ data.adminMessage }}</p>
      </div>
      <div v-if="labels[linkedId] && !record && method !== 'userDetail'" class="infoline">
        {{ labels[linkedId] }} · {{ linkedId }}
      </div>
      <div
        class="inline-options direct"
        v-if="linkedId && !op && method !== 'userDetail' && !record"
      >
        <button class="tlink" @click="jump('userPage', { q: linkedId })">
          查看用户 <Glyph name="ArrowUpRight" :size="14" />
        </button>
      </div>
      <div v-if="managedAccount" class="account-summary">
        <nav aria-label="账户功能">
          <button
            v-for="cmd of commands.slice(2).filter((k) => accountLinks[k])"
            :key="cmd"
            @click="run(cmd)"
          >
            <Glyph :name="accountLinks[cmd] || 'Users'" :size="17" />{{ names[cmd]
            }}<Glyph name="ChevronRight" :size="14" />
          </button>
        </nav>
        <h3>账号资料</h3>
        <dl class="facts">
          <div>
            <dt>注册时间</dt>
            <dd>{{ formatTime(entity(data.user).createdAt, true) }}</dd>
          </div>
          <div>
            <dt>最近活跃</dt>
            <dd>{{ formatTime(entity(data.user).lastActiveAt, true) }}</dd>
          </div>
          <div v-if="expiry.expiresAt">
            <dt>会员到期</dt>
            <dd>{{ formatTime(expiry.expiresAt, true) }}</dd>
          </div>
          <div v-if="entity(data.account).heldMicros != null">
            <dt>冻结积分</dt>
            <dd>{{ num(Number(entity(data.account).heldMicros) / 10000) }}</dd>
          </div>
          <div
            v-if="
              entity(data.account).bonusBalanceMicros != null ||
              entity(data.account).bonusBalancePoints != null
            "
          >
            <dt>赠送积分余额</dt>
            <dd>
              {{
                num(
                  entity(data.account).bonusBalancePoints ??
                    Number(entity(data.account).bonusBalanceMicros) / 10000,
                )
              }}
            </dd>
          </div>
        </dl>
        <Facts
          v-if="entity(data.user).ban"
          :data="{ ban: entity(data.user).ban }"
          :expanded="true"
        />
      </div>
      <div v-else-if="commands.length > 2" class="action-strip">
        <button
          v-if="
            page.id === 'listUpstreams' &&
            !op &&
            !active.deletedAt &&
            active.upstreamId &&
            typeof active.enabled === 'boolean'
          "
          type="button"
          class="btn"
          @click="emit('listing', active)"
        >
          {{ active.enabled ? '停用账号' : '启用账号' }}
        </button>
        <button
          v-if="
            method === 'modelDetail' &&
            !op &&
            !active.deletedAt &&
            typeof active.enabled === 'boolean'
          "
          type="button"
          class="btn"
          @click="emit('listing', active)"
        >
          {{ active.enabled ? '下架模型' : '上架模型' }}
        </button>
        <button
          v-for="cmd in commands.slice(2)"
          :key="cmd"
          class="btn"
          :class="{ danger: danger(cmd) }"
          @click="run(cmd)"
        >
          {{ names[cmd] }}
        </button>
      </div>
      <div
        v-if="page.id === 'listPacks' && !op && Array.isArray(data.stickers)"
        class="object-stack"
      >
        <div v-for="st in listOf(data.stickers)" :key="String(st.stickerId)" class="infoline">
          {{ st.description || st.stickerId
          }}<button class="tlink danger" @click="run('deleteSticker', st)">删除表情</button>
        </div>
      </div>
      <div v-if="page.id === 'listPriceVersions' && !op" class="action-strip">
        <button class="btn" @click="emit('pricing')"><Glyph name="Scale" />查看这一版的价差</button
        ><button class="tlink" @click="run('createPriceVersion')">
          从此版本复制价格到新草稿 <Glyph name="ArrowRight" />
        </button>
      </div>
      <details v-if="versions.length" class="object-stack">
        <summary>作品版本 · {{ versions.length }}</summary>
        <div v-for="v of versions" :key="String(v.version)" class="infoline">
          <div>
            第 {{ v.version }} 版 <small>{{ formatTime(v.createdAt, true) }}</small>
            <p v-if="v.changeNote">{{ v.changeNote }}</p>
          </div>
          <button class="tlink" @click="run('getWorkVersion', { ...active, version: v.version })">
            查看此版
          </button>
        </div>
      </details>
      <div v-if="method === 'legacyDetail'" class="object-stack">
        <div v-for="item in listOf(data.history)" :key="String(item.revision)" class="infoline">
          修订 {{ item.revision }} · {{ formatTime(item.at)
          }}<button
            class="tlink"
            @click="run('legacyRevision', { ...active, revision: item.revision })"
          >
            查看版本
          </button>
        </div>
      </div>
      <div v-if="method === 'getIssue'" class="notice neutral">
        已按相同错误归组。下方只列诊断信息。
      </div>
      <div v-if="method === 'receiptDetails' && data.noticeText" class="notice neutral">
        <details>
          <summary>查看收款通知</summary>
          <p>{{ redact(textOf(data.noticeText)) }}</p>
        </details>
      </div>
      <template v-if="chunks && op">
        <Facts :data="rows" :expanded="true" /><Facts
          v-if="Object.keys(data).some((k) => !['items', 'nextCursor'].includes(k))"
          :data="data"
          :omit="['nextCursor', 'items']"
        />
      </template>
      <details v-else-if="managedAccount || record" class="record-secondary">
        <summary>{{ managedAccount ? '账号编号与明细' : '编号与处理信息' }}</summary>
        <Facts :data="raw" :omit="hide" />
      </details>
      <Facts v-else :data="raw" :omit="hide" :expanded="method === 'receiptDetails'" />
      <details v-if="managedAccount && accountSecurity.length" class="record-secondary safety">
        <summary><Glyph name="Shield" :size="16" />账户安全</summary>
        <div class="action-strip">
          <button
            v-for="cmd of accountSecurity"
            :key="cmd"
            class="btn"
            :class="{ danger: danger(cmd) }"
            @click="run(cmd)"
          >
            {{ names[cmd] }}
          </button>
        </div>
      </details>
      <button v-if="next" class="btn wide" :disabled="pending" @click="load(true)">
        {{ pending ? '正在读取…' : '继续加载' }}
      </button>
      <p v-if="err" class="field-error">{{ err }}</p>
    </template>
    <template #footer
      ><button class="btn" @click="emit('close')">关闭</button>
      <template v-if="!locked">
        <template v-if="!op"
          ><button
            v-for="cmd of commands.slice(0, 2).reverse()"
            :key="cmd"
            :class="danger(cmd) ? 'btn danger' : cmd === commands[0] ? 'primary' : 'btn'"
            @click="run(cmd)"
          >
            {{ names[cmd] }}
          </button></template
        >
        <button
          v-if="op === 'legacyRevision'"
          class="btn danger"
          @click="run('legacyRestore', { ...active, restoreRevision: active.revision })"
        >
          恢复此版本
        </button>
      </template>
    </template>
  </Layer>
</template>
