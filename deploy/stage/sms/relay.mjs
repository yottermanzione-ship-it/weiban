// 独立的测试服短信网关。业务容器只有调用凭据，无法取出 RAM 密钥。
// 不记录请求、验证码、签名 URL、供应商响应或异常正文。
import fs from 'node:fs';
import http from 'node:http';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import lib from '@alicloud/dypnsapi20170525';
import core from '@alicloud/openapi-core';
import { dirname } from 'node:path';
const { Config } = core.$OpenApiUtil;
import darabonba from '@darabonba/typescript';
const { RuntimeOptions } = darabonba;
const TOKEN = /^[a-f0-9]{64}$/;
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function validate(config) {
  if (
    config.environment !== 'test' ||
    !TOKEN.test(config.token) ||
    typeof config.token !== 'string' ||
    typeof config.allowed !== 'string' ||
    !/^1[3-9]\d{9}$/.test(config.allowed) ||
    ![config.id, config.secret].every(
      (s) => typeof s === 'string' && s.length >= 12 && s === s.trim(),
    ) ||
    typeof config.signature !== 'string' ||
    !config.signature.trim() ||
    config.signature.length > 40
  )
    throw Error('invalid sms config');
  return config;
}
function client(config) {
  return new lib.default(
    new Config({
      accessKeyId: config.id,
      accessKeySecret: config.secret,
      protocol: 'https',
      endpoint: 'dypnsapi.aliyuncs.com',
      regionId: 'cn-hangzhou',
      connectTimeout: 3000,
      readTimeout: 4000,
    }),
  );
}
function acceptRequest(authorization, config, call, check) {
  const expected = Buffer.from('Bearer ' + config.token);
  const input = Buffer.from(authorization || '');
  return (
    input.length === expected.length &&
    timingSafeEqual(input, expected) &&
    call &&
    call.environment === 'test' &&
    ['bind', 'login', 'reset'].includes(call.purpose) &&
    call.phone === config.allowed &&
    typeof call.id === 'string' &&
    ID.test(call.id) &&
    Object.keys(call).length === (check ? 5 : 4) &&
    (!check || (typeof call.code === 'string' && /^\d{6}$/.test(call.code)))
  );
}
// 独立于业务数据库持久化，回滚测试库不会重置发送限额。单实例，登记后才准许联网。
function limiter(file) {
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    !Array.isArray(rows) ||
    rows.length > 10 ||
    rows.some(
      (row) =>
        !row ||
        !Number.isSafeInteger(row.time) ||
        !ID.test(row.id) ||
        !['login', 'bind', 'reset'].includes(row.purpose) ||
        !Number.isInteger(row.attempts) ||
        row.attempts < 0 ||
        row.attempts > 5 ||
        typeof row.active !== 'boolean',
    )
  )
    throw Error('quota unavailable');
  function persist() {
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
  return function reserve(call, check, now = Date.now()) {
    for (let i = rows.length - 1; i >= 0; i--)
      if (rows[i].time <= now - 86400000) rows.splice(i, 1);
    const found = rows.find((r) => r.id === call.id);
    if (check) {
      if (
        !found ||
        !found.active ||
        found.purpose !== call.purpose ||
        found.time > now ||
        now - found.time >= 300000 ||
        found.attempts >= 5
      )
        return null;
      found.attempts++;
      found.active = false;
      persist();
      return (result) => {
        // 一个成功的核验不能重复使用，网络错误也不重试。
        if (
          result === 'denied' &&
          found.attempts < 5 &&
          rows.filter((r) => r.purpose === found.purpose).at(-1) === found
        ) {
          found.active = true;
          persist();
        }
      };
    }
    if (
      found ||
      rows.length >= 10 ||
      rows.filter((r) => r.time > now - 3600000).length >= 5 ||
      rows.some((r) => r.time > now - 60000)
    )
      return null;
    for (const r of rows) if (r.purpose === call.purpose) r.active = false;
    const row = { time: now, id: call.id, purpose: call.purpose, attempts: 0, active: false };
    rows.push(row);
    persist();
    return (result) => {
      if (result === 'pass' && rows.filter((r) => r.purpose === call.purpose).at(-1) === row) {
        row.active = true;
        persist();
      }
    };
  };
}
// 只输出固定分类。不要记录供应商原文、请求参数、手机号、请求号、验证码或鉴权诊断串。
function category(error) {
  switch (error?.code ?? error?.data?.Code) {
    case 'Forbidden.NoPermission':
    case 'Forbidden.RAM':
    case 'Forbidden':
    case 'AccessDenied':
      return 'permission';
    case 'InvalidAccessKeyId.NotFound':
    case 'InvalidAccessKeyId.Inactive':
    case 'SignatureDoesNotMatch':
      return 'credential';
    case 'ETIMEDOUT':
    case 'ECONNRESET':
    case 'EAI_AGAIN':
    case 'ENOTFOUND':
    case 'ECONNREFUSED':
    case 'RequestTimeout':
      return 'transport';
    case 'isv.BUSINESS_LIMIT_CONTROL':
    case 'Throttling':
    case 'Throttling.User':
    case 'Throttling.Api':
      return 'limit';
    case 'isv.ACCOUNT_NOT_EXISTS':
    case 'isv.AMOUNT_NOT_ENOUGH':
    case 'isv.OUT_OF_SERVICE':
    case 'InvalidAccountStatus':
      return 'service';
    case 'isv.SMS_SIGNATURE_ILLEGAL':
    case 'isv.SMS_TEMPLATE_ILLEGAL':
    case 'isv.SMS_TEMPLATE_MISSING_PARAMETERS':
    case 'InvalidParameter':
      return 'configuration';
    default:
      return 'unclassified';
  }
}
async function provider(sdk, settings, call, check) {
  const args = {
    phoneNumber: call.phone,
    countryCode: '86',
    outId: call.id.replaceAll('-', ''),
    schemeName: (settings.environment === 'live' ? 'wb-live-' : 'wb-test-') + call.purpose,
  };
  const options = new RuntimeOptions({
    autoretry: false,
    maxAttempts: 1,
    connectTimeout: 3000,
    readTimeout: 4000,
  });
  const { body } = check
    ? await sdk.checkSmsVerifyCodeWithOptions(
        new lib.CheckSmsVerifyCodeRequest({ ...args, caseAuthPolicy: 2, verifyCode: call.code }),
        options,
      )
    : await sdk.sendSmsVerifyCodeWithOptions(
        new lib.SendSmsVerifyCodeRequest({
          ...args,
          signName: settings.signature,
          templateCode:
            call.purpose === 'bind' ? '100004' : call.purpose === 'reset' ? '100003' : '100001',
          templateParam: JSON.stringify({ code: '##code##', min: '5' }),
          validTime: 300,
          interval: 60,
          codeLength: 6,
          codeType: 1,
          autoRetry: 0,
          duplicatePolicy: 1,
          returnVerifyCode: false,
        }),
        options,
      );
  if (
    body?.code !== 'OK' ||
    body.success !== true ||
    (body.model?.outId && body.model.outId !== args.outId)
  )
    throw Object.assign(Error('upstream rejected'), { code: body?.code });
  if (!check) return true;
  if (body.model?.verifyResult === 'PASS') return true;
  if (body.model?.verifyResult === 'UNKNOWN') return false;
  throw Error('invalid verification result');
}
function createRelay(input, file, stub, report = (line) => process.stderr.write(line + '\n')) {
  const config = validate(input),
    sdk = stub ?? client(config),
    reserve = limiter(file);
  return smsServer(config, sdk, reserve, acceptRequest, report);
}

// 复用固定供应商适配和小型 HTTP 协议。两个入口分别校验环境、请求和额度。
function smsServer(config, sdk, reserve, accepts, report) {
  return http.createServer(
    { maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 10000 },
    async (req, res) => {
      function reply(status, accepted = false) {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ accepted }));
      }
      try {
        if (req.url === '/ready' && req.method === 'GET') return reply(200);
        if (
          req.method !== 'POST' ||
          !['/send', '/check'].includes(req.url) ||
          req.headers['content-type'] !== 'application/json'
        )
          return reply(404);
        const check = req.url === '/check';
        let size = 0;
        const parts = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 512) return reply(413);
          parts.push(chunk);
        }
        let call;
        try {
          call = JSON.parse(Buffer.concat(parts).toString('utf8'));
        } catch {
          return reply(400);
        }
        if (!accepts(req.headers.authorization, config, call, check)) return reply(403);
        const finish = reserve(call, check);
        if (!finish) return check ? reply(200, false) : reply(429);
        let ok;
        try {
          ok = await provider(sdk, config, call, check);
        } catch (error) {
          report('sms-provider ' + (check ? 'verify ' : 'send ') + category(error));
          return reply(503);
        }
        finish(ok ? 'pass' : 'denied');
        return reply(200, ok);
      } catch {
        return reply(503);
      }
    },
  );
}
if (import.meta.main) {
  try {
    createRelay(
      JSON.parse(fs.readFileSync('/run/sealed/cloud.json', 'utf8')),
      '/quota/issued.json',
    ).listen(9080, '0.0.0.0');
  } catch {
    process.stderr.write('SMS gateway could not start. Check protected settings and quota.\n');
    process.exitCode = 1;
  }
}
export { createRelay, limiter, client, smsServer };
