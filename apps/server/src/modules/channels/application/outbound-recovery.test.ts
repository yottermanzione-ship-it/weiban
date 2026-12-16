import { describe, expect, it, vi } from 'vitest';
import { TestClock } from '../../../platform/clock/clock.js';
import { loadConfig } from '../../../platform/config/config.js';
import type { EnvelopeCrypto } from '../../../platform/crypto/envelope.js';
import type { EventBus } from '../../../platform/events/event-bus.js';
import type { JobQueue } from '../../../platform/jobs/job-queue.js';
import type { Logger } from '../../../platform/logging/logger.js';
import type { UserDataRegistry } from '../../../platform/deletion/user-data-registry.js';
import type { ChannelBridge } from './channel-bridge.js';
import {
  OUTBOUND_DISPATCHING_MARKER,
  OUTBOUND_NEEDS_REVIEW_ERROR,
  type BindingRow,
  type ChannelStore,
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

function makeBinding(id: string, userId: string, generation = 1): BindingRow {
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
    generation,
    bound_at: now,
    last_event_at: now,
    last_poll_at: now,
    last_error: null,
  };
}

function makeHarness(initialRows: MemOutbound[], bindings: BindingRow[]) {
  const clock = new TestClock('2026-12-16T08:00:00.000Z');
  const rows = new Map<string, MemOutbound>(initialRows.map((r) => [r.id, { ...r }]));
  const bindingMap = new Map<string, BindingRow>(bindings.map((b) => [b.id, { ...b }]));
  const failFinishIds = new Set<string>();

  const store = {
    bindingById: vi.fn(async (id: string) => {
      const b = bindingMap.get(id);
      return b ? { ...b } : null;
    }),
    claimOutbound: vi.fn(async (limit: number, now: Date) => {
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
      return due.map((r) => {
        r.status = 'sending';
        r.attempts += 1;
        r.last_error = null;
        r.updated_at = now;
        return { ...r };
      });
    }),
    markOutboundDispatched: vi.fn(
      async (
        id: string,
        expectedAttempts: number,
        bindingId: string,
        generation: number,
        now: Date,
      ) => {
        const r = rows.get(id);
        const b = bindingMap.get(bindingId);
        if (
          !r ||
          !b ||
          r.status !== 'sending' ||
          r.attempts !== expectedAttempts ||
          r.binding_id !== bindingId ||
          b.status !== 'active' ||
          b.generation !== generation
        )
          return false;
        r.last_error = OUTBOUND_DISPATCHING_MARKER;
        r.updated_at = now;
        return true;
      },
    ),
    finishOutbound: vi.fn(
      async (
        id: string,
        patch: {
          status: OutboundRow['status'];
          lastError?: string | null;
          nextAttemptAt?: Date;
          now: Date;
          expectedAttempts?: number;
        },
      ) => {
        if (failFinishIds.has(id)) throw new Error(`synthetic DB write-back failure: ${id}`);
        const r = rows.get(id);
        if (!r) return false;
        if (
          patch.expectedAttempts !== undefined &&
          (r.status !== 'sending' || r.attempts !== patch.expectedAttempts)
        )
          return false;
        r.status = patch.status;
        r.last_error = patch.lastError?.slice(0, 200) ?? null;
        if (patch.nextAttemptAt) r.next_attempt_at = patch.nextAttemptAt;
        if (patch.status === 'sent') r.sent_at = patch.now;
        r.updated_at = patch.now;
        return true;
      },
    ),
    recoverStuckOutbound: vi.fn(async (before: Date, now: Date, maxAttempts = 5) => {
      let retried = 0;
      let failed = 0;
      let needsReview = 0;
      for (const r of rows.values()) {
        if (r.status !== 'sending' || r.updated_at.getTime() >= before.getTime()) continue;
        if (r.last_error === OUTBOUND_DISPATCHING_MARKER) {
          r.status = 'failed';
          r.last_error = OUTBOUND_NEEDS_REVIEW_ERROR;
          r.updated_at = now;
          needsReview++;
        } else if (r.attempts < maxAttempts) {
          r.status = 'retry';
          r.last_error = '发送前进程中断，自动重试';
          r.next_attempt_at = now;
          r.updated_at = now;
          retried++;
        } else {
          r.status = 'failed';
          r.last_error = '发送前多次中断，已停止重试';
          r.updated_at = now;
          failed++;
        }
      }
      return { retried, failed, needsReview };
    }),
    touchEvent: vi.fn(async () => undefined),
    expireStaleAttempts: vi.fn(async () => undefined),
    pruneHistory: vi.fn(async () => undefined),
  } as unknown as ChannelStore;

  const sentIds: string[] = [];
  const failWeiboIds = new Set<string>();
  const weibo = {
    send: vi.fn(
      async (_bindingId: string, _peer: string, _text: string, _gen: number, messageId: string) => {
        const outboundId = messageId.replace(/^out-/, '');
        if (failWeiboIds.has(outboundId)) throw new Error(`weibo send failure: ${outboundId}`);
        sentIds.push(outboundId);
        return true;
      },
    ),
  } as unknown as WeiboRuntime;

  const channels = {
    weiboReplyPeer: vi.fn(async () => 'peer-uid-1'),
  } as unknown as ChannelsService;

  const crypto = {
    open: vi.fn(async (_u: string, _aad: string, buf: Buffer) => buf),
  } as unknown as EnvelopeCrypto;

  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://weiban:test@127.0.0.1:5432/weiban_test',
    CHANNEL_WEIBO_ENABLED: '1',
    CHANNEL_WEIBO_PUBLIC_ACCESS: '1',
  });

  const logger = {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  } as unknown as Logger;

  const worker = new ChannelsWorker(
    store,
    channels,
    {} as ChannelBridge,
    {} as WechatRuntime,
    weibo,
    {} as QqRuntime,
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
    rows,
    bindingMap,
    store,
    weibo,
    sentIds,
    failFinishIds,
    failWeiboIds,
    logger,
    deliverDue,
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

describe('ChannelsWorker 出站中断恢复、租约防重发与批次隔离（S02）', () => {
  const userId = '0199f0a0-0000-7000-8000-000000000001';
  const bindingId = '0199f0a0-0000-7000-8000-000000000010';

  it('场景 1（领取后、发送前中断）：超租约后自动退回 retry 并完成一次唯一投递', async () => {
    const staleAt = new Date('2026-12-16T07:55:00.000Z');
    // 模拟上次进程刚 claimOutbound（status=sending, attempts=1, last_error=null）即崩溃，尚未派发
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
  });

  it('场景 2（发送后、写回前中断 / 写回 sent 失败）：绝不退回 retry 重复外发，超租约后转待核失败', async () => {
    const row = makeRow('out-2', bindingId, userId);
    const h = makeHarness([row], [makeBinding(bindingId, userId)]);
    // 外部发送成功，但随后的 finishOutbound(sent) 抛 DB 异常
    h.failFinishIds.add('out-2');

    await h.deliverDue();

    expect(h.sentIds).toEqual(['out-2']);
    // 停在 sending + __dispatched__，绝没有被 catch 转回 retry
    expect(h.rows.get('out-2')).toMatchObject({
      status: 'sending',
      attempts: 1,
      last_error: OUTBOUND_DISPATCHING_MARKER,
    });

    // DB 恢复且租约超期（>2 分钟），下一轮 deliverDue 将其安全标为待核 failed，不重发！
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
    h.failFinishIds.add('out-a'); // 连 retryOrFail 写回也抛错

    await h.deliverDue();

    expect(h.sentIds).toEqual(['out-b', 'out-c']);
    expect(h.rows.get('out-b')?.status).toBe('sent');
    expect(h.rows.get('out-c')?.status).toBe('sent');
    expect(h.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ outboundId: 'out-a' }),
      '渠道出站失败回写异常，已隔离同批其余记录',
    );
  });

  it('租约版本防迟到写回与重绑拦截：旧版本不能发送也不能覆盖新状态', async () => {
    const row = makeRow('out-4', bindingId, userId, {
      status: 'sending',
      attempts: 2,
      last_error: null,
    });
    const h = makeHarness([row], [makeBinding(bindingId, userId, 2)]);

    // 旧代次（generation=1）或旧租约版本（attempts=1）都被 markOutboundDispatched 原子拒绝
    expect(await h.store.markOutboundDispatched('out-4', 1, bindingId, 2, h.clock.now())).toBe(
      false,
    );
    expect(await h.store.markOutboundDispatched('out-4', 2, bindingId, 1, h.clock.now())).toBe(
      false,
    );

    // 旧租约迟到回写（expectedAttempts=1）无法覆盖当前 attempts=2 的行
    expect(
      await h.store.finishOutbound('out-4', {
        status: 'sent',
        now: h.clock.now(),
        expectedAttempts: 1,
      }),
    ).toBe(false);
    expect(h.rows.get('out-4')?.status).toBe('sending');

    // 匹配租约版本（attempts=2, generation=2）正常派发并写回
    expect(await h.store.markOutboundDispatched('out-4', 2, bindingId, 2, h.clock.now())).toBe(
      true,
    );
    expect(
      await h.store.finishOutbound('out-4', {
        status: 'sent',
        now: h.clock.now(),
        expectedAttempts: 2,
      }),
    ).toBe(true);
    expect(h.rows.get('out-4')?.status).toBe('sent');
  });
});
