import { entity, asText, one, type Op, type Row } from './ops';
import { secret } from './presentation';
import { auditFields, clean } from './schema';

const supported = new Set<Op>([
  'createUpstreamBill',
  'editDecision',
  'newUpdate',
  'editUpdate',
  'createRelation',
  'updateRelation',
  'createPriceVersion',
  'updatePriceDraft',
  'createSpecies',
  'updateSpecies',
  'updatePostpaidSettings',
  'createAnnouncement',
  'updateAnnouncement',
  'createReleaseNote',
  'updateReleaseNote',
  'updateVersionPolicy',
  'addQuestion',
  'editQuestion',
  'savePlans',
  'updateRechargeOptions',
  'createPack',
  'updatePack',
  'createVoice',
  'updateVoice',
  'createTemplate',
  'updateTemplate',
  'createWorkLink',
  'updateWorkLink',
  'createCharacter',
  'editCharacter',
  'createUpstream',
  'updateUpstream',
  'updateGatewayLimits',
  'upsertModel',
  'addHoliday',
  'editHoliday',
  'banAuthor',
  'createScenarioMode',
  'updateScenarioMode',
  'editEco',
  'saveMemory',
  'updateScenarioSettings',
  'createOrder',
  'changeMembership',
  'adjustBalance',
  'updateFamiliarityStages',
  'changeRequestRules',
]);
const lifetime = 30 * 86400000;
const prefix = 'wb-console-draft:1:';
const ignored = new Set([
  'wechatQr',
  'alipayQr',
  'weiboCredentials',
  'pairCode',
  'confirm',
  'confirmUsername',
  'cutoverConfirmed',
  'maskedKey',
]);
export function draftFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(draftFields);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([k]) =>
            !(
              secret(k) ||
              ignored.has(k) ||
              auditFields.has(k) ||
              /^(?:__proto__|prototype|constructor)$/i.test(k)
            ),
        )
        .map(([k, v]) => [k, draftFields(v)])
        .filter(([, v]) => v !== undefined),
    );
  }
  if (
    typeof value === 'string' &&
    (/^(?:data|blob):/i.test(value) ||
      /\bBearer\s+\S+|\bsk-[A-Za-z0-9_-]{10,}|https?:\/\/[^\s/]+:[^\s@]+@|[?&](token|key|signature|apiKey|sign|password)=/i.test(
        value,
      ))
  )
    return undefined;
  return value;
}
export function draftScope(op: Op, owner: string, row: Row, params: Row, creating: boolean) {
  if (!owner || !supported.has(op)) return '';
  const id = asText(row, 'userId') || asText(params, 'userId');
  if (['createOrder', 'adjustBalance', 'changeMembership'].includes(op) && !id) return '';
  const keys = Object.keys(params)
    .sort()
    .map((k) => [k, params[k]]);
  return JSON.stringify([
    owner,
    op,
    creating ? 'add' : 'edit',
    keys,
    id,
    asText(row, 'priceVersionId'),
  ]);
}
export type LocalDraft = { saved: number; changes: Row; removed: string[]; base: string };
interface StorageArea {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
  length: number;
  key: (n: number) => string | null;
}
async function digest(input: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('');
}
function parse(text: string | null) {
  if (!text) return null;
  try {
    const x = entity(JSON.parse(text));
    if (
      typeof x.saved !== 'number' ||
      x.saved > Date.now() + 60000 ||
      Date.now() - x.saved > lifetime ||
      typeof x.base !== 'string' ||
      !Array.isArray(x.removed) ||
      !x.removed.every((k) => typeof k === 'string')
    )
      return null;
    return {
      saved: x.saved,
      base: x.base,
      changes: entity(clean(draftFields(x.changes))),
      removed: x.removed as string[],
    };
  } catch {
    return null;
  }
}
export function clearExpired(store: StorageArea) {
  for (let i = store.length - 1; i >= 0; i--) {
    const k = store.key(i);
    if (k?.startsWith(prefix) && !parse(store.getItem(k))) store.removeItem(k);
  }
}
export async function localDraft(scope: string, base: Row, store: StorageArea) {
  const key = prefix + (await digest(scope));
  const start = entity(draftFields(one(base)));
  const signature = await digest(JSON.stringify(start));
  function load() {
    return parse(store.getItem(key));
  }
  function storeDraft(body: Row) {
    const now = entity(draftFields(one(body)));
    const changes = Object.fromEntries(
      Object.entries(now).filter(([k, v]) => JSON.stringify(start[k]) !== JSON.stringify(v)),
    );
    const removed = Object.keys(start).filter(
      (k) => !Object.hasOwn(now, k) && !Object.hasOwn(body, k),
    );
    if (!Object.keys(changes).length && !removed.length)
      throw Error('没有可保存的改动。密钥、口令或临时文件不会暂存。');
    const record = { saved: Date.now(), base: signature, changes, removed };
    const text = JSON.stringify(record);
    if (text.length > 450000) throw Error('草稿过大，请先移除大文件。');
    store.setItem(key, text);
    return record;
  }
  function apply(record: LocalDraft, current: Row) {
    if (record.base !== signature) throw Error('服务端配置已变动，不能覆盖。请对照草稿手动修改。');
    const result = { ...one(current), ...entity(draftFields(record.changes)) };
    for (const k of record.removed) if (Object.hasOwn(start, k)) delete result[k];
    return result;
  }
  return {
    load,
    storeDraft,
    apply,
    sameBase: (record: LocalDraft) => record.base === signature,
    remove: (when: number) => {
      if (load()?.saved === when) store.removeItem(key);
    },
  };
}
