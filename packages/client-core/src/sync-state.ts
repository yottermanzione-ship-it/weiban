export {
  ClientPendingSend as PendingSend,
  ClientSyncState as LocalSyncState,
  ClientFullSyncSnapshot as FullSyncSnapshot,
  emptyClientSyncState as freshSyncState,
} from '@weiban/contracts';
export type { ClientSyncEffect as SyncEffect } from '@weiban/contracts';

import { OFFICIAL_REF_ID, type ClientSyncState, type Conversation } from '@weiban/contracts';

/** Remove the retired official identity from a persisted offline snapshot before rendering it. */
export function removeRetiredOfficialChats(state: ClientSyncState): Set<string> {
  const ids = new Set<string>();
  const recognize = (chat: Conversation) => {
    if (
      chat.type === 'direct' &&
      chat.participants.some((p) => p.kind === 'official' && p.refId === OFFICIAL_REF_ID)
    ) {
      ids.add(chat.conversationId);
    }
  };
  for (const chat of state.conversations) recognize(chat);
  for (const update of state.pendingUpdates)
    if ('conversation' in update.data) recognize(update.data.conversation);
  if (!ids.size) return ids;

  const messageIds = new Set(
    state.messages.filter((m) => ids.has(m.conversationId)).map((m) => m.messageId),
  );
  state.conversations = state.conversations.filter((c) => !ids.has(c.conversationId));
  state.messages = state.messages.filter((m) => !ids.has(m.conversationId));
  state.recalled = state.recalled.filter((m) => !messageIds.has(m.messageId));
  state.outbox = state.outbox.filter((m) => !ids.has(m.conversationId));
  state.excluded = state.excluded.filter((m) => !ids.has(m.conversationId));
  for (const id of ids) delete state.scannedThrough[id];
  // Keep sequence continuity without replaying an old buffered create or message for a deleted chat.
  state.pendingUpdates = state.pendingUpdates.map((update) => {
    const { data } = update;
    const id =
      'conversation' in data
        ? data.conversation.conversationId
        : 'message' in data
          ? data.message.conversationId
          : 'conversationId' in data
            ? data.conversationId
            : null;
    return id && ids.has(id)
      ? {
          type: 'conversation.removed',
          data: { conversationId: id, reason: 'purged' },
          occurredAt: update.occurredAt,
          updateSeq: update.updateSeq,
        }
      : update;
  });
  return ids;
}
