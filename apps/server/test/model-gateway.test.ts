import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  MODEL_TASK_OUTCOME_PORT,
  type ChatGroupAdminPort,
  type ChatParticipantPort,
  type ChatReadPort,
  type Conversation,
  type GenerateTextInput,
  type ModelGatewayPort,
  type ModelGatewayPlatformPort,
  type ModelTaskOutcomePort,
  type PostMessageInput,
} from '@weiban/contracts';
import { AppModule } from '../src/app.module.js';
import { DATABASE, TestClock, newId, modelTaskKey, type Database } from '../src/platform/index.js';
import {
  GroupChatService,
  GroupReplyStore,
  type GroupReplyPlan,
} from '../src/modules/ai-runtime/testing.js';
import {
  CHAT_GROUP_ADMIN_PORT,
  CHAT_GROUP_DIRECTORY,
  CHAT_PARTICIPANT_PORT,
  CHAT_READ_PORT,
} from '../src/modules/chat/index.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import {
  BillingAdminService,
  Ledger,
  PostpaidSettingsService,
  PriceService,
  ReservationService,
} from '../src/modules/billing/testing.js';
import {
  MODEL_GATEWAY_PORT,
  MODEL_PLATFORM_GATEWAY_PORT,
} from '../src/modules/model-access/index.js';
import { SHARED_WEB_SEARCH_PORT } from '../src/modules/model-access/index.js';
import { BILLING_SHARED_SEARCH_PORT } from '../src/modules/billing/index.js';
import { WEIBO_PUBLICATION_PORT } from '../src/modules/characters/index.js';
import {
  FreeChatService,
  UpstreamService,
  UpstreamScheduler,
  CatalogService,
  ScenarioService,
  GATEWAY_RETRY_WAIT,
  TEXT_ADAPTER,
  type TextAdapter,
  GenerationCache,
  UsageRecorder,
  GatewayMaintenance,
  AdminUsageService,
  AdminTaskService,
  ModelTestService,
  ModelGatewayMedia,
  WebToolsStore,
  hotUsageOrderSql,
} from '../src/modules/model-access/testing.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';
import { describeDb, resetTestDatabase } from './support/db.js';

/** 测试上游的已核准计费上限（3.16 起没有它网关拒绝调用）。 */
const TEXT_BOUNDS = {
  format: 'billing-bounds-v1' as const,
  text: {
    contextTokens: 128_000,
    maxOutputTokens: 32_000,
    totalOutputIncludesReasoning: true as const,
    outputParameter: 'max_tokens' as const,
    maxImages: 4,
  },
};

it('S 搜索服务完整依赖图可装配（不启动数据库与任务）', async () => {
  const module = await Test.createTestingModule({
    imports: [
      AppModule.forRoot({
        config: testConfig({ APP_ROLE: 'web' }),
        clock: new TestClock('2026-10-21T12:00:00Z'),
        logger: captureLogger().logger,
        kekRing: testKekRing().ring,
        background: false,
      }),
    ],
  }).compile();
  try {
    expect(module.get(ModelGatewayMedia)).toBeInstanceOf(ModelGatewayMedia);
    expect(module.get(WebToolsStore)).toBeInstanceOf(WebToolsStore);
    expect(typeof module.get(SHARED_WEB_SEARCH_PORT).search).toBe('function');
    expect(typeof module.get(BILLING_SHARED_SEARCH_PORT).settle).toBe('function');
    expect(typeof module.get(WEIBO_PUBLICATION_PORT).publish).toBe('function');
  } finally {
    await module.close();
  }
});

function gatewaySuite(groupOnly: boolean, freeOnly = false) {
  let app: INestApplication;
  let fake: Server;
  let db: Database;
  let user: string;
  let admin: string;
  let upstreamId: string;
  let gateway: ModelGatewayPort;
  let calls = 0;
  let mode = 'ok';
  let primaryStreaming = false;
  let requests: Record<string, unknown>[] = [];
  const key = 'sk-gateway-CANARY-DO-NOT-LOG-8934701';
  const output = '模型私密回答 CANARY-OUTPUT-8934701';
  const logs = captureLogger();
  const clock = new TestClock('2026-10-05T12:00:00.000Z');
  const modelKey = 'gateway/test';
  beforeAll(async () => {
    await resetTestDatabase();
    fake = createServer(async (req, res) => {
      if (req.url === '/v1/models') {
        // T-20261104a：401/403 后网关先用同一把密钥调这里自检；「密钥真的坏了」的两种用例让自检也失败。
        if (mode === 'invalid' || mode === 'forbidden403') res.writeHead(401).end('{}');
        else res.writeHead(200).end('{"data":[]}');
        return;
      }
      calls++;
      let body = '';
      for await (const part of req) body += part.toString();
      requests.push(JSON.parse(body));
      expect(req.headers.authorization).toBe(`Bearer ${key}`);
      if (mode === 'free-down' && requests.at(-1)?.model === 'first-free') {
        res.writeHead(503).end('{}');
        return;
      }
      if (mode === 'no-model-progress') {
        if (requests.at(-1)?.model === 'fake') {
          primaryStreaming = true;
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
          const heartbeats = setInterval(() => res.write(': ping\n\n'), 40);
          res.on('close', () => {
            clearInterval(heartbeats);
            primaryStreaming = false;
          });
          return;
        }
        // 第二个请求应当发生在第一条流已被取消后。保留非零的生成时间以验证备用窗口。
        if (primaryStreaming) {
          res.writeHead(503).end();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      if (mode === 'one-model-down' && requests.at(-1)?.model !== 'cheap-working') {
        res.writeHead(503).end('{"error":{"code":"model_unavailable"}}');
        return;
      }
      if (mode === 'reasoning-rate-limit' && calls > 1) {
        res.writeHead(429, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            error: { code: 'rate_limit_exceeded', message: 'WAKE_PRIVATE_CANARY' },
          }),
        );
        return;
      }
      if (mode === 'reasoning-provider-error' && calls > 1) {
        res.writeHead(503).end('WAKE_PRIVATE_CANARY');
        return;
      }
      if (mode === '429' && calls <= 3) {
        res.writeHead(429).end(JSON.stringify({ error: { message: key } }));
        return;
      }
      if (mode === 'down') {
        res.writeHead(503).end(key);
        return;
      }
      if (mode === 'invalid') {
        res.writeHead(401).end(JSON.stringify({ error: { message: key } }));
        return;
      }
      if (mode === 'quota') {
        res.writeHead(429).end('{"error":{"code":"insufficient_quota"}}');
        return;
      }
      if (mode === 'parameter-rejected' || mode === 'unknown-parameter') {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            error: {
              code: 'unsupported_parameter',
              param: mode === 'parameter-rejected' ? 'response_format' : 'PRIVATE_FIELD_CANARY',
              message: `PRIVATE_PROVIDER_CANARY ${key}`,
            },
          }),
        );
        return;
      }
      // T-20261103j：上游安全策略拦截（Abliteration 生产实际返回的形状，正文自造）与不带安全策略正文的 403。
      if (mode === 'policy403') {
        res.writeHead(403, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            error: {
              code: 'policy_violation',
              type: 'policy_error',
              message: 'The request was blocked by a safety policy.',
            },
          }),
        );
        return;
      }
      if (mode === 'forbidden403') {
        res.writeHead(403).end(JSON.stringify({ error: { message: key } }));
        return;
      }
      if (mode === 'disconnect') {
        res.destroy();
        return;
      }
      if (mode === 'slow') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).write('{');
        return;
      }
      const usage = {
        prompt_tokens: 100,
        prompt_tokens_details: { cached_tokens: 30 },
        completion_tokens: 20,
      };
      if (mode === 'successful-error' || mode === 'streamed-successful-error') {
        const text = '本站仅限主流 Coding 客户端/CLI 使用。当前客户端不支持。 api_key=' + key;
        if (mode === 'streamed-successful-error') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          for (const content of [text.slice(0, 8), text.slice(8)])
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n');
          res.end(
            'data: ' +
              JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage }) +
              '\n\ndata: [DONE]\n\n',
          );
        } else
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({
              choices: [{ message: { content: text }, finish_reason: 'stop' }],
              usage,
            }),
          );
        return;
      }
      if (
        mode === 'reasoning-model' ||
        mode === 'reasoning-empty' ||
        mode === 'reasoning-recovery' ||
        mode === 'reasoning-rate-limit' ||
        mode === 'reasoning-provider-error'
      ) {
        const limit = Number(requests.at(-1)?.max_tokens);
        const exhausted =
          mode === 'reasoning-empty' ||
          (mode === 'reasoning-recovery' ? calls === 1 : limit < 4096);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            choices: [
              {
                finish_reason: exhausted ? 'length' : 'stop',
                message: {
                  content: exhausted ? '' : output,
                },
              },
            ],
            usage: {
              ...usage,
              completion_tokens: exhausted ? limit : Math.min(limit, 3020),
              completion_tokens_details: {
                reasoning_tokens: exhausted ? limit : Math.min(limit - 20, 3000),
              },
            },
          }),
        );
        return;
      }
      if (mode === 'text-tail') {
        const first = calls === 1;
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            choices: [
              {
                finish_reason: first ? 'length' : 'stop',
                message: { content: first ? '这是一句尚未写完的' : '尚未写完的回复。' },
              },
            ],
            usage,
          }),
        );
        return;
      }
      if (mode === 'truncated') {
        // 批 EJ：正文 JSON 写到一半额度用完（含思考 token 报告）。
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'length',
                message: { content: '{"operations":[{"action":"NOOP","content":"甲"},{"act' },
              },
            ],
            usage: {
              ...usage,
              completion_tokens: 900,
              completion_tokens_details: { reasoning_tokens: 300 },
            },
          }),
        );
        return;
      }
      if (mode === 'blocked') {
        res.writeHead(200).end(
          JSON.stringify({
            choices: [{ finish_reason: 'content_filter', message: { content: '' } }],
            usage,
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          choices: [{ message: { content: output } }],
          ...(mode === 'estimated' ? {} : { usage }),
        }),
      );
    });
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
    const module = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config: testConfig(),
          clock,
          logger: logs.logger,
          kekRing: testKekRing().ring,
          background: false,
        }),
      ],
    })
      .overrideProvider(GATEWAY_RETRY_WAIT)
      .useValue(async () => undefined)
      .overrideProvider(CHAT_GROUP_DIRECTORY)
      .useValue({ isActiveContact: async () => true, displayName: async () => '合成角色' })
      .compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
    db = app.get(DATABASE);
    gateway = app.get(MODEL_GATEWAY_PORT);
    const commands = app.get(IdentityCommands);
    admin = await commands.createAdmin('gateway_admin', 'correct horse battery');
    user = await commands.createAdmin('gateway_user', 'correct horse battery');
    await commands.setRole('gateway_user', 'user');
    await app.get(BillingAdminService).adjust(admin, user, {
      direction: 'grant',
      amountMicros: freeOnly ? 5000000 : 1000000,
      reason: freeOnly ? '充值到账' : 'gateway tests',
      idempotencyKey: newId(),
    });
    const upstream = await app.get(UpstreamService).create(admin, {
      name: 'fake local gateway',
      kind: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`,
      apiKey: key,
    });
    upstreamId = upstream.upstreamId;
    const draft = await app.get(PriceService).createDraft(admin, {
      versionLabel: 'gateway',
      note: null,
      items: [
        ['input_tokens_per_million', 2000000],
        ['cached_input_tokens_per_million', 1000000],
        ['output_tokens_per_million', 8000000],
      ].map(([unit, price]) => ({
        modelKey,
        unit: unit as 'input_tokens_per_million',
        priceMicros: Number(price),
        costMicros: Number(price) / 2,
        band: null,
      })),
    });
    await app.get(PriceService).activate(admin, draft.priceVersionId, null);
    await app.get(CatalogService).upsert(admin, modelKey, {
      modelKey,
      displayName: 'Gateway Test',
      vendorName: 'Fake',
      upstreamId,
      upstreamModelId: 'fake',
      capabilities: [],
      tags: [],
      leaderboardRank: null,
      sortOrder: 0,
      defaultFor: [],
      scenarios: ['chat', 'voice_call', 'private'],
      // 3.16：网关只按已核准的计费上限调用；没有 billingBounds 的模型一律 model_unavailable。
      billingBounds: TEXT_BOUNDS,
      enabled: true,
    });
    // 3.22：没有平台默认模型：调用用户自己的文本聊天场景 + 平台内部模型。
    await app.get(ScenarioService).updateConfig(user, { chat: { modelKey } });
    await app.get(CatalogService).setModelUses(admin, {
      recommended: { chat: modelKey },
      internal: { safety: modelKey, platform_content: modelKey },
    });
  });
  beforeEach(async () => {
    calls = 0;
    mode = 'ok';
    requests = [];
    await resetUpstream();
  });
  /** Reset both account-level hard failures and the per-model soft-failure cooldown between cases. */
  async function resetUpstream(): Promise<void> {
    await db.query(
      'UPDATE model_access.upstreams SET consecutive_failures = 0, cooldown_until = NULL WHERE id = $1',
      [upstreamId],
    );
    const actualMode = mode;
    try {
      mode = 'ok';
      await app.get(UpstreamService).test(admin, upstreamId, true);
    } finally {
      mode = actualMode;
    }
    await app.get(UpstreamScheduler).recordSuccess(upstreamId, modelKey);
    // T-20261104a：密钥自检结论缓存 60 秒，用例之间清掉，免得上一个用例的结论带到下一个。
    app.get(UpstreamService).forgetKeyCheck(upstreamId);
  }
  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => fake?.close(() => resolve()));
  });
  const input = (extra: Partial<GenerateTextInput> = {}): GenerateTextInput => ({
    userId: user,
    purpose: 'chat_reply',
    billingOwner: 'user',
    modelRole: 'chat',
    messages: [{ role: 'user', content: '你好' }],
    idempotencyKey: newId(),
    ...extra,
  });

  if (freeOnly) {
    it('只认充值和实收会员订单，注册赠送、补偿、退款和未知用途不授予免费池资格', async () => {
      const pool = app.get(FreeChatService).pool;
      const commands = app.get(IdentityCommands);
      const who = await commands.createAdmin('pool_credit_classification', 'correct horse battery');
      await commands.setRole('pool_credit_classification', 'user');
      await app.get(BillingAdminService).adjust(admin, who, {
        direction: 'grant',
        amountMicros: 4990000,
        reason: '线下充值',
        idempotencyKey: newId(),
      });
      expect(await pool.hasPaid(who)).toBe(false);
      await app.get(BillingAdminService).adjust(admin, who, {
        direction: 'grant',
        amountMicros: 10000,
        reason: '确认收款',
        idempotencyKey: newId(),
      });
      expect(await pool.hasPaid(who)).toBe(true);
      await app.get(BillingAdminService).adjust(admin, who, {
        direction: 'deduct',
        amountMicros: 10000,
        reason: '原路退款',
        idempotencyKey: newId(),
      });
      expect(await pool.hasPaid(who)).toBe(false);
      const ledger = app.get(Ledger);
      for (const initial of [true, false]) {
        const member = await commands.createAdmin(
          'bonus_debit_' + Number(initial),
          'correct horse battery',
        );
        const grant = () =>
          app.get(BillingAdminService).adjust(admin, member, {
            direction: 'grant',
            amountMicros: 5000000,
            reason: '已收款',
            idempotencyKey: newId(),
          });
        await commands.setRole('bonus_debit_' + Number(initial), 'user');
        if (initial) await grant();
        await db.transaction(async (tx) => {
          const account = await ledger.lockUserAccount(tx, member);
          await ledger.postEntry(tx, account, {
            type: 'admin_grant',
            purpose: 'signup_bonus',
            bonusCredit: true,
            operatorUserId: admin,
            amountMicros: 1000000,
            idempotencyKey: newId(),
          });
        });
        if (!initial) await grant();
        expect(await pool.hasPaid(member)).toBe(true);
        await app.get(BillingAdminService).adjust(admin, member, {
          direction: 'deduct',
          amountMicros: 5000000,
          reason: '原路退款',
          idempotencyKey: newId(),
        });
        expect(await pool.hasPaid(member)).toBe(false);
      }
      let sequence = 0;
      for (const [purpose, bonus, allowed] of [
        ['signup_bonus', 10000, false],
        ['membership_bonus', 10000, false],
        ['migration_welcome_bonus', 10000, false],
        ['migration_member_compensation', 10000, false],
        ['private_refund_50', 0, false],
        ['annual_points_restore', 10000, false],
        ['future_reward', 0, false],
        ['scan_recharge', 0, false],
        [null, 10000, false],
      ] as const) {
        const name = `pool_credit_${sequence++}`;
        const accountUser = await commands.createAdmin(name, 'correct horse battery');
        await commands.setRole(name, 'user');
        await db.transaction(async (tx) => {
          const account = await ledger.lockUserAccount(tx, accountUser);
          await ledger.postEntry(tx, account, {
            type: 'admin_grant',
            purpose,
            bonusCredit: bonus !== 0,
            operatorUserId: admin,
            amountMicros: 5000000,
            idempotencyKey: newId(),
          });
        });
        expect(await pool.hasPaid(accountUser), String(purpose)).toBe(allowed);
      }
      expect(await pool.hasPaid(newId())).toBe(false);
      const left = await commands.createAdmin('pool_review_manual', 'correct horse battery');
      await commands.setRole('pool_review_manual', 'user');
      const adjust = (reason: string, amountMicros = 5000000) =>
        app.get(BillingAdminService).adjust(admin, left, {
          direction: 'grant',
          amountMicros,
          reason,
          idempotencyKey: newId(),
        });
      for (const reason of [
        '误充冲正',
        '充值未到账',
        '测试充值',
        '迁移补偿',
        '退款',
        '系统赠送',
        '活动奖励',
      ])
        await adjust(reason);
      expect(await pool.hasPaid(left)).toBe(false);
      for (const reason of [
        '实收一元',
        '实收壹元',
        '实收 1 元',
        '已收款１元',
        '确认收款但尚未收到',
        '收到一元后充值',
      ]) {
        await adjust(reason, 12900000);
        const matched = (await pool.reviews()).items.find(
          (e) => e.userId === left && e.note === reason,
        );
        expect(matched, reason).toBeDefined();
        expect(await pool.review(admin, matched!.entryId, reason === '实收一元' ? 100 : 0)).toEqual(
          { eligible: false },
        );
      }
      const before = await pool.reviews();
      const row = await adjust('旧账查收', 4920000);
      const pending = (await pool.reviews()).items.find(
        (x) => x.userId === left && x.recordedFen === 492,
      );
      expect(pending).toBeTruthy();
      expect((await pool.reviews()).items.length).toBe(before.items.length + 1);
      const wallet = async () =>
        (await db.query('SELECT balance_micros FROM billing.accounts WHERE user_id=$1', [left]))
          .rows;
      const old = await wallet();
      await expect(pool.review(admin, pending!.entryId, 501)).rejects.toThrow();
      expect(
        await Promise.all([
          pool.review(admin, pending!.entryId, 500),
          pool.review(admin, pending!.entryId, 500),
        ]),
      ).toEqual([{ eligible: true }, { eligible: true }]);
      expect(await wallet()).toEqual(old);
      await expect(pool.review(admin, pending!.entryId, 0)).rejects.toThrow();
      expect(row).toBeDefined();
      await adjust('第二次补登');
      expect((await pool.reviews()).items.some((x) => x.userId === left)).toBe(false);
      expect((await pool.read()).used).toBe(0);
    });
    it('免费池只走专用多模态线路，零余额可用，重放不重复扣额度，失败只切免费模型', async () => {
      const service = app.get(FreeChatService);
      const pool = service.pool;
      expect((await service.status(user)).state).toBe('closed');
      const keys = ['gateway/first-free', 'gateway/second-free'];
      const draft = await app.get(PriceService).createDraft(admin, {
        versionLabel: 'free-test',
        note: null,
        items: [...keys, modelKey].flatMap((k) =>
          (
            [
              'input_tokens_per_million',
              'cached_input_tokens_per_million',
              'output_tokens_per_million',
            ] as const
          ).map((unit) => ({
            modelKey: k,
            unit,
            priceMicros: k === modelKey ? 2000000 : 0,
            costMicros: k === modelKey ? 1000000 : 0,
            band: null,
          })),
        ),
      });
      await app.get(PriceService).activate(admin, draft.priceVersionId, null);
      for (const k of keys)
        await app.get(CatalogService).upsert(admin, k, {
          modelKey: k,
          displayName: k,
          vendorName: 'Fake',
          upstreamId,
          upstreamModelId: k.split('/')[1]!,
          capabilities: ['vision'],
          tags: [],
          leaderboardRank: null,
          sortOrder: 0,
          defaultFor: [],
          scenarios: ['chat'],
          billingBounds: TEXT_BOUNDS,
          enabled: true,
        });
      await expect(
        service.configure(admin, { enabled: true, dailyLimit: 10, modelKeys: [modelKey] }),
      ).rejects.toThrow();
      await expect(
        service.configure(admin, { enabled: false, dailyLimit: 0, modelKeys: [modelKey] }),
      ).rejects.toThrow();
      await service.configure(admin, { enabled: true, dailyLimit: 10, modelKeys: keys });
      await expect(
        app.get(ScenarioService).updateConfig(user, { chat: { modelKey: keys[0]! } }),
      ).rejects.toThrow();
      expect(await app.get(CatalogService).cheaperTextFallbacks(modelKey, keys)).toEqual([]);
      await db.query('UPDATE billing.accounts SET balance_micros=0 WHERE user_id=$1', [user]);
      // 按提交时的免费标记构建历史重试，不能沿用此刻选中的普通模型容量。
      expect(
        await gateway.getSelectedModelKey?.({
          userId: user,
          modelRole: 'chat',
          purpose: 'chat_reply',
          freeChat: true,
        }),
      ).toBe(keys[0]);
      await service.select(user, true);
      const request = input({
        freeChat: true,
        characterId: newId(),
        conversationId: newId(),
        meta: { conversationKind: 'direct' },
      });
      const blocked = await gateway.generateText({
        ...request,
        meta: { conversationKind: 'group' },
      });
      expect(blocked.ok).toBe(false);
      expect((await gateway.generateText({ ...request, scenario: 'voice_call' })).ok).toBe(false);
      expect(
        (
          await gateway.generateText({
            ...request,
            meta: { conversationKind: 'direct', scenarioMode: 'adult' },
          })
        ).ok,
      ).toBe(false);
      expect((await gateway.generateText(input())).ok).toBe(false);
      expect(calls).toBe(0);
      const first = await gateway.generateText(request);
      expect(first).toMatchObject({ ok: true, value: { modelKey: keys[0], chargedMicros: 0 } });
      expect(await gateway.generateText(request)).toEqual(first);
      expect(calls).toBe(1);
      expect((await pool.read()).used).toBe(1);
      // 只有上游采购成本变化，即使用户售价仍是 0 也必须暂停。
      await db.query('UPDATE model_access.model_routes SET cost_rates=$1 WHERE model_key=ANY($2)', [
        { input_tokens_per_million: 1 },
        keys,
      ]);
      expect((await service.status(user)).state).toBe('unavailable');
      expect((await gateway.generateText({ ...request, idempotencyKey: newId() })).ok).toBe(false);
      expect(calls).toBe(1);
      await db.query(
        'UPDATE model_access.model_routes SET cost_rates=NULL WHERE model_key=ANY($1)',
        [keys],
      );
      mode = 'free-down';
      const backup = await gateway.generateText({ ...request, idempotencyKey: newId() });
      expect(backup).toMatchObject({ ok: true, value: { modelKey: keys[1], chargedMicros: 0 } });
      expect(requests.every((r) => ['first-free', 'second-free'].includes(String(r.model)))).toBe(
        true,
      );
      const used = (await pool.read()).used;
      expect(used).toBe(calls);
      await service.configure(admin, { enabled: true, dailyLimit: used, modelKeys: [keys[1]!] });
      expect((await service.status(user)).state).toBe('exhausted');
      expect((await gateway.generateText({ ...request, idempotencyKey: newId() })).ok).toBe(false);
      expect(calls).toBe(used);
      expect(
        (
          await db.query(
            `SELECT 1 FROM billing.ledger_entries e JOIN billing.accounts a ON a.id=e.account_id
             WHERE e.amount_micros<0 AND (a.user_id=$1 OR e.type='charge')`,
            [user],
          )
        ).rowCount,
      ).toBe(0);
      await service.configure(admin, { enabled: false, dailyLimit: used, modelKeys: [keys[1]!] });
      expect((await service.status(user)).selected).toBe(true);
      expect((await gateway.generateText({ ...request, idempotencyKey: newId() })).ok).toBe(false);
      await service.select(user, false);
    });
    it('免费模式下群聊、通话、玩法、宠物和独立生态仍走原价，单聊不能冒用独立来源', async () => {
      const service = app.get(FreeChatService);
      const pool = service.pool;
      const actor = await app
        .get(IdentityCommands)
        .createAdmin('service_payer', 'correct horse battery');
      await app.get(IdentityCommands).setRole('service_payer', 'user');
      await app.get(BillingAdminService).adjust(admin, actor, {
        direction: 'grant',
        amountMicros: 5000000,
        reason: '确认收款',
        idempotencyKey: newId(),
      });
      await app
        .get(ScenarioService)
        .updateConfig(actor, { chat: { modelKey }, voice_call: { modelKey } });
      // 模拟保留免费选择但专线不可用，普通模型已配置并有余额。
      await db.query('INSERT INTO billing.free_chat_users(user_id,active) VALUES ($1,true)', [
        actor,
      ]);
      const base = { userId: actor, characterId: newId(), conversationId: newId() };
      const run = (extra: Partial<GenerateTextInput>) =>
        gateway.generateText(input({ ...base, ...extra }));
      const direct = { conversationKind: 'direct' as const };
      const group = { conversationKind: 'group' as const };
      const before = (await pool.read()).used;
      for (const example of [
        { meta: direct },
        { meta: group },
        { meta: direct, replyService: 'group_chat' },
        { meta: direct, replyService: 'voice_call' },
        { meta: direct, replyService: 'play', freeChat: true },
        { meta: group, replyService: 'group_chat', freeChat: true },
      ] satisfies Array<Partial<GenerateTextInput>>) {
        expect(await run(example)).toMatchObject({ ok: false, error: 'policy_denied' });
      }
      expect(calls).toBe(0);
      expect(
        await gateway.getContextBudget?.({
          ...base,
          modelRole: 'chat',
          purpose: 'chat_reply',
          replyService: 'group_chat',
        }),
      ).toMatchObject({ modelKey });
      const balance = async () =>
        Number(
          (
            await db.query<{ amount: string }>(
              'SELECT balance_micros AS amount FROM billing.accounts WHERE user_id=$1',
              [actor],
            )
          ).rows[0]!.amount,
        );
      const start = await balance();
      let charges = 0;
      for (const example of [
        { replyService: 'group_chat', meta: group },
        { replyService: 'voice_call', scenario: 'voice_call', meta: direct },
        { replyService: 'play', meta: direct },
        { replyService: 'pet', meta: direct },
        { purpose: 'proactive', ecologyTask: true, countAsBackground: true, meta: direct },
      ] satisfies Array<Partial<GenerateTextInput>>) {
        const paid = { ...example, idempotencyKey: newId() };
        const result = await run(paid);
        expect(result).toMatchObject({ ok: true });
        if (!result.ok) throw Error('独立付费服务被拦截');
        expect(result.value.chargedMicros).toBeGreaterThan(0);
        charges += result.value.chargedMicros;
        expect(await run(paid)).toEqual(result);
      }
      expect(calls).toBe(5);
      expect(requests.every((r) => r.model === 'fake')).toBe(true);
      expect(await balance()).toBe(start - charges);
      expect((await pool.read()).used).toBe(before);
      expect((await pool.choice(actor)).selected).toBe(true);
    });

    it('全站最后一次名额并发互斥，租约隔离账号，北京午夜恢复，排队消息只免费', async () => {
      const pool = app.get(FreeChatService).pool;
      const a = newId(),
        b = newId(),
        msg = { conversationId: newId(), firstSeq: 2, lastSeq: 4 };
      const before = (await pool.read()).used;
      await pool.configure(admin, {
        enabled: true,
        dailyLimit: before + 1,
        modelKeys: ['gateway/first-free'],
      });
      // A legacy free-only selection without a purchase must neither reach the provider nor
      // silently turn into a charged request. It must remain possible to deselect.
      await expect(pool.choose(a, true)).rejects.toMatchObject({ code: 'forbidden' });
      await db.query('INSERT INTO billing.free_chat_users(user_id,active) VALUES ($1,true)', [a]);
      expect(await pool.selected(a)).toBe(true);
      expect(await pool.acquire(a)).toBeNull();
      await expect(
        db.transaction((tx) => pool.bindMessages(tx, a, msg, true, true)),
      ).rejects.toMatchObject({ code: 'forbidden' });
      await pool.choose(a, false);
      expect(await pool.selected(a)).toBe(false);
      for (const uid of [a, b]) {
        await db.query(
          `INSERT INTO billing.membership_orders
        (id,user_id,client_order_id,plan_id,price_fen,list_price_fen,first_purchase,bonus_points,starts_at,ends_at,created_at,note)
        VALUES($1,$2,$3,'month',500,500,false,0,'2024-01-01','2024-02-01','2024-01-01','已收款')`,
          [newId(), uid, newId()],
        );
        expect(await pool.hasPaid(uid)).toBe(true);
      }
      await pool.choose(a, true);
      await pool.choose(b, true);
      await db.transaction((tx) => pool.bindMessages(tx, a, msg, true));
      await expect(db.transaction((tx) => pool.bindMessages(tx, a, msg, false))).rejects.toThrow();
      const [x, y] = await Promise.all([pool.acquire(a), pool.acquire(b)]);
      expect(x && y).toBeTruthy();
      expect(await pool.acquire(a)).toBeNull();
      const version = (
        await db.query<{ id: string }>(
          "SELECT id FROM billing.price_versions WHERE status='active'",
        )
      ).rows[0]!.id;
      expect(
        await db.transaction((tx) => pool.authorizeSend(tx, a, 'gateway/first-free', newId(), x!)),
      ).toBe(false);
      const wins = await Promise.all(
        [
          [a, x],
          [b, y],
        ].map(([uid, id]) =>
          db.transaction((tx) => pool.authorizeSend(tx, uid!, 'gateway/first-free', version, id!)),
        ),
      );
      expect(wins.filter(Boolean)).toHaveLength(1);
      expect((await pool.read()).used).toBe(before + 1);
      await pool.release(a, x!);
      await pool.choose(a, false);
      expect(await pool.selected(a, msg)).toBe(true);
      expect(await pool.selected(a, { ...msg, firstSeq: 4, lastSeq: 7 })).toBe(true);
      expect(await pool.selected(a, { ...msg, firstSeq: 5, lastSeq: 7 })).toBe(false);
      expect(await pool.selected(a, { ...msg, conversationId: newId() })).toBe(false);
      expect(await pool.selected(a)).toBe(false);
      await expect(
        db.transaction((tx) => pool.bindMessages(tx, a, msg, true, true)),
      ).rejects.toThrow();
      clock.advance(Date.parse((await pool.read()).resetAt) - clock.nowMs());
      expect((await pool.read()).used).toBe(0);
      // The historical proof disappeared after a lease was granted. The transaction must
      // recheck the proof and leave the daily pool untouched, even with a lease and active flag.
      await pool.release(b, y!);
      const lease = await pool.acquire(b);
      expect(lease).toBeTruthy();
      await db.query('DELETE FROM billing.membership_orders WHERE user_id=$1', [b]);
      expect(await db.transaction((tx) => pool.permits(tx, b, 'gateway/first-free', lease!))).toBe(
        false,
      );
      expect(
        await db.transaction((tx) =>
          pool.authorizeSend(tx, b, 'gateway/first-free', version, lease!),
        ),
      ).toBe(false);
      expect(await pool.hasPaid(b)).toBe(false);
      expect((await pool.read()).used).toBe(0);
      expect(await app.get(FreeChatService).status(b)).toMatchObject({
        state: 'payment_required',
        selected: true,
        remaining: 0,
      });
      await pool.choose(b, false);
      await pool.release(b, lease!);
    });
    it('不限日次数，按人按角色隔离，清空轮换会话，切回收费后旧消息仍不能被扣款', async () => {
      const pool = app.get(FreeChatService).pool;
      const character = newId(),
        other = newId(),
        version = (
          await db.query<{ id: string }>(
            "SELECT id FROM billing.price_versions WHERE status='active'",
          )
        ).rows[0]!.id;
      const key = 'gateway/first-free';
      await pool.configure(admin, { enabled: true, dailyLimit: 0, modelKeys: [key] });
      await pool.choose(user, false);
      await pool.choose(user, true, character);
      expect((await pool.choice(user, other)).selected).toBe(false);
      expect(await pool.choice(user, character)).toMatchObject({
        selected: true,
        inherited: false,
      });
      const msg = { conversationId: newId(), firstSeq: 2, lastSeq: 2, characterId: character };
      const bind = async (firstSeq: number, clearedThroughSeq: number) =>
        db.transaction((tx) =>
          pool.bindMessages(
            tx,
            user,
            { ...msg, firstSeq, lastSeq: firstSeq, clearedThroughSeq },
            true,
            true,
          ),
        );
      await bind(2, 0);
      await db.query('UPDATE billing.free_chat_days SET attempts=99999');
      const lease = await pool.acquire(user, character);
      expect(lease).toBeTruthy();
      const id = await pool.session(user, character, msg.conversationId, lease!);
      expect(id).toMatch(/^[a-f0-9]{64}$/u);
      expect(await pool.session(user, character, msg.conversationId, lease!)).toBe(id);
      expect(await pool.session(user, character, newId(), lease!)).not.toBe(id);
      expect(
        await db.transaction((tx) => pool.authorizeSend(tx, user, key, version, lease!, other)),
      ).toBe(false);
      expect(
        await db.transaction((tx) => pool.authorizeSend(tx, user, key, version, lease!, character)),
      ).toBe(true);
      await bind(3, 2);
      expect(await pool.session(user, character, msg.conversationId, lease!)).not.toBe(id);
      await pool.choose(user, false, character);
      expect(
        await db.transaction((tx) => pool.authorizeSend(tx, user, key, version, lease!, character)),
      ).toBe(false);
      expect(await pool.selected(user, msg)).toBe(true);
      expect((await pool.choice(user, character)).selected).toBe(false);
      await pool.release(user, lease!);
      await pool.choose(user, true);
      expect((await pool.choice(user, other)).selected).toBe(true);
      expect((await pool.choice(user, character)).selected).toBe(false);
      await pool.choose(user, false, character, true);
      expect(await pool.choice(user, character)).toMatchObject({ selected: true, inherited: true });
      await pool.choose(user, false);
      await pool.configure(admin, { enabled: false, dailyLimit: 0, modelKeys: [] });
    });
    return;
  }

  if (groupOnly) {
    // 为群聊重建独立的数据库夹具、应用和上游，普通网关组仍从空用量和账本开始。
    it(
      '群聊只按写入事务采用的用量排名，写入失败可从持久结果恢复且并发重放只发一次',
      () => groupDelivery({ app, db, user, clock, gateway, modelKey, upstreamCalls: () => calls }),
      60_000,
    );
    return;
  }
  it('并发与重复只调用一次、扣一次；准确区分缓存输入；输出加密且用量表无正文', async () => {
    const request = input({ responseFormat: 'json' });
    const [a, b] = await Promise.all([
      gateway.generateText(request),
      gateway.generateText(request),
    ]);
    expect(a).toEqual(b);
    expect(calls).toBe(1);
    expect(a).toMatchObject({
      ok: true,
      value: {
        text: output,
        chargedMicros: 330,
        usage: { inputTokens: 70, cachedInputTokens: 30, outputTokens: 20, estimated: false },
      },
    });
    expect(requests[0]).toMatchObject({
      max_tokens: TEXT_BOUNDS.text.maxOutputTokens,
      response_format: { type: 'json_object' },
    });
    expect(
      await gateway.generateText({ ...request, messages: [{ role: 'user', content: '不同请求' }] }),
    ).toMatchObject({ ok: false, error: 'bad_request' });
    expect((await db.query('SELECT * FROM model_access.usage_records')).rows.length).toBe(1);
    const dump =
      JSON.stringify((await db.query('SELECT * FROM model_access.generation_results')).rows) +
      JSON.stringify((await db.query('SELECT * FROM model_access.usage_records')).rows);
    expect(dump).not.toContain(output);
    expect(dump).not.toContain(key);
    const ledger = await db.query<{ upstream_id: string; amount_micros: string }>(
      "SELECT * FROM billing.ledger_entries WHERE type='charge'",
    );
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.rows[0]?.upstream_id).toBe(upstreamId);
    expect(Number(ledger.rows[0]?.amount_micros)).toBe(-330);
  });
  it('原文窗口的额外缓存空间完整送达上游，超出资源上限仍拒绝', async () => {
    const messages: GenerateTextInput['messages'] = Array.from({ length: 2202 }, (_, i) => ({
      role: i === 0 ? 'system' : i % 2 ? 'user' : 'assistant',
      content: `保留消息${i}`,
    }));
    expect((await gateway.generateText(input({ messages }))).ok).toBe(true);
    expect(requests.at(-1)?.messages).toEqual(messages);
    expect(
      await gateway.generateText(input({ purpose: 'behavior_planning', messages })),
    ).toMatchObject({ ok: false, error: 'bad_request' });
    expect(
      await gateway.generateText(
        input({
          messages: [{ role: 'user', content: '过量'.repeat(100000) }],
        }),
      ),
    ).toMatchObject({ ok: false, error: 'bad_request' });
    expect(calls).toBe(1);
  });
  async function setOutputModel(upstreamModelId: string, maxOutputTokens: number) {
    await app.get(CatalogService).upsert(admin, modelKey, {
      modelKey,
      displayName: 'Gateway Test',
      vendorName: 'Fake',
      upstreamId,
      upstreamModelId,
      capabilities: [],
      tags: [],
      leaderboardRank: null,
      sortOrder: 0,
      defaultFor: [],
      scenarios: ['chat', 'voice_call', 'private'],
      enabled: true,
      billingBounds: { ...TEXT_BOUNDS, text: { ...TEXT_BOUNDS.text, maxOutputTokens } },
    });
  }
  it('聊天不再600/900截断：两个思考模型来回切换，各按当前线路核准输出上限', async () => {
    mode = 'reasoning-model';
    try {
      for (const [name, limit] of [
        ['abliterated-model-large-flash', 8192],
        ['abliterated-model', 16384],
        ['abliterated-model-large-flash', 8192],
      ] as const) {
        await setOutputModel(name, limit);
        const result = await gateway.generateText(input());
        expect(result).toMatchObject({
          ok: true,
          value: { text: output, usage: { outputTokens: 3020, reasoningTokens: 3000 } },
        });
        if (result.ok) {
          const [hold] = (
            await db.query<{ limit_snapshot: { usage: { outputTokens: number } } }>(
              'SELECT h.limit_snapshot FROM billing.holds h JOIN model_access.usage_records u ON u.hold_id=h.id WHERE u.id=$1',
              [result.value.usageRecordId],
            )
          ).rows;
          expect(hold?.limit_snapshot.usage.outputTokens).toBe(limit);
        }
        expect(requests.at(-1)).toMatchObject({ model: name, max_tokens: limit });
      }
      expect(calls).toBe(3);
    } finally {
      await setOutputModel('fake', TEXT_BOUNDS.text.maxOutputTokens);
    }
  });
  it('聊天显式指定的调用上限仍受尊重，不能无条件扩张计费额度', async () => {
    const result = await gateway.generateText(input({ maxOutputTokens: 256 }));
    expect(result.ok).toBe(true);
    expect(requests[0]).toMatchObject({ max_tokens: 256 });
    expect(calls).toBe(1);
  });
  it('聊天只有思考时最多同模型重试一次，不越过输出上限且失败不扣用户', async () => {
    mode = 'reasoning-empty';
    const charges = async () =>
      (
        await db.query<{ n: string }>(
          "SELECT count(*) n FROM billing.ledger_entries WHERE type='charge' AND absorbed=false",
        )
      ).rows[0]!.n;
    const chargedBefore = await charges();
    try {
      await setOutputModel('abliterated-model', 8192);
      expect(await gateway.generateText(input())).toEqual({
        ok: false,
        error: 'provider_unavailable',
      });
      expect(calls).toBe(2);
      expect(requests).toHaveLength(2);
      for (const request of requests)
        expect(request).toMatchObject({ model: 'abliterated-model', max_tokens: 8192 });
      expect(await charges()).toBe(chargedBefore);
      const [record] = (
        await db.query<{ output_tokens: number; reasoning_tokens: number; error_code: string }>(
          'SELECT output_tokens,reasoning_tokens,error_code FROM model_access.usage_records WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1',
          [user],
        )
      ).rows;
      expect(record).toMatchObject({
        output_tokens: 8192,
        reasoning_tokens: 8192,
        error_code: 'truncated_reasoning',
      });
    } finally {
      await setOutputModel('fake', TEXT_BOUNDS.text.maxOutputTokens);
    }
  });
  it('调用方截止时间覆盖慢正文与重试；超期不调用、不扣款；无效截止拒绝', async () => {
    const before = (
      await db.query<{ n: string }>(
        "SELECT count(*) n FROM billing.ledger_entries WHERE type='charge' AND absorbed = false",
      )
    ).rows[0]!.n;
    expect(await gateway.generateText(input({ deadlineAt: 'invalid' }))).toMatchObject({
      ok: false,
      error: 'bad_request',
    });
    expect(
      await gateway.generateText(input({ deadlineAt: new Date(clock.nowMs() - 1).toISOString() })),
    ).toMatchObject({ ok: false, error: 'provider_unavailable' });
    expect(calls).toBe(0);
    await app.get(UpstreamService).reportStatus(upstreamId, 'active', 'probe');
    mode = 'slow';
    const start = performance.now();
    expect(
      await gateway.generateText(
        input({ deadlineAt: new Date(clock.nowMs() + 250).toISOString() }),
      ),
    ).toMatchObject({ ok: false, error: 'provider_unavailable' });
    expect(performance.now() - start).toBeLessThan(2000);
    expect(calls).toBe(1);
    expect(
      (
        await db.query<{ n: string }>(
          "SELECT count(*) n FROM billing.ledger_entries WHERE type='charge' AND absorbed = false",
        )
      ).rows[0]!.n,
    ).toBe(before);
  });
  it.each(['reasoning-recovery', 'reasoning-empty'])(
    '角色唤醒最多重试一次，同一任务可恢复或保留最终原因（%s）',
    async (scenario) => {
      mode = scenario;
      const wake = {
        purpose: 'behavior_planning',
        countAsBackground: true,
        ecologyTask: true,
        roleWakeDecision: true,
        maxOutputTokens: 500,
      } as const;
      const task = input({ ...wake, taskKey: newId() });
      const result = await gateway.generateText(task);
      if (scenario === 'reasoning-recovery')
        expect(result).toMatchObject({ ok: true, value: { text: output } });
      else
        expect(result).toEqual({
          ok: false,
          error: 'provider_unavailable',
          message: 'truncated_reasoning',
        });
      expect(await gateway.generateText(task)).toEqual(result);
      expect(calls).toBe(2);
      expect(requests.map(({ model, max_tokens }) => ({ model, max_tokens }))).toEqual([
        { model: 'fake', max_tokens: 500 },
        { model: 'fake', max_tokens: 750 },
      ]);
      const attempts = await db.query(
        'SELECT error_code, status, charged_micros FROM model_access.usage_records WHERE task_key=$1 ORDER BY retry_count',
        [task.taskKey],
      );
      expect(attempts.rows).toHaveLength(2);
      expect(attempts.rows[0]).toMatchObject({
        error_code: 'truncated_reasoning',
        status: 'failed',
        charged_micros: '0',
      });
      if (scenario === 'reasoning-recovery')
        expect(attempts.rows[1]).toMatchObject({ error_code: null, status: 'succeeded' });
      else
        expect(attempts.rows[1]).toMatchObject({
          error_code: 'truncated_reasoning',
          status: 'failed',
          charged_micros: '0',
        });
    },
  );

  it.each([
    ['reasoning-rate-limit', 'rate_limited'],
    ['reasoning-provider-error', 'provider_error'],
  ] as const)('截断后保留第二次实际失败 %s', async (scenario, reason) => {
    mode = scenario;
    const task = input({
      purpose: 'behavior_planning',
      countAsBackground: true,
      ecologyTask: true,
      roleWakeDecision: true,
      maxOutputTokens: 500,
      taskKey: newId(),
    });
    const failure = { ok: false, error: 'provider_unavailable', message: reason };
    expect(await gateway.generateText(task)).toEqual(failure);
    expect(await gateway.generateText(task)).toEqual(failure);
    expect(requests.map(({ max_tokens }) => max_tokens)).toEqual([500, 750]);
    const { rows } = await db.query(
      'SELECT error_code, status, charged_micros FROM model_access.usage_records WHERE task_key=$1 ORDER BY retry_count',
      [task.taskKey],
    );
    expect(rows).toEqual([
      { error_code: 'truncated_reasoning', status: 'failed', charged_micros: '0' },
      { error_code: reason, status: 'failed', charged_micros: '0' },
    ]);
    expect(logs.capture.text).not.toContain('WAKE_PRIVATE_CANARY');
  });

  it.each(['candidate-busy', 'deadline'] as const)(
    '首次截断后未再次发送（%s），保留已发送的原因',
    async (stop) => {
      mode = 'reasoning-empty';
      const scheduler = app.get(UpstreamScheduler);
      const acquireAccount = vi.spyOn(scheduler, 'acquireAccount');
      const recorder = app.get(UsageRecorder);
      const finish = vi.spyOn(recorder, 'finish').mockImplementationOnce(async (...args) => {
        await UsageRecorder.prototype.finish.apply(recorder, args);
        if (stop === 'deadline') {
          const now = performance.now.bind(performance);
          const time = vi.spyOn(performance, 'now').mockImplementation(() => now() + 10_000);
          restoredTime = () => time.mockRestore();
        } else acquireAccount.mockReturnValue(false);
      });
      let restoredTime = () => {};
      try {
        const task = input({
          purpose: 'behavior_planning',
          countAsBackground: true,
          ecologyTask: true,
          roleWakeDecision: true,
          maxOutputTokens: 500,
          deadlineAt: new Date(clock.nowMs() + 5000).toISOString(),
          taskKey: newId(),
        });
        expect(await gateway.generateText(task)).toEqual({
          ok: false,
          error: 'provider_unavailable',
          message: 'truncated_reasoning',
        });
        expect(calls).toBe(1);
        expect(requests[0]?.max_tokens).toBe(500);
        expect(
          (
            await db.query(
              'SELECT error_code, charged_micros FROM model_access.usage_records WHERE task_key=$1',
              [task.taskKey],
            )
          ).rows,
        ).toEqual([{ error_code: 'truncated_reasoning', charged_micros: '0' }]);
      } finally {
        restoredTime();
        finish.mockRestore();
        acquireAccount.mockRestore();
      }
    },
  );

  it.each(['parameter-rejected', 'unknown-parameter'])(
    '聊天参数拒绝只留固定诊断，也不重试或扣用户（%s）',
    async (scenario) => {
      mode = scenario;
      const taskKey = newId();
      const result = await gateway.generateText(input({ taskKey, responseFormat: 'json' }));
      const field = scenario === 'parameter-rejected' ? 'response_format' : undefined;
      expect(result).toEqual({ ok: false, error: 'bad_request', ...(field && { message: field }) });
      expect(calls).toBe(1);
      const { rows } = await db.query<{ diagnostic: { requestField?: string } }>(
        `SELECT u.error_code,u.charged_micros,a.bound_snapshot->'providerDiagnostic' AS diagnostic
       FROM model_access.usage_records u JOIN model_access.generation_attempts a ON a.usage_record_id=u.id
       WHERE u.task_key=$1`,
        [taskKey],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        error_code: 'bad_request',
        charged_micros: '0',
        diagnostic: { httpStatus: 400, providerCode: 'unsupported_parameter' },
      });
      expect(rows[0]!.diagnostic.requestField).toBe(field);
      expect(JSON.stringify([result, rows, logs.capture.text])).not.toMatch(
        /PRIVATE_(FIELD|PROVIDER)_CANARY/,
      );
      expect((await app.get(UpstreamService).get(upstreamId)).status).toBe('active');
    },
  );

  it('角色唤醒可以安静等待两分钟，尊重更早的截止，网络结果不明确时不再派发', async () => {
    const wake: Partial<GenerateTextInput> = {
      purpose: 'behavior_planning',
      countAsBackground: true,
      ecologyTask: true,
      roleWakeDecision: true,
      maxOutputTokens: 500,
    };
    const catalog = app.get(CatalogService);
    const routes = (await catalog.routes([modelKey])).get(modelKey)!;
    const backup = await app.get(UpstreamService).create(admin, {
      name: '本机唤醒备用线路',
      kind: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`,
      apiKey: key,
    });
    const adapter = vi.spyOn(app.get<TextAdapter>(TEXT_ADAPTER), 'generate');
    const admission = vi.spyOn(app.get(UpstreamScheduler), 'acquireUser');
    try {
      await catalog.replaceRoutes(admin, modelKey, [
        { ...routes[0]!, priority: 1 },
        {
          ...routes[0]!,
          upstreamId: backup.upstreamId,
          upstreamModelId: 'wake-standby',
          priority: 2,
        },
      ]);
      expect(await gateway.generateText(input())).toMatchObject({ ok: true });
      const interactive = adapter.mock.calls[0]![0];
      expect(interactive.deadlineMs).toBeLessThanOrEqual(60_000);
      expect(interactive.failover).toBeDefined();
      adapter.mockClear();
      expect(await gateway.generateText(input(wake))).toMatchObject({ ok: true });
      const attempt = adapter.mock.calls[0]![0];
      expect(attempt.deadlineMs).toBeGreaterThan(110_000);
      expect(attempt.deadlineMs).toBeLessThanOrEqual(120_000);
      expect(attempt.timeoutMs).toBe(attempt.deadlineMs);
      expect(attempt.failover).toBeUndefined();
      expect(admission).toHaveBeenCalledWith(user, false, 0);

      const short = input({ ...wake, deadlineAt: new Date(clock.nowMs() + 5000).toISOString() });
      adapter.mockResolvedValueOnce({
        ok: false,
        category: 'network_error',
        diagnostic: 'timeout_deadline',
        retryable: true,
      });
      const failure = { ok: false, error: 'provider_unavailable', message: 'interrupted' };
      expect(await gateway.generateText(short)).toEqual(failure);
      expect(await gateway.generateText(short)).toEqual(failure);
      expect(adapter.mock.calls[1]![0].deadlineMs).toBeLessThanOrEqual(5000);
      expect(adapter).toHaveBeenCalledTimes(2);

      expect(await gateway.generateText(input({ roleWakeDecision: true }))).toMatchObject({
        ok: false,
        error: 'bad_request',
      });
      expect(adapter).toHaveBeenCalledTimes(2);
    } finally {
      admission.mockRestore();
      adapter.mockRestore();
      await catalog.replaceRoutes(admin, modelKey, routes);
    }
  });
  it('主线路只有心跳时顺序切到备用，备用已达 RPM 时保留原线路截止', async () => {
    const catalog = app.get(CatalogService);
    const up = app.get(UpstreamService);
    const prior = (await catalog.routes([modelKey])).get(modelKey)!;
    const spare = await up.create(admin, {
      name: '本机备用线路',
      kind: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`,
      apiKey: key,
    });
    await up.update(admin, spare.upstreamId, { rpmLimit: 1 });
    const adapter = vi.spyOn(app.get<TextAdapter>(TEXT_ADAPTER), 'generate');
    const started = vi.spyOn(app.get(UsageRecorder), 'startAttempt');
    try {
      await catalog.replaceRoutes(admin, modelKey, [
        { ...prior[0]!, priority: 1, costRates: { input_tokens_per_million: 11_000_000 } },
        {
          ...prior[0]!,
          upstreamId: spare.upstreamId,
          upstreamModelId: 'standby-wire',
          priority: 2,
          costRates: {
            input_tokens_per_million: 3_000_000,
            cached_input_tokens_per_million: 500_000,
            output_tokens_per_million: 5_000_000,
          },
        },
      ]);
      mode = 'no-model-progress';
      const request = input({ deadlineAt: new Date(clock.nowMs() + 2400).toISOString() });
      const result = await gateway.generateText(request);
      expect(result).toMatchObject({ ok: true, value: { text: output, chargedMicros: 330 } });
      if (!result.ok) throw Error('备用线路未完成');
      const [first, second] = adapter.mock.calls.map(([attempt]) => attempt);
      expect(first!.failover!.progressTimeoutMs).toBe(Math.ceil(first!.deadlineMs! / 2));
      console.info('synthetic failover timing (ms)', {
        primaryBudget: first!.deadlineMs,
        primaryProgressWindow: first!.failover!.progressTimeoutMs,
        backupBudget: second!.deadlineMs,
      });
      expect(second!.deadlineMs).toBeGreaterThan(600);
      expect(second!.deadlineMs).toBeLessThan(first!.deadlineMs!);
      expect(second!.failover).toBeUndefined();
      expect(requests.map((r) => r.model)).toEqual(['fake', 'standby-wire']);
      const attempts = await db.query<{
        error_code: string | null;
        usage_state: string;
        charged_micros: string;
        bound_snapshot: { dispatchTiming: { adapterElapsedMs: number } };
        latency_ms: number;
      }>(
        `SELECT a.error_code,a.usage_state,r.charged_micros,a.bound_snapshot,r.latency_ms FROM model_access.generation_attempts a JOIN model_access.usage_records r ON r.id=a.usage_record_id
        WHERE a.generation_id=(SELECT generation_id FROM model_access.generation_attempts WHERE usage_record_id=$1) ORDER BY a.ordinal`,
        [result.value.usageRecordId],
      );
      const expectedSnapshots = adapter.mock.calls.map(([dispatch], index) => ({
        ...(started.mock.calls[index]![0].boundSnapshot as Record<string, unknown>),
        dispatchTiming: {
          deadlineMs: dispatch.deadlineMs,
          timeoutMs: dispatch.timeoutMs,
          progressTimeoutMs: dispatch.failover?.progressTimeoutMs ?? null,
          routePriority: index + 1,
          adapterElapsedMs: expect.any(Number),
        },
      }));
      expect(attempts.rows.map((row) => row.bound_snapshot)).toMatchObject(expectedSnapshots);
      const elapsed = attempts.rows.map(
        (row) => row.bound_snapshot.dispatchTiming.adapterElapsedMs,
      );
      expect(elapsed[0]).toBeGreaterThanOrEqual(first!.failover!.progressTimeoutMs - 5);
      expect(elapsed[1]).toBeGreaterThanOrEqual(390); // 备用上游在响应前等待 400ms。
      for (const row of attempts.rows)
        expect(row.bound_snapshot.dispatchTiming.adapterElapsedMs).toBeLessThanOrEqual(
          row.latency_ms + 1,
        );
      expect(
        attempts.rows.map(({ error_code, usage_state, charged_micros }) => ({
          error_code,
          usage_state,
          charged_micros,
        })),
      ).toEqual([
        { error_code: 'timeout_progress', usage_state: 'estimated', charged_micros: '0' },
        { error_code: null, usage_state: 'reported', charged_micros: '330' },
      ]);
      expect(await gateway.generateText(request)).toEqual(result);
      expect(adapter).toHaveBeenCalledTimes(2);
      const charges = await db.query(
        `SELECT l.upstream_id, l.amount_micros, l.cost_micros FROM billing.ledger_entries l JOIN model_access.generation_attempts a ON a.usage_record_id=l.usage_record_id
          WHERE l.type='charge' AND NOT l.absorbed AND a.generation_id=(SELECT generation_id FROM model_access.generation_attempts WHERE usage_record_id=$1)`,
        [result.value.usageRecordId],
      );
      expect(charges.rows).toEqual([
        { upstream_id: spare.upstreamId, amount_micros: '-330', cost_micros: '325' },
      ]);
      adapter.mockClear();
      // 唯一备用的限额已用完，不应再以它为由截短主线路。
      expect(
        (
          await gateway.generateText(
            input({ deadlineAt: new Date(clock.nowMs() + 320).toISOString() }),
          )
        ).ok,
      ).toBe(false);
      expect(adapter.mock.calls.map(([attempt]) => [attempt.model, attempt.failover])).toEqual([
        ['fake', undefined],
      ]);
    } finally {
      adapter.mockRestore();
      started.mockRestore();
      await catalog.replaceRoutes(admin, modelKey, prior);
    }
  }, 10000);
  // ADR-0032（上游账号池）：限流 / 故障改为「当场换下一个账号」，不再在同一账号上等待重试。
  // 测试只有一个账号，所以 429 一次就失败；失败不向用户扣款、不留冻结。
  it.each([
    ['successful-error', 'chat_reply'],
    ['streamed-successful-error', 'chat_reply'],
    ['successful-error', 'moments'],
    ['streamed-successful-error', 'moments'],
  ] as const)(
    'HTTP 200 technical errors fail before charging or delivery (%s, %s)',
    async (responseMode, purpose) => {
      mode = responseMode;
      const before = (
        await db.query('SELECT balance_micros FROM billing.accounts WHERE user_id=$1', [user])
      ).rows[0];
      const request = input();
      const generate = () =>
        purpose === 'moments'
          ? app
              .get<ModelGatewayPlatformPort>(MODEL_PLATFORM_GATEWAY_PORT)
              .generatePlatformText({ ...request, purpose })
          : gateway.generateText(request);
      const result = await generate();
      expect(result).toMatchObject({ ok: false, error: 'provider_unavailable' });
      expect(await generate()).toEqual(result);
      expect(calls).toBe(1);
      expect(
        (
          await db.query(
            'SELECT balance_micros, held_micros FROM billing.accounts WHERE user_id=$1',
            [user],
          )
        ).rows[0],
      ).toEqual({ ...before, held_micros: '0' });
      const evidence = (
        await db.query<{
          output: { reason: string; text: string };
          error_code: string;
          status: string;
          charged_micros: string;
          cost_micros: string;
        }>(
          `SELECT a.bound_snapshot->'providerDiagnostic'->'rejectedOutput' AS output,a.error_code,u.status,u.charged_micros,u.cost_micros
      FROM model_access.generation_attempts a JOIN model_access.usage_records u ON u.id=a.usage_record_id
      WHERE a.user_id=$1 AND a.error_code='provider_reported_error' ORDER BY a.created_at DESC,a.id DESC LIMIT 1`,
          [user],
        )
      ).rows[0];
      expect(evidence).toMatchObject({
        error_code: 'provider_reported_error',
        status: 'failed',
        charged_micros: '0',
        output: { reason: 'client_restriction' },
      });
      expect(Number(evidence!.cost_micros)).toBeGreaterThan(0);
      expect(evidence!.output.text).toContain('当前客户端不支持');
      expect(JSON.stringify(evidence)).not.toContain(key);
    },
  );

  it('a previously settled cached service error is blocked without another call or a new charge', async () => {
    const request = input();
    const result = await gateway.generateText(request);
    if (!result.ok) throw new Error('fixture call failed');
    const cache = app.get(GenerationCache);
    const { row } = await cache.claim(request);
    await cache.save(
      row,
      { ...result, value: { ...result.value, text: '当前客户端不支持。' } },
      'complete',
    );
    const before = (
      await db.query('SELECT balance_micros FROM billing.accounts WHERE user_id=$1', [user])
    ).rows[0];
    expect(await gateway.generateText(request)).toMatchObject({
      ok: false,
      error: 'provider_unavailable',
    });
    expect(await gateway.generateText(request)).toMatchObject({
      ok: false,
      error: 'provider_unavailable',
    });
    expect(calls).toBe(1);
    expect(
      (await db.query('SELECT balance_micros FROM billing.accounts WHERE user_id=$1', [user]))
        .rows[0],
    ).toEqual(before);
    expect(await cache.open((await cache.get(row.id))!)).toMatchObject({ ok: false });
  });

  it('429 当场换账号，不在同一账号上等待重试；只有一个账号时失败且不扣款', async () => {
    mode = '429';
    const before = (
      await db.query<{ balance_micros: string }>(
        'SELECT balance_micros FROM billing.accounts WHERE user_id=$1',
        [user],
      )
    ).rows[0]?.balance_micros;
    expect(await gateway.generateText(input())).toMatchObject({
      ok: false,
      error: 'provider_unavailable',
    });
    expect(calls).toBe(1);
    const after = (
      await db.query<{ balance_micros: string; held_micros: string }>(
        'SELECT balance_micros,held_micros FROM billing.accounts WHERE user_id=$1',
        [user],
      )
    ).rows[0];
    expect(after?.balance_micros).toBe(before);
    expect(Number(after?.held_micros)).toBe(0);
    // Soft failures do not pause the shared upstream account; only this model route cools at the threshold.
    expect((await app.get(UpstreamService).get(upstreamId)).status).toBe('active');
  });
  it('上游持续故障、失效密钥和额度不足正确分类；失败解冻、不向用户扣款', async () => {
    // Soft failures cool only the model route; invalid keys/quota still disable the whole account.
    for (const [failure, status, attempts] of [
      ['down', 'active', 3],
      ['invalid', 'invalid', 1],
      ['quota', 'quota_exhausted', 1],
    ] as const) {
      calls = 0;
      mode = failure;
      await resetUpstream();
      const before = (
        await db.query<{ balance_micros: string }>(
          'SELECT balance_micros FROM billing.accounts WHERE user_id=$1',
          [user],
        )
      ).rows[0]?.balance_micros;
      for (let i = 0; i < attempts; i++)
        expect(await gateway.generateText(input())).toMatchObject({
          ok: false,
          error: 'provider_unavailable',
        });
      expect(calls).toBe(attempts);
      expect((await app.get(UpstreamService).get(upstreamId)).status).toBe(status);
      if (failure === 'invalid' || failure === 'quota') {
        const scheduler = app.get(UpstreamScheduler),
          service = app.get(UpstreamService);
        await scheduler.recordSuccess(upstreamId, modelKey); // 已在途的成功回包。
        await service.reportStatus(upstreamId, 'active', 'probe'); // 隔离前启动的成功探针。
        expect((await service.get(upstreamId)).status).toBe(status);
        expect((await gateway.generateText(input())).ok).toBe(false);
        expect(calls).toBe(attempts);
        const alertKind = failure === 'quota' ? 'upstream_quota_exhausted' : 'upstream_invalid';
        const raised = await db.query(
          "SELECT 1 FROM platform.outbox WHERE event_type='platform.admin_alert_raised' AND event->'payload'->>'kind'=$1 AND event->'payload'->'refs'->>'upstreamId'=$2",
          [alertKind, upstreamId],
        );
        expect(raised.rowCount).toBeGreaterThan(0);
        mode = 'ok';
        if (failure === 'quota') {
          expect((await service.test(admin, upstreamId)).status).toBe('quota_exhausted');
          expect(await scheduler.plan(modelKey, null)).toEqual([]);
        }
        const recoveryCount = async () =>
          (
            await db.query(
              "SELECT 1 FROM platform.outbox WHERE event_type='platform.admin_alert_raised' AND event->'payload'->>'kind'='upstream_recovered' AND event->'payload'->'refs'->>'upstreamId'=$1",
              [upstreamId],
            )
          ).rowCount;
        const priorRecoveries = await recoveryCount();
        expect((await service.test(admin, upstreamId, failure === 'quota')).status).toBe('active');
        await service.reportStatus(upstreamId, 'active', 'probe');
        expect(await recoveryCount()).toBe(priorRecoveries! + 1);
        expect(
          (
            await db.query(
              "SELECT 1 FROM platform.outbox WHERE event_type='platform.admin_alert_raised' AND event->'payload'->>'kind'=$1 AND event->'payload'->'refs'->>'upstreamId'=$2",
              [alertKind, upstreamId],
            )
          ).rowCount,
        ).toBe(raised.rowCount);
        if (failure === 'quota') {
          await service.reportStatus(upstreamId, 'quota_exhausted', 'gateway', 'quota_exhausted');
          const verified = await app.get(ModelTestService).test(admin, modelKey);
          expect(verified.routes.some((r) => r.ok && (r.outputTokens ?? 0) > 0)).toBe(true);
          expect((await service.get(upstreamId)).status).toBe('active');
        }
      }
      if (failure === 'down') {
        const scheduler = app.get(UpstreamScheduler);
        expect(scheduler.isRouteCooling(modelKey, upstreamId)).toBe(true);
        expect(await scheduler.plan(modelKey, null)).toEqual([]);
        expect((await gateway.generateText(input())).ok).toBe(false);
        expect(calls).toBe(attempts); // The legacy primary fallback cannot bypass the model cooldown.
      }
      const after = (
        await db.query<{ balance_micros: string; held_micros: string }>(
          'SELECT balance_micros,held_micros FROM billing.accounts WHERE user_id=$1',
          [user],
        )
      ).rows[0];
      expect(after?.balance_micros).toBe(before);
      expect(Number(after?.held_micros)).toBe(0);
    }
  });
  it('内容拒绝不改变上游状态；已产生的费用平台吸收；日志不包含密钥', async () => {
    mode = 'blocked';
    // 3.26：前面超时等失败用例也会产生平台吸收记录，这里只看本用例新增的。
    const earlier = (
      await db.query<{ id: string }>('SELECT id FROM billing.ledger_entries WHERE absorbed=true')
    ).rows.map((r) => r.id);
    expect(await gateway.generateText(input())).toMatchObject({
      ok: false,
      error: 'content_rejected',
    });
    expect(calls).toBe(1);
    expect((await app.get(UpstreamService).get(upstreamId)).status).toBe('active');
    const absorbed = await db.query<{ cost_micros: string; upstream_id: string }>(
      'SELECT cost_micros,upstream_id FROM billing.ledger_entries WHERE absorbed=true AND NOT (id = ANY($1::uuid[]))',
      [earlier],
    );
    expect(absorbed.rows).toHaveLength(1);
    expect(Number(absorbed.rows[0]?.cost_micros)).toBe(165);
    expect(absorbed.rows[0]?.upstream_id).toBe(upstreamId);
    expect(logs.capture.text).not.toContain(key);
  });
  it('T-20261103j 上游安全策略 403 归为内容拒绝：不标上游不可用、不冷却线路，下一条照常调用；普通 403 且密钥自检也失败时仍是密钥失效', async () => {
    const upstreamsService = app.get(UpstreamService);
    const scheduler = app.get(UpstreamScheduler);
    mode = 'policy403';
    // 连续超过失败阈值（默认 3 次）也不动上游状态、不冷却：内容被拒不算账号故障。
    for (let i = 0; i < 4; i++)
      expect(await gateway.generateText(input())).toMatchObject({
        ok: false,
        error: 'content_rejected',
      });
    expect(calls).toBe(4); // 每次只调一次：不重试、不换账号
    expect((await upstreamsService.get(upstreamId)).status).toBe('active');
    expect(scheduler.isRouteCooling(modelKey, upstreamId)).toBe(false);
    expect((await scheduler.plan(modelKey, null)).map((r) => r.upstreamId)).toContain(upstreamId);
    mode = 'ok';
    expect(await gateway.generateText(input())).toMatchObject({
      ok: true,
      value: { text: output },
    });
    expect(calls).toBe(5);
    mode = 'forbidden403';
    expect(await gateway.generateText(input())).toMatchObject({
      ok: false,
      error: 'provider_unavailable',
    });
    expect((await upstreamsService.get(upstreamId)).status).toBe('invalid');
    expect(logs.capture.text).not.toContain(key);
  });
  it('余额不足先拒绝；安全透支、平台账户、成人生成非法组合无法绕过', async () => {
    const empty = await app
      .get(IdentityCommands)
      .createAdmin('gateway_empty', 'correct horse battery');
    // 3.22：没有平台默认模型，先给这个用户配好聊天场景，才能走到余额检查。
    await app.get(ScenarioService).updateConfig(empty, { chat: { modelKey } });
    expect(await gateway.generateText(input({ userId: empty }))).toMatchObject({
      ok: false,
      error: 'insufficient_balance',
    });
    for (const extra of [
      { purpose: 'memory', safetyPriority: true },
      { billingOwner: 'platform', purpose: 'chat_reply' },
      { billingOwner: 'platform', purpose: 'admin_eval' },
      { modelRole: 'adult' },
      { maxOutputTokens: 0 },
    ] as Partial<GenerateTextInput>[])
      expect((await gateway.generateText(input(extra))).ok).toBe(false);
    expect(calls).toBe(0);
  });
  it('结算异常后从加密结果恢复，不重新调用供应商、不重复扣款', async () => {
    const billing = app.get(ReservationService);
    const spy = vi.spyOn(billing, 'settle').mockRejectedValueOnce(new Error('simulated DB outage'));
    const request = input();
    await expect(gateway.generateText(request)).rejects.toThrow('simulated DB outage');
    const again = await gateway.generateText(request);
    expect(again.ok).toBe(true);
    expect(await gateway.generateText(request)).toEqual(again);
    if (!again.ok) throw Error('已保存的结果应可重放');
    expect(
      (
        await db.query(
          'SELECT 1 FROM billing.ledger_entries WHERE usage_record_id=$1 AND NOT absorbed',
          [again.value.usageRecordId],
        )
      ).rowCount,
    ).toBe(1);
    expect(calls).toBe(1);
    spy.mockRestore();
  });
  it('只累计成功缺用量，同一条线路收到完整回执后自动清零', async () => {
    const streak = async () =>
      (await app.get(CatalogService).usageMissing([modelKey])).get(modelKey)?.[0]?.streak ?? 0;
    mode = 'ok';
    expect((await gateway.generateText(input())).ok).toBe(true);
    mode = 'estimated';
    expect((await gateway.generateText(input())).ok).toBe(true);
    expect(await streak()).toBe(1);
    mode = 'disconnect';
    expect((await gateway.generateText(input())).ok).toBe(false);
    expect(await streak()).toBe(1);
    await resetUpstream();
    mode = 'ok';
    expect((await gateway.generateText(input())).ok).toBe(true);
    expect(await streak()).toBe(0);
  });
  it('无usage时按约定估算；24h后回收缓存；故障恢复探测恢复状态', async () => {
    mode = 'estimated';
    expect(await gateway.generateText(input())).toMatchObject({
      ok: true,
      value: { usage: { estimated: true } },
    });
    await app
      .get(UpstreamService)
      .reportStatus(upstreamId, 'unavailable', 'gateway', 'network_error');
    await app.get(GatewayMaintenance).probeUpstreams();
    expect((await app.get(UpstreamService).get(upstreamId)).status).toBe('active');
    const row = await app.get(GenerationCache).claim(input());
    clock.advance(151000);
    await app.get(GatewayMaintenance).recover();
    expect((await app.get(GenerationCache).get(row.row.id))?.phase).toBe('complete');
    clock.advance(86400001);
    await app.get(GatewayMaintenance).recover();
    expect((await db.query('SELECT * FROM model_access.generation_results')).rows).toHaveLength(0);
  });
  it('缓存重放也检查新加的adult_content标签，不再次调用或重复扣费', async () => {
    const payload = input();
    expect((await gateway.generateText(payload)).ok).toBe(true);
    const catalog = app.get(CatalogService);
    const original = (await catalog.adminList()).find((m) => m.modelKey === modelKey)!;
    try {
      await catalog.upsert(admin, modelKey, {
        ...original,
        capabilities: ['adult_content'],
        defaultFor: [],
      });
      expect(await gateway.generateText(payload)).toEqual({
        ok: false,
        error: 'model_not_allowed',
      });
      expect(calls).toBe(1);
    } finally {
      await catalog.upsert(admin, modelKey, original);
    }
  });

  // ADM-08 验收标准第 3 条：本页「用户扣费」合计 = 余额明细中扣费类记录合计（同一口径）。
  // 这里用真实网关 + 真实 billing：跑几次成功与失败调用，再同时用两个口径求和比较。
  it('核对群记忆有效选择时，临时线路故障不会使模型身份丢失', async () => {
    const upstream = app.get(UpstreamService);
    await upstream.reportStatus(upstreamId, 'unavailable', 'gateway', 'network_error');
    try {
      expect(
        await gateway.getSelectedModelKey!({
          userId: user,
          modelRole: 'background',
          purpose: 'memory',
        }),
      ).toBe(modelKey);
      expect(calls).toBe(0);
    } finally {
      await upstream.reportStatus(upstreamId, 'active', 'probe');
    }
  });
  it('记忆网关把服务商确认的思考截断返回给缩批逻辑', async () => {
    mode = 'reasoning-empty';
    const result = await gateway.generateText(
      input({
        purpose: 'memory',
        modelRole: 'background',
        countAsBackground: true,
        responseFormat: 'json',
        maxOutputTokens: 1000,
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: 'provider_unavailable',
      message: 'truncated_reasoning',
    });
  });
  it('批 EJ：后台整理开思考且另加预算；要求抢救时截断交回已写部分、只调一次、照常计费并单独记思考 token', async () => {
    mode = 'truncated';
    const result = await gateway.generateText(
      input({
        purpose: 'memory',
        modelRole: 'background',
        countAsBackground: true,
        responseFormat: 'json',
        partialJsonOnTruncation: true,
        maxOutputTokens: 1000,
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.truncated).toBe(true);
    expect(result.value.text.startsWith('{"operations":[')).toBe(true);
    expect(result.value.usage.reasoningTokens).toBe(300);
    expect(result.value.chargedMicros).toBeGreaterThan(0);
    expect(calls).toBe(1);
    const sent = requests[0]!;
    expect(Number(sent.max_tokens ?? sent.max_completion_tokens)).toBeGreaterThan(1000);
    const rows = await db.query<{ reasoning_tokens: number | null }>(
      `SELECT reasoning_tokens FROM model_access.usage_records WHERE user_id = $1 AND error_code = 'truncated_partial'`,
      [user],
    );
    expect(rows.rows.map((r) => r.reasoning_tokens)).toEqual([300]);

    // 不要求抢救的调用：截断仍按失败处理（不交回半截正文）。
    calls = 0;
    const plain = await gateway.generateText(
      input({ purpose: 'memory', modelRole: 'background', responseFormat: 'json' }),
    );
    expect(plain.ok).toBe(false);
  });

  it('ADM-08 口径核对：用量页用户扣费合计 = 余额明细扣费合计', async () => {
    const usage = app.get(AdminUsageService);
    const from = new Date(clock.nowMs() - 60_000).toISOString();
    const to = new Date(clock.nowMs() + 60_000).toISOString();
    const filter = { from, to };

    // 三次成功调用（不同用途）+ 一次失败调用（不向用户扣费）
    for (const purpose of ['chat_reply', 'memory', 'chat_reply'] as const) {
      const r = await gateway.generateText(input({ purpose }));
      expect(r.ok).toBe(true);
    }
    mode = 'down';
    expect((await gateway.generateText(input())).ok).toBe(false);
    mode = 'ok';

    // 口径一：用量页（usage_records.charged_micros，billingOwner=user 且成功）
    const summary = await usage.summary({ filter, groupBy: ['day'], sort: 'key_asc', limit: 100 });

    // 口径二：余额明细扣费合计（billing.ledger_entries，type='charge' 且未吸收，
    // 只属于该用户的钱包）；amount_micros 为负数，取相反数。
    const { rows } = await db.query<{ total: string }>(
      `SELECT coalesce(-sum(l.amount_micros), 0)::bigint AS total
         FROM billing.ledger_entries l
         JOIN billing.accounts a ON a.id = l.account_id
        WHERE l.type = 'charge' AND NOT l.absorbed
          AND a.user_id = $1
          AND l.created_at >= $2 AND l.created_at < $3`,
      [user, new Date(from), new Date(to)],
    );

    expect(summary.totals.chargedMicros).toBeGreaterThan(0);
    expect(summary.totals.chargedMicros).toBe(Number(rows[0]?.total ?? 0));
  });

  it('一条普通私聊截断后只补尾段，最终回复和扣费都可重放', async () => {
    mode = 'text-tail';
    const req = input({ responseFormat: 'text' });
    const begin = await db.query<{ n: number }>(
      "SELECT count(*)::int n FROM billing.ledger_entries WHERE type='charge' AND NOT absorbed",
    );
    const result = await gateway.generateText(req);
    expect(result).toMatchObject({ ok: true, value: { text: '这是一句尚未写完的回复。' } });
    expect((requests[1]?.messages as { role: string; content: string }[]).at(-2)).toEqual({
      role: 'assistant',
      content: '这是一句尚未写完的',
    });
    expect(await gateway.generateText(req)).toEqual(result);
    expect(calls).toBe(2);
    const end = await db.query<{ n: number }>(
      "SELECT count(*)::int n FROM billing.ledger_entries WHERE type='charge' AND NOT absorbed",
    );
    expect(end.rows[0]!.n - begin.rows[0]!.n).toBe(1);
  });

  it('同一中转的记忆模型失败后选择更便宜模型，真实结算和重试不重复扣款', async () => {
    const catalog = app.get(CatalogService);
    const original = (await catalog.adminList()).find((entry) => entry.modelKey === modelKey)!;
    const cheap = 'gateway/cheap';
    const draft = await app.get(PriceService).createDraft(admin, {
      versionLabel: 'cheaper-fallback',
      note: null,
      items: [modelKey, cheap, 'gateway/more-expensive'].flatMap((key, index) =>
        (
          [
            'input_tokens_per_million',
            'cached_input_tokens_per_million',
            'output_tokens_per_million',
          ] as const
        ).map((unit, at) => ({
          modelKey: key,
          unit,
          priceMicros: [2000000, 1000000, 8000000][at]! * [1, 0.5, 2][index]!,
          costMicros: 0,
          band: null,
        })),
      ),
    });
    await app.get(PriceService).activate(admin, draft.priceVersionId, null);
    for (const key of [cheap, 'gateway/more-expensive'])
      await catalog.upsert(admin, key, {
        ...original,
        modelKey: key,
        upstreamModelId: key === cheap ? 'cheap-working' : 'expensive',
      });
    expect(await catalog.cheaperTextFallbacks(modelKey)).toEqual([cheap]);
    mode = 'one-model-down';
    const shortBefore = calls;
    expect(
      await gateway.generateText(
        input({ deadlineAt: new Date(clock.nowMs() + 4000).toISOString() }),
      ),
    ).toMatchObject({ ok: false, error: 'provider_unavailable' });
    expect(calls - shortBefore).toBe(1);
    calls = 0;
    requests = [];
    const request = input({
      purpose: 'memory',
      modelRole: 'background',
      responseFormat: 'json',
      deadlineAt: new Date(clock.nowMs() + 48_000).toISOString(),
    });
    const chargesBefore = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM billing.ledger_entries WHERE type='charge'",
    );
    const [first, concurrent] = await Promise.all([
      gateway.generateText(request),
      gateway.generateText(request),
    ]);
    expect(first).toMatchObject({ ok: true, value: { modelKey: cheap, chargedMicros: 165 } });
    expect(concurrent).toEqual(first);
    if (!first.ok) throw Error('expected successful fallback');
    expect(requests.map((request) => request.model)).toEqual([
      original.upstreamModelId,
      'cheap-working',
    ]);
    const chain = await db.query<{
      model_key: string;
      task_key: string;
      timing: { crossModelReserveMs: number; deadlineMs: number };
    }>(
      "SELECT u.model_key,u.task_key,a.bound_snapshot->'dispatchTiming' timing FROM model_access.usage_records u JOIN model_access.generation_attempts a ON a.usage_record_id=u.id WHERE u.task_key=(SELECT task_key FROM model_access.usage_records WHERE id=$1)",
      [first.value.usageRecordId],
    );
    expect(chain.rows).toHaveLength(2);
    expect(new Set(chain.rows.map((r) => r.task_key)).size).toBe(1);
    const primaryTiming = chain.rows.find((r) => r.model_key === modelKey)?.timing;
    const fallbackTiming = chain.rows.find((r) => r.model_key === cheap)?.timing;
    expect(primaryTiming?.crossModelReserveMs).toBeGreaterThanOrEqual(8000);
    expect(primaryTiming?.deadlineMs).toBeLessThan(40_000);
    expect(fallbackTiming?.deadlineMs).toBeGreaterThan(8000);
    expect(requests.at(-1)).toMatchObject({
      model: 'cheap-working',
      response_format: { type: 'json_object' },
    });
    expect(requests.at(-1)?.messages).toEqual(requests[0]?.messages);
    expect((await app.get(UpstreamService).get(upstreamId)).status).toBe('active');
    const sent = calls;
    clock.advance(1_000);
    expect(await gateway.generateText(request)).toEqual(first);
    expect(calls).toBe(sent);
    await catalog.upsert(admin, cheap, {
      ...original,
      modelKey: cheap,
      upstreamModelId: 'cheap-working',
      enabled: false,
    });
    // 价格/可用性改变后仍重放同一次逻辑调用，不重新选择并收费。
    expect(await gateway.generateText(request)).toEqual(first);
    expect(calls).toBe(sent);
    const chargesAfter = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM billing.ledger_entries WHERE type='charge'",
    );
    expect(chargesAfter.rows[0]!.n - chargesBefore.rows[0]!.n).toBe(1);
  });
  it('超额拦截的任务明细与计费审计同价；没有供应商请求、冻结或派发', async () => {
    const settings = app.get(PostpaidSettingsService),
      previous = await settings.get();
    const taskKey = newId();
    try {
      await settings.update(admin, { largeRequestLimitPoints: 1 });
      expect((await gateway.generateText(input({ taskKey }))).ok).toBe(false);
      expect(calls).toBe(0);
      const page = await app.get(AdminTaskService).attempts({ taskKey, limit: 10 });
      expect(page.items).toHaveLength(1);
      const item = page.items[0]!;
      const audit = (
        await db.query<{ details: { estimateMicros: number; limitMicros: number } }>(
          "SELECT details FROM platform.audit_log WHERE action='postpaid.request_too_large' ORDER BY occurred_at DESC,id DESC LIMIT 1",
        )
      ).rows[0]!;
      expect(item).toMatchObject({
        sent: 'not_sent',
        errorCode: 'request_too_large',
        chargedMicros: 0,
        costMicros: 0,
        ordinal: null,
        requestPriceLimit: {
          estimatedSellMicros: audit.details.estimateMicros,
          limitMicros: audit.details.limitMicros,
          priceVersionId: item.priceVersionId,
        },
      });
      expect(item.requestPriceLimit!.estimatedSellMicros).toBeGreaterThan(10000);
      expect(
        (
          await db.query('SELECT hold_id FROM model_access.usage_records WHERE id=$1', [
            item.usageRecordId,
          ])
        ).rows[0]!.hold_id,
      ).toBeNull();
    } finally {
      await settings.update(admin, { largeRequestLimitPoints: previous.largeRequestLimitPoints });
    }
  });

  it.each([true, false])(
    '供应商调用已发出，计量回执已存=%s：原键跨日重放不再次派单或扣款',
    async (receiptSaved) => {
      const cache = app.get(GenerationCache),
        maintenance = app.get(GatewayMaintenance);
      const request = input({ taskKey: newId() });
      const prevTime = clock.nowMs();
      // 两个断点分别位于持久化计量回执之前、写入加密结果之前。
      const failure = new Error('simulated interruption');
      const save = receiptSaved
        ? vi.spyOn(cache, 'save').mockRejectedValueOnce(failure)
        : vi.spyOn(app.get(UsageRecorder), 'finishAttempt').mockRejectedValueOnce(failure);
      try {
        await expect(gateway.generateText(request)).rejects.toThrow('simulated interruption');
        save.mockRestore();
        expect(calls).toBe(1);
        clock.advance(151000);
        await maintenance.recover();
        expect((await cache.claim(request)).row.phase).toBe('pending');
        expect(await gateway.generateText(request)).toMatchObject({
          ok: false,
          message: 'interrupted',
        });
        clock.advance(600000);
        await maintenance.recover();
        const recovered = (await cache.claim(request)).row;
        expect(recovered).toMatchObject({
          phase: 'complete',
          ciphertext: null,
          replayBlocked: true,
        });
        clock.advance(86400001);
        await maintenance.recover();
        expect(await gateway.generateText(request)).toMatchObject({
          ok: false,
          message: 'interrupted',
        });
        const [record] = (
          await app.get(AdminTaskService).attempts({ taskKey: request.taskKey!, limit: 5 })
        ).items;
        expect(record).toMatchObject({
          status: 'failed',
          errorCode: 'interrupted',
          costKnown: receiptSaved,
          inputTokens: receiptSaved ? 70 : 0,
          chargedMicros: 0,
        });
        expect(calls).toBe(1);
      } finally {
        save.mockRestore();
        clock.set(prevTime);
      }
    },
  );
}

describeDb('T-029 网关真实装配：假 HTTP 上游、真实目录与计费', () => {
  gatewaySuite(false);
});

describeDb('免费畅聊共享池', () => gatewaySuite(false, true));

describeDb('群聊采用回执（独立装配与数据库夹具）', () => {
  gatewaySuite(true);
});

async function groupDelivery({
  app,
  db,
  user,
  clock,
  gateway,
  modelKey,
  upstreamCalls,
}: {
  app: INestApplication;
  db: Database;
  user: string;
  clock: TestClock;
  gateway: ModelGatewayPort;
  modelKey: string;
  upstreamCalls: () => number;
}) {
  const writer = app.get<ChatParticipantPort>(CHAT_PARTICIPANT_PORT);
  const chat = app.get<ChatReadPort>(CHAT_READ_PORT);
  const store = app.get(GroupReplyStore);
  const outcomes = app.get<ModelTaskOutcomePort>(MODEL_TASK_OUTCOME_PORT);
  const groups = app.get<ChatGroupAdminPort>(CHAT_GROUP_ADMIN_PORT);
  const start = clock.now();
  const char = newId();
  const created = await groups.createGroupConversation(null, {
    ownerUserId: user,
    characterIds: [char, newId()],
    createdByCharacterId: null,
    title: '合成测试群',
    idempotencyKey: newId(),
  });
  if (!created.ok) throw Error('群聊夹具未创建');
  const conversation = created.value;
  const userParticipant = conversation.participants.find((p) => p.kind === 'user')!;
  const speaker = {
    participantId: conversation.participants.find((p) => p.refId === char)!.participantId,
    characterId: char,
    name: '测试角色',
    aliases: [],
    hobbies: [],
    familiarity: 2,
  };
  async function postUser() {
    const sent = await writer.postMessage({
      conversationId: conversation.conversationId,
      senderParticipantId: userParticipant.participantId,
      idempotencyKey: newId(),
      content: { type: 'text', text: '合成发言' },
    });
    if (!sent.ok) throw Error('用户夹具消息未写入');
    return sent.value;
  }
  async function claim() {
    const trigger = await postUser();
    await db.transaction((tx) =>
      store.enqueue(tx, {
        userId: user,
        conversationId: conversation.conversationId,
        triggerMessageId: trigger.messageId,
        triggerSeq: trigger.seq,
        scope: 'normal',
      }),
    );
    clock.advance(60_000);
    const row = await store.claim(user, conversation.conversationId);
    if (!row) throw Error('群聊夹具任务未获取');
    return row;
  }
  const send = (body: PostMessageInput) => writer.postMessage(body);
  const generate = vi.fn((request: GenerateTextInput) => gateway.generateText(request));
  const receipts = vi.spyOn(outcomes, 'record');
  function speak(row: GroupReplyPlan, post = send) {
    const service = Object.assign(Object.create(GroupChatService.prototype), {
      stillActive: async () => true,
      history: async () => [],
      typingIfPresent: async () => undefined,
      newerUserMessage: async () => false, // 故意绕过写入前检查，验证会话写锁内的竞态保护。
      characters: {
        getForRuntime: async () => ({ profile: { name: speaker.name, aliases: [] }, card: null }),
      },
      policy: {
        getCharacterPolicy: async () => ({
          isRealPerson: false,
          isMinor: false,
          romanceAllowed: true,
        }),
      },
      identity: { getProfile: async () => null },
      brain: {
        build: async () => ({ scope: 'normal', prefix: '合成测试', recall: '', daily: '' }),
      },
      gateway,
      adultBoundary: { generate },
      replies: store,
      writer: { postMessage: post },
      outcomes,
    }) as {
      speak(input: { conversation: Conversation } & Record<string, unknown>): Promise<unknown>;
    };
    return service.speak({
      userId: user,
      conversation,
      members: [speaker],
      speaker,
      reason: 'picked',
      instant: true,
      scenarioMode: 'daily',
      idempotencyKey: `group:${row.triggerMessageId}:0`,
      purpose: 'chat_reply',
      topic: null,
      labels: [],
      triggerSeq: row.triggerSeq,
      durable: row,
    });
  }
  const reads = () =>
    chat.readMessages({
      conversationId: conversation.conversationId,
      scopes: ['normal'],
      limit: 50,
    });
  const ranking = async () =>
    (await db.query(hotUsageOrderSql, [start, new Date(clock.nowMs() + 1)])).rows;
  try {
    const stale = await claim();
    expect(
      await speak(stale, async (body) => {
        await postUser(); // 在生成成功、准备写角色消息时有一条更新的用户消息抢先写入。
        return send(body);
      }),
    ).toBeNull();
    expect((await reads()).filter((m) => m.senderKind === 'character')).toHaveLength(0);
    expect(await ranking()).toEqual([]);
    expect(receipts).not.toHaveBeenCalled();

    const first = await claim();
    let unusedUsageId: string | undefined;
    generate.mockImplementationOnce(async (request) => {
      const result = await gateway.generateText(request);
      if (!result.ok) return result;
      unusedUsageId = result.value.usageRecordId;
      return {
        ok: true,
        value: { ...result.value, text: '我们需要回答群聊。需要判断角色。没有指定是谁。' },
      };
    });
    await expect(
      speak(first, (body) =>
        send({
          ...body,
          onInserted: async (tx) => {
            await body.onInserted?.(tx);
            throw Error('模拟消息事务提交失败');
          },
        }),
      ),
    ).rejects.toThrow('模拟消息事务提交失败');
    expect((await reads()).filter((m) => m.senderKind === 'character')).toHaveLength(0);
    expect(await ranking()).toEqual([]);
    expect(receipts).toHaveBeenCalledTimes(1);
    const adopted = receipts.mock.calls[0]?.[0].usageRecordId;
    expect(adopted).toBeTruthy();
    expect(unusedUsageId).toBeTruthy();
    expect(adopted).not.toBe(unusedUsageId);

    clock.advance(16 * 60_000);
    const resumed = await store.claim(user, conversation.conversationId);
    expect(resumed?.id).toBe(first.id);
    if (!resumed) throw Error('未能从持久检查点恢复');
    await Promise.all([speak(resumed), speak(resumed)]);
    expect(generate).toHaveBeenCalledTimes(3);
    expect(upstreamCalls()).toBe(3);
    expect((await reads()).filter((m) => m.senderKind === 'character')).toHaveLength(1);
    expect(receipts).toHaveBeenCalledTimes(2);
    expect(receipts.mock.calls[1]?.[0].usageRecordId).toBe(adopted);
    expect(await ranking()).toEqual([{ modelKey }]);
    const task = modelTaskKey(user, `ai:group:${first.triggerMessageId}:0:epoch:0`);
    const adoptedRows = await db.query(
      `SELECT t.usage_record_id, t.state, u.requires_delivery_receipt
        FROM model_access.task_outcomes t JOIN model_access.usage_records u ON u.id=t.usage_record_id
        WHERE t.task_key=$1`,
      [task],
    );
    expect(adoptedRows.rows).toEqual([
      { usage_record_id: adopted, state: 'delivered', requires_delivery_receipt: true },
    ]);

    const local = await claim();
    const localResult = await store.checkpoint(local, {
      result: { text: '合成本地兜底', stopChain: true, adoptedUsageId: null },
    });
    if (!localResult) throw Error('本地兜底夹具未保存');
    await speak(localResult);
    expect(receipts.mock.calls.at(-1)?.[0]).toMatchObject({
      state: 'delivered',
      reason: 'local_reply_fallback',
      usageRecordId: null,
    });
    expect(generate).toHaveBeenCalledTimes(3);
    const charges = await db.query<{ usage_id: string; amount: string }>(
      `SELECT l.usage_record_id AS usage_id, l.amount_micros AS amount FROM billing.ledger_entries l
         JOIN model_access.usage_records u ON u.id=l.usage_record_id
         WHERE l.type = 'charge' AND u.conversation_id = $1`,
      [conversation.conversationId],
    );
    expect(charges.rows).toHaveLength(3);
    expect(new Set(charges.rows.map((row) => row.usage_id)).size).toBe(3);
    expect(charges.rows.every((row) => Number(row.amount) === -330)).toBe(true);
  } finally {
    receipts.mockRestore();
  }
}
