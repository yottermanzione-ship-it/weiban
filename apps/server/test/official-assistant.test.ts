import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newId } from '../src/platform/index.js';
import { describeDb, MIGRATIONS_DIR, resetTestDatabase, withClient } from './support/db.js';

const tag = '0183_retire_official_assistant';
const up = readFileSync(join(MIGRATIONS_DIR, tag + '.sql'), 'utf8');
const down = readFileSync(join(MIGRATIONS_DIR, tag + '.down.sql'), 'utf8');

describeDb('小V退役迁移', () => {
  it('只删除官方身份的会话和消息，挡住旧版重建，并让相关账号重新同步', async () => {
    await resetTestDatabase();
    await withClient(async (client) => {
      await client.query('BEGIN');
      try {
        await client.query(down);
        const owner = newId(),
          other = newId(),
          retired = newId(),
          kept = newId();
        await client.query(
          `INSERT INTO chat.conversations
           (id, owner_user_id, type, character_id, official_identity_key, title, system_participant_id, created_at, updated_at)
           VALUES ($1,$2,'direct',NULL,'official:xiaov',NULL,$3,now(),now()),
                  ($4,$2,'direct',$5,NULL,'小V同学',$6,now(),now())`,
          [retired, owner, newId(), kept, newId(), newId()],
        );
        for (const id of [retired, kept]) {
          const participant = newId();
          await client.query(
            `INSERT INTO chat.participants (id,conversation_id,kind,ref_id,read_seq,joined_at)
             VALUES ($1,$2,'user',$3,0,now())`,
            [participant, id, owner],
          );
          await client.query(
            `INSERT INTO chat.messages (id,conversation_id,seq,sender_participant_id,sender_kind,client_msg_id,status,scope,created_at)
             VALUES ($1,$2,1,$3,'user','retirement-fixture','normal','normal',now())`,
            [newId(), id, participant],
          );
        }
        await client.query(
          'INSERT INTO realtime.user_update_cursors (user_id,last_update_seq) VALUES ($1,9),($2,5)',
          [owner, other],
        );
        await client.query(
          `UPDATE model_access.settings SET value=jsonb_set(value,'{internal,small_v}','"fixture/model"')
           WHERE key='model_uses'`,
        );
        await client.query(up);
        expect(
          (
            await client.query('SELECT id FROM chat.conversations WHERE id IN ($1,$2)', [
              retired,
              kept,
            ])
          ).rows,
        ).toEqual([{ id: kept }]);
        for (const table of ['chat.messages', 'chat.participants']) {
          expect(
            (
              await client.query(
                'SELECT conversation_id FROM ' + table + ' WHERE conversation_id IN ($1,$2)',
                [retired, kept],
              )
            ).rows,
          ).toEqual([{ conversation_id: kept }]);
        }
        const cursors = async () =>
          (
            await client.query(
              'SELECT last_update_seq::int, trimmed_through::int FROM realtime.user_update_cursors WHERE user_id IN ($1,$2) ORDER BY last_update_seq',
              [owner, other],
            )
          ).rows;
        expect(await cursors()).toEqual([
          { last_update_seq: 5, trimmed_through: 0 },
          { last_update_seq: 10, trimmed_through: 10 },
        ]);
        expect(
          (
            await client.query(
              `SELECT 1 FROM model_access.settings WHERE key='model_uses' AND (value->'internal') ? 'small_v'`,
            )
          ).rowCount,
        ).toBe(0);
        await client.query(down);
        await client.query(up);
        expect((await cursors())[1].last_update_seq).toBe(10);
        await expect(
          client.query(
            `INSERT INTO chat.conversations (id,owner_user_id,type,official_identity_key,system_participant_id,created_at,updated_at)
           VALUES ($1,$2,'direct','official:xiaov',$3,now(),now())`,
            [retired, owner, newId()],
          ),
        ).rejects.toMatchObject({ code: '23514', constraint: 'retired_official_conversations' });
      } finally {
        await client.query('ROLLBACK');
      }
    });
  });
});
