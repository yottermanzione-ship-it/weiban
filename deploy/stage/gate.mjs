// 测试服访问凭证与微伴账号完全分开。只有口令摘要和短期会话签名密钥挂载到此进程。
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
const origin = 'https://test.weiban.online',
  cookie = '__Host-wbPreview',
  ttl = 14 * 86400;
const seconds = () => Math.floor(Date.now() / 1000);
const digest = (s) => createHash('sha256').update(s).digest('hex');
function gate({ digest: password, key }, clock = seconds) {
  if (
    ![key, password].every((v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) ||
    key === password
  )
    throw Error('invalid gate config');
  const rate = [];
  function sign(expiry) {
    return createHmac('sha256', Buffer.from(key, 'hex'))
      .update([origin, expiry, password].join('|'))
      .digest('hex');
  }
  function valid(cookies) {
    const tokens = (cookies || '')
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s.startsWith(cookie + '='));
    if (tokens.length !== 1) return false;
    const match = /^([0-9]{10})\.([a-f0-9]{64})$/.exec(tokens[0].slice(cookie.length + 1));
    return (
      !!match &&
      +match[1] > clock() &&
      +match[1] <= clock() + ttl &&
      timingSafeEqual(Buffer.from(match[2]), Buffer.from(sign(match[1])))
    );
  }
  const sheet = readFileSync(import.meta.dirname + '/entrance.css');
  const page = readFileSync(import.meta.dirname + '/entrance.html', 'utf8');
  return createServer(
    { maxHeaderSize: 16384, headersTimeout: 5000, requestTimeout: 12000 },
    async (req, res) => {
      const reply = (status, body = '', headers = {}) => {
        res.writeHead(status, {
          'content-type': 'text/plain;charset=utf-8',
          'cache-control': 'private, no-store',
          'x-robots-tag': 'noindex, nofollow, noarchive',
          ...headers,
        });
        res.end(body);
      };
      const display = (status, text = '') =>
        reply(
          status,
          page.replace('<!--alert-->', text ? '<p role="alert">' + text + '</p>' : ''),
          { 'content-type': 'text/html;charset=utf-8' },
        );
      try {
        // Caddy 子请求保留查询串。仅匹配固定校验路径，不把分页或媒体签名当成路径的一部分。
        if (req.method === 'GET' && req.url.split('?', 1)[0] === '/check') {
          if (valid(req.headers.cookie)) return reply(204);
          if (
            String(req.headers['x-forwarded-method'] || 'GET') === 'GET' &&
            String(req.headers.accept || '').includes('text/html')
          )
            return display(401);
          return reply(403);
        }
        if (req.method === 'GET' && req.url === '/__preview/entrance.css')
          return reply(200, sheet, { 'content-type': 'text/css;charset=utf-8' });
        if (req.method !== 'POST' || req.url !== '/__preview/enter') return reply(404);
        if (
          req.headers.origin !== origin ||
          !/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] || '')
        )
          return reply(403);
        let size = 0;
        const chunks = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 256) return reply(413);
          chunks.push(chunk);
        }
        const now = clock();
        while (rate.length && rate[0].time <= now - 600) rate.shift();
        const ip = String(req.headers['x-wb-test-ip'] || 'loopback').slice(0, 64);
        if (rate.length >= 90 || rate.filter((e) => e.ip === ip && e.time > now - 60).length >= 6)
          return display(429, '尝试次数较多，请稍后再试。');
        const code = new URLSearchParams(Buffer.concat(chunks).toString()).get('pass') || '';
        const actual = digest(code.replace(/[\s-]/g, '').toUpperCase());
        if (!timingSafeEqual(Buffer.from(actual), Buffer.from(password))) {
          rate.push({ ip, time: now });
          return display(403, '口令不正确，请核对后重试。');
        }
        const expires = now + ttl;
        return reply(303, '', {
          location: '/',
          'set-cookie':
            cookie +
            '=' +
            expires +
            '.' +
            sign(expires) +
            '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' +
            ttl,
        });
      } catch {
        return reply(400);
      }
    },
  );
}
if (import.meta.main) {
  try {
    gate(JSON.parse(readFileSync('/run/sealed/gate.json', 'utf8'))).listen(9081, '0.0.0.0');
  } catch {
    process.stderr.write('Preview gate unavailable.\n');
    process.exitCode = 1;
  }
}
export { gate };
