import { readFileSync } from 'node:fs';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { PhoneNumberCN, type PhoneAccess } from '@weiban/contracts';
import { APP_CONFIG, AppError, ConfigError, type AppConfig } from '../../../platform/index.js';
import { liveSmsRequest } from './live-sms.js';

const key = z.string().regex(/^[0-9a-f]{64}$/);
const shape = z
  .object({
    environment: z.enum(['test', 'live']),
    mode: z.enum(['demo', 'aliyun']),
    indexKey: key,
    relayToken: key.optional(),
    signature: z.string().trim().min(1).max(40).optional(),
    allowedPhoneMac: key.optional(),
    // 缺失白名单不能意外开放。公开收码必须在正式域显式声明。
    audience: z.literal('public-cn').optional(),
    dailyLimit: z.number().int().min(1).max(5000),
    // 按单条不超过 6 分的单段预置验证码预留。真实发送前必须先占用额度。
    budgetFen: z.number().int().min(6).max(30000).optional(),
  })
  .strict();
type Settings = z.infer<typeof shape>;
export type PhonePurpose = 'bind' | 'login' | 'register' | 'reset';
type Call = { purpose: PhonePurpose; phone: string; id: string };
const failed = () =>
  new AppError('service_unavailable', '短信服务暂不可用，请稍后再试或使用微伴号登录');

function settings(config: AppConfig): Settings | null {
  if (!config.phoneLoginFile) return null;
  try {
    const input = shape.parse(JSON.parse(readFileSync(config.phoneLoginFile, 'utf8')));
    const url = new URL(config.media.publicBaseUrl);
    const local =
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && config.nodeEnv !== 'production';
    if (input.environment === 'test') {
      if (input.audience) throw Error();
      if (!local && url.origin !== 'https://test.weiban.online') throw Error();
      if (input.dailyLimit > 20) throw Error();
      if (input.mode === 'aliyun' && !input.allowedPhoneMac) throw Error();
      if (input.mode === 'demo' && !local) throw Error();
    } else if (
      url.origin !== 'https://app.weiban.online' ||
      input.mode !== 'aliyun' ||
      !input.budgetFen ||
      (input.audience
        ? config.nodeEnv !== 'production' ||
          config.media.publicBaseUrl !== 'https://app.weiban.online' ||
          !!input.allowedPhoneMac ||
          config.previewVerifiedFreeChat
        : !input.allowedPhoneMac)
    )
      throw Error();
    if (
      input.mode === 'aliyun' &&
      (!input.relayToken || !input.signature || input.relayToken === input.indexKey)
    )
      throw Error();
    return input;
  } catch {
    throw new ConfigError(['PHONE_LOGIN_FILE：手机号登录配置无效或与运行环境不符']);
  }
}
@Injectable()
export class PhoneChannel {
  private readonly cfg: Settings | null;
  readonly previewTrialEnabled: boolean;
  readonly bindingRequiredAt: number | null;
  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.cfg = settings(config);
    this.bindingRequiredAt = config.phoneBindingRequiredAt
      ? Date.parse(config.phoneBindingRequiredAt)
      : null;
    if (this.bindingRequiredAt !== null && (!this.cfg || !Number.isFinite(this.bindingRequiredAt)))
      throw new ConfigError(['PHONE_BINDING_REQUIRED_AT：请先配置短信通道和有效的切换日期']);
    this.previewTrialEnabled =
      config.previewVerifiedFreeChat === true &&
      config.nodeEnv === 'production' &&
      config.media.publicBaseUrl === 'https://test.weiban.online' &&
      config.billing.platformDailyCapMicros === 0 &&
      this.cfg?.environment === 'test' &&
      this.cfg.mode === 'aliyun' &&
      !!this.cfg.allowedPhoneMac;
  }

  matchesPreviewTester(numberMac: string) {
    return this.previewTrialEnabled && !!numberMac && numberMac === this.cfg?.allowedPhoneMac;
  }
  requiresBinding(now: Date) {
    return this.bindingRequiredAt !== null && now.getTime() >= this.bindingRequiredAt;
  }
  access(now?: Date): PhoneAccess {
    return {
      environment: this.cfg?.environment ?? 'live',
      mode: this.cfg?.mode ?? 'off',
      signature: this.cfg?.signature ?? null,
      ...(now && this.bindingRequiredAt !== null
        ? {
            bindingPolicy: {
              requiredAt: new Date(this.bindingRequiredAt).toISOString(),
              required: this.requiresBinding(now),
              secondsUntilRequired: Math.max(0, Math.ceil((this.bindingRequiredAt - +now) / 1000)),
            },
          }
        : {}),
      ...(this.cfg ? { registration: true, passwordReset: true } : {}),
    };
  }
  get limit() {
    if (!this.cfg) return 0;
    const maxFen =
      this.cfg.environment === 'test'
        ? Math.min(this.cfg.budgetFen ?? 60, 60)
        : (this.cfg.budgetFen ?? 0);
    return this.cfg.mode === 'demo'
      ? this.cfg.dailyLimit
      : Math.min(this.cfg.dailyLimit, Math.floor(maxFen / 6));
  }
  mac(...parts: string[]) {
    if (!this.cfg) throw failed();
    return createHmac('sha256', Buffer.from(this.cfg.indexKey, 'hex'))
      .update(JSON.stringify([this.cfg.environment, this.cfg.mode, ...parts]))
      .digest('hex');
  }
  number(phone: string) {
    if (!PhoneNumberCN.safeParse(phone).success)
      throw new AppError('bad_request', '请填写正确的手机号');
    const id = this.mac('phone', phone);
    if (this.cfg?.allowedPhoneMac && id !== this.cfg.allowedPhoneMac)
      throw new AppError('forbidden', '测试服只允许已授权的测试手机号');
    return id;
  }
  private demo(call: Call) {
    return String(
      Number.parseInt(this.mac('demo', call.purpose, call.id, call.phone).slice(0, 10), 16) %
        1000000,
    ).padStart(6, '0');
  }
  async send(call: Call) {
    if (this.cfg?.mode === 'demo') return this.demo(call);
    await this.relay(call);
    return undefined;
  }
  async check(call: Call, code: string) {
    if (this.cfg?.mode === 'demo')
      return (
        /^[0-9]{6}$/.test(code) && timingSafeEqual(Buffer.from(this.demo(call)), Buffer.from(code))
      );
    return this.relay(call, code);
  }
  private async relay(call: Call, code?: string) {
    const cfg = this.cfg;
    if (cfg?.mode !== 'aliyun' || !cfg.relayToken) throw failed();
    // 固定内网网关，业务进程不接触云账号密钥。超时不自动重发。
    try {
      const action = code === undefined ? 'send' : 'check';
      const body = JSON.stringify({
        ...call,
        // 测试网关沿用合用的注册登录方案，正式网关按用途分开。
        purpose: !cfg.audience && call.purpose === 'register' ? 'login' : call.purpose,
        environment: cfg.environment,
        ...(code !== undefined ? { code } : {}),
      });
      const res = cfg.audience
        ? await liveSmsRequest(action, cfg.relayToken, body)
        : await fetch('http://sms:9080/' + action, {
            method: 'POST',
            headers: {
              authorization: 'Bearer ' + cfg.relayToken,
              'content-type': 'application/json',
            },
            body,
            signal: AbortSignal.timeout(9000),
            redirect: 'error',
          });
      if (res.status === 429) throw new AppError('rate_limited', '验证码请求过多，请稍后再试');
      if (!res.ok || res.status !== 200) throw failed();
      const result = z
        .object({ accepted: z.boolean() })
        .strict()
        .parse(await res.json());
      if (action === 'send' && !result.accepted) throw failed();
      return result.accepted;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw failed();
    }
  }
}
