import { describe, expect, it, vi } from 'vitest';
import { TestClock } from '../../../platform/clock/clock.js';
import { loadConfig } from '../../../platform/config/config.js';
import type { Database } from '../../../platform/db/database.js';
import type { EnvelopeCrypto } from '../../../platform/crypto/envelope.js';
import type { EventBus } from '../../../platform/events/event-bus.js';
import type { JobQueue } from '../../../platform/jobs/job-queue.js';
import type { Logger } from '../../../platform/logging/logger.js';
import type { UserDataRegistry } from '../../../platform/deletion/user-data-registry.js';
import type { ChannelBridge } from './channel-bridge.js';
import {
  ChannelStore,
  OUTBOUND_DISPATCHING_MARKER,
  OUTBOUND_NEEDS_REVIEW_ERROR,
  type BindingRow,
  type OutboundRow,
} from './channel-store.js';
import type { ChannelsService } from './channels.service.js';
import { ChannelsWorker } from './channels.worker.js';
import type { QqRuntime } from './qq-runtime.js';
import type { WechatRuntime } from './wechat-runtime.js';
import type { WeiboRuntime } from './weibo-runtime.js';

interface MemOutbound extends OutboundRow {
  updated_at: Date;
  sent_at: Date | null;
}

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function makeBinding(id: string, userId: string, overrides: Partial<BindingRow> = {}): BindingRow {
  const now = new Date('2026-12-16T08:00:00.000Z');
  return {
    id,
    user_id: userId,
    channel: 'weibo',
    status: 'active',
    character_id: '0199f0a0-0000-7000-8000-000000000050',
    character_name: '测试角色',
    account_id: 'acc-1',
    account_name: '微博号',
    bot_id: 'bot-1',
    base_url: '',
    cursor: '',
    bot_token_sealed: null,
    weibo_app_id_sealed: Buffer.from('app'),
    weibo_app_secret_sealed: Buffer.from('sec'),
    context_token_sealed: Buffer.from('peer'),
    generation: 1,
    bound_at: now,
    last_event_at: now,
    last_poll_at: now,
    last_error: null,
    ...overrides,
  };
}

function makeRow(
  id: string,
  bindingId: string,
  userId: string,
  overrides: Partial<MemOutbound> = {},
): MemOutbound {
  const now = new Date('2026-12-16T08:00:00.000Z');
  return {
    id,
    binding_id: bindingId,
    user_id: userId,
    channel: 'weibo',
    chat_message_id: `msg-${id}`,
    text_sealed: Buffer.from(`hello-${id}`),
    status: 'pending',
    attempts: 0,
    next_attempt_at: now,
    last_error: null,
    updated_at: now,
    sent_at: null,
    ...overrides,
  };
}

/**
 * 面向真实 ChannelStore 的 SQL 解释型内存库：
 * - 真实实例化 ChannelStore，而不是手写 store 方法桩；
 * - 仅在真实 SQL 显式包含对应 WHERE 条件（如 o.attempts=$2、b.generation=$6、
 *   status='sending' AND attempts=$6、last_error<>$4）时才施加对应过滤，
 *   一旦生产 SQL 删除任一租约或防重发条件，用例立刻失败。
 */
function makeSqlBackedStore(initialRows: MemOutbound[], bindings: BindingRow[]) {
  const rows = new Map<string, MemOutbound>(initialRows.map((r) => [r.id, { ...r }]));
  const bindingMap = new Map<string, BindingRow>(bindings.map((b) => [b.id, { ...b }]));
  const queries: RecordedQuery[] = [];
  const failFinishIds = new Set<string>();
  let failIsOutboundCurrent = false;
  let touchEventCount = 0;

  const query = vi.fn(async (rawSql: string, params: unknown[] = []) => {
    const sql = normalizeSql(rawSql);
    queries.push({ sql, params: [...params] });

    // 1. bindingById
    if (sql.startsWith('SELECT ') && sql.includes('FROM channels.bindings WHERE id=$1')) {
      const b = bindingMap.get(String(params[0]));
      return { rows: b ? [{ ...b }] : [], rowCount: b ? 1 : 0 };
    }

    // 2. touchEvent
    if (sql.startsWith('UPDATE channels.bindings SET last_event_at=')) {
      const id = String(params[0]);
      const generation = Number(params[1]);
      const now = params[2] as Date;
      const b = bindingMap.get(id);
      if (
        b &&
        b.status === 'active' &&
        (!sql.includes('generation=$2') || b.generation === generation)
      ) {
        b.last_event_at = !b.last_event_at || now > b.last_event_at ? now : b.last_event_at;
        touchEventCount += 1;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // 3. claimOutbound
    if (
      sql.startsWith('UPDATE channels.outbound_messages o SET status=') &&
      sql.includes("status='sending'") &&
      sql.includes('FOR UPDATE SKIP LOCKED')
    ) {
      const now = params[0] as Date;
      const limit = Number(params[1]);
      const due = [...rows.values()]
        .filter(
          (r) =>
            (r.status === 'pending' || r.status === 'retry') &&
            r.next_attempt_at.getTime() <= now.getTime(),
        )
        .sort(
          (a, b) =>
            a.next_attempt_at.getTime() - b.next_attempt_at.getTime() || a.id.localeCompare(b.id),
        )
        .slice(0, limit);
      const claimed = due.map((r) => {
        r.status = 'sending';
        if (sql.includes('attempts=o.attempts+1')) r.attempts += 1;
        if (sql.includes('last_error=NULL')) r.last_error = null;
        r.updated_at = now;
        return { ...r };
      });
      return { rows: claimed, rowCount: claimed.length };
    }

    // 4. markOutboundDispatched
    if (sql.startsWith('UPDATE channels.outbound_messages o SET last_error=$5')) {
      const id = String(params[0]);
      const expectedAttempts = Number(params[1]);
      const bindingId = String(params[2]);
      const now = params[3] as Date;
      const marker = String(params[4]);
      const generation = Number(params[5]);
      const r = rows.get(id);
      const b = r ? bindingMap.get(r.binding_id) : undefined;
      if (!r) return { rows: [], rowCount: 0 };
      if (sql.includes("o.status='sending'") && r.status !== 'sending')
        return { rows: [], rowCount: 0 };
      if (sql.includes('o.attempts=$2') && r.attempts !== expectedAttempts)
        return { rows: [], rowCount: 0 };
      if (/EXISTS\s*\(\s*SELECT 1 FROM channels\.bindings b/.test(sql)) {
        if (!b || b.id !== bindingId) return { rows: [], rowCount: 0 };
        if (sql.includes("b.status='active'") && b.status !== 'active')
          return { rows: [], rowCount: 0 };
        if (sql.includes('b.generation=$6') && b.generation !== generation)
          return { rows: [], rowCount: 0 };
      }
      r.last_error = marker;
      r.updated_at = now;
      return { rows: [], rowCount: 1 };
    }

    // 5. finishOutbound
    if (sql.startsWith('UPDATE channels.outbound_messages SET status=$2')) {
      const id = String(params[0]);
      if (failFinishIds.has(id)) throw new Error(`synthetic DB write-back failure: ${id}`);
      const status = params[1] as OutboundRow['status'];
      const lastError = (params[2] as string | null) ?? null;
      const nextAttemptAt = (params[3] as Date | null) ?? null;
      const now = params[4] as Date;
      const expectedAttempts = (params[5] as number | null) ?? null;
      const r = rows.get(id);
      if (!r) return { rows: [], rowCount: 0 };
      const checksLease = sql.includes("status='sending' AND attempts=$6");
      if (
        checksLease &&
        expectedAttempts !== null &&
        (r.status !== 'sending' || r.attempts !== expectedAttempts)
      )
        return { rows: [], rowCount: 0 };
      r.status = status;
      r.last_error = lastError;
      if (nextAttemptAt) r.next_attempt_at = nextAttemptAt;
      if (status === 'sent') r.sent_at = now;
      r.updated_at = now;
      return { rows: [], rowCount: 1 };
    }

    // 6. isOutboundCurrent
    if (sql.startsWith('SELECT EXISTS (SELECT 1 FROM channels.outbound_messages o')) {
      if (failIsOutboundCurrent) throw new Error('synthetic DB error on isOutboundCurrent');
      const outboundId = String(params[0]);
      const bindingId = String(params[1]);
      const generation = Number(params[2]);
      const expectedAttempts = (params[3] as number | null) ?? null;
      const r = rows.get(outboundId);
      const b = r ? bindingMap.get(r.binding_id) : undefined;
      const ok = Boolean(
        r &&
        b &&
        b.id === bindingId &&
        (!sql.includes('b.generation=$3') || b.generation === generation) &&
        (!sql.includes("b.status='active'") || b.status === 'active') &&
        (!sql.includes("o.status='sending'") || r.status === 'sending') &&
        (!sql.includes('o.attempts=$4') ||
          expectedAttempts === null ||
          r.attempts === expectedAttempts),
      );
      return { rows: [{ current: ok }], rowCount: 1 };
    }

    // 7a. recoverStuckOutbound -> retried (sending, stale, undispatched, attempts < max)
    if (sql.startsWith("UPDATE channels.outbound_messages SET status='retry'")) {
      const before = params[0] as Date;
      const now = params[1] as Date;
      const maxAttempts = Number(params[2]);
      const marker = String(params[3]);
      let count = 0;
      for (const r of rows.values()) {
        if (r.status !== 'sending' || r.updated_at.getTime() >= before.getTime()) continue;
        if (sql.includes('last_error<>$4') && r.last_error === marker) continue;
        if (sql.includes('attempts<$3') && !(r.attempts < maxAttempts)) continue;
        r.status = 'retry';
        r.last_error = '发送前进程中断，自动重试';
        r.next_attempt_at = now;
        r.updated_at = now;
        count += 1;
      }
      return { rows: [], rowCount: count };
    }

    // 7b. recoverStuckOutbound -> failedBeforeDispatch (sending, stale, undispatched, attempts >= max)
    if (
      sql.startsWith("UPDATE channels.outbound_messages SET status='failed'") &&
      sql.includes('attempts>=$3')
    ) {
      const before = params[0] as Date;
      const now = params[1] as Date;
      const maxAttempts = Number(params[2]);
      const marker = String(params[3]);
      let count = 0;
      for (const r of rows.values()) {
        if (r.status !== 'sending' || r.updated_at.getTime() >= before.getTime()) continue;
        if (sql.includes('last_error<>$4') && r.last_error === marker) continue;
        if (!(r.attempts >= maxAttempts)) continue;
        r.status = 'failed';
        r.last_error = '发送前多次中断，已停止重试';
        r.updated_at = now;
        count += 1;
      }
      return { rows: [], rowCount: count };
    }

    // 7c. recoverStuckOutbound -> needsReview (sending, stale, last_error=$4)
    if (
      sql.startsWith("UPDATE channels.outbound_messages SET status='failed'") &&
      sql.includes('last_error=$3')
    ) {
      const before = params[0] as Date;
      const now = params[1] as Date;
      const reviewError = String(params[2]);
      const marker = String(params[3]);
      let count = 0;
      for (const r of rows.values()) {
        if (r.status !== 'sending' || r.updated_at.getTime() >= before.getTime()) continue;
        if (sql.includes('last_error=$4') && r.last_error !== marker) continue;
        r.status = 'failed';
        r.last_error = reviewError;
        r.updated_at = now;
        count += 1;
      }
      return { rows: [], rowCount: count };
    }

    throw new Error(`未预期的 ChannelStore SQL: ${sql}`);
  });

  const store = new ChannelStore({ query } as unknown as Database);

  return {
    store,
    rows,
    bindingMap,
    queries,
    failFinishIds,
    setFailIsOutboundCurrent: (v: boolean) => {
      failIsOutboundCurrent = v;
    },
    getTouchEventCount: () => touchEventCount,
  };
}

function makeHarness(initialRows: MemOutbound[], bindings: BindingRow[]) {
  const clock = new TestClock('2026-12-16T08:00:00.000Z');
  const db = makeSqlBackedStore(initialRows, bindings);

  const sentIds: string[] = [];
  const failWeiboIds = new Set<string>();
  let onWeiboReplyPeer: ((binding: BindingRow) => void) | null = null;
  let onWeiboSend: ((outboundId: string) => void) | null = null;
  const weibo = {
    send: vi.fn(
      async (_bindingId: string, _peer: string, _text: string, _gen: number, messageId: string) => {
        const outboundId = messageId.replace(/^out-/, '');
        onWeiboSend?.(outboundId);
        if (failWeiboIds.has(outboundId)) throw new Error(`weibo send failure: ${outboundId}`);
        sentIds.push(outboundId);
        return true;
      },
    ),
  } as unknown as WeiboRuntime;

  const qqSentIds: string[] = [];
  let qqSendResult: 'sent' | 'no_window' | 'not_ready' = 'sent';
  const qq = {
    send: vi.fn(async (_binding: BindingRow, outboundId: string, _text: string) => {
      if (qqSendResult === 'sent') qqSentIds.push(outboundId);
      return qqSendResult;
    }),
  } as unknown as QqRuntime;

  const channels = {
    weiboReplyPeer: vi.fn(async (binding: BindingRow) => {
      onWeiboReplyPeer?.(binding);
      return 'peer-uid-1';
    }),
    wechatSecret: vi.fn(async () => ({
      botToken: 'wx-bot-token',
      contextToken: 'wx-context-token',
    })),
  } as unknown as ChannelsService;

  const crypto = {
    open: vi.fn(async (_u: string, _aad: string, buf: Buffer) => buf),
  } as unknown as EnvelopeCrypto;

  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://weiban:test@127.0.0.1:5432/weiban_test',
    CHANNEL_WEIBO_ENABLED: '1',
    CHANNEL_WEIBO_PUBLIC_ACCESS: '1',
    CHANNEL_QQ_ENABLED: '1',
    CHANNEL_QQ_PUBLIC_ACCESS: '1',
    CHANNEL_WECHAT_ENABLED: '1',
    CHANNEL_WECHAT_PUBLIC_ACCESS: '1',
  });

  const logger = {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  } as unknown as Logger;

  const worker = new ChannelsWorker(
    db.store,
    channels,
    {} as ChannelBridge,
    {} as WechatRuntime,
    weibo,
    qq,
    config,
    clock,
    logger,
    crypto,
    {} as JobQueue,
    {} as EventBus,
    {} as UserDataRegistry,
  );

  const deliverDue = () => (worker as unknown as { deliverDue(): Promise<void> }).deliverDue();

  return {
    clock,
    ...db,
    weibo,
    qq,
    sentIds,
    qqSentIds,
    failWeiboIds,
    logger,
    deliverDue,
    setOnWeiboReplyPeer: (fn: ((binding: BindingRow) => void) | null) => {
      onWeiboReplyPeer = fn;
    },
    setOnWeiboSend: (fn: ((outboundId: string) => void) | null) => {
      onWeiboSend = fn;
    },
    setQqSendResult: (result: 'sent' | 'no_window' | 'not_ready') => {
      qqSendResult = result;
    },
  };
}

describe('ChannelsWorker 出站中断恢复、租约防重发与批次隔离（S02）', () => {
  const userId = '0199f0a0-0000-7000-8000-000000000001';
  const bindingId = '0199f0a0-0000-7000-8000-000000000010';
  const qqBindingId = '0199f0a0-0000-7000-8000-000000000011';
  const wechatBindingId = '0199f0a0-0000-7000-8000-000000000012';

  it('真实 ChannelStore SQL 与参数约束：claim / dispatch / finish / current / recover 严格校对租约与派发标记', async () => {
    const now = new Date('2026-12-16T08:05:00.000Z');
    const before = new Date('2026-12-16T08:03:00.000Z');
    const staleAt = new Date('2026-12-16T08:00:00.000Z');
    const freshAt = new Date('2026-12-16T08:04:30.000Z');

    const db = makeSqlBackedStore(
      [
        makeRow('r-pending', bindingId, userId, { status: 'pending', attempts: 0 }),
        makeRow('r-stale-retry', bindingId, userId, {
          status: 'sending',
          attempts: 2,
          last_error: null,
          updated_at: staleAt,
        }),
        makeRow('r-stale-max', bindingId, userId, {
          status: 'sending',
          attempts: 5,
          last_error: null,
          updated_at: staleAt,
        }),
        makeRow('r-stale-dispatched', bindingId, userId, {
          status: 'sending',
          attempts: 1,
          last_error: OUTBOUND_DISPATCHING_MARKER,
          updated_at: staleAt,
        }),
        makeRow('r-fresh-sending', bindingId, userId, {
          status: 'sending',
          attempts: 1,
          last_error: null,
          updated_at: freshAt,
        }),
      ],
      [makeBinding(bindingId, userId, { generation: 2 })],
    );

    // 1. recoverStuckOutbound 三条互斥 UPDATE 精准分流
    const summary = await db.store.recoverStuckOutbound(before, now, 5);
    expect(summary).toEqual({ retried: 1, failed: 1, needsReview: 1 });
    expect(db.rows.get('r-stale-retry')).toMatchObject({ status: 'retry', attempts: 2 });
    expect(db.rows.get('r-stale-max')).toMatchObject({ status: 'failed', attempts: 5 });
    expect(db.rows.get('r-stale-dispatched')).toMatchObject({
      status: 'failed',
      attempts: 1,
      last_error: OUTBOUND_NEEDS_REVIEW_ERROR,
    });
    expect(db.rows.get('r-fresh-sending')).toMatchObject({ status: 'sending', attempts: 1 });

    // 2. claimOutbound 原子领取 pending + retry，递增 attempts 并清空 last_error
    const claimed = await db.store.claimOutbound(10, now);
    expect(claimed.map((r) => [r.id, r.attempts, r.status, r.last_error])).toEqual([
      ['r-pending', 1, 'sending', null],
      ['r-stale-retry', 3, 'sending', null],
    ]);

    // 3. markOutboundDispatched 拒绝旧租约 attempts 或旧代次 generation
    expect(await db.store.markOutboundDispatched('r-pending', 99, bindingId, 2, now)).toBe(false);
    expect(await db.store.markOutboundDispatched('r-pending', 1, bindingId, 1, now)).toBe(false);
    expect(await db.store.markOutboundDispatched('r-pending', 1, bindingId, 2, now)).toBe(true);
    expect(db.rows.get('r-pending')?.last_error).toBe(OUTBOUND_DISPATCHING_MARKER);

    // 4. isOutboundCurrent 校验 generation 与 expectedAttempts
    expect(await db.store.isOutboundCurrent('r-pending', bindingId, 1, 1)).toBe(false);
    expect(await db.store.isOutboundCurrent('r-pending', bindingId, 2, 2)).toBe(false);
    expect(await db.store.isOutboundCurrent('r-pending', bindingId, 2, 1)).toBe(true);

    // 5. finishOutbound 校验 expectedAttempts，拒绝旧版本迟到写回
    expect(
      await db.store.finishOutbound('r-pending', { status: 'sent', now, expectedAttempts: 99 }),
    ).toBe(false);
    expect(db.rows.get('r-pending')?.status).toBe('sending');
    expect(
      await db.store.finishOutbound('r-pending', { status: 'sent', now, expectedAttempts: 1 }),
    ).toBe(true);
    expect(db.rows.get('r-pending')?.status).toBe('sent');

    // 6. 校验真实 SQL 子句与关键绑定参数
    const dispatchQuery = db.queries.find((q) =>
      q.sql.includes('UPDATE channels.outbound_messages o SET last_error=$5'),
    );
    expect(dispatchQuery?.sql).toContain("o.status='sending' AND o.attempts=$2");
    expect(dispatchQuery?.sql).toContain("b.status='active' AND b.generation=$6");
    expect(dispatchQuery?.params[4]).toBe(OUTBOUND_DISPATCHING_MARKER);

    const finishQuery = db.queries.find((q) =>
      q.sql.includes('UPDATE channels.outbound_messages SET status=$2'),
    );
    expect(finishQuery?.sql).toContain("($6::int IS NULL OR (status='sending' AND attempts=$6))");
  });

  it('场景 1（领取后、发送前中断）：超租约后自动退回 retry 并完成一次唯一投递', async () => {
    const staleAt = new Date('2026-12-16T07:55:00.000Z');
    const row = makeRow('out-1', bindingId, userId, {
      status: 'sending',
      attempts: 1,
      last_error: null,
      updated_at: staleAt,
    });
    const h = makeHarness([row], [makeBinding(bindingId, userId)]);

    await h.deliverDue();

    expect(h.sentIds).toEqual(['out-1']);
    expect(h.rows.get('out-1')).toMatchObject({
      status: 'sent',
      attempts: 2,
    });
    expect(h.getTouchEventCount()).toBe(1);
  });

  it('场景 2（微博发送后写回 sent 失败）：绝不退回 retry 重复外发，超租约后转待核失败', async () => {
    const row = makeRow('out-2', bindingId, userId);
    const h = makeHarness([row], [makeBinding(bindingId, userId)]);
    h.failFinishIds.add('out-2');

    await h.deliverDue();

    expect(h.sentIds).toEqual(['out-2']);
    expect(h.rows.get('out-2')).toMatchObject({
      status: 'sending',
      attempts: 1,
      last_error: OUTBOUND_DISPATCHING_MARKER,
    });

    h.failFinishIds.clear();
    h.clock.advance(121_000);
    await h.deliverDue();

    expect(h.sentIds).toEqual(['out-2']);
    expect(h.rows.get('out-2')).toMatchObject({
      status: 'failed',
      attempts: 1,
      last_error: OUTBOUND_NEEDS_REVIEW_ERROR,
    });
  });

  it('场景 3（retryOrFail 写回异常）：单条写回失败被隔离，不截断同批其余 sending 行的投递', async () => {
    const r1 = makeRow('out-a', bindingId, userId);
    const r2 = makeRow('out-b', bindingId, userId);
    const r3 = makeRow('out-c', bindingId, userId);
    const h = makeHarness([r1, r2, r3], [makeBinding(bindingId, userId)]);
    h.failWeiboIds.add('out-a');
    h.failFinishIds.add('out-a');

    await h.deliverDue();

    expect(h.sentIds).toEqual(['out-b', 'out-c']);
    expect(h.rows.get('out-b')?.status).toBe('sent');
    expect(h.rows.get('out-c')?.status).toBe('sent');
    expect(h.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ outboundId: 'out-a' }),
      '渠道出站失败回写异常，已隔离同批其余记录',
    );
  });

  it('场景 4（端到端 ChannelsWorker 租约拦截）：发送前重绑取消外发，发送中遭接管拒绝迟到写回', async () => {
    // 4A：读取绑定（generation=1）后、派发前并发重绑（generation 升至 2）→ 绝不调用外部发送
    const rebindRow = makeRow('out-rebind', bindingId, userId);
    const h1 = makeHarness([rebindRow], [makeBinding(bindingId, userId, { generation: 1 })]);
    h1.setOnWeiboReplyPeer(() => {
      h1.bindingMap.get(bindingId)!.generation = 2;
    });

    await h1.deliverDue();

    expect(h1.weibo.send).not.toHaveBeenCalled();
    expect(h1.sentIds).toEqual([]);
    expect(h1.rows.get('out-rebind')?.last_error).not.toBe(OUTBOUND_DISPATCHING_MARKER);

    // 4B：外部发送进行中，库里该行已被重绑/解绑改为 skipped → 迟到 markSentSafely 被 expectedAttempts 拒绝
    const lateRow = makeRow('out-late', bindingId, userId);
    const h2 = makeHarness([lateRow], [makeBinding(bindingId, userId, { generation: 1 })]);
    h2.setOnWeiboSend((id) => {
      const target = h2.rows.get(id)!;
      target.status = 'skipped';
      target.last_error = '绑定已更新';
    });

    await h2.deliverDue();

    expect(h2.sentIds).toEqual(['out-late']);
    expect(h2.rows.get('out-late')).toMatchObject({
      status: 'skipped',
      last_error: '绑定已更新',
    });
    expect(h2.getTouchEventCount()).toBe(0);
    expect(h2.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ outboundId: 'out-late', attempts: 1 }),
      '渠道出站迟到回写被租约版本拒绝',
    );
  });

  it('场景 5（QQ 分支 B2 回归）：qq.send 返回 sent 后绕过无保护 DB 读，写回异常绝不打回 retry 重发', async () => {
    const qqBinding = makeBinding(qqBindingId, userId, {
      channel: 'qq',
      account_id: 'qq-openid-1',
    });
    const row = makeRow('out-qq-sent', qqBindingId, userId, { channel: 'qq' });
    const h = makeHarness([row], [qqBinding]);
    h.setQqSendResult('sent');
    // 若代码在 sent 后仍误调 isOutboundCurrent，将立即抛错并试图打回 retry；同时模拟 finishOutbound 瞬时故障
    h.setFailIsOutboundCurrent(true);
    h.failFinishIds.add('out-qq-sent');

    await h.deliverDue();

    expect(h.qq.send).toHaveBeenCalledTimes(1);
    expect(h.qqSentIds).toEqual(['out-qq-sent']);
    // 绝未执行无保护的 isOutboundCurrent 查询
    expect(
      h.queries.filter((q) =>
        q.sql.includes('SELECT EXISTS (SELECT 1 FROM channels.outbound_messages'),
      ),
    ).toHaveLength(0);
    // 停留在 sending + __dispatched__，严禁被外层 catch 打回 retry
    expect(h.rows.get('out-qq-sent')).toMatchObject({
      status: 'sending',
      attempts: 1,
      last_error: OUTBOUND_DISPATCHING_MARKER,
    });
    expect(h.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ outboundId: 'out-qq-sent', attempts: 1 }),
      '渠道消息已发出但回写 sent 失败，保留待核状态防止重复外发',
    );

    // 租约超期且 DB 恢复后，安全转待核 failed，绝不重发
    h.failFinishIds.clear();
    h.setFailIsOutboundCurrent(false);
    h.clock.advance(121_000);
    await h.deliverDue();

    expect(h.qq.send).toHaveBeenCalledTimes(1);
    expect(h.rows.get('out-qq-sent')).toMatchObject({
      status: 'failed',
      attempts: 1,
      last_error: OUTBOUND_NEEDS_REVIEW_ERROR,
    });
  });

  it('场景 6（微信分支防重发）：iLink sendmessage 提交成功后写回 sent 失败，绝不打回 retry 重复外发', async () => {
    const wechatBinding = makeBinding(wechatBindingId, userId, {
      channel: 'wechat',
      account_id: 'wx-user-1',
      base_url: 'https://ilinkai.weixin.qq.com',
      bot_token_sealed: Buffer.from('wx-token'),
    });
    const row = makeRow('out-wx-sent', wechatBindingId, userId, { channel: 'wechat' });
    const h = makeHarness([row], [wechatBinding]);
    h.failFinishIds.add('out-wx-sent');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ ret: 0, message_id: 'ilink-msg-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    try {
      await h.deliverDue();

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
        'https://ilinkai.weixin.qq.com/ilink/bot/sendmessage',
      );
      expect(h.rows.get('out-wx-sent')).toMatchObject({
        status: 'sending',
        attempts: 1,
        last_error: OUTBOUND_DISPATCHING_MARKER,
      });
      expect(h.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ outboundId: 'out-wx-sent', attempts: 1 }),
        '渠道消息已发出但回写 sent 失败，保留待核状态防止重复外发',
      );

      // 租约超期且 DB 恢复后，转待核失败，绝不再次调用 iLink sendmessage
      h.failFinishIds.clear();
      h.clock.advance(121_000);
      await h.deliverDue();

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(h.rows.get('out-wx-sent')).toMatchObject({
        status: 'failed',
        attempts: 1,
        last_error: OUTBOUND_NEEDS_REVIEW_ERROR,
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
