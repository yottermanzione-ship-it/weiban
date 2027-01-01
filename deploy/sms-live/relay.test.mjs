import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProductionRelay, liveLimiter } from './relay.mjs';

const secret = () => randomBytes(32).toString('hex');
const config = {
  environment: 'live',
  audience: 'public-cn',
  token: secret(),
  quotaKey: secret(),
  signature: '本机演练',
  id: 'local-test-account',
  secret: secret(),
  dailyLimit: 100,
  budgetFen: 600,
};
const make = (n = 1, purpose = 'login') => ({
  id: randomUUID(),
  phone: String(19900000000 + n),
  environment: 'live',
  purpose,
});
function ledger(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-sms-live-'));
  const file = join(dir, 'issued.json');
  writeFileSync(file, '[]', { mode: 0o600 });
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return file;
}
async function server(t) {
  const calls = [],
    log = [],
    file = ledger(t);
  let fail = false;
  const stub = {
    async sendSmsVerifyCodeWithOptions(params, options) {
      calls.push({ params, options });
      if (fail) throw Object.assign(Error(config.secret), { code: 'ETIMEDOUT' });
      return {
        body: { code: 'OK', success: true, model: { outId: params.outId, verifyCode: '123456' } },
      };
    },
    async checkSmsVerifyCodeWithOptions(params, options) {
      calls.push({ params, options });
      return {
        body: {
          code: 'OK',
          success: true,
          model: {
            outId: params.outId,
            verifyResult: params.verifyCode === '123456' ? 'PASS' : 'UNKNOWN',
          },
        },
      };
    },
  };
  const listener = createProductionRelay(config, file, stub, (line) => log.push(line));
  await new Promise((ok, stop) => listener.once('error', stop).listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => listener.close(ok)));
  const base = 'http://127.0.0.1:' + listener.address().port;
  async function post(path, body, token = config.token) {
    const r = await fetch(base + '/' + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return [r.status, await r.json()];
  }
  return {
    post,
    calls,
    file,
    log,
    fail: () => {
      fail = true;
    },
  };
}
test('没有显式正式授权、环境不符、密钥混用、计数损坏均拒绝启动', (t) => {
  const file = ledger(t);
  for (const patch of [
    { audience: undefined },
    { environment: 'test' },
    { allowed: '19900000000' },
    { dailyLimit: 0 },
    { budgetFen: 5 },
    { quotaKey: config.token },
    { token: '' },
    { signature: ' ' },
  ]) {
    assert.throws(() => createProductionRelay({ ...config, ...patch }, file));
  }
  writeFileSync(file, '[{"active":true}]');
  assert.throws(() => liveLimiter(file, config));
});
test('仅接收经过认证的正式请求，不接受测试请求和无效号码', async (t) => {
  const { post, calls } = await server(t),
    data = make();
  for (const p of [
    { phone: '123' },
    { phone: 19900000001 },
    { phone: '+8619900000001' },
    { id: 'x' },
    { purpose: 'other' },
    { environment: 'test' },
    { extra: 1 },
    { code: '123456' },
  ]) {
    assert.equal((await post('send', { ...data, ...p }))[0], 403);
  }
  assert.equal((await post('check', data))[0], 403);
  assert.equal((await post('send', data, secret()))[0], 403);
  assert.equal((await post('send', { ...data, foo: ' '.repeat(513) }))[0], 413);
  assert.equal(calls.length, 0);
});
test('多号码并发，注册和登录等四个用途各自核验，不回显短信或在台账存号码', async (t) => {
  const { post, calls, file } = await server(t);
  const cases = ['register', 'login', 'bind', 'reset'].map((purpose, i) => make(i, purpose));
  const accepted = [200, { accepted: true }],
    denied = [200, { accepted: false }];
  assert.deepEqual(
    await Promise.all(cases.map((row) => post('send', row))),
    cases.map(() => accepted),
  );
  assert.equal(calls.length, 4);
  for (const row of cases) {
    const { params, options } = calls.find((c) => c.params.phoneNumber === row.phone);
    assert.equal(params.schemeName, 'wb-live-' + row.purpose);
    assert.equal(
      params.templateCode,
      { register: '100001', login: '100001', bind: '100004', reset: '100003' }[row.purpose],
    );
    assert.equal(params.autoRetry, 0);
    assert.equal(params.returnVerifyCode, false);
    assert.equal(options.autoretry, false);
    assert.equal(params.outId, row.id.replaceAll('-', ''));
    const check = { ...row, code: '123456' };
    const prev = calls.length;
    assert.deepEqual(await post('check', { ...check, phone: make(8).phone }), denied);
    assert.deepEqual(
      await post('check', { ...check, purpose: row.purpose === 'login' ? 'register' : 'login' }),
      denied,
    );
    assert.equal(calls.length, prev);
    assert.deepEqual(await post('check', { ...check, code: '123455' }), denied);
    assert.deepEqual(await post('check', check), accepted);
    assert.equal(calls.at(-1).params.schemeName, params.schemeName);
    assert.deepEqual(await post('check', check), denied);
    assert.equal(calls.length, prev + 2);
  }
  const storage = readFileSync(file, 'utf8');
  for (const field of [config.token, config.secret, config.quotaKey, ...cases.map((c) => c.phone)])
    assert(!storage.includes(field));
  for (const row of JSON.parse(storage))
    assert.deepEqual(Object.keys(row).sort(), [
      'active',
      'attempts',
      'id',
      'number',
      'purpose',
      'time',
    ]);
});
test('每个号码同时申请只放一条，云端异常不重发也不激活', async (t) => {
  const { post, fail, calls, log } = await server(t);
  fail();
  const a = make();
  const result = await Promise.all([post('send', a), post('send', make(1, 'register'))]);
  assert.deepEqual(result.map((r) => r[0]).sort(), [429, 503]);
  assert.deepEqual(await post('check', { ...a, code: '123456' }), [200, { accepted: false }]);
  assert.equal(calls.length, 1);
  assert.deepEqual(log, ['sms-provider send transport']);
});
test('跨号码不互相撤销，迟到的发码结果和错码回执不能恢复旧码', (t) => {
  const reserve = liveLimiter(ledger(t), config);
  const a = make(),
    b = make(2),
    c = make(1, 'register'),
    d = make();
  const start = Date.now(),
    first = reserve(a, false, start);
  reserve(b, false, start)('pass');
  reserve(c, false, start + 60000)('pass');
  first('pass');
  assert.equal(reserve(a, true, start + 61000), null);
  const old = reserve(c, true, start + 61000);
  assert.equal(reserve(c, true, start + 62000), null);
  reserve(d, false, start + 120000)('pass');
  old('denied');
  assert.equal(reserve(c, true, start + 122000), null);
  reserve(b, true, start + 123000)('pass');
  reserve(d, true, start + 123000)('pass');
});
test('过期和第五次错误后不可再验，重启不恢复已占用的核验机会', (t) => {
  const file = ledger(t),
    time = Date.now(),
    a = make(),
    b = make(2),
    c = make(3);
  for (const row of [a, b, c]) liveLimiter(file, config)(row, false, time)('pass');
  for (let i = 0; i < 5; i++) liveLimiter(file, config)(a, true, time + i)('denied');
  assert.equal(liveLimiter(file, config)(a, true, time + 10), null);
  liveLimiter(file, config)(b, true, time + 10);
  assert.equal(liveLimiter(file, config)(b, true, time + 11), null);
  assert.equal(liveLimiter(file, config)(c, true, time + 300000), null);
});
test('滚动 24 小时共享预算，分钟和单号分钟/小时/天分别计数', (t) => {
  const file = ledger(t),
    start = Date.now(),
    load = () => liveLimiter(file, config);
  for (let i = 0; i < 10; i++) load()(make(i), false, start);
  assert.equal(load()(make(70), false, start + 59999), null);
  assert.throws(() => load()(make(70), false, start - 1));
  for (let i = 1; i < 10; i++) {
    const time = start + Math.floor(i / 5) * 3600000 + (i % 5) * 60000;
    assert.equal(load()(make(1, 'reset'), false, time - 1), null);
    assert.equal(typeof load()(make(1, 'bind'), false, time), 'function');
    if (i === 1) assert.equal(typeof load()(make(70), false, time), 'function');
  }
  assert.equal(load()(make(), false, start + 86399999), null);
  assert.equal(typeof load()(make(), false, start + 86400000), 'function');
  for (const patch of [{ dailyLimit: 2 }, { budgetFen: 13 }]) {
    const other = ledger(t),
      limited = () => liveLimiter(other, { ...config, ...patch });
    for (const i of [1, 2]) limited()(make(i), false, start);
    assert.equal(limited()(make(3), false, start + 86399999), null);
    assert.equal(typeof limited()(make(3), false, start + 86400000), 'function');
  }
});
