#!/usr/bin/env node
/**
 * Muse 可信工作区使用的微伴公开动态客户端。Node 20+，无第三方依赖。
 * 标准输入只收一条公开动态，不收密钥、任意目标地址或审核状态。
 * 工具只在显式调用时运行，不排程、不抓网页、不代为核验新闻。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';

const root = 'https://admin.weiban.online/api/v1/admin/muse-public/';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isId = (n) => typeof n === 'string' && uuid.test(n);
const record = (x) => x && typeof x === 'object' && !Array.isArray(x);
const cliMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
class SyncFailure extends Error {
  constructor(reason, status = 0) {
    super(reason);
    this.status = status;
  }
}

// 初次发布可省去编号。即便 Muse 在落盘前重启，同一角色和同一份公告也得到相同的 UUIDv8。
// 无网址时按角色、类别、日期和正文计算。更正或改期先从 entries 找回原编号。
function identify(data) {
  if (!record(data)) throw new SyncFailure('invalid_input');
  if ('entryId' in data || 'revision' in data || data.operation !== 'publish') return data;
  if (
    !isId(data.characterId) ||
    typeof data.content !== 'string' ||
    !data.content.trim() ||
    data.content.length > 180
  )
    throw new SyncFailure('invalid_input');
  let identity = [
    'weiban-public-text-v1',
    data.characterId.toLowerCase(),
    data.kind,
    data.startDate,
    data.content.trim().normalize('NFKC').replace(/\s+/gu, ' '),
  ];
  // 旧稿带链接时沿用原编号，避免升级后重放既有条目。
  if (data.sourceUrl !== undefined) {
    let url;
    try {
      url = new URL(data.sourceUrl);
    } catch {
      throw new SyncFailure('invalid_source');
    }
    for (const k of [...url.searchParams.keys()])
      if (/^(?:utm_.+|from|spm|refer|ref_src)$/i.test(k)) url.searchParams.delete(k);
    url.searchParams.sort();
    identity = [
      'weiban-public-v1',
      data.characterId.toLowerCase(),
      data.kind,
      data.startDate,
      url.href,
    ];
  }
  const id = createHash('sha256').update(JSON.stringify(identity)).digest();
  id[6] = (id[6] & 15) | 128;
  id[8] = (id[8] & 63) | 128;
  const hex = id.subarray(0, 16).toString('hex');
  const entryId = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
  return { ...data, entryId, revision: 1 };
}

export function createClient(key, transport = fetch, pause = wait) {
  if (!key || !/^[\x21-\x7E]+$/u.test(key)) throw new SyncFailure('missing_sync_credential');
  async function request(route, change) {
    const method = change ? 'POST' : 'GET';
    const body = change ? JSON.stringify(change) : undefined;
    for (let n = 0; n < 3; n++) {
      let res;
      try {
        res = await transport(root + route, {
          method,
          redirect: 'manual',
          signal: AbortSignal.timeout(14000),
          headers: {
            authorization: 'Bearer ' + key,
            accept: 'application/json',
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body,
        });
        if (res.status === 200) return await res.json();
        if (res.body) await res.body.cancel().catch(() => {});
        // 只有传输失败和暂时不可用才原样重试，绝不另造版本补发。
        if (res.status !== 408 && res.status < 500) {
          const code = {
            400: 'invalid_public_item',
            401: 'check_sync_credential',
            403: 'wrong_scope',
            404: 'check_roster_or_endpoint',
            409: 'read_current_revision',
            429: 'back_off',
          }[res.status];
          throw new SyncFailure(code || 'unexpected_status', res.status);
        }
      } catch (err) {
        if (err instanceof SyncFailure) throw err;
      }
      if (n < 2) await pause(500 * 2 ** n);
    }
    throw new SyncFailure(change ? 'unknown_outcome_read_entries' : 'read_unavailable');
  }

  async function pages(name, characterId) {
    const list = [];
    let cursor;
    const seen = new Set();
    do {
      const q = new URLSearchParams();
      if (characterId) q.set('characterId', characterId);
      if (cursor) q.set('cursor', cursor);
      const page = await request(name + (q.size ? '?' + q : ''));
      if (
        !record(page) ||
        !Array.isArray(page.items) ||
        page.items.length > 50 ||
        (page.nextCursor !== null &&
          (!isId(page.nextCursor) || seen.has(page.nextCursor) || !page.items.length))
      ) {
        throw new SyncFailure('invalid_page');
      }
      for (const item of page.items) {
        if (!record(item)) throw new SyncFailure('invalid_row');
        if (name === 'roster') {
          const { characterId: id, characterName, lastCheckedAt } = item;
          if (
            !isId(id) ||
            typeof characterName !== 'string' ||
            !characterName.trim() ||
            !(lastCheckedAt === null || typeof lastCheckedAt === 'string')
          )
            throw new SyncFailure('invalid_role');
          list.push({ characterId: id, characterName, lastCheckedAt });
        } else {
          const {
            entryId,
            revision,
            updateId,
            status,
            kind,
            content,
            startDate,
            endDate,
            sourceUrl,
            authority,
          } = item;
          if (
            !isId(entryId) ||
            !isId(updateId) ||
            !Number.isInteger(revision) ||
            revision < 1 ||
            !['effective', 'withdrawn'].includes(status) ||
            typeof content !== 'string' ||
            (sourceUrl !== undefined &&
              (typeof sourceUrl !== 'string' || !sourceUrl.startsWith('https://')))
          )
            throw new SyncFailure('invalid_entry');
          list.push({
            entryId,
            revision,
            updateId,
            status,
            kind,
            content,
            startDate,
            endDate,
            ...(sourceUrl === undefined ? {} : { sourceUrl }),
            authority,
          });
        }
      }
      cursor = page.nextCursor;
      if (cursor) seen.add(cursor);
    } while (cursor);
    return list;
  }
  const client = {
    roster: () => pages('roster'),
    entries(characterId) {
      if (!isId(characterId)) throw new SyncFailure('invalid_character_id');
      return pages('entries', characterId);
    },
    async deliver(input) {
      const change = identify(input);
      try {
        const receipt = await client.sync(change);
        return { ...receipt, confirmedBy: 'receipt' };
      } catch (err) {
        // 请求可能已经写入。只读回查，不能自动推进版本来覆盖下游的新消息。
        if (!(err instanceof SyncFailure) || err.message !== 'unknown_outcome_read_entries')
          throw err;
        let list;
        try {
          list = await client.entries(change.characterId);
        } catch {
          throw err;
        }
        const row = list.find((x) => x.entryId === change.entryId);
        const publish = change.operation === 'publish';
        if (
          !row ||
          row.revision !== change.revision ||
          row.status !== (publish ? 'effective' : 'withdrawn') ||
          row.sourceUrl !== change.sourceUrl ||
          row.authority !== change.authority ||
          (publish &&
            (row.kind !== change.kind ||
              row.content !== change.content.trim() ||
              row.startDate !== change.startDate ||
              row.endDate !== (change.endDate ?? null)))
        )
          throw err;
        const { entryId, revision, updateId, status } = row;
        return { entryId, revision, updateId, status, confirmedBy: 'entries' };
      }
    },
    async sync(data) {
      const fields = [
        'operation',
        'characterId',
        'characterName',
        'entryId',
        'revision',
        'authority',
        'sourceUrl',
      ];
      const publish = data?.operation === 'publish';
      if (publish) fields.push('kind', 'content', 'startDate', 'endDate');
      if (
        !record(data) ||
        Object.keys(data).some((k) => !fields.includes(k)) ||
        (!publish && data.operation !== 'withdraw') ||
        !isId(data.characterId) ||
        !isId(data.entryId) ||
        typeof data.characterName !== 'string' ||
        !data.characterName.trim() ||
        !Number.isInteger(data.revision) ||
        data.revision < 1 ||
        !['artist', 'studio', 'organizer', 'publisher', 'award_body'].includes(data.authority) ||
        (data.sourceUrl !== undefined &&
          (typeof data.sourceUrl !== 'string' || !data.sourceUrl.startsWith('https://'))) ||
        (publish &&
          (!['event', 'award', 'new_work'].includes(data.kind) ||
            typeof data.startDate !== 'string' ||
            typeof data.content !== 'string' ||
            !data.content.trim() ||
            data.content.length > 180))
      )
        throw new SyncFailure('invalid_input');
      if (data.sourceUrl !== undefined) {
        let url;
        try {
          url = new URL(data.sourceUrl);
        } catch {
          throw new SyncFailure('invalid_source');
        }
        if (
          url.username ||
          url.password ||
          url.port ||
          url.hash ||
          [...url.searchParams].some(
            ([name, value]) =>
              !/^(?:id|uid|mid|aid|bvid|av|vid|v|cid|sid_article|nid|rid|article[_-]?id|content[_-]?id|post[_-]?id|news[_-]?id|event[_-]?id|item[_-]?id|video[_-]?id|album[_-]?id|show[_-]?id|work[_-]?id|doc[_-]?id|__biz|idx|sn|chksm|page|lang|locale|from|spm|refer|ref_src|utm_(?:source|medium|campaign|content|term))$/iu.test(
                name,
              ) || !/^[\p{L}\p{N}_.~+=-]{1,180}$/u.test(value),
          )
        )
          throw new SyncFailure('invalid_source');
      }
      const receipt = await request('sync', data);
      if (
        !record(receipt) ||
        receipt.entryId !== data.entryId ||
        receipt.revision !== data.revision ||
        !isId(receipt.updateId) ||
        typeof receipt.replayed !== 'boolean' ||
        receipt.status !== (publish ? 'effective' : 'withdrawn')
      )
        throw new SyncFailure('unknown_outcome_read_entries');
      const { entryId, revision, updateId, status, replayed } = receipt;
      return { entryId, revision, updateId, status, replayed };
    },
  };
  return client;
}

if (cliMain) {
  try {
    const [command, id, extra] = process.argv.slice(2);
    if (extra || (id && command !== 'entries')) throw new SyncFailure('usage');
    if (command === 'id') process.stdout.write(randomUUID() + '\n');
    else {
      const client = createClient(process.env.WEIBAN_MUSE_PUBLIC_SYNC_KEY);
      let value;
      if (command === 'roster') value = await client.roster();
      else if (command === 'entries') value = await client.entries(id);
      else if (command === 'sync' || command === 'deliver') {
        const input = readFileSync(0, 'utf8');
        if (Buffer.byteLength(input) > 16384) throw new SyncFailure('input_too_large');
        value = await client[command](JSON.parse(input));
      } else throw new SyncFailure('usage');
      console.log(JSON.stringify(value));
    }
  } catch (e) {
    // 不输出请求、原始响应、令牌或包含输入片段的异常。
    console.error(
      JSON.stringify({
        ok: false,
        status: e instanceof SyncFailure ? e.status : 0,
        error: e instanceof SyncFailure ? e.message : 'invalid_input_or_transport',
      }),
    );
    process.exitCode = 1;
  }
}
