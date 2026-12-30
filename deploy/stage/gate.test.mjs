import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { gate } from './gate.mjs';
async function run(t) {
  let now = 1798627500;
  const pass = randomBytes(10).toString('hex').toUpperCase(),
    digest = createHash('sha256').update(pass).digest('hex');
  const server = gate({ digest, key: randomBytes(32).toString('hex') }, () => now);
  await new Promise((r, j) => server.once('error', j).listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const check = (cookie = '', accept = 'application/json') =>
    fetch(base + '/check', { headers: { cookie, accept } });
  const enter = (value, origin = 'https://test.weiban.online') =>
    fetch(base + '/__preview/enter', {
      method: 'POST',
      redirect: 'manual',
      headers: { origin },
      body: new URLSearchParams({ pass: value }),
    });
  return {
    base,
    pass,
    enter,
    check,
    tick: (delta) => {
      now += delta;
    },
  };
}
test('未授权用户不能加载应用、接口和升级连接。页面不含口令', async (t) => {
  const { pass, base, check } = await run(t);
  const page = await check('', 'text/html');
  assert.equal(page.status, 401);
  const html = await page.text();
  assert.equal(html.includes(pass), false);
  assert.match(html, /进入测试服/);
  // Chromium 和 Safari 在 no-referrer 表单下可以把 Origin 变为 null，入口应保留同源声明。
  assert.match(html, /<meta name="referrer" content="same-origin"/);
  assert.equal((await check()).status, 403);
  assert.equal((await fetch(base + '/__preview/enter?pass=invalid')).status, 404);
  assert.equal((await fetch(base + '/__preview/entrance.css')).status, 200);
});
test('仅接受同源表单。会话只对测试域生效，过期和重复 Cookie 均失效', async (t) => {
  const { base, check, pass, enter, tick } = await run(t);
  assert.equal((await enter(pass, 'https://app.weiban.online')).status, 403);
  const res = await enter(pass.slice(0, 4) + ' ' + pass.slice(4).toLowerCase());
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
  const header = res.headers.get('set-cookie');
  assert.match(
    header,
    /^__Host-wbPreview=.*; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=1209600$/,
  );
  assert.equal(header.includes(pass), false);
  const cookie = header.split(';')[0];
  assert.equal(
    (await fetch(base + '/check?limit=50&cursor=next', { headers: { cookie } })).status,
    204,
  );
  assert.equal((await fetch(base + '/check?limit=50&cursor=next')).status, 403);
  assert.equal((await fetch(base + '/check/other?limit=50', { headers: { cookie } })).status, 404);
  assert.equal((await check(cookie)).status, 204);
  assert.equal((await check(cookie + '; ' + cookie)).status, 403);
  assert.equal((await check(cookie + 'x')).status, 403);
  tick(1209600);
  assert.equal((await check(cookie)).status, 403);
});
test('短时间连续错误口令会限流，等一分钟后可正常进入', async (t) => {
  const { pass, enter, tick } = await run(t);
  for (let k = 0; k < 6; k++) assert.equal((await enter('invalid')).status, 403);
  assert.equal((await enter(pass)).status, 429);
  tick(61);
  assert.equal((await enter(pass)).status, 303);
});
