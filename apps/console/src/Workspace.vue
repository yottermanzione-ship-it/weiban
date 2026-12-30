<script setup lang="ts">
import { computed, defineAsyncComponent, ref, shallowRef, onMounted, onBeforeUnmount } from 'vue';
import {
  names,
  asText,
  at,
  entity,
  textOf,
  listOf,
  one,
  type Op,
  type Row,
  type RequestData,
} from './ops';
import { type Screen } from './sections';
import { mandatory, collection, queryParts, usagemenu } from './details';
import {
  fieldValue,
  cellText,
  explain,
  choice,
  format,
  label,
  num,
  actor,
  downloadTable,
  formatTime,
} from './presentation';
import { parts, shape, textOptions, baseFilter, validate } from './schema';
import { whenVisible } from './freshness';
import { availableOptions } from './model-scenarios';
import { columnTitle, nextOrder, remoteOrder, sortedRows, sortPairs, type Order } from './ordering';
import { useRuntime } from './runtime';
import { range } from './time';
import Glyph from './Glyph.vue';
import Layer from './Layer.vue';
import Facts from './Facts.vue';
import SettingsReadout from './SettingsReadout.vue';
import ScanStatus from './ScanStatus.vue';
import ReportSummary from './ReportSummary.vue';
import Field from './Field.vue';
import Filters from './Filters.vue';
import RecordPane from './RecordPane.vue';
import ModelListing from './ModelListing.vue';
import UpstreamSwitch from './UpstreamSwitch.vue';
import { upstreamFromPage } from './upstream-switch';
import { checkListingPage, listingFeedback, listingLabel } from './model-listing';
import Editor from './Editor.vue';
import Grid from './Grid.vue';
import { bulk, rowKey, selectable, type BatchChoice } from './bulk';
const Batch = defineAsyncComponent(() => import('./Batch.vue'));
const PoolPanel = defineAsyncComponent(() => import('./PoolPanel.vue'));
const ImportModels = defineAsyncComponent(() => import('./ImportModels.vue'));
const PriceCheck = defineAsyncComponent(() => import('./PriceCheck.vue'));
const compare = shallowRef<Row | null>(null);

const props = defineProps<{ page: Screen; filters: Row; params: Row }>();
const emit = defineEmits<{ dirty: [v: boolean] }>();
const { backend, jump, flash } = useRuntime();
const id = props.page.id,
  definition = queryParts(id),
  pathSpec = shape(id, 'params'),
  inputs = definition.schema.properties || {};
const f = ref(one({ ...baseFilter(id), ...props.filters })),
  path = ref(one(props.params)),
  phrase = ref(asText(f.value, 'q')),
  localSearch = ref(''),
  highlight = ref(''),
  columnNames = ref([...props.page.columns]);
const result = shallowRef<unknown>(null),
  pending = ref(false),
  issue = ref(''),
  labelMap = shallowRef<Record<string, string>>({}),
  atTime = ref(''),
  exporting = ref(false),
  exportError = ref(''),
  extra = shallowRef<Row>({});
const selected = ref<string[]>([]),
  pane = ref<'filter' | 'columns' | 'import' | 'pool' | ''>(''),
  dialog = shallowRef<{
    mode: 'read' | 'edit' | 'listing';
    row: Row;
    op?: Op;
    create?: boolean;
    seed?: Row;
  } | null>(null);
const p = ref(1),
  cursors = ref<string[]>(['']),
  partSize = ref(Math.min(Number(inputs.pageSize?.maximum ?? inputs.limit?.maximum ?? 25), 25));
const previousRead = shallowRef<typeof dialog.value>(null);
const routeKeys = parts(pathSpec);
const canQuery = computed(() => !mandatory(id, path.value));
const resultObject = computed(() => entity(result.value));
const awaitingName = computed(
  () => id === 'getLeaderboardStatus' && highlight.value === 'unmatched',
);
function displayColumn(k: string) {
  if (awaitingName.value && k === 'rank') return 'suggestedName';
  if (awaitingName.value && k === 'relativeRank') return 'suggestedRank';
  return k;
}
const rows = computed(() => {
  const records = collection(
    result.value,
    awaitingName.value ? 'unmatched' : props.page.collection,
  );
  // 历史用量仍要查已删除的账号名，只在可操作的账号列表中排除。
  if (id === 'listUpstreams' || id === 'modelPage') return records.filter((r) => !r.deletedAt);
  if (!awaitingName.value) return records;
  return records.map((r) => {
    const best = listOf(r.suggestions)[0];
    return { ...r, suggestedName: best?.name ?? '没有候选', suggestedRank: best?.rank };
  });
});
const nativePage = 'page' in inputs,
  byCursor = 'cursor' in inputs;
const localOrder = ref<Order>();
const order = computed(() => localOrder.value ?? remoteOrder(id, f.value.sort));
const hasRemoteSort = Object.keys(sortPairs(id)).length > 0;
const showSortToken = computed(
  () => !!f.value.sort && (!order.value || !columnNames.value.includes(order.value.column)),
);
const isSettings = props.page.mode === 'config';
const operations = computed(() => props.page.commands);
const hasSearch = 'q' in inputs;
const searchLimit = inputs.q?.maxLength;
const tooLong = computed(() => searchLimit != null && phrase.value.trim().length > searchLimit);
const choices = bulk[id] || [];
const canSelect = choices.length > 0;
const selectedItems = shallowRef(new Map<string, Row>());
const batchState = shallowRef<{ choice: BatchChoice; rows: Row[] } | null>(null);
const loadingIndex = ref(false);
const columnKey = 'wb-console-columns-v1-' + id;
try {
  const cols = JSON.parse(localStorage.getItem(columnKey) || 'null');
  if (
    Array.isArray(cols) &&
    cols[0] === props.page.columns[0] &&
    cols.every((s) => props.page.columns.includes(s))
  )
    columnNames.value = cols;
} catch {
  /* 浏览器可能不支持保存偏好 */
}
const filtered = computed(() => {
  const keyword = localSearch.value.trim().toLowerCase();
  if (!keyword) return rows.value;
  return rows.value.filter((row) =>
    props.page.columns
      .map(displayColumn)
      .some((k) =>
        [
          cellText(row, k, labelMap.value),
          format(k, fieldValue(row, k), true),
          textOf(at(row, k)),
          labelMap.value[textOf(at(row, k))],
        ]
          .join(' ')
          .toLowerCase()
          .includes(keyword),
      ),
  );
});
const ordered = computed(() => sortedRows(filtered.value, localOrder.value, labelMap.value));
const visible = computed(() =>
  nativePage || byCursor
    ? ordered.value
    : ordered.value.slice((p.value - 1) * partSize.value, p.value * partSize.value),
);
const number = computed(() =>
  nativePage ? Number(resultObject.value.total ?? 0) : filtered.value.length,
);
const next = computed(() => asText(resultObject.value, 'nextCursor'));
// 概览会排除注销中的账号，不能拿它的 totalUsers 代替「全部」。
const listTotals = ref<Record<string, number>>({});
function groupCount(k: string) {
  if (k in listTotals.value) return listTotals.value[k];
  if (k === 'pro') return extra.value.proPlusUsers;
  if (k === 'expiring') return extra.value.expiringSoonCount;
}
const multiple = computed(() =>
  byCursor ? Boolean(next.value) || p.value > 1 : number.value > partSize.value,
);
const totalLabel = computed(() =>
  byCursor ? '本页 ' + num(visible.value.length) + ' 条' : num(number.value) + ' 条记录',
);
const sectionFields = computed(() =>
  definition.filters
    .filter(
      ([key, s]) =>
        !(id === 'modelPage' && key === 'status') &&
        !['q', 'sort', 'view'].includes(key) &&
        textOptions(s).length > 1,
    )
    .slice(0, 2),
);
const selections = computed(() =>
  [...Object.entries(f.value)].filter(
    ([k, v]) =>
      !['q', 'cursor', 'sort', 'page', 'pageSize', 'limit', 'includeCacheReceipts'].includes(k) &&
      v !== undefined &&
      v !== '' &&
      v !== null &&
      !(id === 'userPage' && k === 'group') &&
      !(id === 'modelPage' && k === 'status') &&
      !(id === 'listAdminAlerts' && (k === 'view' || k === 'status')),
  ),
);
const special = usagemenu.includes(id);
const controls = computed(
  () =>
    !['userPage', 'listAdminAlerts'].includes(id) &&
    (routeKeys.length > 0 || definition.filters.length > 0),
);
const blockMain = computed(() => id === 'getModelsDevStatus' || isSettings);
const configValues = computed(() =>
  id === 'ecosystem' ? entity(resultObject.value.config) : resultObject.value,
);
let ctrl: AbortController | undefined,
  countsAbort: AbortController | undefined,
  pickAbort: AbortController | undefined,
  exportAbort: AbortController | undefined,
  serial = 0;
// 人数与用户列表的顺序、页码和搜索无关。切换列表时不取消正在进行的计数。
async function loadCounts() {
  countsAbort?.abort();
  const c = new AbortController();
  countsAbort = c;
  try {
    const counts = await backend.send('overview', { query: { view: 'counts' }, signal: c.signal });
    if (!c.signal.aborted) extra.value = entity(counts);
  } catch {
    if (!c.signal.aborted) extra.value = {};
  }
}
async function mapLabels(rows: Row[], signal: AbortSignal) {
  const labels: Record<string, string> = {};
  const ids = (keys: string[]) =>
    Array.from(
      new Set(
        rows
          .flatMap((item) => keys.map((k) => asText(item, k)))
          .filter((k) => k && k.length === 36),
      ),
    );
  const query = async (op: Op, ids: string[], key: string) => {
    for (let start = 0; start < ids.length; start += 60) {
      const result = entity(
        await backend.send(op, { signal, query: { ids: ids.slice(start, start + 60).join(',') } }),
      );
      for (const item of listOf(result.items)) labels[asText(item, key)] = actor(item);
    }
  };
  const extraIds = Object.keys(entity(resultObject.value.userLabels));
  for (const i of extraIds) labels[i] = actor(entity(resultObject.value.userLabels)[i]);
  const jobs: Promise<unknown>[] = [];
  if (!['userPage', 'connections', 'listPendingDeletions'].includes(id))
    jobs.push(
      query(
        'lookupLabels',
        ids(['userId', 'reporterUserId', 'operatorUserId', 'authorUserId']),
        'userId',
      ),
    );
  jobs.push(
    query('pickCharacter', ids(['characterAId', 'characterBId', 'characterId']), 'characterId'),
  );
  if (props.page.columns.includes('upstreamId'))
    jobs.push(
      backend.send('listUpstreams', { signal }).then((x) => {
        for (const o of listOf(entity(x).items))
          labels[asText(o, 'upstreamId')] = asText(o, 'name');
      }),
    );
  await Promise.allSettled(jobs);
  if (!signal.aborted) labelMap.value = labels;
}
function inputData(): RequestData {
  const v = one(f.value);
  if (nativePage) {
    v.page = p.value;
    v.pageSize = partSize.value;
  }
  if (byCursor) {
    if (p.value > 1) v.cursor = cursors.value[p.value - 1];
    if ('limit' in inputs) v.limit = partSize.value;
  }
  return { [definition.side]: v, params: one(path.value) };
}
const blocked = () =>
  pending.value ||
  !!dialog.value ||
  !!batchState.value ||
  !!pane.value ||
  !!compare.value ||
  !!selected.value.length ||
  loadingIndex.value ||
  exporting.value;
const refreshIssue = ref('');
// 在新结果返回前保留旧页。失败时同时恢复原筛选、页码和排序，避免数据与表头对不上。
const view = () => ({
  filters: one(f.value),
  params: one(path.value),
  page: p.value,
  cursors: [...cursors.value],
  search: localSearch.value,
  local: localOrder.value,
});
type View = ReturnType<typeof view>;
function restore(v: View) {
  f.value = one(v.filters);
  path.value = one(v.params);
  phrase.value = asText(f.value, 'q');
  p.value = v.page;
  cursors.value = [...v.cursors];
  localSearch.value = v.search;
  localOrder.value = v.local;
}
let previous: View | undefined;
let retryView: View | undefined;
function showFirstRow() {
  const grid = document.querySelector<HTMLElement>('#records .grid-wrap');
  if (grid) grid.scrollTop = 0;
}
function retry() {
  if (!retryView) return void load(true);
  remember(new Map());
  restore(retryView);
  void load(false, true);
}
async function load(background = false, changingView = false, afterListing?: { saved?: Row }) {
  ctrl?.abort();
  const c = new AbortController();
  ctrl = c;
  const tag = ++serial;
  const quiet = background && result.value != null;
  const keep = !blockMain.value && canQuery.value && result.value != null;
  retryView = undefined;
  if (!quiet) {
    issue.value = '';
    exportError.value = '';
    if (!keep) {
      result.value = null;
      if (id !== 'userPage') extra.value = {};
      labelMap.value = {};
    }
  }
  refreshIssue.value = '';
  if (!canQuery.value) {
    pending.value = false;
    return;
  }
  const input = inputData(),
    validateErrors = Object.values(validate(id, input));
  if (validateErrors.length) {
    issue.value = validateErrors[0] || '请检查查询条件';
    result.value = null;
    pending.value = false;
    return;
  }
  pending.value = !quiet;
  if (id === 'userPage' && (!changingView || !countsAbort)) void loadCounts();
  try {
    const response = await backend.send(id, { ...input, signal: c.signal });
    if (c.signal.aborted || tag !== serial || (quiet && blocked())) return;
    if (
      afterListing &&
      p.value > 1 &&
      Number(entity(response).total) <= (p.value - 1) * partSize.value
    ) {
      p.value = Math.max(1, Math.ceil(Number(entity(response).total) / partSize.value));
      await load(false, false, afterListing);
      return;
    }
    if (afterListing?.saved && id === 'listUpstreams') {
      const saved = afterListing.saved;
      const current = upstreamFromPage(saved, entity(response), saved.enabled === true);
      flash(asText(current, 'name') + (current.enabled ? ' 已启用' : ' 已停用'), 'ok');
    } else if (afterListing?.saved) {
      const current = afterListing.saved;
      checkListingPage(current, entity(response));
      const status = listingFeedback(current);
      flash(asText(current, 'displayName') + ' ' + status, status.includes('，') ? 'warn' : 'ok');
    }
    result.value = response;
    if (id === 'userPage') {
      if (!changingView) listTotals.value = {};
      const count = resultObject.value.total;
      const group = asText(f.value, 'group') || 'all';
      if (!f.value.q && group !== 'banned' && typeof count === 'number')
        listTotals.value[group] = count;
    }
    if (id === 'listModelTasks' && changingView) extra.value = {};
    atTime.value = new Date().toISOString();
    if (!byCursor && !nativePage && p.value > 1 && visible.value.length === 0) p.value = 1;
    if (changingView) showFirstRow();
    previous = view();
    pending.value = false;
    const lines = collection(response, props.page.collection);
    void mapLabels(lines, c.signal);
    let extraOp: Op | undefined;
    if (id === 'listModelTasks') extraOp = 'modelTaskOverview';
    if (id === 'getLeaderboardStatus') extraOp = 'getLeaderboardSource';
    if (extraOp) {
      const args =
        extraOp === 'modelTaskOverview' ? { body: { filter: entity(f.value.filter) } } : {};
      const header = await backend.send(extraOp, { ...args, signal: c.signal }).catch(() => null);
      if (!c.signal.aborted) extra.value = entity(header);
    }
  } catch (e) {
    if (!c.signal.aborted) {
      if (afterListing) {
        result.value = null;
        previous = undefined;
        issue.value =
          (id === 'listUpstreams'
            ? '账号状态待核对，请重新读取。'
            : '模型目录未能更新，请重新读取。') + explain(e);
      } else if (keep && previous && changingView) {
        retryView = view();
        const editing =
          id === 'modelPage' && phrase.value !== asText(f.value, 'q') ? phrase.value : undefined;
        restore(previous);
        if (editing !== undefined) phrase.value = editing;
        refreshIssue.value = explain(e);
      } else if (quiet || (keep && !changingView)) refreshIssue.value = explain(e);
      else issue.value = explain(e);
    }
  } finally {
    if (!c.signal.aborted) pending.value = false;
  }
}
function resetPage() {
  p.value = 1;
  cursors.value = [''];
  remember(new Map());
  localSearch.value = '';
  localOrder.value = undefined;
}
function apply(filters: Row, args: Row) {
  pane.value = '';
  f.value = one(filters);
  path.value = one(args);
  phrase.value = asText(f.value, 'q');
  resetPage();
  void load(false, true);
}
function clearAll() {
  if (!hasSearch && localSearch.value && !selections.value.length && !f.value.sort) {
    localSearch.value = '';
    if (!nativePage && !byCursor) p.value = 1;
    return;
  }
  apply(baseFilter(id), {});
}
function refine(key: string, value: unknown) {
  const extra = id === 'modelPage' && !tooLong.value ? { q: phrase.value.trim() || undefined } : {};
  apply({ ...f.value, ...extra, [key]: value === '' ? undefined : value }, path.value);
}
let typed: number | undefined;
let composing = false;
function autoSearch() {
  window.clearTimeout(typed);
  if (id !== 'modelPage' || composing || tooLong.value) return;
  typed = window.setTimeout(search, phrase.value.trim() ? 230 : 0);
}
function compose(start: boolean) {
  composing = start;
  if (start) window.clearTimeout(typed);
  else autoSearch();
}
function search() {
  window.clearTimeout(typed);
  if (tooLong.value || composing) return;
  const q = phrase.value.trim();
  if (q !== asText(f.value, 'q')) refine('q', q);
}
function sort(column: string) {
  const next = nextOrder(column, order.value);
  const keys = sortPairs(id)[column];
  if (keys) {
    // 切换列从升序开始。查询条件保存在页面上，不能随表格重绘而丢失。
    f.value = { ...f.value, sort: keys[next.asc ? 0 : 1] };
    p.value = 1;
    cursors.value = [''];
    localOrder.value = undefined;
    remember(new Map());
    void load(false, true);
    return;
  }
  if (pending.value) return;
  localOrder.value = next;
  if (!nativePage && !byCursor) p.value = 1;
  showFirstRow();
  previous = view();
}
function toPage(delta: number) {
  if (byCursor && delta > 0) {
    cursors.value = cursors.value.slice(0, p.value);
    cursors.value.push(next.value);
  }
  p.value += delta;
  if (nativePage || byCursor) void load(false, true);
  else {
    showFirstRow();
    previous = view();
  }
  document.getElementById('records')?.scrollIntoView({ block: 'start' });
}
function period(days: number) {
  refine('filter', { ...entity(f.value.filter), ...range(days) });
}
function remember(map: Map<string, Row>) {
  selectedItems.value = map;
  selected.value = [...map.keys()];
}
function toggleRows(items: Row[]) {
  const data = items.filter((r) => selectable(id, r));
  const map = new Map(selectedItems.value);
  const remove = data.every((r) => map.has(rowKey(id, r)));
  for (const row of data) {
    const key = rowKey(id, row);
    if (remove) map.delete(key);
    else map.set(key, row);
  }
  remember(map);
}
async function selectAll() {
  loadingIndex.value = true;
  pickAbort?.abort();
  const c = new AbortController();
  pickAbort = c;
  const start = serial;
  try {
    let options: Row[] = filtered.value;
    if (id === 'modelPage' || id === 'userPage' || id === 'directory') {
      const op =
        id === 'modelPage'
          ? 'modelSelection'
          : id === 'userPage'
            ? 'selectableUsers'
            : 'pickCharacter';
      const query: Row = Object.fromEntries(
        parts(shape(op, 'query'))
          .filter(([k]) => f.value[k] !== undefined)
          .map(([k]) => [k, f.value[k]]),
      );
      const data = entity(await backend.send(op, { query: one(query), signal: c.signal }));
      options = listOf(data.items).map((x) =>
        op === 'selectableUsers' ? { user: x, userId: x.userId } : x,
      );
    }
    if (serial === start && !c.signal.aborted)
      remember(
        new Map(options.filter((r) => selectable(id, r)).map((item) => [rowKey(id, item), item])),
      );
  } catch (e) {
    if (!c.signal.aborted) flash(explain(e), 'warn');
  } finally {
    if (!c.signal.aborted) loadingIndex.value = false;
  }
}
function batch(choice: BatchChoice) {
  if (choice.op === 'previewDeleteModels' || choice.op === 'batchUpstreams') {
    if (selected.value.length > 100) {
      flash('每批最多处理 100 条，请减少所选项。', 'warn');
      return;
    }
    action(
      choice.op,
      choice.op === 'previewDeleteModels'
        ? { modelKeys: [...selected.value] }
        : { upstreamIds: [...selected.value] },
    );
  } else batchState.value = { choice, rows: [...selectedItems.value.values()] };
}
function inspect(row: Row) {
  dialog.value = { mode: 'read', row: { ...path.value, ...row } };
}
function listing(row: Row) {
  if (
    !['modelPage', 'listUpstreams'].includes(id) ||
    pending.value ||
    row.deletedAt ||
    typeof row.enabled !== 'boolean'
  )
    return;
  previousRead.value = dialog.value;
  dialog.value = { mode: 'listing', row };
}
function refreshListing(saved?: Row) {
  previousRead.value = null;
  back();
  remember(new Map());
  void load(false, false, { saved });
}
function action(op: Op, src: Row = {}, create = false, seed?: Row) {
  const row = { ...path.value, ...src };
  if (op === 'legacyRestore' && src.restoreRevision) seed = { revision: src.restoreRevision };
  const direct =
    ['getEntity', 'searchCard', 'getDefaultVoice', 'legacyRevision'].includes(op) &&
    mandatory(op, row);
  if (op === 'deleteSticker' && !row.stickerId) {
    inspect(row);
    return;
  }
  if (op === 'listTaskAttempts' && !row.taskKey) {
    flash('当前记录没有可查询的任务编号', 'warn');
    return;
  }
  if (op === 'createPriceVersion' && src.priceVersionId) create = true;
  const query =
    !direct &&
    (!mandatory(op, row) || (op === 'legacyRevision' && src.restoreRevision)) &&
    [
      'listAccountLedger',
      'userLogs',
      'getOffer',
      'getDefaultVoice',
      'ticketLogs',
      'getEligibility',
      'getWorkVersion',
      'legacyDetail',
      'purgeImpact',
      'upstreamModelReferences',
      'searchCard',
      'legacyRevision',
      'listTaskAttempts',
      'listUpstreamModels',
    ].includes(op);
  if (dialog.value?.mode === 'read' && !query) previousRead.value = dialog.value;
  dialog.value = { mode: query ? 'read' : 'edit', row, op, create, seed };
}
function back() {
  dialog.value = previousRead.value;
  previousRead.value = null;
  emit('dirty', false);
}
function done() {
  previousRead.value = null;
  emit('dirty', false);
  remember(new Map());
  // 写入后不再允许从旧数据发起下一次操作。
  result.value = null;
  previous = undefined;
  listTotals.value = {};
  void load();
}
function command(op: Op) {
  if (op === 'putSymptomTags' || op === 'updateModelsDevSettings')
    return action(op, resultObject.value);
  action(op, {}, true);
}
function setColumns(key: string) {
  const s = new Set(columnNames.value);
  if (s.has(key)) s.delete(key);
  else s.add(key);
  columnNames.value = props.page.columns.filter((c) => s.has(c));
  if (localOrder.value?.column === displayColumn(key)) localOrder.value = undefined;
  try {
    localStorage.setItem(columnKey, JSON.stringify(columnNames.value));
  } catch {
    /* 本次有效 */
  }
}
function downloadSelection() {
  const rows = [...selectedItems.value.values()];
  // 按条件全选时，服务端可能仅返回编号和名称，不能把未加载的余额写成零。
  const keys = columnNames.value.filter((k) => rows.some((r) => fieldValue(r, k) != null));
  if (id === 'userPage' || id === 'modelPage' || id === 'directory') {
    const k = id === 'userPage' ? 'userId' : id === 'modelPage' ? 'modelKey' : 'characterId';
    if (!keys.includes(k)) keys.unshift(k);
  }
  if (!rows.length || !keys.length) return;
  downloadTable(props.page.title + '-已选', keys, rows);
}
const pageExport = !props.page.commands.some((op) => op.startsWith('export'));
const canExportAllLoaded = computed(
  () => pageExport && !nativePage && !byCursor && multiple.value && !selected.value.length,
);
async function exportData(allLoaded = false) {
  if (pending.value || exporting.value || (allLoaded && !canExportAllLoaded.value)) return;
  exporting.value = true;
  exportError.value = '';
  const c = new AbortController();
  exportAbort = c;
  try {
    const op = operations.value.find((x) => x === 'exportUsageRecords' || x === 'exportModelTasks');
    let data = allLoaded ? ordered.value : visible.value,
      allCols = columnNames.value.map(displayColumn);
    if (op) {
      const v = entity(
        await backend.send(op, { body: { filter: f.value.filter }, signal: c.signal }),
      );
      data = listOf(v.items);
      if (v.truncated)
        exportError.value = '本次结果达到上限，文件只包含部分记录。请缩小时间范围后再导出。';
      allCols = Array.from(new Set(data.flatMap((row) => Object.keys(row)))).filter(
        (k) => !/(token$|password|keyHash|^apiKey$|^secret$|raw|secret|credentials)/i.test(k),
      );
    }
    if (!data.length) {
      exportError.value = '没有可导出的记录';
      return;
    }
    const suffix = op ? '' : allLoaded ? '-已加载' : '-第' + p.value + '页';
    if (!c.signal.aborted) downloadTable(props.page.title + suffix, allCols, data);
  } catch (e) {
    if (!c.signal.aborted) exportError.value = explain(e);
  } finally {
    exporting.value = false;
  }
}
const showReport = computed(() =>
  ['getPlatformSummary', 'getLeaderboardStatus', 'getModelsDevStatus'].includes(id),
);
const tabMode = computed(() =>
  ['listAdminAlerts', 'getLeaderboardStatus', 'userPage', 'modelPage'].includes(id),
);
function querySummary(k: string, x: unknown) {
  if (k !== 'filter') return format(k, x);
  const dates = [asText(x, 'from'), asText(x, 'to')]
    .filter(Boolean)
    .map((v) => formatTime(v, true).split(' ')[0])
    .join(' 至 ');
  const subset = Object.entries(entity(x))
    .filter(([id, v]) => !['from', 'to'].includes(id) && v != null && v !== '')
    .map(([id, v]) => label(id) + ' ' + (Array.isArray(v) ? v.length + ' 项' : format(id, v)));
  return [dates, ...subset].filter(Boolean).join(' · ');
}
if (!backend.sample) {
  const poll = ['receipts', 'scanOrders', 'devices'].includes(id) ? 5000 : 0;
  whenVisible(() => load(true), blocked, poll);
}
onMounted(() => void load());
onBeforeUnmount(() => {
  window.clearTimeout(typed);
  ctrl?.abort();
  countsAbort?.abort();
  pickAbort?.abort();
  exportAbort?.abort();
});
</script>
<template>
  <div class="workspace">
    <div class="titleline">
      <div>
        <h1>{{ page.title }}</h1>
        <span v-if="atTime" class="subline">更新于 {{ formatTime(atTime).split(' ').at(-1) }}</span>
      </div>
      <div class="toolgroup">
        <button
          class="btn"
          v-if="!backend.sample && (id === 'listUpstreams' || id === 'listTopups')"
          @click="pane = 'pool'"
        >
          <Glyph :name="id === 'listUpstreams' ? 'Server' : 'Coins'" />
          {{ id === 'listUpstreams' ? 'V1 Free' : '免费资格核对' }}
        </button>
        <button
          v-if="id === 'listPriceVersions'"
          class="btn"
          :disabled="!rows.length"
          @click="compare = rows.find((x) => x.status === 'active') || rows[0] || null"
        >
          <Glyph name="Scale" />售价与成本</button
        ><button v-if="id === 'modelPage'" class="btn" @click="pane = 'import'">
          <Glyph name="Upload" />批量导入
        </button>
        <button
          class="btn"
          aria-label="刷新数据"
          title="刷新数据"
          :disabled="pending"
          @click="
            remember(new Map());
            load();
          "
        >
          <Glyph name="RefreshCw" :size="15" :class="{ spin: pending }" />
        </button>
        <button
          v-for="(op, i) in operations"
          :key="op"
          :class="{
            btn: i > 0 || op.startsWith('export'),
            primary: !i && !op.startsWith('export'),
          }"
          :disabled="
            pending ||
            exporting ||
            (!canQuery && id === 'listWorkLinks') ||
            (!!issue && (op === 'putSymptomTags' || op === 'updateModelsDevSettings'))
          "
          @click="op.startsWith('export') ? exportData() : command(op)"
        >
          <Glyph
            :name="
              op.startsWith('export')
                ? 'Download'
                : op.startsWith('get') || op.startsWith('lookup')
                  ? 'Search'
                  : op.startsWith('refresh')
                    ? 'RefreshCw'
                    : op.startsWith('update') || op.startsWith('put')
                      ? 'Pencil'
                      : 'Plus'
            "
            :size="15"
          />{{ op === 'upsertModel' ? '添加模型' : names[op] }}
        </button>
        <button
          v-if="page.edit"
          class="primary"
          :disabled="pending || !result"
          @click="action(page.edit, resultObject)"
        >
          <Glyph name="Pencil" :size="15" />编辑配置
        </button>
      </div>
    </div>
    <div v-if="refreshIssue" class="notice warn" role="status">
      未能刷新，仍显示上次结果。{{ refreshIssue
      }}<button type="button" class="tlink" @click="retry">重试</button>
    </div>
    <p v-if="issue" class="notice bad" role="alert">
      <Glyph name="CircleAlert" />{{ issue }}<button class="tlink" @click="load()">重试</button>
    </p>
    <div v-if="listOf(resultObject.issues).length" class="notice warn" role="alert">
      <Glyph name="TriangleAlert" />
      <div>
        {{ listOf(resultObject.issues).length }} 条模型记录格式异常，已隔离。
        <p v-for="item in listOf(resultObject.issues)" :key="String(item.modelKey)">
          {{ item.modelKey }} · {{ item.field }}
        </p>
      </div>
    </div>
    <p v-if="exportError" class="notice warn" role="status">{{ exportError }}</p>
    <div v-if="routeKeys.length" class="panel path-chooser">
      <Field
        v-for="[key, s] of routeKeys"
        :key="key"
        :name="key"
        :spec="s"
        :path="'params.' + key"
        :op="id"
        :model-value="path[key]"
        required
        :errors="{}"
        @update:model-value="apply(f, { ...path, [key]: $event })"
      />
    </div>
    <template v-if="isSettings">
      <div v-if="pending" class="empty panel">
        <Glyph class="spin" name="Loader" />正在读取配置…
      </div>
      <div v-else-if="result" class="config-grid">
        <section class="panel setting-card">
          <SettingsReadout :id="id" :data="configValues" />
          <ScanStatus
            v-if="id === 'getRechargeOptions' || id === 'plans'"
            :paused="blocked()"
            :membership="id === 'plans'"
            :hint="textOf(configValues.contactHint)"
          />
        </section>
        <aside v-if="id === 'ecosystem'" class="panel setting-card">
          <header><h2>近 24 小时</h2></header>
          <Facts :data="resultObject.last24h" />
          <div v-if="listOf(resultObject.warnings).length" class="notice warn">
            {{ format('warnings', resultObject.warnings) }}
          </div>
          <button class="btn" @click="jump('listRuns')">查看互动记录</button>
        </aside>
      </div>
    </template>
    <template v-else>
      <ReportSummary v-if="showReport && result" :id="id" :source="extra" :report="resultObject" />
      <div v-if="id === 'usageSummary' && result" class="metrics panel compact">
        <div v-for="k in ['calls', 'failedCalls', 'chargedPoints', 'costMicros']" :key="k">
          <small>{{ label(k) }}</small
          ><b>{{ format(k, fieldValue(entity(resultObject.totals), k)) }}</b>
        </div>
      </div>
      <div v-if="id === 'listModelTasks' && extra.total != null" class="notice neutral">
        任务 {{ num(extra.total) }} 项 · 备用成功 {{ num(extra.rescued) }} 项
      </div>
      <div v-if="id === 'getModelsDevStatus' && pending" class="panel empty">正在读取来源…</div>
      <section v-if="!blockMain" id="records" class="panel grid-card" :aria-busy="pending">
        <div v-if="tabMode || special" class="tabs" :class="{ 'user-segments': id === 'userPage' }">
          <template v-if="id === 'modelPage'">
            <button
              v-for="k in ['', 'on', 'off']"
              type="button"
              :key="k"
              :aria-selected="(f.status || '') === k"
              @click="refine('status', k)"
            >
              {{ k ? listingLabel(k) : '全部模型' }}
            </button>
          </template>
          <template v-if="id === 'userPage'"
            ><button
              v-for="k of ['all', 'pro', 'expiring', 'banned']"
              :key="k"
              :aria-selected="(f.group || 'all') === k"
              @click="refine('group', k)"
            >
              {{ choice('group', k)
              }}<small
                v-if="groupCount(k) != null"
                :title="k in listTotals ? '该分组全部账号' : '概览人数，不含注销中账号'"
                >{{ num(groupCount(k)) }}</small
              >
            </button></template
          >
          <template v-if="id === 'listAdminAlerts'"
            ><button
              v-for="k in ['actionable', 'info', '']"
              :key="k"
              :aria-selected="(f.view || '') === k"
              @click="refine('view', k)"
            >
              {{ k ? choice('view', k) : '全部级别' }}
            </button></template
          >
          <template v-if="id === 'getLeaderboardStatus'"
            ><button
              v-for="k in ['matched', 'unmatched']"
              :key="k"
              :aria-selected="(highlight || 'matched') === k"
              @click="
                highlight = k;
                resetPage();
              "
            >
              {{ label(k) }}<small>{{ listOf(resultObject[k]).length }}</small>
            </button></template
          >
          <template v-if="special"
            ><button v-for="d in [1, 7, 30]" :key="d" @click="period(d)">
              {{ d === 1 ? '今天' : '近 ' + d + ' 天' }}
            </button></template
          >
        </div>
        <div v-if="selected.length" class="grid-tools bulk">
          <strong>已选 {{ selected.length }} 条</strong
          ><button class="tlink" :disabled="loadingIndex || pending" @click="downloadSelection">
            <Glyph name="Download" :size="15" />导出已选</button
          ><button
            v-if="nativePage || !byCursor"
            class="tlink"
            :disabled="loadingIndex"
            @click="selectAll"
          >
            选中全部匹配项
          </button>
          <div class="flex-space" />
          <button class="btn" @click="remember(new Map())">清空</button
          ><button
            v-for="(opt, i) of choices"
            :key="opt.label"
            :class="i ? 'btn' : 'primary'"
            :disabled="loadingIndex || pending"
            @click="batch(opt)"
          >
            {{ opt.label }}
          </button>
        </div>
        <div
          v-else
          class="grid-tools list-controls"
          :class="{ 'user-tools': id === 'userPage', 'alert-tools': id === 'listAdminAlerts' }"
        >
          <form v-if="hasSearch" class="search-input" @submit.prevent="search">
            <Glyph name="Search" :size="16" /><input
              type="search"
              aria-label="搜索"
              v-model="phrase"
              :aria-invalid="tooLong || undefined"
              :aria-describedby="tooLong ? 'search-limit' : undefined"
              :placeholder="id === 'userPage' ? '昵称、登录名或用户编号' : '搜索' + page.title"
              @input="autoSearch"
              @compositionstart="compose(true)"
              @compositionend="compose(false)"
              @search="search"
            /><button v-if="phrase" type="submit" aria-label="提交搜索" :disabled="tooLong">
              <Glyph name="ArrowRight" :size="15" />
            </button>
          </form>
          <label v-else class="search-input"
            ><Glyph name="Search" :size="16" /><input
              type="search"
              aria-label="筛选显示的记录"
              v-model="localSearch"
              :placeholder="byCursor || nativePage ? '在本页查找' : '查找记录'"
              @input="!byCursor && !nativePage && (p = 1)"
          /></label>
          <template v-for="[k, s] of sectionFields" :key="k">
            <select
              v-if="!(id === 'userPage' && k === 'group')"
              :aria-label="label(k)"
              :value="textOf(f[k])"
              @change="refine(k, ($event.target as HTMLSelectElement).value)"
            >
              <option v-if="!textOptions(s).includes('all')" value="">全部{{ label(k) }}</option>
              <option
                v-for="x in availableOptions(id, k, textOptions(s))"
                :key="String(x)"
                :value="String(x)"
              >
                {{
                  id === 'listAdminAlerts' && k === 'status' && x === 'all'
                    ? '全部状态'
                    : choice(k, x)
                }}
              </option>
            </select></template
          >
          <button v-if="controls" class="btn" @click="pane = 'filter'">
            <Glyph name="ListFilter" />筛选
          </button>
          <div class="flex-space" />
          <div class="list-tools">
            <button class="icon" title="显示列" aria-label="显示列" @click="pane = 'columns'">
              <Glyph name="Columns3" /><span>显示列</span>
            </button>
            <button
              v-if="pageExport"
              class="icon"
              title="导出当前筛选页"
              aria-label="导出当前筛选页"
              :disabled="pending || exporting || !visible.length"
              @click="exportData()"
            >
              <Glyph name="Download" /><span>导出本页</span>
            </button>
          </div>
        </div>
        <p v-if="tooLong" id="search-limit" role="alert" class="notice bad">
          搜索词最多 {{ searchLimit }} 个字符，请缩短后再搜索。当前列表未变。
        </p>
        <div
          v-if="
            selections.length || f.q || showSortToken || (localOrder && (nativePage || byCursor))
          "
          class="tokens"
        >
          <span v-for="[k, x] in selections" :key="k"
            >{{ label(k) }} · {{ querySummary(k, x) }}</span
          ><span v-if="f.q">搜索 · {{ f.q }}</span
          ><span v-if="showSortToken">{{ choice('sort', f.sort) }}</span
          ><span v-if="localOrder && (nativePage || byCursor)"
            >仅本页 · {{ columnTitle(id, localOrder.column)
            }}{{ localOrder.asc ? '升序' : '降序' }}</span
          ><button class="tlink" @click="clearAll">重置</button>
        </div>
        <div v-if="!canQuery" class="empty">
          <Glyph name="Search" />请选择{{ routeKeys.map(([k]) => label(k)).join('和') }}后查看
        </div>
        <div v-else-if="pending && !result" class="empty">
          <Glyph class="spin" name="Loader" />正在读取…
        </div>
        <div v-else-if="issue" class="empty"><Glyph name="CloudOff" />数据尚未读取</div>
        <Grid
          v-else-if="visible.length || hasRemoteSort"
          :key="id"
          :page="page"
          :rows="visible"
          :cols="columnNames.map(displayColumn)"
          :labels="labelMap"
          :selection="selected"
          :selectable="canSelect"
          :order="order"
          :updating="pending"
          :paged="nativePage || byCursor"
          @select="toggleRows"
          @open="inspect"
          @listing="listing"
          @action="action"
          @sort="sort"
        />
        <div v-if="canQuery && !issue && result && !visible.length" class="empty">
          <Glyph name="Inbox" :size="28" />暂时没有符合条件的记录<button
            v-if="localSearch || selections.length || f.q"
            class="tlink"
            @click="clearAll"
          >
            清空筛选
          </button>
        </div>
        <footer class="pager" v-if="canQuery && !issue && result">
          <span>{{ totalLabel }}</span
          ><span v-if="resultObject.truncated" class="ink">结果已截断</span
          ><button
            v-if="canExportAllLoaded"
            class="tlink"
            type="button"
            :disabled="pending || exporting"
            @click="exportData(true)"
          >
            导出{{ resultObject.truncated ? '已加载的' : '全部' }}
            {{ num(ordered.length) }} 条</button
          ><template v-if="multiple"
            ><div class="flex-space" />
            <button
              class="icon"
              aria-label="上一页"
              :disabled="pending || p <= 1"
              @click="toPage(-1)"
            >
              <Glyph name="ChevronLeft" /></button
            ><span>第 {{ p }} 页</span
            ><button
              aria-label="下一页"
              class="icon"
              :disabled="pending || (byCursor ? !next : p * partSize >= number)"
              @click="toPage(1)"
            >
              <Glyph name="ChevronRight" /></button
          ></template>
        </footer>
      </section>
    </template>
    <Layer v-if="pane === 'columns'" title="显示列" size="xs" @close="pane = ''"
      ><label v-for="(k, i) in page.columns" :key="k" class="checkline"
        ><input
          type="checkbox"
          :checked="columnNames.includes(k)"
          :disabled="!i"
          @change="setColumns(k)"
        />{{ columnTitle(id, displayColumn(k)) }}</label
      ><template #footer><button class="primary" @click="pane = ''">完成</button></template></Layer
    >
    <Filters
      v-if="pane === 'filter'"
      :page="page"
      :params="path"
      :filters="f"
      @apply="apply"
      @close="pane = ''"
    />
    <Batch
      v-if="batchState"
      :id="id"
      :rows="batchState.rows"
      :choice="batchState.choice"
      @done="done"
      @close="batchState = null"
      @dirty="emit('dirty', $event)"
    />
    <PriceCheck v-if="compare" :price="compare" @close="compare = null" />
    <PoolPanel
      v-if="pane === 'pool'"
      :review="id === 'listTopups'"
      @close="pane = ''"
      @done="
        pane = '';
        done();
      "
    />
    <ImportModels
      v-if="pane === 'import'"
      @dirty="emit('dirty', $event)"
      @close="pane = ''"
      @done="done"
    />
    <RecordPane
      v-if="dialog?.mode === 'read'"
      :key="dialog.op || 'record'"
      :row="dialog.row"
      :op="dialog.op"
      :page="page"
      @close="back"
      @action="action"
      @pricing="compare = dialog?.row ?? null"
      @listing="listing"
    />
    <component
      :is="id === 'listUpstreams' ? UpstreamSwitch : ModelListing"
      v-if="dialog?.mode === 'listing'"
      :row="dialog.row"
      @close="back"
      @refresh="refreshListing"
      @dirty="emit('dirty', $event)"
    />
    <Editor
      v-if="dialog?.mode === 'edit' && dialog.op"
      :key="dialog.op"
      :op="dialog.op"
      :source="dialog.row"
      :create="dialog.create"
      :seed="dialog.seed"
      @close="back"
      @done="done"
      @dirty="(v) => emit('dirty', v)"
      @action="action"
    />
  </div>
</template>
