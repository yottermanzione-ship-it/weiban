import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, ConfigError } from '../../../platform/index.js';
import { PhoneChannel } from './phone-channel.js';

const secret = () => randomBytes(32).toString('hex');
const indexKey = secret(),
  relayToken = secret(),
  phone = '19900000009';
const demo = { environment: 'test', mode: 'demo', indexKey, dailyLimit: 20 };
const authorized = createHmac('sha256', Buffer.from(indexKey, 'hex'))
  .update(JSON.stringify(['test', 'aliyun', 'phone', phone]))
  .digest('hex');
const cfg = { ...demo, mode: 'aliyun', relayToken, signature: '演练', allowedPhoneMac: authorized };
function channel(settings: object | null, origin = 'https://test.weiban.online', local = false) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-phone-'));
  const file = join(dir, 'phone.json');
  try {
    if (settings) writeFileSync(file, JSON.stringify(settings), { mode: 0o600 });
    return new PhoneChannel(
      loadConfig({
        NODE_ENV: local ? 'test' : 'production',
        PLATFORM_KEK_FILE: 'unused',
        DATABASE_URL: 'postgres://unused@127.0.0.1:1/unused',
        BILLING_PLATFORM_DAILY_CAP_MICROS: '0',
        MEDIA_PUBLIC_BASE_URL: origin,
        ...(settings ? { PHONE_LOGIN_FILE: file } : {}),
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
describe('短信授权环境', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('缺少专用配置时默认关闭，不能触发请求', async () => {
    const stub = vi.fn();
    vi.stubGlobal('fetch', stub);
    const service = channel(null);
    expect(service.access().mode).toBe('off');
    expect(() => service.number(phone)).toThrow();
    await expect(service.send({ purpose: 'login', id: randomUUID(), phone })).rejects.toThrow();
    expect(stub).not.toHaveBeenCalled();
  });
  it('测试服必须有手机号限制和限额，正式地址不接收测试配置，演练模式只在本机', () => {
    expect(() => channel({ ...cfg, allowedPhoneMac: undefined })).toThrow(ConfigError);
    expect(() => channel({ ...cfg, dailyLimit: 21 })).toThrow(ConfigError);
    expect(() => channel({ ...cfg, relayToken: indexKey })).toThrow(ConfigError);
    expect(() => channel(cfg, 'https://app.weiban.online')).toThrow(ConfigError);
    expect(() => channel({ ...cfg, environment: 'live' })).toThrow(ConfigError);
    expect(() => channel(demo)).toThrow(ConfigError);
    expect(() => channel(demo, 'https://test.weiban.online', true)).toThrow(ConfigError);
    expect(channel(demo, 'http://127.0.0.1:3000', true).access().mode).toBe('demo');
  });
  it('号码只对白名单开放，不同环境索引不同，状态不含配置值', () => {
    const service = channel(cfg);
    expect(service.number(phone)).toBe(authorized);
    expect(() => service.number('19900000010')).toThrow('已授权');
    expect(service.access()).toEqual({
      mode: 'aliyun',
      environment: 'test',
      signature: '演练',
      registration: true,
      passwordReset: true,
    });
    expect(service.limit).toBe(10);
    expect(channel({ ...cfg, budgetFen: 24 }).limit).toBe(4);
    expect(() => channel({ ...cfg, environment: 'live' }, 'https://app.weiban.online')).toThrow(
      ConfigError,
    );
    const live = channel(
      {
        ...cfg,
        environment: 'live',
        budgetFen: 60,
        allowedPhoneMac: createHmac('sha256', Buffer.from(indexKey, 'hex'))
          .update(JSON.stringify(['live', 'aliyun', 'phone', phone]))
          .digest('hex'),
      },
      'https://app.weiban.online',
    );
    expect(live.number(phone)).not.toEqual(authorized);
  });
  it('注册沿用登录注册模板的发送和校验通道，保持唯一流水号', async () => {
    const stub = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ accepted: true }))
      .mockResolvedValueOnce(Response.json({ accepted: true }));
    vi.stubGlobal('fetch', stub);
    const service = channel(cfg);
    const req = { purpose: 'register' as const, id: randomUUID(), phone };
    await expect(service.send(req)).resolves.toBeUndefined();
    await expect(service.check(req, '345678')).resolves.toBe(true);
    expect(JSON.parse(stub.mock.calls[0]![1].body)).toEqual({
      ...req,
      purpose: 'login',
      environment: 'test',
    });
    expect(JSON.parse(stub.mock.calls[1]![1].body)).toEqual({
      ...req,
      purpose: 'login',
      environment: 'test',
      code: '345678',
    });
  });
  it('只请求内部网关，不从网关响应向网页转发验证码或错误内容', async () => {
    const stub = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ accepted: true }))
      .mockResolvedValueOnce(Response.json({ accepted: false }))
      .mockResolvedValueOnce(Response.json({ accepted: true, code: '123456' }))
      .mockRejectedValueOnce(Error('private detail'));
    vi.stubGlobal('fetch', stub);
    const service = channel(cfg),
      req = { purpose: 'login' as const, id: randomUUID(), phone };
    await expect(service.send(req)).resolves.toBeUndefined();
    await expect(service.check(req, '111111')).resolves.toBe(false);
    await expect(service.send(req)).rejects.toThrow('短信服务暂不可用');
    await expect(service.send(req)).rejects.toThrow('短信服务暂不可用');
    expect(stub).toHaveBeenCalledTimes(4);
    expect(stub.mock.calls[0]?.[0]).toBe('http://sms:9080/send');
    expect(stub.mock.calls[1]?.[0]).toBe('http://sms:9080/check');
  });
});
