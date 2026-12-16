import { useSyncExternalStore } from 'react';

export interface ChatDraft {
  text: string;
  quoteId: string | null;
}

const STORAGE_PREFIX = 'weiban:chat-drafts:';
const EMPTY_MAP: ReadonlyMap<string, ChatDraft> = new Map();

const memory = new Map<string, Map<string, ChatDraft>>();
const hydrated = new Set<string>();
const listeners = new Set<() => void>();
let snapshots = new Map<string, ReadonlyMap<string, ChatDraft>>();

function storageKey(ownerKey: string): string {
  return `${STORAGE_PREFIX}${ownerKey}`;
}

function loadOwner(ownerKey: string): Map<string, ChatDraft> {
  if (!ownerKey) return new Map();
  let map = memory.get(ownerKey);
  if (!map) {
    map = new Map<string, ChatDraft>();
    memory.set(ownerKey, map);
  }
  if (!hydrated.has(ownerKey)) {
    hydrated.add(ownerKey);
    try {
      const raw =
        typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(storageKey(ownerKey)) : null;
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') {
          for (const [conversationId, value] of Object.entries(parsed)) {
            if (!value || typeof value !== 'object') continue;
            const entry = value as { text?: unknown; quoteId?: unknown };
            const text = typeof entry.text === 'string' ? entry.text : '';
            const quoteId =
              typeof entry.quoteId === 'string' && entry.quoteId ? entry.quoteId : null;
            if (text || quoteId) map.set(conversationId, { text, quoteId });
          }
        }
      }
    } catch {
      // sessionStorage 不可用或内容损坏时只保留内存草稿。
    }
  }
  return map;
}

function saveOwner(ownerKey: string, map: Map<string, ChatDraft>): void {
  if (!ownerKey) return;
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (map.size === 0) {
      sessionStorage.removeItem(storageKey(ownerKey));
      return;
    }
    const payload: Record<string, ChatDraft> = {};
    for (const [id, draft] of map.entries()) payload[id] = draft;
    sessionStorage.setItem(storageKey(ownerKey), JSON.stringify(payload));
  } catch {
    // 忽略配额或隐私模式异常，内存草稿仍可用。
  }
}

function emit(ownerKey?: string): void {
  if (ownerKey) snapshots.delete(ownerKey);
  else snapshots = new Map();
  for (const listener of listeners) listener();
}

export function draftPreviewText(draft: ChatDraft | null | undefined): string {
  return draft?.text.trim() ?? '';
}

export function getChatDraft(ownerKey: string, conversationId: string): ChatDraft | null {
  if (!ownerKey || !conversationId) return null;
  const entry = loadOwner(ownerKey).get(conversationId);
  return entry ? { ...entry } : null;
}

export function setChatDraft(ownerKey: string, conversationId: string, draft: ChatDraft): void {
  if (!ownerKey || !conversationId) return;
  const map = loadOwner(ownerKey);
  const text = draft.text;
  const quoteId = draft.quoteId || null;
  const prev = map.get(conversationId);
  if (!text && !quoteId) {
    if (!prev) return;
    map.delete(conversationId);
  } else {
    if (prev && prev.text === text && prev.quoteId === quoteId) return;
    map.set(conversationId, { text, quoteId });
  }
  saveOwner(ownerKey, map);
  emit(ownerKey);
}

export function clearChatDraft(ownerKey: string, conversationId: string): void {
  setChatDraft(ownerKey, conversationId, { text: '', quoteId: null });
}

export function clearOwnerDrafts(ownerKey?: string): void {
  if (ownerKey) {
    memory.delete(ownerKey);
    hydrated.delete(ownerKey);
    try {
      if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(storageKey(ownerKey));
    } catch {
      // ignore
    }
    emit(ownerKey);
    return;
  }
  const keys = new Set([...memory.keys(), ...hydrated.values()]);
  memory.clear();
  hydrated.clear();
  try {
    if (typeof sessionStorage !== 'undefined') {
      for (const key of keys) sessionStorage.removeItem(storageKey(key));
    }
  } catch {
    // ignore
  }
  emit();
}

export function subscribeChatDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getOwnerSnapshot(ownerKey: string): ReadonlyMap<string, ChatDraft> {
  if (!ownerKey) return EMPTY_MAP;
  let snap = snapshots.get(ownerKey);
  if (!snap) {
    const map = loadOwner(ownerKey);
    snap = map.size === 0 ? EMPTY_MAP : new Map(map);
    snapshots.set(ownerKey, snap);
  }
  return snap;
}

export function useConversationDrafts(ownerKey: string): ReadonlyMap<string, ChatDraft> {
  return useSyncExternalStore(
    subscribeChatDrafts,
    () => getOwnerSnapshot(ownerKey),
    () => getOwnerSnapshot(ownerKey),
  );
}
