import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import type { ContactsReadPort, MediaReadPort, SyncPort } from '@weiban/contracts';
import { TestClock } from '../../../platform/clock/clock.js';
import type { Database } from '../../../platform/db/database.js';
import type { EnvelopeCrypto } from '../../../platform/crypto/envelope.js';
import type { EventBus } from '../../../platform/events/event-bus.js';
import type { Outbox } from '../../../platform/events/outbox.js';
import type { UserDataRegistry } from '../../../platform/deletion/user-data-registry.js';
import type { CharacterPurgeRegistry } from '../../../platform/deletion/character-purge-registry.js';
import { comments, likes, postMedia } from '../infra/db/schema.js';
import { MomentsService } from './moments.js';

const USER_ID = '0199f0a0-0000-7000-8000-000000000001';
const CHAR_ID = '0199f0a0-0000-7000-8000-000000000002';

interface FakePost {
  id: string;
  ownerUserId: string;
  authorKind: 'user' | 'character';
  authorCharacterId: string | null;
  textCiphertext: Buffer;
  link: null;
  visibilityKind: string | null;
  sourceKind: string | null;
  sourceId: string | null;
  forwardedPublic: boolean;
  createKey: string;
  createdAt: Date;
}

interface FakeLike {
  postId: string;
  actorKind: 'character';
  actorRefId: string;
  createdAt: Date;
}

interface FakeComment {
  id: string;
  postId: string;
  authorKind: 'character';
  authorRefId: string;
  replyToCommentId: null;
  replyToKind: null;
  replyToRefId: null;
  textCiphertext: Buffer;
  mentionsUser: boolean;
  createKey: string;
  createdAt: Date;
}

interface FakeMedia {
  postId: string;
  position: number;
  mediaId: string;
}

function uid(n: number): string {
  return `0199f0a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

/**
 * 内存 SQL 替身：
 * - 用真实 Drizzle PgDialect 解析 listNotifications 生成的 WHERE 与 ORDER BY；
 * - 校验 SQL 必须采用严格 `<` + `COLLATE "C"` 复合游标（绝不退化为 `<=`）且排序一致；
 * - 精确按 SQL 语义执行游标过滤 + limit，并统计 post_media 查询次数验证消除 N+1。
 */
function makeService(data: {
  posts: FakePost[];
  likes: FakeLike[];
  comments: FakeComment[];
  media: FakeMedia[];
}) {
  const dialect = new PgDialect();
  const postById = new Map(data.posts.map((p) => [p.id, p]));
  let postMediaQueries = 0;
  let postDecrypts = 0;
  const compiledWhereSqls: string[] = [];
  const compiledOrderSqls: string[] = [];

  const db = {
    db: {
      select: vi.fn((_fields: unknown) => ({
        from: (table: unknown) => {
          const handleQuery = (whereClause: unknown, orderArgs: unknown[], limitVal?: number) => {
            const whereBuilt = whereClause
              ? dialect.sqlToQuery(whereClause as never)
              : { sql: '', params: [] as unknown[] };
            if (table === likes || table === comments) {
              compiledWhereSqls.push(whereBuilt.sql);
              for (const o of orderArgs) {
                compiledOrderSqls.push(dialect.sqlToQuery(o as never).sql);
              }
            }

            if (table === postMedia) {
              postMediaQueries++;
              const requestedIds = new Set(whereBuilt.params.map(String));
              return data.media
                .filter((m) => requestedIds.has(m.postId))
                .sort((a, b) => a.postId.localeCompare(b.postId) || a.position - b.position);
            }

            // 从 SQL 参数提取游标 (beforeDate, beforeId)（仅当 WHERE 含严格游标子句时存在）
            const hasCursor = whereBuilt.sql.includes('COLLATE "C"');
            let beforeDate: Date | null = null;
            let beforeId = '';
            if (hasCursor) {
              // Drizzle 参数中末尾两个为 (beforeDate, beforeId)，前一个是 lt 的 beforeDate
              beforeId = String(whereBuilt.params.at(-1) ?? '');
              const rawDate = whereBuilt.params.at(-2);
              beforeDate = rawDate instanceof Date ? rawDate : new Date(String(rawDate));
            }

            if (table === likes) {
              const matched = data.likes
                .map((like) => ({
                  like,
                  post: postById.get(like.postId)!,
                  notifId: `like:${like.postId}:${like.actorRefId}`,
                }))
                .filter((row) => {
                  if (!beforeDate) return true;
                  const t = row.like.createdAt.getTime();
                  const b = beforeDate.getTime();
                  return t < b || (t === b && row.notifId < beforeId);
                })
                .sort(
                  (a, b) =>
                    b.like.createdAt.getTime() - a.like.createdAt.getTime() ||
                    (a.notifId < b.notifId ? 1 : a.notifId > b.notifId ? -1 : 0),
                );
              return matched
                .slice(0, limitVal ?? matched.length)
                .map(({ like, post }) => ({ like, post }));
            }

            if (table === comments) {
              const matched = data.comments
                .map((comment) => ({
                  comment,
                  post: postById.get(comment.postId)!,
                  notifId: `comment:${comment.id}`,
                }))
                .filter((row) => {
                  if (!beforeDate) return true;
                  const t = row.comment.createdAt.getTime();
                  const b = beforeDate.getTime();
                  return t < b || (t === b && row.notifId < beforeId);
                })
                .sort(
                  (a, b) =>
                    b.comment.createdAt.getTime() - a.comment.createdAt.getTime() ||
                    (a.notifId < b.notifId ? 1 : a.notifId > b.notifId ? -1 : 0),
                );
              return matched
                .slice(0, limitVal ?? matched.length)
                .map(({ comment, post }) => ({ comment, post }));
            }

            return [];
          };

          const builder = {
            innerJoin: () => builder,
            where: (whereClause: unknown) => ({
              orderBy: (...orderArgs: unknown[]) => {
                const exec = Object.assign(
                  Promise.resolve().then(() => handleQuery(whereClause, orderArgs)),
                  {
                    limit: async (n: number) => handleQuery(whereClause, orderArgs, n),
                  },
                );
                return exec;
              },
            }),
          };
          return builder;
        },
      })),
    },
  } as unknown as Database;

  const crypto = {
    open: vi.fn(async (_u: string, aad: string, cipher: Buffer) => {
      if (aad.startsWith('moments:post:')) postDecrypts++;
      return cipher;
    }),
  } as unknown as EnvelopeCrypto;

  const contacts = {
    listActiveContacts: vi.fn(async () => [{ characterId: CHAR_ID }]),
  } as unknown as ContactsReadPort;

  const service = new MomentsService(
    db,
    new TestClock('2026-12-16T08:00:00.000Z'),
    crypto,
    {} as Outbox,
    {} as EventBus,
    {} as SyncPort,
    contacts,
    {} as MediaReadPort,
    {} as UserDataRegistry,
    {} as CharacterPurgeRegistry,
  );

  return {
    service,
    getPostMediaQueries: () => postMediaQueries,
    getPostDecrypts: () => postDecrypts,
    compiledWhereSqls,
    compiledOrderSqls,
  };
}

async function collectAllPages(service: MomentsService, limit = 20) {
  const all: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const res = await service.listNotifications(USER_ID, { cursor, limit });
    pages++;
    all.push(...res.items.map((item) => item.notificationId));
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
    if (pages > 20) throw new Error('分页死循环');
  }
  return { all, pages };
}

function makePost(index: number, at: Date): FakePost {
  const id = uid(1000 + index);
  return {
    id,
    ownerUserId: USER_ID,
    authorKind: 'user',
    authorCharacterId: null,
    textCiphertext: Buffer.from(`post-${index}`),
    link: null,
    visibilityKind: 'all_characters',
    sourceKind: null,
    sourceId: null,
    forwardedPublic: false,
    createKey: `k-${index}`,
    createdAt: at,
  };
}

describe('MomentsService.listNotifications 严格游标分页与首图批查（S05）', () => {
  it.each([0, 20, 21, 40, 41, 61])(
    '全点赞 %i 条按每页 20 翻完：零漏项、零重复，且 SQL 采用严格 < 游标而非 <=',
    async (total) => {
      const base = Date.parse('2026-12-16T00:00:00.000Z');
      const fakePosts = Array.from({ length: total }, (_, i) =>
        makePost(i + 1, new Date(base + i * 1000)),
      );
      const fakeLikes: FakeLike[] = fakePosts.map((p, i) => ({
        postId: p.id,
        actorKind: 'character',
        actorRefId: CHAR_ID,
        createdAt: new Date(base + i * 1000),
      }));
      const h = makeService({ posts: fakePosts, likes: fakeLikes, comments: [], media: [] });

      const { all } = await collectAllPages(h.service, 20);

      expect(all).toHaveLength(total);
      expect(new Set(all).size).toBe(total);
      const expected = [...fakeLikes].reverse().map((l) => `like:${l.postId}:${l.actorRefId}`);
      expect(all).toEqual(expected);

      // 验证第二页起 SQL 严格使用 < + COLLATE "C"，不存在 <= 退化
      if (total > 20) {
        expect(h.compiledWhereSqls.some((s) => s.includes('COLLATE "C"'))).toBe(true);
        expect(h.compiledWhereSqls.some((s) => s.includes('<='))).toBe(false);
        expect(h.compiledOrderSqls.some((s) => s.includes('COLLATE "C" DESC'))).toBe(true);
      }
    },
  );

  it('全评论 41 条与混合 61 条按每页 20 翻完：零漏项、零重复', async () => {
    const base = Date.parse('2026-12-16T01:00:00.000Z');
    const post = makePost(1, new Date(base));

    const onlyComments: FakeComment[] = Array.from({ length: 41 }, (_, i) => ({
      id: uid(5000 + i),
      postId: post.id,
      authorKind: 'character',
      authorRefId: CHAR_ID,
      replyToCommentId: null,
      replyToKind: null,
      replyToRefId: null,
      textCiphertext: Buffer.from(`c-${i}`),
      mentionsUser: false,
      createKey: `ck-${i}`,
      createdAt: new Date(base + i * 1000),
    }));
    const hComments = makeService({ posts: [post], likes: [], comments: onlyComments, media: [] });
    const resComments = await collectAllPages(hComments.service, 20);
    expect(resComments.all).toHaveLength(41);
    expect(new Set(resComments.all).size).toBe(41);

    // 混合 31 赞 + 30 评 = 61 条
    const mixedPosts = Array.from({ length: 31 }, (_, i) =>
      makePost(100 + i, new Date(base + i * 2000)),
    );
    const mixedLikes: FakeLike[] = mixedPosts.map((p, i) => ({
      postId: p.id,
      actorKind: 'character',
      actorRefId: CHAR_ID,
      createdAt: new Date(base + i * 2000),
    }));
    const mixedComments: FakeComment[] = Array.from({ length: 30 }, (_, i) => ({
      id: uid(6000 + i),
      postId: mixedPosts[i]!.id,
      authorKind: 'character',
      authorRefId: CHAR_ID,
      replyToCommentId: null,
      replyToKind: null,
      replyToRefId: null,
      textCiphertext: Buffer.from(`mc-${i}`),
      mentionsUser: false,
      createKey: `mck-${i}`,
      createdAt: new Date(base + i * 2000 + 1000),
    }));
    const hMixed = makeService({
      posts: mixedPosts,
      likes: mixedLikes,
      comments: mixedComments,
      media: [],
    });
    const resMixed = await collectAllPages(hMixed.service, 20);
    expect(resMixed.all).toHaveLength(61);
    expect(new Set(resMixed.all).size).toBe(61);
  });

  it('同毫秒 41 条（含点赞与评论同毫秒交错）按每页 20 完整翻完：零漏项、零重复', async () => {
    const sameTs = new Date('2026-12-16T02:00:00.500Z');
    const fakePosts = Array.from({ length: 21 }, (_, i) => makePost(200 + i, sameTs));
    const fakeLikes: FakeLike[] = fakePosts.map((p) => ({
      postId: p.id,
      actorKind: 'character',
      actorRefId: CHAR_ID,
      createdAt: sameTs,
    }));
    const fakeComments: FakeComment[] = Array.from({ length: 20 }, (_, i) => ({
      id: uid(7000 + i),
      postId: fakePosts[0]!.id,
      authorKind: 'character',
      authorRefId: CHAR_ID,
      replyToCommentId: null,
      replyToKind: null,
      replyToRefId: null,
      textCiphertext: Buffer.from(`same-${i}`),
      mentionsUser: false,
      createKey: `sk-${i}`,
      createdAt: sameTs,
    }));

    const h = makeService({
      posts: fakePosts,
      likes: fakeLikes,
      comments: fakeComments,
      media: [],
    });
    const { all, pages } = await collectAllPages(h.service, 20);
    expect(pages).toBe(3);
    expect(all).toHaveLength(41);
    expect(new Set(all).size).toBe(41);
  });

  it('同页 20 条通知共享少数动态时，post_media 仅批查 1 次且动态正文按不同 postId 只解密一次', async () => {
    const base = Date.parse('2026-12-16T03:00:00.000Z');
    const p1 = makePost(301, new Date(base));
    const p2 = makePost(302, new Date(base + 1000));
    const fakeComments: FakeComment[] = Array.from({ length: 20 }, (_, i) => ({
      id: uid(8000 + i),
      postId: i % 2 === 0 ? p1.id : p2.id,
      authorKind: 'character',
      authorRefId: CHAR_ID,
      replyToCommentId: null,
      replyToKind: null,
      replyToRefId: null,
      textCiphertext: Buffer.from(`c-${i}`),
      mentionsUser: false,
      createKey: `batch-${i}`,
      createdAt: new Date(base + i * 1000),
    }));
    const firstImg1 = uid(9001);
    const secondImg1 = uid(9002);
    const firstImg2 = uid(9003);
    const h = makeService({
      posts: [p1, p2],
      likes: [],
      comments: fakeComments,
      media: [
        { postId: p1.id, position: 1, mediaId: secondImg1 },
        { postId: p1.id, position: 0, mediaId: firstImg1 },
        { postId: p2.id, position: 0, mediaId: firstImg2 },
      ],
    });

    const res = await h.service.listNotifications(USER_ID, { limit: 20 });
    expect(res.items).toHaveLength(20);
    expect(h.getPostMediaQueries()).toBe(1);
    expect(h.getPostDecrypts()).toBe(2);
    for (const item of res.items) {
      expect(item.post.imageMediaId).toBe(item.postId === p1.id ? firstImg1 : firstImg2);
    }
  });
});
