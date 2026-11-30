import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { MomentsAiService, SocialService } from '../src/modules/ai-runtime/testing.js';
import { MomentsService } from '../src/modules/moments/testing.js';
import { UpdateLogService } from '../src/modules/realtime/testing.js';
import {
  JOB_QUEUE,
  P17_SIMULATION_PAUSE_AFTER_INACTIVE_MS,
  type JobQueue,
} from '../src/platform/index.js';
import { describeDb } from './support/db.js';
import { makeIsolatedApp } from './support/isolated-app.js';

describeDb('回访读者的公共朋友圈', () => {
  let env: Awaited<ReturnType<typeof makeIsolatedApp>>;
  beforeAll(async () => {
    env = await makeIsolatedApp();
  });
  afterAll(async () => {
    await env?.close();
  });

  it('凌晨打开一次即可入选后续合法时段，常规池优先且不唤醒沉睡好友、私人推演和付费互动', async () => {
    const { app, db, user, http, clock } = env;
    clock.set('2026-11-29T17:17:00Z'); // 上海 11/30 01:17。
    const role = randomUUID();
    const profile = {
      display_name: '合成读者角色',
      moment_profile_json: { frequency_per_week: [7, 7] },
    };
    await db.query(
      `INSERT INTO characters.characters
      (id,kind,status,name,search_text,basis,age_setting,child_appearance,child_features_detected,checks,legacy_card,created_at,updated_at)
      VALUES($1,'preset','published',$2,$2,'original','adult',false,false,'{}',$3,$4,$4)`,
      [role, profile.display_name, JSON.stringify(profile), clock.now()],
    );
    const reader = await user('public_reader');
    const sleeper = await user('sleeping_friend');
    const normal = await user('normal_reader');
    const empty = await user('no_friends');
    for (const person of [reader, sleeper, normal]) {
      await db.query(
        `INSERT INTO contacts.contacts
        (id,user_id,character_id,status,request_id,acceptance_mode,accept_after,known_since,added_at,relationship_type,conversation_id)
        VALUES($1,$2,$3,'active',$4,'new',$5,'2026-11-01',$5,'friend',$6)`,
        [randomUUID(), person.id, role, randomUUID(), clock.now(), randomUUID()],
      );
    }
    // 迁入的一般游标没有“真实进入”印记；随后仅查看互动提醒也不唤醒。
    await db.query(
      'INSERT INTO moments.badge_state(user_id,posts_seen_at,interactions_seen_at) VALUES($1,$2,$2)',
      [sleeper.id, clock.now()],
    );
    await db.query(
      'INSERT INTO ai_runtime.simulation_states(id,user_id,character_id,last_active_at,updated_at) VALUES($1,$2,$3,$4,$4)',
      [randomUUID(), normal.id, role, clock.now()],
    );
    await db.query(
      `INSERT INTO ai_runtime.public_moment_drafts(character_id,local_date,status,text,source_kind,source_id,created_at)
      VALUES($1,'2026-11-29','ready','昨天的公开稿','daily_event','previous',$2),($1,'2026-11-30','ready','今天的公开稿','daily_event','today',$2)`,
      [role, clock.now()],
    );
    const mark = (token: string, scope: string) =>
      http(token, '/moments/badge/seen', 'POST', { scope });
    expect((await mark(sleeper.token, 'interactions')).status).toBe(200);
    expect((await mark(empty.token, 'posts')).status).toBe(200);
    expect((await http(reader.token, '/moments/feed')).status).toBe(200);
    const send = vi.spyOn(app.get<JobQueue>(JOB_QUEUE), 'send').mockResolvedValue(null);
    const service = app.get(MomentsAiService);
    const coordinate = vi.spyOn(app.get(SocialService), 'coordinateDay');
    const privatePost = vi.spyOn(service, 'maybePost');
    const moments = app.get(MomentsService);
    const updates = app.get(UpdateLogService);
    async function tasks() {
      send.mockClear();
      await service.tick();
      return send.mock.calls
        .filter(([name]) => name === 'ai.moments_user')
        .map(([, job]) => job as { userId: string; publicOnlyUntil?: number });
    }
    try {
      expect(await tasks()).toEqual([{ userId: normal.id }]);
      expect((await mark(reader.token, 'posts')).status).toBe(200);
      expect((await mark(normal.token, 'all')).status).toBe(200);
      const expires = clock.nowMs() + P17_SIMULATION_PAUSE_AFTER_INACTIVE_MS;
      const expected = [{ userId: normal.id }, { userId: reader.id, publicOnlyUntil: expires }];
      expect(await tasks()).toEqual(expected);
      await service.runForUser(reader.id, expires);
      expect((await http(reader.token, '/moments/feed')).data.items).toEqual([]);
      clock.set('2026-11-30T14:17:00Z'); // 上海 22:17，所有正常排期均已允许。
      expect(await tasks()).toEqual(expected);
      const before = await updates.getState(reader.id);
      await service.runForUser(reader.id, expires);
      await service.runForUser(reader.id, expires);
      expect(
        (await http(reader.token, '/moments/feed')).data.items.map((p: { text: string }) => p.text),
      ).toEqual(['今天的公开稿']);
      expect((await moments.getBadge(reader.id)).unseenPostCount).toBe(1);
      const changed = await updates.getUpdates(reader.id, {
        since: before.latestUpdateSeq,
        limit: 20,
      });
      expect(changed.items.map((x) => x.type)).toEqual([
        'moments.post_changed',
        'moments.badge_updated',
      ]);
      expect(
        (
          await db.query(
            `SELECT count(*)::int AS n FROM platform.outbox WHERE event_type='moments.post_created'
        AND event->'payload'->>'ownerUserId'=$1`,
            [reader.id],
          )
        ).rows,
      ).toEqual([{ n: 0 }]);
      expect(coordinate).not.toHaveBeenCalled();
      expect(privatePost).not.toHaveBeenCalled();
      clock.set(expires);
      expect(await tasks()).toEqual([{ userId: normal.id }]);
      const write = vi.spyOn(moments, 'createPost');
      try {
        await service.runForUser(reader.id, expires);
        expect(write).not.toHaveBeenCalled();
      } finally {
        write.mockRestore();
      }
    } finally {
      send.mockRestore();
      coordinate.mockRestore();
      privatePost.mockRestore();
    }
  });
  it('rejects a previously ready public draft before any new friend delivery', async () => {
    const { app, db, user, http, clock } = env;
    clock.set('2026-11-30T14:17:00Z');
    const character = randomUUID(),
      viewer = await user('public_error_reader');
    const text = '本站仅限主流 Coding 客户端/CLI 使用，当前客户端不支持。';
    await db.query(
      `INSERT INTO characters.characters
      (id,kind,status,name,search_text,basis,age_setting,child_appearance,child_features_detected,checks,legacy_card,created_at,updated_at)
      VALUES($1,'preset','published','错误拦截合成角色','合成角色','original','adult',false,false,'{}',$2,$3,$3)`,
      [
        character,
        JSON.stringify({ moment_profile_json: { frequency_per_week: [7, 7] } }),
        clock.now(),
      ],
    );
    await db.query(
      `INSERT INTO contacts.contacts
      (id,user_id,character_id,status,request_id,acceptance_mode,accept_after,known_since,added_at,relationship_type,conversation_id)
      VALUES($1,$2,$3,'active',$4,'new',$5,'2026-11-01',$5,'friend',$6)`,
      [randomUUID(), viewer.id, character, randomUUID(), clock.now(), randomUUID()],
    );
    await db.query(
      `INSERT INTO ai_runtime.public_moment_drafts(character_id,local_date,status,text,source_kind,source_id,created_at)
      VALUES($1,'2026-11-30','ready',$2,'daily_event','legacy-error',$3)`,
      [character, text, clock.now()],
    );
    const service = app.get(MomentsAiService);
    await service.runForUser(viewer.id, clock.nowMs() + 3600_000);
    await service.runForUser(viewer.id, clock.nowMs() + 3600_000);
    expect((await http(viewer.token, '/moments/feed')).data.items).toEqual([]);
    expect(
      (
        await db.query(
          'SELECT status,text FROM ai_runtime.public_moment_drafts WHERE character_id=$1',
          [character],
        )
      ).rows,
    ).toEqual([{ status: 'dropped', text }]);
  });
});
