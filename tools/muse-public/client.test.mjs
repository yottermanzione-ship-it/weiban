import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createClient } from './client.mjs';

const origin = 'https://admin.weiban.online/api/v1/admin/muse-public/';
const characterId = randomUUID(),
  entryId = randomUUID(),
  updateId = randomUUID();
const change = {
  operation: 'publish',
  characterId,
  characterName: '林溪',
  entryId,
  revision: 1,
  authority: 'organizer',
  sourceUrl: 'https://example.org/press/7',
  kind: 'event',
  content: '线上创作交流会。',
  startDate: '2027-01-02',
  endDate: null,
};
const receipt = { entryId, revision: 1, updateId, status: 'effective', replayed: true };
const row = { characterId, characterName: '林溪', lastCheckedAt: null };
const entry = { ...receipt, ...change };
const key = 'demo-only-' + randomUUID();
const skip = async () => {};

test('不带密钥不会尝试联网，错误和 CLI 输出不回显输入或凭据', () => {
  for (const k of [undefined, '', 'x y', 'x\n'])
    assert.throws(() => createClient(k), /missing_sync_credential/);
  const cli = fileURLToPath(new URL('./client.mjs', import.meta.url));
  const proc = spawnSync(process.execPath, [cli, 'sync'], {
    input: '{broken' + key,
    encoding: 'utf8',
    env: { WEIBAN_MUSE_PUBLIC_SYNC_KEY: key },
  });
  assert.equal(proc.status, 1);
  assert.equal(proc.stdout, '');
  assert.equal(proc.stderr.includes(key), false);
  assert.equal(JSON.parse(proc.stderr).error, 'invalid_input_or_transport');
});

test('名册自动翻页，条目只返回业务需要的字段，不转发后台附加数据', async () => {
  const id = randomUUID(),
    cursor = randomUUID(),
    rows = [];
  const client = createClient(
    key,
    async (url, opts) => {
      rows.push(url);
      assert.equal(opts.headers.authorization, 'Bearer ' + key);
      assert.equal(opts.method, 'GET');
      assert.equal(opts.redirect, 'manual');
      if (url === origin + 'roster')
        return Response.json({ items: [{ ...row, note: 'unwanted' }], nextCursor: cursor });
      if (url === origin + 'roster?cursor=' + cursor)
        return Response.json({ items: [{ ...row, characterId: id }], nextCursor: null });
      return Response.json({ items: [{ ...entry, note: 'unwanted' }], nextCursor: null });
    },
    skip,
  );
  assert.deepEqual(await client.roster(), [row, { ...row, characterId: id }]);
  const list = await client.entries(characterId);
  assert.equal(list[0].entryId, entryId);
  assert.equal('note' in list[0], false);
  assert.deepEqual(rows, [
    origin + 'roster',
    origin + 'roster?cursor=' + cursor,
    origin + 'entries?characterId=' + characterId,
  ]);
});

test('重复游标、异常行和非法角色拒绝返回不完整清单', async () => {
  const repeat = createClient(
    key,
    async () => Response.json({ items: [row], nextCursor: characterId }),
    skip,
  );
  await assert.rejects(repeat.roster(), /invalid_page/);
  assert.throws(() => repeat.entries('../other/'), /invalid_character_id/);
  await assert.rejects(repeat.entries(characterId), /invalid_entry/);
  const blank = createClient(
    key,
    async () => Response.json({ items: [{ ...row, characterName: '' }], nextCursor: null }),
    skip,
  );
  await assert.rejects(blank.roster(), /invalid_role/);
});

test('响应遗失和服务端暂时不可用均复用原请求，成功后仅输出已核对字段', async () => {
  const bodies = [],
    delays = [];
  const client = createClient(
    key,
    async (url, opts) => {
      assert.equal(url, origin + 'sync');
      assert.equal(opts.method, 'POST');
      bodies.push(opts.body);
      if (bodies.length === 1) throw new Error('lost');
      if (bodies.length === 2) return new Response(null, { status: 502 });
      return Response.json({ ...receipt, private: 'unwanted' });
    },
    async (ms) => {
      delays.push(ms);
    },
  );
  assert.deepEqual(await client.sync(change), receipt);
  assert.deepEqual(bodies, Array(3).fill(JSON.stringify(change)));
  assert.deepEqual(delays, [500, 1000]);
});

test('重定向、限流、版本冲突和鉴权失败只请求一次，不传播远端原文', async () => {
  for (const status of [301, 302, 307, 308, 400, 401, 403, 404, 409, 429]) {
    let count = 0;
    const client = createClient(
      key,
      async (_, opts) => {
        count++;
        assert.equal(opts.redirect, 'manual');
        return new Response(key, { status, headers: { location: 'https://outside.example.org/' } });
      },
      skip,
    );
    await assert.rejects(
      client.sync(change),
      (e) => e.status === status && !e.message.includes(key),
    );
    assert.equal(count, 1);
  }
});

test('版本错位、空响应和未知结果不冒充投递成功', async () => {
  for (const body of [
    null,
    { ...receipt, revision: 2 },
    { ...receipt, status: 'withdrawn' },
    { ...receipt, entryId: randomUUID() },
  ]) {
    const client = createClient(key, async () => Response.json(body), skip);
    await assert.rejects(client.sync(change), /unknown_outcome_read_entries/);
  }
  let calls = 0;
  const client = createClient(
    key,
    async () => {
      calls++;
      throw new Error(key);
    },
    skip,
  );
  await assert.rejects(client.sync(change), /unknown_outcome_read_entries/);
  assert.equal(calls, 3);
});

test('错误操作、可疑参数或提交审核字段的请求不会出本机', async () => {
  let calls = 0;
  const client = createClient(
    key,
    async () => {
      calls++;
      return Response.json(receipt);
    },
    skip,
  );
  for (const extra of [
    { status: 'effective' },
    { authority: 'fans' },
    { operation: 'withdraw' },
    { revision: 0 },
    { sourceUrl: 'https://example.org/a?access_token=1' },
    { sourceUrl: 'https://example.org/news?sv=2023-11-03&se=2027-01-15&sp=r&sig=SYNTHETIC' },
    { sourceUrl: 'https://example.org/item?%73iG=TEST' },
    { sourceUrl: 'https://example.org/page?X-Amz-Credential=TEST' },
    { sourceUrl: 'https://example.org/page?auth_key=TEST' },
    { sourceUrl: 'https://example.org/page?from=abc%26sig%3DTEST' },
    { sourceUrl: 'https://example.org/page?next=https%3A%2F%2Fexample.org' },
    { sourceUrl: 'https://someone@example.org/a' },
    { content: '' },
    { kind: 'photo' },
  ])
    await assert.rejects(client.sync({ ...change, ...extra }), /invalid_(source|input)/);
  assert.equal(calls, 0);
});

test('取消内容不带原稿和无关字段，同一编号递增版本', async () => {
  const { operation, entryId, revision, characterId, characterName, sourceUrl, authority } = change;
  const cancel = {
    operation: 'withdraw',
    entryId,
    revision: revision + 1,
    characterId,
    characterName,
    sourceUrl,
    authority,
  };
  const output = { ...receipt, revision: 2, status: 'withdrawn', replayed: false };
  const client = createClient(
    key,
    async (_, opts) => {
      assert.deepEqual(JSON.parse(opts.body), cancel);
      return Response.json(output);
    },
    skip,
  );
  assert.equal(operation, 'publish');
  assert.deepEqual(await client.sync(cancel), output);
});

test('重复启动投递端，新公告只生成一个编号。调整日期必须指明原编号和版次', async () => {
  const initial = { ...change };
  delete initial.entryId;
  delete initial.revision;
  const ids = [];
  const fresh = () =>
    createClient(
      key,
      async (_, opts) => {
        const body = JSON.parse(opts.body);
        ids.push(body.entryId);
        return Response.json({ ...receipt, entryId: body.entryId, revision: body.revision });
      },
      skip,
    );
  const first = await fresh().deliver(initial);
  await fresh().deliver({ ...initial, sourceUrl: initial.sourceUrl + '?utm_source=feed' });
  await fresh().deliver({ ...initial, sourceUrl: initial.sourceUrl + '?from=home' });
  await fresh().deliver({
    ...initial,
    entryId: first.entryId,
    revision: 2,
    startDate: '2027-01-09',
  });
  assert.equal(new Set(ids).size, 1);
  await assert.rejects(fresh().deliver({ ...initial, entryId: first.entryId }), /invalid_input/);
  await assert.rejects(fresh().deliver({ ...initial, revision: 2 }), /invalid_input/);
  await assert.rejects(fresh().deliver({ operation: 'withdraw' }), /invalid_input/);
  assert.equal(ids.length, 4);
});

test('连续丢失回执时使用当前版本逐字段对照，不用其他事件、改稿或仅同日的条目报成功', async () => {
  for (const mismatch of [
    { entryId: randomUUID() },
    { revision: 2 },
    { kind: 'award' },
    { content: '另一场活动' },
    { authority: 'publisher' },
    { sourceUrl: 'https://other.example.org/press/7' },
    { startDate: '2027-01-05' },
    { endDate: '2027-01-03' },
    { status: 'withdrawn' },
    null,
  ]) {
    const calls = [];
    const client = createClient(
      key,
      async (url, opts) => {
        calls.push(opts.method);
        if (opts.method === 'POST') throw new Error('no reply');
        assert.equal(url, origin + 'entries?characterId=' + characterId);
        return Response.json({ items: [{ ...entry, ...mismatch }], nextCursor: null });
      },
      skip,
    );
    if (mismatch) await assert.rejects(client.deliver(change), /unknown_outcome_read_entries/);
    else
      assert.deepEqual(await client.deliver(change), {
        entryId,
        revision: 1,
        updateId,
        status: 'effective',
        confirmedBy: 'entries',
      });
    assert.deepEqual(calls, ['POST', 'POST', 'POST', 'GET']);
  }
});

test('撤回回执丢失时核对撤回版本和依据；回查失联保持未知', async () => {
  const cancel = {
    entryId,
    characterId,
    characterName: change.characterName,
    operation: 'withdraw',
    revision: 2,
    authority: 'organizer',
    sourceUrl: 'https://example.org/stop',
  };
  const verify = (entryState) =>
    createClient(
      key,
      async (_, opts) => {
        if (opts.method === 'POST' || !entryState) throw new Error('no reply');
        return Response.json({ items: [entryState], nextCursor: null });
      },
      skip,
    ).deliver(cancel);
  const withdrawn = { ...entry, ...cancel, status: 'withdrawn' };
  await assert.rejects(verify(null), /unknown_outcome_read_entries/);
  await assert.rejects(
    verify({ ...withdrawn, sourceUrl: change.sourceUrl }),
    /unknown_outcome_read_entries/,
  );
  assert.equal((await verify(withdrawn)).status, 'withdrawn');
});

test('没有网址的首发正文生成稳定编号，同日不同内容互不覆盖', async () => {
  const input = { ...change };
  delete input.sourceUrl;
  delete input.entryId;
  delete input.revision;
  const sent = [];
  const push = (content) =>
    createClient(
      key,
      async (_, opts) => {
        const data = JSON.parse(opts.body);
        assert.equal(Object.hasOwn(data, 'sourceUrl'), false);
        sent.push(data);
        return Response.json({ ...receipt, entryId: data.entryId });
      },
      skip,
    ).deliver({ ...input, content });
  await push(input.content);
  await push(input.content);
  await push('同日另一场线上分享会。');
  assert.match(sent[0].entryId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(sent[1], sent[0]);
  assert.notEqual(sent[0].entryId, sent[2].entryId);
});
test('无网址更正和撤回在回执丢失时核对同一次提交，保留旧稿兼容', async () => {
  const patch = { ...change, revision: 2, content: '线上交流会延期。' };
  delete patch.sourceUrl;
  const cancel = {
    operation: 'withdraw',
    characterId,
    characterName: change.characterName,
    entryId,
    revision: 3,
    authority: change.authority,
  };
  for (const data of [patch, cancel]) {
    const row = {
      ...patch,
      updateId,
      revision: data.revision,
      status: data.operation === 'withdraw' ? 'withdrawn' : 'effective',
    };
    let count = 0;
    const sync = () =>
      createClient(
        key,
        async (_, opts) => {
          if (opts.method === 'GET') return Response.json({ items: [row], nextCursor: null });
          count++;
          assert.deepEqual(JSON.parse(opts.body), data);
          throw Error('lost');
        },
        skip,
      ).deliver(data);
    assert.equal((await sync()).confirmedBy, 'entries');
    assert.equal(count, 3);
    row.sourceUrl = change.sourceUrl;
    await assert.rejects(sync(), /unknown_outcome_read_entries/);
  }
});
