import { describe, expect, it, vi } from 'vitest';
import type { IdentityMembershipReadPort } from '@weiban/contracts';
import { TestClock } from '../../../platform/clock/clock.js';
import { loadConfig } from '../../../platform/config/config.js';
import type { Database } from '../../../platform/db/database.js';
import type { Logger } from '../../../platform/logging/logger.js';
import type { ChannelBridge } from './channel-bridge.js';
import { ChannelStore, type BindingRow } from './channel-store.js';
import type { ChannelsService } from './channels.service.js';
import { WechatRuntime } from './wechat-runtime.js';
import { WeiboRuntime } from './weibo-runtime.js';

function uid(n: number): string {
  return `0199f0a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

function makeBinding(n: number, channel: 'weibo' | 'wechat', generation = 1): BindingRow {
  const now = new Date('2026-12-16T08:00:00.000Z');
  return {
    id: uid(n),
    user_id: uid(10_000 + n),
    channel,
    status: 'active',
    character_id: uid(20_000 + n),
    character_name: `角色${n}`,
    account_id: `acc-${n}`,
    account_name: `账号${n}`,
    bot_id: `bot-${n}`,
    base_url: 'https://ilinkai.weixin.qq.com',
    cursor: '',
    bot_token_sealed: channel === 'wechat' ? Buffer.from(`tok-${n}`) : null,
    weibo_app_id_sealed: channel === 'weibo' ? Buffer.from(`app-${n}`) : null,
    weibo_app_secret_sealed: channel === 'weibo' ? Buffer.from(`sec-${n}`) : null,
    context_token_sealed: null,
    generation,
    bound_at: now,
    last_event_at: now,
    last_poll_at: now,
    last_error: null,
  };
}

function makePaginatedStore(rowsProvider: () => BindingRow[], failOnPage?: () => number | null) {
  let pageCall = 0;
  const db = {
    query: vi.fn(async (_sql: string, params: unknown[]) => {
      pageCall++;
      const failPage = failOnPage?.() ?? null;
      if (failPage !== null && pageCall === failPage) {
        throw new Error(`synthetic DB error on page ${pageCall}`);
      }
      const channel = String(params[0]);
      const limit = Number(params[1]);
      const afterId = params[2] ? String(params[2]) : null;
      const filtered = rowsProvider()
        .filter(
          (r) => r.channel === channel && r.status === 'active' && (!afterId || r.id > afterId),
        )
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, limit);
      return { rows: filtered, rowCount: filtered.length };
    }),
  } as unknown as Database;

  const store = new ChannelStore(db);
  return {
    store,
    resetPageCalls: () => {
      pageCall = 0;
    },
    getPageCalls: () => pageCall,
  };
}

describe('WeiboRuntime / WechatRuntime 活跃绑定分页对齐与 DB 读错不断连（S06）', () => {
  it.each([199, 200, 201])(
    'ChannelStore.allActiveBindings 与 WeiboRuntime 对 %i 条活跃绑定完整拉全、零误关连接',
    async (total) => {
      const bindings = Array.from({ length: total }, (_, i) => makeBinding(i + 1, 'weibo'));
      const { store, resetPageCalls, getPageCalls } = makePaginatedStore(() => bindings);
      const config = loadConfig({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgres://weiban:test@127.0.0.1:5432/weiban_test',
        CHANNEL_WEIBO_ENABLED: '1',
        CHANNEL_WEIBO_PUBLIC_ACCESS: '1',
      });
      const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as unknown as Logger;
      const runtime = new WeiboRuntime(
        store,
        {} as ChannelsService,
        {} as ChannelBridge,
        config,
        new TestClock('2026-12-16T08:00:00.000Z'),
        logger,
      );
      // 阻止真正发起外网换 token / WSS 连接，只测连接表生命周期与关闭行为
      vi.spyOn(runtime as unknown as { open(): Promise<void> }, 'open').mockResolvedValue(
        undefined,
      );
      const closeSpy = vi.spyOn(runtime as unknown as { close(): void }, 'close');

      await runtime.reconcile();
      const connections = (runtime as unknown as { connections: Map<string, unknown> }).connections;
      expect(connections.size).toBe(total);
      expect(closeSpy).not.toHaveBeenCalled();
      expect(getPageCalls()).toBe(total < 200 ? 1 : 2);

      // 二次对齐依旧保持全部连接，不误关第 201 条
      resetPageCalls();
      await runtime.reconcile();
      expect(connections.size).toBe(total);
      expect(closeSpy).not.toHaveBeenCalled();
      await runtime.onApplicationShutdown();
    },
  );

  it('WeiboRuntime 第 1 页或第 2 页读取抛错时保留上次全部活跃连接不变，恢复后正常关掉真正解绑的项', async () => {
    let bindings = Array.from({ length: 201 }, (_, i) => makeBinding(i + 1, 'weibo'));
    let failPage: number | null = null;
    const { store, resetPageCalls } = makePaginatedStore(
      () => bindings,
      () => failPage,
    );
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://weiban:test@127.0.0.1:5432/weiban_test',
      CHANNEL_WEIBO_ENABLED: '1',
      CHANNEL_WEIBO_PUBLIC_ACCESS: '1',
    });
    const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as unknown as Logger;
    const runtime = new WeiboRuntime(
      store,
      {} as ChannelsService,
      {} as ChannelBridge,
      config,
      new TestClock('2026-12-16T08:00:00.000Z'),
      logger,
    );
    vi.spyOn(runtime as unknown as { open(): Promise<void> }, 'open').mockResolvedValue(undefined);
    const closeSpy = vi.spyOn(runtime as unknown as { close(): void }, 'close');

    await runtime.reconcile();
    const connections = (runtime as unknown as { connections: Map<string, unknown> }).connections;
    expect(connections.size).toBe(201);

    // 故障 1：第 1 页抛错 -> 0 个连接被关闭
    failPage = 1;
    resetPageCalls();
    await runtime.reconcile();
    expect(connections.size).toBe(201);
    expect(closeSpy).not.toHaveBeenCalled();

    // 故障 2：第 2 页抛错（第 1 页已读出 200 条）-> 严禁按截断子集关掉第 201 条！
    failPage = 2;
    resetPageCalls();
    await runtime.reconcile();
    expect(connections.size).toBe(201);
    expect(closeSpy).not.toHaveBeenCalled();

    // DB 恢复且第 201 条真实解绑 -> 仅关闭被解绑的 1 条，其余 200 条保持不变
    failPage = null;
    bindings = bindings.slice(0, 200);
    resetPageCalls();
    await runtime.reconcile();
    expect(connections.size).toBe(200);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(connections.has(uid(201))).toBe(false);
    await runtime.onApplicationShutdown();
  });

  it('WechatRuntime 201 条活跃绑定完整分页对齐且第 2 页读错时不停止任何已有循环', async () => {
    const bindings = Array.from({ length: 201 }, (_, i) => makeBinding(i + 1, 'wechat'));
    let failPage: number | null = null;
    const { store, resetPageCalls } = makePaginatedStore(
      () => bindings,
      () => failPage,
    );
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://weiban:test@127.0.0.1:5432/weiban_test',
      CHANNEL_WECHAT_ENABLED: '1',
      CHANNEL_WECHAT_PUBLIC_ACCESS: '1',
    });
    const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as unknown as Logger;
    const fakeLockClient = {
      query: vi.fn(async () => ({ rows: [{ locked: true }] })),
      on: vi.fn(),
      removeListener: vi.fn(),
      release: vi.fn(),
    };
    const db = {
      pool: { connect: vi.fn(async () => fakeLockClient) },
    } as unknown as Database;

    const runtime = new WechatRuntime(
      db,
      store,
      {} as ChannelsService,
      {} as ChannelBridge,
      config,
      new TestClock('2026-12-16T08:00:00.000Z'),
      logger,
      {} as IdentityMembershipReadPort,
    );
    // 挂起 runLoop，验证 reconcile 维护的 loops 集合
    vi.spyOn(runtime as unknown as { runLoop(): Promise<void> }, 'runLoop').mockImplementation(
      () => new Promise(() => undefined),
    );

    await runtime.reconcile();
    const loops = (runtime as unknown as { loops: Map<string, { stop: boolean }> }).loops;
    expect(loops.size).toBe(201);
    expect(loops.has(uid(201))).toBe(true);

    // 第 2 页抛错：保留全部 201 个循环，无任何循环被置 stop
    failPage = 2;
    resetPageCalls();
    await runtime.reconcile();
    expect(loops.size).toBe(201);
    expect([...loops.values()].every((s) => !s.stop)).toBe(true);

    await runtime.onApplicationShutdown();
  });
});
