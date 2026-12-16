/**
 * S05 真实 PostgreSQL 集成测试：朋友圈通知跨页分页（0/20/21/40/41/61、全赞/全评/混合、同毫秒）
 * 与按本页不同 postId 批量查首图（消除 N+1）。
 */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import {
  DATABASE,
  ENVELOPE_CRYPTO,
  TestClock,
  newId,
  type Database,
  type EnvelopeCrypto,
} from '../src/platform/index.js';
import { IdentityCommands } from '../src/modules/identity/index.js';
import { MomentsService } from '../src/modules/moments/testing.js';
import { describeDb, resetTestDatabase } from './support/db.js';
import { captureLogger, testConfig, testKekRing } from './support/fixtures.js';

describeDb('S05 朋友圈通知跨页严格游标分页（真实 PG）', () => {
  let app: INestApplication;
  let db: Database;
  let crypto: EnvelopeCrypto;
  let moments: MomentsService;
  let userId: string;
  let characterId: string;
  const clock = new TestClock('2026-12-16T08:00:00.000Z');

  beforeAll(async () => {
    await resetTestDatabase();
    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config: testConfig({ APP_ROLE: 'web' }),
          clock,
          logger: captureLogger().logger,
          kekRing: testKekRing().ring,
          background: false,
        }),
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
    db = app.get(DATABASE);
    crypto = app.get(ENVELOPE_CRYPTO);
    moments = app.get(MomentsService);

    const identity = app.get(IdentityCommands);
    userId = await identity.createAdmin('s05_moments_user', 'correct horse battery');
    await identity.setRole('s05_moments_user', 'user');

    characterId = newId();
    await db.query(
      `INSERT INTO contacts.contacts
         (id, user_id, character_id, status, request_id, acceptance_mode, accept_after,
          known_since, added_at, relationship_type)
       VALUES ($1, $2, $3, 'active', $4, 'new', $5, '2026-12-16', $5, 'friend')`,
      [newId(), userId, characterId, newId(), clock.now()],
    );
  }, 120_000);

  beforeEach(async () => {
    await db.query('DELETE FROM moments.posts WHERE owner_user_id = $1', [userId]);
  });

  afterAll(async () => {
    await app?.close();
  });

  async function seedUserPost(at: Date, mediaIds: string[] = []): Promise<string> {
    const id = newId();
    const sealed = await crypto.seal(userId, `moments:post:${id}`, `动态 ${id}`);
    await db.query(
      `INSERT INTO moments.posts
         (id, owner_user_id, author_kind, author_character_id, text_ciphertext, link,
          visibility_kind, source_kind, source_id, forwarded_public, create_key, created_at)
       VALUES ($1, $2, 'user', NULL, $3, NULL, 'all_characters', NULL, NULL, false, $4, $5)`,
      [id, userId, sealed, `s05:${id}`, at],
    );
    for (const [position, mediaId] of mediaIds.entries()) {
      await db.query(
        'INSERT INTO moments.post_media (post_id, position, media_id) VALUES ($1, $2, $3)',
        [id, position, mediaId],
      );
    }
    return id;
  }

  async function seedLike(postId: string, at: Date): Promise<string> {
    await db.query(
      `INSERT INTO moments.likes (post_id, actor_kind, actor_ref_id, created_at)
       VALUES ($1, 'character', $2, $3)`,
      [postId, characterId, at],
    );
    return `like:${postId}:${characterId}`;
  }

  async function seedComment(postId: string, at: Date): Promise<string> {
    const id = newId();
    const sealed = await crypto.seal(userId, `moments:comment:${id}`, `评论 ${id}`);
    await db.query(
      `INSERT INTO moments.comments
         (id, post_id, author_kind, author_ref_id, text_ciphertext, mentions_user, create_key, created_at)
       VALUES ($1, $2, 'character', $3, $4, false, $5, $6)`,
      [id, postId, characterId, sealed, `s05c:${id}`, at],
    );
    return `comment:${id}`;
  }

  async function drainNotifications(limit = 20) {
    const ids: string[] = [];
    const items = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await moments.listNotifications(userId, { cursor, limit });
      pages++;
      items.push(...page.items);
      ids.push(...page.items.map((item) => item.notificationId));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
      if (pages > 20) throw new Error('分页死循环');
    }
    return { ids, items, pages };
  }

  it.each([0, 20, 21, 40, 41, 61])(
    '全点赞 %i 条按每页 20 完整分页：漏项 0、重复 0',
    async (total) => {
      const base = Date.parse('2026-12-16T01:00:00.000Z');
      const expected: string[] = [];
      for (let i = 0; i < total; i++) {
        const at = new Date(base + i * 1000);
        const postId = await seedUserPost(at);
        expected.push(await seedLike(postId, at));
      }
      expected.reverse();

      const { ids } = await drainNotifications(20);
      expect(ids).toHaveLength(total);
      expect(new Set(ids).size).toBe(total);
      expect(ids).toEqual(expected);
    },
  );

  it('全评论 41 条与混合 61 条按每页 20 完整分页且正确返回首图', async () => {
    const base = Date.parse('2026-12-16T02:00:00.000Z');
    const imgFirst = newId();
    const imgSecond = newId();
    const postId = await seedUserPost(new Date(base), [imgFirst, imgSecond]);

    const expectedComments: string[] = [];
    for (let i = 0; i < 41; i++) {
      expectedComments.push(await seedComment(postId, new Date(base + i * 1000)));
    }
    expectedComments.reverse();
    const resComments = await drainNotifications(20);
    expect(resComments.ids).toEqual(expectedComments);
    expect(resComments.items.every((item) => item.post.imageMediaId === imgFirst)).toBe(true);

    // 再叠加 20 条不同动态的点赞，构成 61 条混合通知
    const extraLikes: Array<{ id: string; ts: number }> = [];
    for (let i = 0; i < 20; i++) {
      const ts = base + i * 1000 + 500;
      const pid = await seedUserPost(new Date(ts));
      extraLikes.push({ id: await seedLike(pid, new Date(ts)), ts });
    }
    const resMixed = await drainNotifications(20);
    expect(resMixed.ids).toHaveLength(61);
    expect(new Set(resMixed.ids).size).toBe(61);
    for (const like of extraLikes) expect(resMixed.ids).toContain(like.id);
    for (const cid of expectedComments) expect(resMixed.ids).toContain(cid);
  });

  it('同毫秒 41 条（点赞与评论同毫秒交错）按每页 20 完整分页：漏项 0、重复 0', async () => {
    const sameTs = new Date('2026-12-16T03:00:00.123Z');
    const expected: string[] = [];
    const postForComments = await seedUserPost(sameTs);
    expected.push(await seedLike(postForComments, sameTs));
    for (let i = 0; i < 20; i++) {
      const pid = await seedUserPost(sameTs);
      expected.push(await seedLike(pid, sameTs));
    }
    for (let i = 0; i < 20; i++) {
      expected.push(await seedComment(postForComments, sameTs));
    }
    expected.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));

    const { ids, pages } = await drainNotifications(20);
    expect(pages).toBe(3);
    expect(ids).toHaveLength(41);
    expect(new Set(ids).size).toBe(41);
    expect(ids).toEqual(expected);
  });
});
