// 仅正式站。单实例网关及其滚动发码台账独立于业务库，只监听私有套接字。
import fs from 'node:fs';
import { dirname } from 'node:path';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { client, smsServer } from '../stage/sms/relay.mjs';

const tokenPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const purposes = new Set(['login', 'register', 'bind', 'reset']);
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const socket = '/ipc/relay.sock';

function matches(text, pattern) {
  return typeof text === 'string' && pattern.test(text);
}
function validate(input) {
  if (
    input?.environment !== 'live' ||
    input.audience !== 'public-cn' ||
    Object.keys(input).sort().join(',') !==
      'audience,budgetFen,dailyLimit,environment,id,quotaKey,secret,signature,token' ||
    !matches(input.token, tokenPattern) ||
    !matches(input.quotaKey, tokenPattern) ||
    input.token === input.quotaKey ||
    ![input.id, input.secret].every(
      (s) => typeof s === 'string' && s.length >= 12 && s === s.trim(),
    ) ||
    typeof input.signature !== 'string' ||
    !input.signature.trim() ||
    input.signature !== input.signature.trim() ||
    input.signature.length > 40 ||
    !Number.isInteger(input.dailyLimit) ||
    input.dailyLimit < 1 ||
    input.dailyLimit > 5000 ||
    !Number.isInteger(input.budgetFen) ||
    input.budgetFen < 6 ||
    input.budgetFen > 30000
  )
    throw Error('invalid production SMS configuration');
  return input;
}
function accepts(auth, config, call, check) {
  const expected = Buffer.from('Bearer ' + config.token);
  const input = Buffer.from(auth || '');
  return (
    input.length === expected.length &&
    timingSafeEqual(input, expected) &&
    call?.environment === 'live' &&
    purposes.has(call.purpose) &&
    matches(call.phone, /^1[3-9]\d{9}$/) &&
    matches(call.id, idPattern) &&
    Object.keys(call).length === (check ? 5 : 4) &&
    (!check || matches(call.code, /^\d{6}$/))
  );
}

function persist(file, rows) {
  const temp = file + '.' + randomUUID();
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(rows));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
  if (process.platform !== 'win32') {
    const dir = fs.openSync(dirname(file), 'r');
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  }
}

export function liveLimiter(file, input) {
  const config = validate(input);
  const cap = Math.min(config.dailyLimit, Math.floor(config.budgetFen / 6));
  let rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    !Array.isArray(rows) ||
    rows.length > 5000 ||
    rows.some(
      (r) =>
        !r ||
        Object.keys(r).sort().join(',') !== 'active,attempts,id,number,purpose,time' ||
        !matches(r.id, idPattern) ||
        !matches(r.number, tokenPattern) ||
        !purposes.has(r.purpose) ||
        !Number.isSafeInteger(r.time) ||
        r.time <= 0 ||
        !Number.isInteger(r.attempts) ||
        r.attempts < 0 ||
        r.attempts > 5 ||
        typeof r.active !== 'boolean' ||
        (r.active && r.attempts >= 5),
    ) ||
    new Set(rows.map((r) => r.id)).size !== rows.length
  )
    throw Error('invalid SMS quota');
  let healthy = true;
  function save() {
    try {
      persist(file, rows);
    } catch {
      healthy = false;
      throw Error('SMS quota persistence failed');
    }
  }
  // 最新且用途匹配的验证码才可用。注册和登录共享旧码失效规则。
  const scope = (purpose) => (purpose === 'register' ? 'login' : purpose);
  return function reserve(call, check, now = Date.now()) {
    if (!healthy || rows.some((r) => r.time > now)) throw Error('SMS quota unavailable');
    const number = createHmac('sha256', Buffer.from(config.quotaKey, 'hex'))
      .update(call.phone)
      .digest('hex');
    rows = rows.filter((r) => r.time > now - day);
    const same = (r) => r.number === number && scope(r.purpose) === scope(call.purpose);
    const latest = () => rows.findLast(same);
    const found = rows.find((r) => r.id === call.id);
    if (check) {
      if (
        !found ||
        !found.active ||
        found.purpose !== call.purpose ||
        latest() !== found ||
        found.attempts >= 5 ||
        now - found.time >= 5 * minute
      )
        return null;
      found.active = false;
      found.attempts++;
      save();
      return (result) => {
        // 超时、崩溃、成功均不恢复核验。仅已明确的错码可再试。
        if (result === 'denied' && found.attempts < 5 && latest() === found) {
          found.active = true;
          save();
        }
      };
    }
    const personal = rows.filter((r) => r.number === number);
    if (
      found ||
      rows.length >= cap ||
      rows.filter((r) => r.time > now - minute).length >= 10 ||
      personal.length >= 10 ||
      personal.filter((r) => r.time > now - hour).length >= 5 ||
      personal.some((r) => r.time > now - minute)
    )
      return null;
    for (const r of personal) if (same(r)) r.active = false;
    const row = {
      id: call.id,
      number,
      time: now,
      purpose: call.purpose,
      attempts: 0,
      active: false,
    };
    rows.push(row);
    save();
    return (result) => {
      if (result === 'pass' && latest() === row) {
        row.active = true;
        save();
      }
    };
  };
}

export function createProductionRelay(
  input,
  file,
  stub,
  report = (line) => process.stderr.write(line + '\n'),
) {
  const config = validate(input);
  return smsServer(config, stub ?? client(config), liveLimiter(file, config), accepts, report);
}
if (import.meta.main) {
  try {
    process.umask(0o077);
    const server = createProductionRelay(
      JSON.parse(fs.readFileSync('/sealed/cloud.json', 'utf8')),
      '/quota/issued.json',
    );
    // 运行器持有独占锁，重启仅替换自身的旧套接字。
    if (fs.existsSync(socket)) {
      if (!fs.lstatSync(socket).isSocket()) throw Error('invalid IPC');
      fs.unlinkSync(socket);
    }
    server.on('error', () => process.exit(1));
    server.listen(socket, () => fs.chmodSync(socket, 0o600));
  } catch {
    process.stderr.write('Production SMS gateway unavailable.\n');
    process.exitCode = 1;
  }
}
