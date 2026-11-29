import type { AiStickerFrequency } from '@weiban/contracts';
import { AppError, type DbTx } from '../../../platform/index.js';
import { stickerBudgetOpen, stickerTurn } from './sticker-rules.js';

type Reader = Pick<DbTx, 'query'>;
type Scope = { userId: string; characterId?: string | null; conversationId?: string };
type Options = { aiStickersEnabled: boolean; aiStickerFrequency: AiStickerFrequency | null };
type Patch = Partial<Options>;

const DEFAULT_QUERY = `SELECT d.enabled, d.frequency, c.previous_ai_sticker_frequency AS previous, c.ai_sticker_frequency AS local_frequency,
  c.id AS conversation_id,c.content_scope
  FROM (VALUES (1)) AS seed(n)
  LEFT JOIN chat.sticker_defaults d ON d.user_id=$1
  LEFT JOIN chat.conversations c ON c.owner_user_id=$1 AND
    (c.id=$2 OR ($2 IS NULL AND c.type='direct' AND c.character_id=$3))`;

async function readStickerOptions(reader: Reader, scope: Scope) {
  const { rows } = await reader.query<{
    enabled: boolean | null;
    frequency: Exclude<AiStickerFrequency, 'off'> | null;
    local_frequency: AiStickerFrequency | null;
    previous: string | null;
    conversation_id: string | null;
    content_scope: string | null;
  }>(DEFAULT_QUERY, [scope.userId, scope.conversationId ?? null, scope.characterId ?? null]);
  const row = rows[0];
  if (!row) throw new Error('Missing sticker settings result');
  const account = !scope.characterId && !scope.conversationId;
  return {
    aiStickersEnabled: row.enabled ?? true,
    aiStickerFrequency: account ? (row.frequency ?? 'low') : row.local_frequency,
    effective:
      row.enabled === false ? ('off' as const) : (row.local_frequency ?? row.frequency ?? 'low'),
    normalConversation: row.content_scope === 'normal',
    saved: !!(row.enabled !== null || row.local_frequency || row.previous),
  };
}

export async function stickerSettings(reader: Reader, scope: Scope): Promise<Options> {
  const { aiStickersEnabled, aiStickerFrequency } = await readStickerOptions(reader, scope);
  return { aiStickersEnabled, aiStickerFrequency };
}

const LOCK_KEY = "hashtextextended('chat:sticker-defaults:' || $1,0)";

export async function writeStickerOptions(tx: DbTx, scope: Scope, patch: Patch) {
  if (scope.characterId || scope.conversationId) {
    if (patch.aiStickersEnabled !== undefined)
      throw new AppError('bad_request', '请在账户设置中修改表情包总开关');
    if (patch.aiStickerFrequency === undefined) return;
    const result = await tx.query(
      `UPDATE chat.conversations SET previous_ai_sticker_frequency=CASE WHEN ai_sticker_frequency IS DISTINCT FROM $4 THEN coalesce(ai_sticker_frequency,'inherit') ELSE previous_ai_sticker_frequency END, ai_sticker_frequency=$4 WHERE owner_user_id=$1
      AND (id=$2 OR ($2 IS NULL AND type='direct' AND character_id=$3))`,
      [
        scope.userId,
        scope.conversationId ?? null,
        scope.characterId ?? null,
        patch.aiStickerFrequency,
      ],
    );
    if (!result.rowCount) throw new AppError('not_found', '聊天不存在');
    return;
  }
  if (patch.aiStickerFrequency === 'off') throw new AppError('bad_request', '请用总开关关闭表情包');
  await tx.query('SELECT pg_advisory_xact_lock(' + LOCK_KEY + ')', [scope.userId]);
  await tx.query(
    `INSERT INTO chat.sticker_defaults(user_id,enabled,frequency) VALUES($1,coalesce($2,true),coalesce($3,'low'))
    ON CONFLICT(user_id) DO UPDATE SET enabled=coalesce($2,chat.sticker_defaults.enabled),
    frequency=CASE WHEN $4 THEN excluded.frequency ELSE chat.sticker_defaults.frequency END`,
    [
      scope.userId,
      patch.aiStickersEnabled ?? null,
      patch.aiStickerFrequency ?? null,
      patch.aiStickerFrequency !== undefined,
    ],
  );
}

export async function stickerAllowed(
  reader: Reader,
  input: { userId: string; conversationId: string; proactive: boolean; deliveryKey?: string },
): Promise<'saved' | 'legacy' | false> {
  const turn = input.deliveryKey ? stickerTurn(input.deliveryKey) : null;
  if (input.deliveryKey) {
    if (!turn) return false;
    // ChatWriteService already holds the conversation row. This also serializes account-level opt out.
    await reader.query('SELECT pg_advisory_xact_lock_shared(' + LOCK_KEY + ')', [input.userId]);
  }
  const settings = await readStickerOptions(reader, input);
  if (!settings.normalConversation || settings.effective === 'off') return false;
  const { rows } = await reader.query<{ client_msg_id: string; content_type: string | null }>(
    `SELECT client_msg_id,content_type FROM chat.messages
    WHERE conversation_id=$1 AND sender_kind='character' AND scope='normal' AND status='normal'
    ORDER BY seq DESC LIMIT 256`,
    [input.conversationId],
  );
  if (!stickerBudgetOpen(settings.effective, rows, turn?.proactive ?? input.proactive, turn?.key))
    return false;
  return settings.saved ? 'saved' : 'legacy';
}

/** A failed optional attachment must not roll back text already posted by the proactive transaction. */
export async function allowStickerDelivery(
  tx: DbTx,
  userId: string,
  conversationId: string,
  deliveryKey: string,
) {
  await tx.query('SAVEPOINT chat_sticker_delivery');
  try {
    return Boolean(
      await stickerAllowed(tx, { userId, conversationId, deliveryKey, proactive: false }),
    );
  } catch {
    await tx.query('ROLLBACK TO SAVEPOINT chat_sticker_delivery');
    return false;
  } finally {
    await tx.query('RELEASE SAVEPOINT chat_sticker_delivery');
  }
}
