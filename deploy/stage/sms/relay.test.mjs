import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay, limiter, client } from './relay.mjs';
const config = {
  id: 'test-id-123456',
  secret: 'test-sig-123456',
  allowed: '19900000009',
  token: randomBytes(32).toString('hex'),
  signature: '本机演练',
  environment: 'test',
};
const call = (purpose = 'bind') => ({
  phone: config.allowed,
  id: randomUUID(),
  environment: 'test',
  purpose,
});
function ledger(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-sms-')),
    file = join(dir, 'issued.json');
  writeFileSync(file, '[]', { mode: 0o600 });
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return file;
}
async function server(t) {
  const file = ledger(t);
  const calls = [];
  let value = 'PASS',
    fail = false;
  const stub = {
    async sendSmsVerifyCodeWithOptions(params, options) {
      calls.push({ params, options });
      if (fail) throw Error('sensitive simulated failure');
      return {
        body: { success: true, code: 'OK', model: { outId: params.outId, verifyCode: '777777' } },
      };
    },
    async checkSmsVerifyCodeWithOptions(params, options) {
      calls.push({ params, options });
      return {
        body: { success: true, code: 'OK', model: { outId: params.outId, verifyResult: value } },
      };
    },
  };
  const listener = createRelay(config, file, stub);
  await new Promise((resolve, reject) =>
    listener.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  async function post(path, data, token = config.token) {
    const response = await fetch('http://127.0.0.1:' + listener.address().port + '/' + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
    return [response.status, await response.json()];
  }
  return {
    calls,
    post,
    file,
    verify(v) {
      value = v;
    },
    fail() {
      fail = true;
    },
  };
}
test('官方 SDK 接口存在，不调用供应商', () => {
  const sdk = client(config);
  assert.equal(typeof sdk.sendSmsVerifyCodeWithOptions, 'function');
  assert.equal(typeof sdk.checkSmsVerifyCodeWithOptions, 'function');
});
for (const purpose of ['login', 'bind', 'reset']) {
  test('只发一条，覆盖旧码，按用途核验并拒绝重放 ' + purpose, async (t) => {
    const { calls, post, file, verify } = await server(t);
    const data = call(purpose),
      answer = { ...data, code: '523419' };
    assert.deepEqual(await post('send', data), [200, { accepted: true }]);
    assert.deepEqual(await post('send', call(purpose)), [429, { accepted: false }]);
    assert.equal(calls.length, 1);
    const [{ params: p, options: o }] = calls;
    assert.equal(p.returnVerifyCode, false);
    assert.equal(p.autoRetry, 0);
    assert.equal(o.autoretry, false);
    assert.equal(o.maxAttempts, 1);
    assert.equal(p.schemeName, 'wb-test-' + purpose);
    assert.equal(p.interval, 60);
    assert.equal(p.validTime, 300);
    assert.equal(p.templateCode, { login: '100001', bind: '100004', reset: '100003' }[purpose]);
    assert.deepEqual(JSON.parse(p.templateParam), { code: '##code##', min: '5' });
    assert.equal(p.duplicatePolicy, 1);
    assert.equal(p.codeLength, 6);
    assert.equal(p.codeType, 1);
    assert.deepEqual(
      await post('check', { ...answer, purpose: purpose === 'bind' ? 'login' : 'bind' }),
      [200, { accepted: false }],
    );
    verify('UNKNOWN');
    assert.deepEqual(await post('check', answer), [200, { accepted: false }]);
    verify('PASS');
    assert.deepEqual(await post('check', answer), [200, { accepted: true }]);
    assert.equal(calls.length, 3);
    assert.equal(p.outId, calls[2].params.outId);
    assert.equal(p.schemeName, calls[2].params.schemeName);
    assert.deepEqual(await post('check', answer), [200, { accepted: false }]);
    assert.equal(calls.length, 3);
    for (const s of [config.allowed, config.token, answer.code, config.id, config.secret])
      assert.equal(readFileSync(file, 'utf8').includes(s), false);
  });
}
test('只准测试号码、环境、用途和内部调用凭据', async (t) => {
  const { post, calls } = await server(t);
  const data = call();
  for (const patch of [
    { phone: '19900000010' },
    { id: 'not-id' },
    { extra: '' },
    { environment: 'live' },
    { code: '222333' },
    { purpose: 'register' },
  ])
    assert.equal((await post('send', { ...data, ...patch }))[0], 403);
  assert.equal((await post('send', data, 'wrong'))[0], 403);
  assert.equal((await post('check', data))[0], 403);
  assert.equal((await post('send', { ...data, long: 'a'.repeat(512) }))[0], 413);
  assert.equal(calls.length, 0);
});
test('超时不重发，不泄露云端报错，不认可未知的核验结果', async (t) => {
  const { post, fail, calls } = await server(t);
  fail();
  const data = call();
  assert.deepEqual(await post('send', data), [503, { accepted: false }]);
  assert.deepEqual(await post('send', data), [429, { accepted: false }]);
  assert.deepEqual(await post('check', { ...data, code: '123456' }), [200, { accepted: false }]);
  assert.equal(calls.length, 1);
});
test('原库回退或重启也不会重置分钟、小时、全天和五次试错额度', (t) => {
  const file = ledger(t);
  const start = Date.now();
  for (let h = 0; h < 2; h++) {
    const base = start + h * 3600000;
    for (let i = 0; i < 5; i++) {
      const data = call(),
        time = base + 60000 * i;
      limiter(file)(data, false, time)('pass');
      for (let k = 0; k < 5; k++) limiter(file)(data, true, time + 2 + k)('denied');
      assert.equal(limiter(file)(data, true, time + 20), null);
      assert.equal(limiter(file)(call(), false, time + 59999), null);
    }
    assert.equal(limiter(file)(call(), false, base + 3500000), null);
  }
  assert.equal(limiter(file)(call(), false, start + 86399999), null);
  assert.equal(typeof limiter(file)(call(), false, start + 86400000), 'function');
});
test('测试服网关拒绝正式服配置和损坏的额度文件', (t) => {
  const file = ledger(t);
  assert.throws(() => createRelay({ ...config, environment: 'live' }, file));
  writeFileSync(file, 'not-json');
  assert.throws(() => limiter(file));
});
