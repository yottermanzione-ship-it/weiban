<script setup lang="ts">
import {
  receiptChanged,
  ReceiptMismatch,
  accountMatches,
  membershipQuote,
  sameQuote,
  verifyBilling,
  equalInput,
} from './verification';
import { pages } from './sections';
import { provideNames } from './directory';
import { computed, onBeforeUnmount, onMounted, ref, nextTick, watch } from 'vue';
import { DraftCharacterCard, CharacterCard } from '@weiban/contracts';
import { editGroups, fieldGroup } from './edit-groups';
import { z } from 'zod';
import { ApiFailure } from '@weiban/client-core';
import Layer from './Layer.vue';
import VendorMark from './VendorMark.vue';
import { modelAssist, vendorOptions } from './model-assist';
import Field from './Field.vue';
import Glyph from './Glyph.vue';
import Facts from './Facts.vue';
import Receipts from './Receipts.vue';
import BillingReview from './BillingReview.vue';
import Quote from './Quote.vue';
import { draftScope, localDraft, type LocalDraft } from './drafts';
import { useRuntime } from './runtime';
import {
  names,
  asText,
  entity,
  textOf,
  listOf,
  one,
  type Row,
  type Op,
  type RequestData,
} from './ops';
import { explain, label, titleOf, format, actor, fen, choice, brief } from './presentation';
import {
  shape,
  parts,
  editSeed,
  projectData,
  validate,
  clean,
  differences,
  danger,
  financial,
  getParams,
  writing,
  type Side,
} from './schema';
import { hiddenField } from './fields';
import { modelForm, obsoleteChoice, retiredScenario } from './model-scenarios';
import { provision, detailArgs } from './details';
import { help } from './help';
import { compactPrices, modelWrite, noPrice, quoteHistory } from './pricing';
provideNames();
const props = defineProps<{ op: Op; source: Row; create?: boolean; seed?: Row }>();
const emit = defineEmits<{
  close: [];
  done: [r: unknown];
  action: [op: Op, row: Row];
  dirty: [v: boolean];
}>();
const { backend, managerId, jump } = useRuntime();
const draftStore = ref<Awaited<ReturnType<typeof localDraft>> | null>(null),
  saved = ref<LocalDraft | null>(null),
  savingLocal = ref(false);
const localMessage = ref('');
let storedOnServer = false;
function clearLocal() {
  if (saved.value) draftStore.value?.remove(saved.value.saved);
  saved.value = null;
}
function erase() {
  try {
    clearLocal();
    localMessage.value = '';
  } catch {
    message.value = '当前浏览器未允许删除本地草稿。';
  }
}
function restoreDraft() {
  const store = draftStore.value,
    record = saved.value;
  if (!store || !record || busy.value) return;
  if (inputChanges.value && !window.confirm('用这份草稿替换当前编辑内容吗？')) return;
  try {
    const applied = store.apply(record, draft.value);
    const obsolete = obsoleteChoice(op, applied, initial.value);
    const restored = modelForm(op, applied);
    if (op === 'upsertModel') restored.defaultFor = [];
    if (obsolete && op === 'upsertModel' && Array.isArray(restored.scenarios)) {
      const current = initial.value.scenarios;
      restored.scenarios = restored.scenarios.filter(
        (k) => !retiredScenario(k) || (Array.isArray(current) && current.includes(k)),
      );
    }
    draft.value = restored;
    pendingSuggestion = '';
    selectedCatalogKey.value = undefined;
    advanced.value = false;
    raw.value = '';
    errors.value = {};
    local.value = {};
    message.value = '';
    acceptedBands.value = false;
    filledPrice.value = '';
    localMessage.value = obsolete
      ? '已恢复草稿并跳过已停用的设置。' + obsolete
      : '已恢复草稿，请核对后再提交。';
  } catch (e) {
    message.value = explain(e);
  }
}
async function keep() {
  if (
    !draftStore.value ||
    busy.value ||
    lockedSubmit.value ||
    state.value !== 'edit' ||
    advanced.value
  )
    return;
  savingLocal.value = true;
  message.value = '';
  try {
    if (
      !window.confirm(
        '只在本机此浏览器保存 30 天。请勿在共用设备或草稿正文中保留隐私信息。暂存后关闭编辑吗？',
      )
    )
      return;
    saved.value = draftStore.value.storeDraft(draft.value);
    emit('close');
  } catch (e) {
    message.value = e instanceof DOMException ? '无法暂存，请检查浏览器存储空间。' : explain(e);
  } finally {
    savingLocal.value = false;
  }
}
const draft = ref<Row>({}),
  ids = ref<Row>({}),
  query = ref<Row>({}),
  initial = ref<Row>({}),
  result = ref<unknown>(null),
  errors = ref<Record<string, string>>({}),
  local = ref<Record<string, string>>({});
const state = ref<'init' | 'failed' | 'edit' | 'confirm' | 'saving' | 'receipt'>('init');
const risk = computed(() => danger(props.op)),
  readOnly = computed(() => !writing(props.op));
const busy = computed(() => state.value === 'saving' || uploads.value > 0 || savingLocal.value);
const op = props.op,
  subject = ref<Row>(provision(op, props.source)),
  preview = ref<Row | null>(null),
  typed = ref(''),
  uploads = ref(0),
  message = ref(''),
  receiptName = ref(''),
  fieldArea = ref<HTMLElement>(),
  advanced = ref(false),
  raw = ref(''),
  rawError = ref('');
const ac = new AbortController();
const bill = [
  'adjustBalance',
  'createOrder',
  'changeMembership',
  'manualReceipt',
  'matchReceipt',
].includes(op);
const confirming = computed(() => state.value === 'confirm' || state.value === 'saving');
const basePage = pages.find((page) => page.edit === op)?.id;
const priceDraft = op === 'activatePriceVersion' || op === 'updatePriceDraft';
const blockedReceipt = ref(''),
  unverifiedReference = ref(''),
  blockedBeforeWrite = ref(false);
const canMatch = ref(false);
let expectedOrder: Row | undefined, expectedReceiptUser: string | undefined;
let expectedMonths: number | undefined;

const groups = editGroups(op);
const group = ref(groups[0]?.title);
const cardValid = computed(
  () => group.value === '人设档案' && CharacterCard.safeParse(draft.value.card).success,
);
const groupErrors = (name: string) =>
  Object.keys(errors.value).some((k) => fieldGroup(op, k.split('.')[1] || '') === name);
function selectGroup(title: string) {
  group.value = title;
  fieldArea.value?.closest('.body')?.scrollTo(0, 0);
}
async function loadCard(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) {
    message.value = '人设档案不能大于 2 MB。';
    return;
  }
  try {
    const card = DraftCharacterCard.parse(JSON.parse(await file.text()));
    if (window.confirm('将用此文件替换表单中的人设档案，确认后仍需单独保存。'))
      change('card', card);
  } catch {
    message.value = '文件没有通过人设档案格式检查。请使用 WB-Card JSON。';
  }
}
const created = computed(() => !!props.create || (op === 'upsertModel' && !props.source.modelKey));
const form = shape(op),
  paramsDef = shape(op, 'params'),
  queryDef = shape(op, 'query');
const idLock = ref<string[]>([]);
const draftParams = computed(() =>
  parts(paramsDef).filter(
    ([k]) => !idLock.value.includes(k) && !(op === 'upsertModel' && k === 'modelKey'),
  ),
);
const extras = computed(() =>
  parts(queryDef).filter(([k]) => !['quotaVerified', 'purge', 'cursor', 'limit'].includes(k)),
);
const fields = computed(() =>
  parts(form).filter(
    ([k]) =>
      !(
        op === 'updateScenarioMode' &&
        subject.value.isBuiltin &&
        !['presetPrompt', 'enabled'].includes(k)
      ) &&
      !(op === 'activatePriceVersion' && k === 'effectiveFrom') &&
      !hiddenField(op, k) &&
      !(op === 'matchReceipt' && k === 'orderId') &&
      !(op === 'manualReceipt' && k === 'orderId') &&
      !(op === 'createOrder' && k === 'userId' && props.source.userId) &&
      !(op === 'deleteModels' && k === 'modelKeys') &&
      !(op === 'listTaskAttempts' && k === 'taskKey') &&
      !(op === 'batchUpstreams' && k === 'upstreamIds'),
  ),
);
const subjectText = computed(() => {
  if (payer.value?.user) return actor(payer.value.user);
  if (props.create) return '';
  const name = titleOf(subject.value);
  return name === '记录详情' ? '' : name;
});
const requiresName = computed(() =>
  op === 'purge'
    ? asText(subject.value, 'name')
    : op === 'deleteModels'
      ? '删除'
      : op === 'deleteUpstream'
        ? asText(subject.value, 'name')
        : '',
);
const large = computed(
  () =>
    fields.value.length > 5 ||
    fields.value.some(([, s]) => s.type === 'array' || s.type === 'object') ||
    ['upsertModel', 'matchReceipt', 'legacyUpdate'].includes(op),
);
const firstError = computed(() => Object.values(errors.value)[0] || Object.values(local.value)[0]);
const changes = computed(() => differences(initial.value, draft.value));
const offer = ref<Row | null>(null),
  offerBusy = ref(false),
  payer = ref<Row | null>(null),
  stale = ref(false),
  lockedSubmit = ref(false),
  offerProblem = ref('');
const selectedPlan = computed(() =>
  listOf(offer.value?.plans).find((o) => o.planId === draft.value.planId),
);
const amountDue = computed(() =>
  !selectedPlan.value
    ? null
    : fen(
        draft.value.useFirstPrice ? selectedPlan.value.firstPriceFen : selectedPlan.value.priceFen,
      ),
);
const inputChanges = computed(
  () =>
    JSON.stringify(draft.value) !== JSON.stringify(initial.value) ||
    advanced.value ||
    Object.keys(local.value).length > 0,
);
const dirty = computed(
  () =>
    !readOnly.value &&
    ['edit', 'confirm', 'saving'].includes(state.value) &&
    (inputChanges.value || state.value === 'saving' || state.value === 'confirm'),
);
watch(dirty, (v) => emit('dirty', v));
const writeHint = computed(() => help[op] || '');
const missing = ref<string[]>([]),
  accepted = ref(false),
  acceptedBands = ref(false);
const changesTiming = computed(
  () =>
    op === 'upsertModel' &&
    subject.value.hasTimeBands &&
    ['rates', 'costRates', 'serviceRates'].some(
      (k) => JSON.stringify(draft.value[k]) !== JSON.stringify(initial.value[k]),
    ),
);
let prepared: RequestData = {},
  lookupAbort: AbortController | undefined;
let taskSerial = 0;
const reference = computed(() => asText(ids.value, 'userId') || asText(draft.value, 'userId'));
async function readOffer(id: string) {
  lookupAbort?.abort();
  const controller = new AbortController();
  lookupAbort = controller;
  offer.value = null;
  payer.value = null;
  offerProblem.value = '';
  offerBusy.value = false;
  if (!id || !['createOrder', 'changeMembership', 'adjustBalance'].includes(op)) return;
  offerBusy.value = true;
  try {
    const [user, plans] = await Promise.all([
      backend.send('userDetail', { params: { userId: id }, signal: controller.signal }),
      op === 'createOrder'
        ? backend.send('getOffer', { params: { userId: id }, signal: controller.signal })
        : Promise.resolve(null),
    ]);
    if (controller.signal.aborted) return;
    if (!accountMatches(user, id))
      throw Error('返回的用户资料与所选账号不一致，请刷新后重新选择。');
    payer.value = entity(user);
    offer.value = plans ? entity(plans) : null;
  } catch (e) {
    if (!controller.signal.aborted) offerProblem.value = explain(e);
  } finally {
    if (!controller.signal.aborted) offerBusy.value = false;
  }
}
watch(reference, (id) => {
  // 清空已提交的表单时，回执仍显示刚才核对过的用户。
  if (state.value === 'receipt') return;
  void readOffer(id);
});
const quotes = quoteHistory();
const suggest = modelAssist();
const catalog = ref<Row[]>([]);
const selectedCatalogKey = ref<string>();
const catalogState = ref<'loading' | 'ready' | 'failed'>('loading');
let pendingSuggestion = '';
const vendors = computed(() => vendorOptions(catalog.value));
const quoteKeys = ['upstreamModelId', 'upstreamId', 'vendorName', 'modelKey'];
const filledPrice = ref('');
function fillQuote(k: string, patch: Row) {
  if (lockedSubmit.value) return;
  quotes.apply(draft.value, k, patch);
  errors.value = {};
  message.value = '';
  filledPrice.value = k === 'rates' ? '已填入售价' : '已填入采购价';
  acceptedBands.value = false;
}
function suggestModel(path: string) {
  if (!['upstreamModelId', 'vendorName', 'displayName', 'modelKey'].includes(path)) return;
  // 目录未到时不能证明厂商唯一。只记录输入来源，等目录到达后再读取当前表单。
  if (catalogState.value !== 'ready') {
    pendingSuggestion = path;
    return;
  }
  const additions = suggest(draft.value, path, catalog.value, selectedCatalogKey.value);
  if (Object.keys(additions).length) {
    quotes.clear(draft.value);
    filledPrice.value = '';
    Object.assign(draft.value, additions);
  }
}
function change(path: string, value: unknown, side: Side = 'body', catalogKey?: string) {
  if (lockedSubmit.value) return;
  let target = side === 'params' ? ids.value : side === 'query' ? query.value : draft.value;
  if (
    op === 'upsertModel' &&
    side === 'body' &&
    quoteKeys.includes(path) &&
    value !== target[path]
  ) {
    quotes.clear(draft.value);
    filledPrice.value = '';
  }
  if (['rates', 'costRates', 'serviceRates'].includes(path)) acceptedBands.value = false;
  if (value === undefined) delete target[path];
  else target[path] = value;
  if (
    op === 'saveCollection' &&
    ['wechatQr', 'alipayQr'].includes(path) &&
    initial.value[path] !== value
  )
    draft.value.cutoverConfirmed = false;
  if (op === 'upsertModel' && side === 'body' && created.value) {
    if (path === 'upstreamModelId') selectedCatalogKey.value = catalogKey;
    suggestModel(path);
  }
  if (op === 'upsertModel') ids.value.modelKey = draft.value.modelKey;
  if (op === 'createOrder' && (path === 'planId' || path === 'userId'))
    draft.value.useFirstPrice = false;
  errors.value = {};
  message.value = '';
}
function report(key: string, issue: string) {
  if (issue) local.value[key] = issue;
  else delete local.value[key];
}
function uploadCount(n: number) {
  uploads.value = Math.max(0, uploads.value + n);
}
function seeded(op: Op) {
  return (
    !!props.create ||
    [
      'createCharacter',
      'addQuestion',
      'addHoliday',
      'createAnnouncement',
      'createRelation',
      'createOrder',
      'createUpstream',
      'createPriceVersion',
      'createPack',
      'createTemplate',
      'createEntity',
      'createReleaseNote',
      'createSpecies',
      'createVoice',
      'createWorkLink',
      'createScenarioMode',
      'newUpdate',
      'pairCode',
      'createUpstreamBill',
    ].includes(op)
  );
}
async function prepare() {
  state.value = 'init';
  message.value = '';
  const seq = ++taskSerial;
  try {
    const src = provision(op, props.source);
    let args = getParams(op, src),
      fresh = src;
    const read = (id: Op) => backend.send(id, { ...detailArgs(id, src), signal: ac.signal });
    if (op === 'upsertModel' && src.modelKey && !props.create)
      fresh = entity(await read('modelDetail'));
    if (op === 'editCharacter' && args.characterId)
      fresh = provision(op, entity(await read('getCharacter')));
    if (op === 'setEligibility') fresh = entity(await read('getEligibility'));
    if (['legacyUpdate', 'legacyRestore'].includes(op)) fresh = entity(await read('legacyDetail'));
    if (op === 'purge') preview.value = entity(await read('purgeImpact'));
    if (priceDraft) {
      const [catalog, versions] = await Promise.all([
        op === 'activatePriceVersion' ? backend.send('listCatalog', { signal: ac.signal }) : null,
        backend.send('listPriceVersions', { signal: ac.signal }),
      ]);
      const price = listOf(entity(versions).items).find(
        (x) => x.priceVersionId === args.priceVersionId,
      );
      if (!price || price.status !== 'draft')
        throw new Error('该版本已不处于草稿状态，请刷新价目表。');
      fresh = price;
      missing.value = noPrice(listOf(entity(catalog).items), listOf(price.items));
    }
    if (op === 'deleteModels') preview.value = src;
    if (op === 'setDefaultVoice' && args.characterId) fresh = entity(await read('getDefaultVoice'));
    if (seq !== taskSerial || ac.signal.aborted) return;
    subject.value = fresh;
    args = getParams(op, { ...src, ...fresh });
    ids.value = args;
    idLock.value = Object.keys(args);
    const q: Row = detailArgs(op, src).query || {};
    if (op === 'purge') q.purge = 'true';
    if (op === 'legacyRevision') delete q.revision;
    query.value = q;
    let v = editSeed(op, fresh, seeded(op));
    if (op === 'upsertModel' && !src.modelKey && props.create) v = editSeed(op, {});
    if (op === 'createOrder' && src.userId) v.userId = src.userId;
    if (op === 'adjustBalance') delete v.userId;
    if (op === 'deleteModels' && !v.expectedRevision)
      throw new Error('缺少删除预览版本，请重新预览。');
    if (op === 'legacyRestore' && props.seed?.revision) v.revision = props.seed.revision;
    if (op === 'lookupModelsDev' && src.modelKey) v = detailArgs(op, src).body || {};
    if (op === 'editDecision') v = projectData(form, src);
    if (op === 'createPriceVersion' && src.items) v.items = compactPrices(src.items);
    if (op === 'updatePriceDraft') v.items = compactPrices(v.items);
    if (op === 'updateScenarioMode' && src.isBuiltin)
      v = { ...projectData(form, src), enabled: src.enabled };
    if (op === 'createUpstreamBill' && src.upstreamId) v.upstreamId = src.upstreamId;
    if (op === 'legacyUpdate') v = projectData(form, v);
    if (op === 'adjustBalance' && args.userId === undefined) delete args.userId;
    if (op === 'createOrder' && props.create) delete v.userId;
    if (op === 'deviceState') v = { active: !src.active };
    initial.value = one(v);
    draft.value = { ...one(v), ...props.seed };

    state.value = 'edit';
    const scope = draftScope(op, managerId(), src, args, created.value);
    if (scope && !backend.sample) {
      try {
        const store = await localDraft(scope, initial.value, localStorage);
        if (ac.signal.aborted || seq !== taskSerial || storedOnServer) return;
        draftStore.value = store;
        saved.value = store.load();
      } catch {
        /* 安全来源不可用或浏览器关闭了本地存储时，仍允许正常提交。 */
      }
    }
  } catch (e) {
    message.value = explain(e);
    state.value = 'failed';
  }
}
function close() {
  if (busy.value) return;
  if (dirty.value && !lockedSubmit.value && !window.confirm('放弃未保存的修改吗？')) return;
  emit('close');
}
function structured() {
  rawError.value = '';
  if (!advanced.value) {
    raw.value = JSON.stringify(modelForm(op, draft.value), null, 2);
    advanced.value = true;
    return;
  }
  try {
    const val: unknown = JSON.parse(raw.value);
    if (!val || typeof val !== 'object' || Array.isArray(val)) throw Error();
    const input = entity(clean(val));
    const inactive = obsoleteChoice(op, input, initial.value);
    if (inactive) {
      rawError.value = inactive;
      return;
    }
    const copy = modelForm(op, input);
    if (op === 'upsertModel') copy.defaultFor = [];
    for (const k of ['idempotencyKey', 'expectedRevision', 'clientOrderId'])
      if (k in draft.value) copy[k] = draft.value[k];
    if (op === 'upsertModel' && quoteKeys.some((k) => draft.value[k] !== copy[k])) {
      selectedCatalogKey.value = undefined;
      quotes.clear(copy);
      filledPrice.value = '';
    }
    acceptedBands.value = false;
    draft.value = copy;
    pendingSuggestion = '';
    advanced.value = false;
    local.value = {};
  } catch {
    rawError.value = '请检查格式，需要完整的对象。';
  }
}
function focusProblem() {
  const path = Object.keys(errors.value)[0] ?? Object.keys(local.value)[0];
  if (path) group.value = fieldGroup(op, path.split('.')[1] || '');
  nextTick(() => {
    const node = fieldArea.value?.querySelector<HTMLElement>(
      '.has-error input,.has-error textarea,.has-error select,.has-error button',
    );
    node?.focus();
  });
}
async function review() {
  if (busy.value || state.value !== 'edit' || lockedSubmit.value) return;
  message.value = '';
  errors.value = {};
  if (advanced.value) {
    structured();
    return;
  }
  if (Object.keys(local.value).length) return focusProblem();
  if (op === 'upsertModel') ids.value.modelKey = draft.value.modelKey;
  if (
    op === 'changeMembership' &&
    draft.value.expiresAt === null &&
    !entity(entity(payer.value?.user).membership).expiresAt
  ) {
    message.value = '当前没有有效会期，请选择新的到期时间。';
    return;
  }
  if (op === 'adjustBalance') {
    const value = Number(draft.value.points);
    if (!(
      value > 0 &&
      Number.isFinite(value) &&
      Math.abs(Math.round(value * 10000) - value * 10000) < 1e-6
    )) {
      errors.value = { 'body.points': '请填写正数，最多四位小数' };
      return;
    }
  }
  if (['createOrder', 'changeMembership', 'adjustBalance'].includes(op)) {
    if (!reference.value) {
      message.value = '请先选择用户。';
      return;
    }
    if (
      !payer.value ||
      offerProblem.value ||
      offerBusy.value ||
      !accountMatches(payer.value, reference.value)
    ) {
      message.value = '请先核实用户和报价。';
      return;
    }
    if (op === 'createOrder') {
      if (!selectedPlan.value) {
        message.value = '没有可用套餐。';
        return;
      }
      const eligible =
        entity(offer.value?.firstPurchaseAvailableByPlan)[String(draft.value.planId)] ??
        offer.value?.firstPurchaseAvailable;
      if (draft.value.useFirstPrice && !eligible) {
        message.value = '这个账号当前无法使用该首购价。';
        return;
      }
    }
  }
  if (op === 'saveCollection' && draft.value.enabled) {
    if (!draft.value.wechatQr || !draft.value.alipayQr) {
      message.value = '启用收款前，请补齐微信和支付宝收款码。';
      return;
    }
    if (!draft.value.cutoverConfirmed) {
      message.value = '请确认旧站已停止认单或收款账户已隔离。';
      return;
    }
  }
  if (op === 'matchReceipt' && (!canMatch.value || draft.value.orderId === undefined)) {
    message.value = '请选择候选订单或明确忽略。';
    return;
  }
  if (op === 'deleteUser' && draft.value.confirmUsername !== entity(subject.value.user).username) {
    message.value = '输入的登录名与用户不符。';
    return;
  }
  if (op === 'purge' && (!preview.value || !requiresName.value)) {
    message.value = '未能核实删除范围。';
    return;
  }
  if (op === 'manualReceipt' && draft.value.amountFen !== props.source.amountFen) {
    message.value = '输入的金额与订单不符。';
    return;
  }
  if (op === 'testUpstream' && !query.value.quotaVerified) delete query.value.quotaVerified;
  const data: RequestData = {
    params: entity(clean(ids.value)),
    query: entity(clean(query.value)),
    body: entity(clean(draft.value)),
  };
  if (op === 'activatePriceVersion' && missing.value.length && !accepted.value) {
    message.value = '请核实以下缺少定价的模型，再决定是否启用。';
    return;
  }
  if (changesTiming.value && !acceptedBands.value) {
    message.value = '请先确认分时价格的影响。';
    return;
  }
  if (op === 'upsertModel') {
    try {
      data.body = modelWrite(data.body!, initial.value, created.value);
    } catch (e) {
      message.value = explain(e);
      return;
    }
  }
  if ((op === 'createPriceVersion' || op === 'updatePriceDraft') && data.body?.items) {
    data.body.items = compactPrices(data.body.items);
  }
  errors.value = validate(op, data);
  if (Object.keys(errors.value).length) {
    focusProblem();
    return;
  }
  if (op === 'createOrder') {
    if (!data.body || data.body.userId !== reference.value) {
      message.value = '会员订单的目标账号已变化，请重新选择。';
      return;
    }
    data.body.useFirstPrice = data.body.useFirstPrice === true;
    try {
      expectedOrder = membershipQuote(offer.value, data.body);
      expectedMonths = Number(selectedPlan.value?.months);
    } catch (e) {
      message.value = explain(e);
      return;
    }
  }
  prepared = data;
  if (readOnly.value) await submit();
  else {
    state.value = 'confirm';
    nextTick(() => fieldArea.value?.closest('.body')?.scrollTo(0, 0));
  }
}
// 不带服务端修订号的设置在核对后再读取一次。仍保留服务端冲突检查。
async function preflight() {
  const signal = ac.signal;
  if (priceDraft) {
    const [catalog, versions] = await Promise.all([
      op === 'activatePriceVersion' ? backend.send('listCatalog', { signal }) : null,
      backend.send('listPriceVersions', { signal }),
    ]);
    const current = listOf(entity(versions).items).find(
      (row) => row.priceVersionId === prepared.params?.priceVersionId,
    );
    if (
      !current ||
      current.status !== 'draft' ||
      !equalInput(current, subject.value) ||
      !equalInput(missing.value, noPrice(listOf(entity(catalog).items), listOf(current.items)))
    ) {
      blockedBeforeWrite.value = true;
      throw Error('价格草稿或缺少定价的模型已变化。本次未提交，请刷新后再核对。');
    }
  }
  if (basePage) {
    const fresh = entity(await backend.send(basePage, { signal }));
    if (!equalInput(one(editSeed(op, fresh)), initial.value)) {
      blockedBeforeWrite.value = true;
      throw Error('其他窗口已修改这份配置。本次尚未提交，请刷新后核对最新值。');
    }
  }
  if (op === 'matchReceipt') {
    let cursor = '';
    const seen = new Set<string>();
    do {
      if (seen.has(cursor)) throw Error('订单分页重复，请刷新。');
      seen.add(cursor);
      const data = entity(
        await backend.send('receiptDetails', {
          params: prepared.params,
          query: { cursor: cursor || undefined, limit: 50 },
          signal,
        }),
      );
      if (receiptChanged(subject.value, entity(data.receipt))) break;
      if (prepared.body?.orderId === null) return;
      const candidates = entity(data.candidates);
      const item = listOf(candidates.items).find((x) => x.id === prepared.body?.orderId);
      if (item && item.userId === expectedReceiptUser && !!expectedReceiptUser) return;
      if (item) break;
      cursor = asText(candidates, 'nextCursor');
    } while (cursor);
    blockedBeforeWrite.value = true;
    throw Error('到账或订单归属已变化，本次未提交。请刷新后再核对。');
  }
  if (op === 'createOrder') {
    const current = await backend.send('getOffer', {
      params: { userId: prepared.body?.userId },
      signal,
    });
    const terms = listOf(entity(current).plans).find(
      (item) => item.planId === prepared.body?.planId,
    );
    let latest: Row;
    try {
      latest = membershipQuote(current, prepared.body ?? {});
    } catch (e) {
      blockedBeforeWrite.value = true;
      throw e;
    }
    if (
      !expectedOrder ||
      !terms ||
      !Number.isInteger(expectedMonths) ||
      terms.months !== expectedMonths ||
      !sameQuote(expectedOrder, latest)
    ) {
      blockedBeforeWrite.value = true;
      throw Error('会员报价已改变。');
    }
  }
}
function holdUnconfirmedOrder(reason: string) {
  // 首次请求可能已到服务端。保留原始核对内容，不让操作者继续改动或换流水重提。
  blockedReceipt.value = reason + '原订单结果尚未确认。请先核账，勿重复开通。';
  lockedSubmit.value = true;
  state.value = 'edit';
}
function viewOrders() {
  if (op !== 'createOrder' || !blockedReceipt.value || !expectedOrder) return;
  emit('dirty', false);
  jump('listOrders', { userId: expectedOrder.userId, planId: expectedOrder.planId });
}
async function submit(retry = false) {
  if (
    busy.value ||
    lockedSubmit.value ||
    (!readOnly.value && state.value !== 'confirm') ||
    (requiresName.value && typed.value !== requiresName.value)
  )
    return;
  state.value = 'saving';
  message.value = '';
  if (
    !readOnly.value &&
    (basePage || priceDraft || op === 'createOrder' || op === 'matchReceipt')
  ) {
    try {
      await preflight();
    } catch (e) {
      if (ac.signal.aborted) return;
      if (retry && op === 'createOrder') {
        holdUnconfirmedOrder(
          blockedBeforeWrite.value
            ? '会员报价或首购资格已变化。'
            : '无法核实最新报价，重试已停止。',
        );
        return;
      }
      if (op === 'createOrder' && !blockedBeforeWrite.value) await readOffer(reference.value);
      if (ac.signal.aborted) return;
      if (blockedBeforeWrite.value) {
        message.value =
          op === 'createOrder'
            ? '会员报价或首购资格已变化。本次尚未下单，请重新获取报价。'
            : explain(e);
      } else {
        message.value = '提交前未能核对最新数据，本次未写入。' + explain(e);
      }
      state.value = 'edit';
      if (blockedBeforeWrite.value) lockedSubmit.value = true;
      return;
    }
    if (ac.signal.aborted) return;
  }
  try {
    if (['adjustBalance', 'createOrder', 'changeMembership'].includes(op) && saved.value)
      clearLocal();
    const payload = await backend.send(op, { ...prepared, signal: ac.signal });
    if (ac.signal.aborted) return;
    if (!backend.sample) verifyBilling(op, prepared, subject.value, payload, expectedOrder);
    result.value = payload;
    state.value = 'receipt';
    lockedSubmit.value = true;
    typed.value = '';
    if (!readOnly.value) {
      storedOnServer = true;
      try {
        clearLocal();
      } catch {
        /* 已收到服务端回执，不重复提交。 */
      }
      emit('done', payload);
      draft.value = {};
      initial.value = {};
      raw.value = '';
      prepared = {};
    }
  } catch (e) {
    if (ac.signal.aborted) return;
    if (e instanceof ReceiptMismatch) {
      blockedReceipt.value = e.message;
      unverifiedReference.value = e.reference;
      lockedSubmit.value = true;
      message.value = '';
      state.value = 'edit';
      try {
        clearLocal();
      } catch {
        /* 不能因本机草稿删除失败而再次写入 */
      }
      emit('done', null);
      return;
    }
    const uncertain =
      writing(op) &&
      (e instanceof z.ZodError ||
        (e instanceof ApiFailure &&
          (!e.status || e.status >= 500 || (e.status >= 200 && e.status < 300))));
    if (retry && op === 'createOrder' && !uncertain) {
      holdUnconfirmedOrder('重试未能取得原订单。');
      return;
    }
    message.value = explain(e, writing(op));
    stale.value = e instanceof ApiFailure && e.status === 409;
    lockedSubmit.value = !!(uncertain || stale.value);
    state.value = 'edit';
  }
}
const mayRecover = computed(
  () =>
    lockedSubmit.value &&
    !stale.value &&
    !blockedReceipt.value &&
    !blockedBeforeWrite.value &&
    state.value === 'edit' &&
    ((op === 'adjustBalance' && !!prepared.body?.idempotencyKey) ||
      (op === 'createOrder' && !!prepared.body?.clientOrderId)),
);
async function recover() {
  if (!mayRecover.value || busy.value) return;
  // 服务端可能尚未见过这个流水。会员重试也要核价，仍使用最初确认的请求和幂等键。
  lockedSubmit.value = false;
  state.value = 'confirm';
  await submit(true);
}
function continueDelete() {
  emit('action', 'deleteModels', { ...entity(result.value), modelKeys: draft.value.modelKeys });
}
const filled = (r: unknown) => r !== null && r !== undefined && Object.keys(entity(r)).length > 0;
const changesView = computed(() =>
  created.value ? differences({}, modelForm(op, draft.value)) : changes.value,
);
const typedId = computed(() => Object.entries(ids.value).filter(([, v]) => v !== undefined));
const hiddenQuery = computed(() => Object.keys(query.value).filter((k) => k !== 'purge'));
function receipt(id: unknown, reason: string, who: string, owner?: string) {
  expectedReceiptUser = owner;
  receiptName.value = who;
  change('orderId', id);
  change('reason', reason);
}
function invalidate() {
  emit('done', null);
  emit('close');
}
function bulkDisplay(value: unknown) {
  return Array.isArray(value) ? value.length + ' 项' : textOf(value);
}
onMounted(prepare);
onMounted(async () => {
  if (op !== 'upsertModel') return;
  try {
    const data = await backend.send('listCatalog', { signal: ac.signal });
    if (ac.signal.aborted) return;
    catalog.value = listOf(entity(data).items).filter((row) => !row.deletedAt);
    catalogState.value = 'ready';
    if (
      created.value &&
      pendingSuggestion &&
      state.value === 'edit' &&
      !advanced.value &&
      !lockedSubmit.value
    ) {
      suggestModel(
        asText(draft.value, 'upstreamModelId').trim() ? 'upstreamModelId' : pendingSuggestion,
      );
      ids.value.modelKey = draft.value.modelKey;
    }
  } catch {
    if (!ac.signal.aborted) catalogState.value = 'failed';
  } finally {
    pendingSuggestion = '';
  }
});
onBeforeUnmount(() => {
  ac.abort();
  lookupAbort?.abort();
  prepared = {};
  emit('dirty', false);
});
</script>
<template>
  <Layer
    :size="bill && confirming ? 'sm' : large ? 'lg' : confirming ? 'sm' : undefined"
    :title="
      (confirming && op !== 'matchReceipt' ? '核对 · ' : '') +
      (op === 'upsertModel' && created ? '添加模型' : names[op])
    "
    :busy="busy"
    :hint="
      !created && subjectText && !(bill && (confirming || payer || op === 'matchReceipt'))
        ? brief(subjectText, 44)
        : undefined
    "
    @close="close"
  >
    <template
      v-if="op === 'upsertModel' || op === 'testModel' || op === 'updateArenaName'"
      #leading
    >
      <VendorMark :model="op === 'upsertModel' && state !== 'init' ? draft : subject" />
    </template>
    <div v-if="state === 'init'" class="empty">
      <Glyph name="Loader" class="spin" />正在读取最新数据…
    </div>
    <div v-else-if="state === 'failed'" class="notice bad">
      {{ message }} <button class="tlink" @click="prepare">重试读取</button>
    </div>
    <div v-else-if="state === 'receipt'" class="receipt-result">
      <div class="notice good" role="status">
        <Glyph name="CircleCheck" />{{
          readOnly ? '已查询' : backend.sample ? '已更新本地示例' : '已收到服务端回执'
        }}
      </div>
      <div v-if="op === 'createOrder' && entity(result).order" class="subject-line">
        <div>
          <strong
            >{{ actor(payer?.user) }} ·
            {{ choice('planId', entity(entity(result).order).planId) }}</strong
          ><small>订单 {{ entity(entity(result).order).orderId }}</small>
        </div>
        <div>
          <strong>{{ fen(entity(entity(result).order).priceFen) }}</strong
          ><small>赠 {{ entity(entity(result).order).bonusPoints }} 积分</small>
        </div>
      </div>
      <template v-if="op === 'pairCode'"
        ><p class="caption">配对码只展示在本次回执中，请勿转发。</p></template
      >
      <div v-if="op === 'updatePriceDraft' || op === 'createPriceVersion'" class="notice">
        价格版本已保存，请核对后单独启用。
      </div>
      <div v-if="op === 'resetPassword' && !backend.sample" class="notice">
        {{ entity(result).revokedSessions ?? 0 }} 个现有会话已失效。
      </div>
      <Facts
        v-if="filled(result) || Array.isArray(result)"
        :data="result"
        :expanded="readOnly || op === 'createOrder'"
        :omit="[
          'token',
          'presetPrompt',
          'weiboCredentials',
          'noticeText',
          'wechatQr',
          'alipayQr',
          ...(op === 'updateRechargeOptions' ? ['paymentEnabled'] : []),
          ...(op === 'upsertModel' ? ['defaultFor'] : []),
          ...(op === 'adjustBalance' && backend.sample ? ['kind'] : []),
        ]"
      />
      <p v-else class="muted">可关闭窗口查看最新列表。</p>
    </div>
    <div v-else-if="blockedReceipt || blockedBeforeWrite" class="receipt-issue">
      <div role="alert" class="notice bad">
        <Glyph name="CircleAlert" />{{ blockedReceipt || message }}
      </div>
      <div v-if="blockedReceipt && payer?.user" class="subject-line">
        <strong>{{ actor(payer.user) }}</strong
        ><small>@{{ entity(payer.user).username }}</small>
      </div>
      <div v-if="blockedReceipt && expectedOrder" class="infoline">
        <span
          >原报价 · {{ choice('planId', expectedOrder.planId) }} · {{ expectedMonths }} 个月</span
        >
        <strong>{{ fen(expectedOrder.priceFen) }} · 赠 {{ expectedOrder.bonusPoints }} 积分</strong>
      </div>
      <dl v-if="unverifiedReference" class="facts">
        <div>
          <dt>
            {{
              op === 'createOrder'
                ? '待核对订单'
                : op === 'adjustBalance'
                  ? '待核对流水'
                  : '待核对到账'
            }}
          </dt>
          <dd>{{ unverifiedReference }}</dd>
        </div>
      </dl>
      <details open>
        <summary>{{ blockedReceipt ? '原请求内容' : '尚未提交的改动' }}</summary>
        <Facts
          v-if="blockedReceipt"
          :data="prepared.body"
          :omit="[
            'idempotencyKey',
            'clientOrderId',
            'receiptReference',
            'apiKey',
            'password',
            'wechatQr',
            'alipayQr',
          ]"
        />
        <div v-else class="change-set">
          <div class="change-row" v-for="(item, i) in changesView" :key="i">
            <span>{{ item.field }}</span
            ><span>{{ item.from }}</span
            ><b>{{ item.to }}</b>
          </div>
        </div>
      </details>
    </div>
    <div v-else ref="fieldArea" class="editing">
      <div
        v-if="writeHint && op !== 'upsertModel' && !(bill && confirming)"
        class="notice"
        :class="risk || financial.includes(op) ? 'warn' : 'neutral'"
      >
        <Glyph name="Info" />{{ writeHint }}
      </div>
      <div v-if="payer && !confirming" class="subject-line">
        <div>
          <strong>{{ actor(payer.user) }}</strong
          ><small>@{{ entity(payer.user).username }} · {{ reference }}</small>
        </div>
        <div>
          当前余额
          <b>{{
            format(
              'balancePoints',
              entity(payer.account).balancePoints ??
                Number(entity(payer.account).balanceMicros) / 10000,
            )
          }}</b>
          积分
        </div>
      </div>
      <div v-if="offerBusy" class="fine">正在核实账号…</div>
      <div v-if="offerProblem" class="notice bad">
        {{ offerProblem }} <button class="tlink" @click="readOffer(reference)">重试读取</button>
      </div>
      <div v-if="!confirming && offer && selectedPlan" class="notice good">
        {{ choice('planId', draft.planId) }}　应收 <b>{{ amountDue }}</b
        >　赠 {{ selectedPlan.bonusPoints }} 积分
      </div>
      <div v-if="preview" class="preview-impact">
        <h3>影响范围</h3>
        <Facts :data="preview" :expanded="true" />
      </div>
      <div v-if="state === 'edit'" class="fields">
        <div v-if="saved && !lockedSubmit" class="notice neutral saved-draft">
          <span
            >{{ localMessage || '有一份本机草稿' }}
            <small>{{
              new Date(saved.saved).toLocaleString('zh-CN', { hour12: false })
            }}</small></span
          >
          <button
            v-if="!localMessage && draftStore?.sameBase(saved)"
            type="button"
            class="tlink"
            @click="restoreDraft"
          >
            恢复草稿
          </button>
          <button type="button" class="tlink" @click="erase">删除草稿</button>
          <details v-if="!draftStore?.sameBase(saved)">
            <summary>原记录有变化，只能对照查看</summary>
            <Facts :data="saved.changes" :expanded="true" />
            <p v-if="saved.removed.length">
              移除项 {{ saved.removed.map((k) => label(k)).join('、') }}
            </p>
          </details>
        </div>
        <div v-if="lockedSubmit" class="notice bad" role="alert">
          {{ stale ? '数据已变化，请刷新后重新操作。' : '结果待核对，没有自动重发。' }}{{ message }}
        </div>
        <div v-if="op === 'matchReceipt'">
          <Receipts
            :row="subject"
            :target="draft.orderId"
            @ready="(v) => (canMatch = v)"
            @pick="receipt"
          />
        </div>
        <div v-if="op === 'manualReceipt'" class="infoline">
          <b>{{ subject.title }} · {{ fen(subject.amountFen) }}</b
          ><small>订单 {{ draft.orderId }}</small>
        </div>
        <div
          v-if="op === 'updateArenaName' && listOf(subject.suggestions).length"
          class="suggestions"
        >
          <h3>选择候选名称</h3>
          <button
            type="button"
            v-for="item in listOf(subject.suggestions)"
            :key="String(item.name)"
            :aria-pressed="item.name === draft.arenaModelName"
            @click="change('arenaModelName', item.name)"
          >
            <Glyph
              :name="item.name === draft.arenaModelName ? 'CircleCheck' : 'CircleDot'"
              :size="17"
            />
            <strong>{{ item.name }}</strong
            ><span>第 {{ item.rank }} 名</span>
          </button>
        </div>
        <div v-if="missing.length" class="notice warn missing">
          <b>有 {{ missing.length }} 个已启用的模型没有价格</b>
          <p>{{ missing.join('、') }}</p>
          <label class="checkline"
            ><input v-model="accepted" type="checkbox" />我已了解启用后这些模型将无法调用</label
          >
        </div>
        <label v-if="changesTiming" class="notice warn checkline"
          ><input v-model="acceptedBands" type="checkbox" />确认将修改的计费项替换成全天价格</label
        >
        <div v-if="op === 'deleteUser'" class="notice bad">
          核对登录名 @{{ entity(subject.user).username }}，此操作不可恢复。
        </div>
        <div
          v-if="groups.length && !advanced"
          class="edit-tabs"
          :class="{ 'model-tabs': op === 'upsertModel' }"
        >
          <button
            v-for="g of groups"
            :key="g.title"
            type="button"
            :aria-label="g.title"
            :aria-pressed="group === g.title"
            :class="{ flawed: groupErrors(g.title) }"
            @click="selectGroup(g.title)"
          >
            <template v-if="g.compact">
              <span class="edit-tab-full">{{ g.title }}</span>
              <span class="edit-tab-compact">{{ g.compact }}</span>
            </template>
            <template v-else>{{ g.title }}</template>
          </button>
        </div>
        <div v-if="op === 'upsertModel' && group === '定价'" class="notice neutral">
          输入、输出和缓存按元 / 百万令牌填写。价格变动可能立即发布新价目表。
        </div>
        <div
          v-if="op === 'upsertModel' && group === '能力与场景' && !advanced"
          class="notice neutral"
        >
          识图跟随聊天模型。在「能力」中勾选图片理解，推荐模型在「场景推荐」中设置。
        </div>
        <div v-if="op === 'upsertModel' && group === '线路与限制'" class="notice neutral">
          按优先级和权重选择主线路。每个上游账号只使用一次，可单独配置采购价。
        </div>
        <div v-if="group === '人设档案'" class="infoline">
          <label class="btn"
            ><Glyph name="Upload" />导入 WB-Card<input
              type="file"
              class="sr"
              accept=".json,application/json"
              @change="loadCard" /></label
          ><span class="tag" :class="cardValid ? 'good' : 'wait'">{{
            cardValid ? '档案格式完整' : '待补充 · 可存草稿'
          }}</span>
        </div>
        <div v-if="op === 'batchUpstreams'" class="caption">
          已选择 {{ bulkDisplay(draft.upstreamIds) }} 上游账号
        </div>
        <label v-if="op === 'testUpstream'" class="checkline"
          ><input
            type="checkbox"
            :checked="query.quotaVerified === 'yes'"
            @change="
              change(
                'quotaVerified',
                ($event.target as HTMLInputElement).checked ? 'yes' : undefined,
                'query',
              )
            "
          />我已经在供应商处核实额度</label
        >
        <div
          v-if="
            [
              'createCharacter',
              'editCharacter',
              'legacyUpdate',
              'createPriceVersion',
              'updatePriceDraft',
              'upsertModel',
              'editEco',
              'updateScenarioSettings',
            ].includes(op)
          "
          class="inline-options"
        >
          <button class="subtle" type="button" @click="structured">
            {{ advanced ? '应用并返回表单' : '高级 · 编辑完整数据' }}
          </button>
          <button
            v-if="advanced"
            class="tlink"
            @click="
              advanced = false;
              rawError = '';
            "
          >
            放弃文本修改
          </button>
        </div>
        <textarea
          v-if="advanced"
          v-model="raw"
          class="code-input mono"
          rows="21"
          spellcheck="false"
          aria-label="完整数据"
        />
        <div v-else class="fieldgrid">
          <Field
            v-for="[k, s] in draftParams"
            :key="'p-' + k"
            :op="op"
            :name="k"
            :spec="s"
            :path="'params.' + k"
            required
            :model-value="ids[k]"
            :errors="errors"
            :readonly="lockedSubmit"
            @update:model-value="change(k, $event, 'params')"
            @invalid="report"
            @loading="uploadCount"
          />
          <Field
            v-for="[k, s] in extras"
            :key="'q-' + k"
            :op="op"
            :name="k"
            :spec="s"
            :path="'query.' + k"
            :required="queryDef.required?.includes(k)"
            :model-value="query[k]"
            :errors="errors"
            :readonly="lockedSubmit"
            @update:model-value="change(k, $event, 'query')"
            @invalid="report"
            @loading="uploadCount"
          />
          <template v-for="[k, s] in fields" :key="k">
            <Field
              v-show="!groups.length || fieldGroup(op, k) === group"
              :op="op"
              :name="k"
              :spec="s"
              :path="'body.' + k"
              :vendors="k === 'vendorName' && op === 'upsertModel' ? vendors : undefined"
              :required="form.required?.includes(k) || (op === 'adjustBalance' && k === 'points')"
              :model-value="draft[k]"
              :errors="errors"
              :existing="!created"
              :readonly="lockedSubmit"
              @update:model-value="change(k, $event)"
              @invalid="report"
              @loading="uploadCount"
            />
            <Quote
              v-if="op === 'upsertModel' && k === 'upstreamModelId'"
              v-show="group === '基本信息'"
              :draft="draft"
              :catalog="catalog"
              :catalog-state="catalogState"
              :selected-key="selectedCatalogKey"
              :creating="created"
              @fill="fillQuote"
              @pick="(id, key) => change('upstreamModelId', id, 'body', key)"
            />
            <div
              v-if="k === 'upstreamModelId' && filledPrice && group === '基本信息'"
              class="inline-options expand"
              role="status"
            >
              {{ filledPrice }}
              <button class="tlink" @click="selectGroup('定价')">
                核对定价 <Glyph name="ArrowRight" :size="15" />
              </button>
            </div>
          </template>
        </div>
        <div
          v-if="!fields.length && !draftParams.length && !extras.length && !preview"
          class="infoline"
        >
          <strong>{{ subjectText }}</strong
          ><span>{{ names[op] }}</span>
        </div>
      </div>
      <BillingReview
        v-else-if="bill"
        :op="op"
        :subject="subject"
        :draft="draft"
        :plan="selectedPlan"
        :amount-due="amountDue"
        :payer="payer"
        :sample="backend.sample"
        :user-id="
          reference ||
          (op === 'manualReceipt' ? asText(subject, 'userId') : expectedReceiptUser || '')
        "
        :recipient="receiptName"
      />
      <div v-else class="review">
        <span v-if="backend.sample" class="tag wait">本地体验</span>
        <template v-if="op === 'activatePriceVersion'">
          <div class="infoline">
            <strong>{{ subject.versionLabel }} · {{ listOf(subject.items).length }} 项单价</strong
            ><b>立即生效</b>
          </div>
          <div v-if="missing.length" class="notice warn">
            没有定价的模型 · {{ missing.join('、') }}
          </div>
          <details>
            <summary>查看将要启用的价格</summary>
            <Facts :data="subject.items" />
          </details>
        </template>
        <dl v-if="typedId.length" class="facts">
          <div v-for="[key, value] in typedId" :key="key">
            <dt>{{ label(key) }}</dt>
            <dd>{{ value }}</dd>
          </div>
        </dl>
        <dl v-if="hiddenQuery.length" class="facts">
          <div v-for="key in hiddenQuery" :key="key">
            <dt>{{ label(key) }}</dt>
            <dd>{{ query[key] }}</dd>
          </div>
        </dl>
        <div v-if="changesView.length" class="change-set">
          <div class="change-row change-head">
            <span>项目</span><span>原值</span><span>提交值</span>
          </div>
          <div v-for="(c, i) in changesView" :key="i" class="change-row">
            <span>{{ c.field }}</span
            ><span>{{ c.from }}</span
            ><b>{{ c.to }}</b>
          </div>
        </div>
        <details
          v-if="
            op === 'batchUpstreams' ||
            op === 'deleteModels' ||
            op === 'setEligibility' ||
            op === 'deviceState' ||
            op === 'saveCollection' ||
            (!changesView.length && fields.length)
          "
          :open="true"
        >
          <summary>核对提交内容</summary>
          <Facts
            :data="modelForm(op, draft)"
            :omit="[
              'idempotencyKey',
              'clientOrderId',
              'apiKey',
              'password',
              'alipayQr',
              'wechatQr',
            ]"
          />
        </details>
        <label v-if="requiresName" class="prompt"
          >输入「{{ requiresName }}」确认<input v-model="typed" autocomplete="off"
        /></label>
      </div>
    </div>
    <template #footer>
      <div
        v-if="state === 'edit' && !lockedSubmit && (rawError || message || firstError)"
        class="notice bad form-error"
        role="alert"
      >
        {{ rawError || message || firstError }}
      </div>
      <template v-if="state === 'receipt'">
        <button
          v-if="op === 'previewDeleteModels'"
          :disabled="!entity(result).revision"
          class="danger solid-danger"
          @click="continueDelete"
        >
          继续核对删除
        </button>
        <button class="primary" @click="close">完成</button>
      </template>
      <template v-else-if="lockedSubmit"
        ><button class="btn" @click="close">关闭</button
        ><button
          v-if="op === 'createOrder' && blockedReceipt && expectedOrder"
          class="primary"
          @click="viewOrders"
        >
          查看该用户订单</button
        ><button v-else class="btn" @click="invalidate">刷新核对</button
        ><button v-if="mayRecover" class="primary" @click="recover">用原流水重试</button></template
      >
      <template v-else-if="state === 'edit'"
        ><button
          v-if="draftStore && dirty && !advanced"
          class="tlink draft-save"
          :disabled="busy || !!Object.keys(local).length"
          @click="keep"
        >
          暂存草稿
        </button>
        <button class="btn" :disabled="busy" @click="close">取消</button
        ><button class="primary" :disabled="busy || offerBusy" @click="review">
          {{ uploads ? '上传中…' : readOnly ? '查询' : advanced ? '应用数据' : '下一步，核对' }}
        </button></template
      >
      <template v-else-if="state === 'confirm' || state === 'saving'"
        ><button class="btn" :disabled="busy" @click="state = 'edit'">返回检查</button
        ><button
          :class="risk ? 'solid-danger' : 'primary'"
          :disabled="busy || (!!requiresName && typed !== requiresName)"
          @click="submit()"
        >
          {{ busy ? '提交中…' : '确认' + names[op] }}
        </button></template
      >
      <button v-else class="btn" @click="close">关闭</button>
    </template>
  </Layer>
</template>
<style scoped>
.suggestions {
  display: grid;
  gap: 9px;
  margin-bottom: 22px;
}
.suggestions h3 {
  font-size: 14px;
  font-weight: 500;
}
.suggestions button {
  border-radius: 10px;
  display: flex;
  align-items: center;
  gap: 10px;
  text-align: left;
  padding: 12px;
  border: 1px solid var(--line);
  min-width: 0;
}
.suggestions button strong {
  overflow-wrap: anywhere;
  font-weight: 500;
  flex: 1;
}
.suggestions button span {
  color: var(--muted);
  font-size: 13px;
}
.suggestions button:hover {
  background: var(--highlight);
}
.suggestions button[aria-pressed='true'] {
  border-color: var(--green);
  color: var(--green);
  background: var(--tint);
}
</style>
