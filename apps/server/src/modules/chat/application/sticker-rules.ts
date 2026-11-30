import type { AiStickerFrequency } from '@weiban/contracts';

export type StickerTurn = { key: string; proactive: boolean };

export function stickerTurn(key: string): StickerTurn | null {
  const direct = /^(reply|proactive):([^:]+):/.exec(key);
  if (direct) return { key: direct[1] + ':' + direct[2], proactive: direct[1] === 'proactive' };
  // All speakers triggered by the same group message or autonomous group round share one turn.
  const group = /^((?:group|self-chat|invite-topic):.+):\d+(?::(?:b\d+|sticker))?$/.exec(key);
  return group ? { key: group[1]!, proactive: !key.startsWith('group:') } : null;
}

type HistoryRow = { client_msg_id: string; content_type: string | null };

export function stickerBudgetOpen(
  frequency: Exclude<AiStickerFrequency, 'off'>,
  historyNewestFirst: readonly HistoryRow[],
  proactive: boolean,
  currentTurn?: string,
): boolean {
  const gap = { low: 9, normal: 4, high: 2 }[frequency];
  const turns = new Set<string>();
  const proactiveTurns = new Set<string>();
  let lastStickerReached = false;
  let lastProactiveStickerReached = false;
  for (const row of historyNewestFirst) {
    const turn = stickerTurn(row.client_msg_id);
    if (row.content_type === 'sticker') {
      if (turn?.key === currentTurn) return false;
      lastStickerReached = true;
      if (!turn || turn.proactive) lastProactiveStickerReached = true;
    }
    if (!turn || turn.key === currentTurn || !['text', 'voice'].includes(row.content_type ?? ''))
      continue;
    if (!lastStickerReached) turns.add(turn.key);
    if (!lastProactiveStickerReached && turn.proactive) proactiveTurns.add(turn.key);
  }
  if ((lastStickerReached || historyNewestFirst.length >= 256) && turns.size < gap) return false;
  if (!proactive) return true;
  // Autonomous conversations start quietly, then require a longer interval between their own stickers.
  return (
    proactiveTurns.size >=
    (lastProactiveStickerReached || historyNewestFirst.length >= 256 ? gap * 2 + 1 : 2)
  );
}
