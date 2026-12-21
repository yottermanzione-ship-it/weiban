import { useEffect, useMemo, useState } from 'react';
import { CharacterEndpoints } from '@weiban/contracts';
import { api } from './client.js';
import { useAuth } from '../app/auth.js';
import { loadCharacterProfile } from './character-profile.js';
/**
 * U8：内存里已有的角色资料（含启动页从本机库 prime 进来的）先把名字和别名给出来：
 * 通讯录首帧就能按名字排好序，不再先空着、名字陆续到了再整列表跳一次。
 */
type CharacterDirectory = {
  names: Record<string, string>;
  aliases: Record<string, readonly string[]>;
};
function memoryDirectory(ids: string[]): CharacterDirectory {
  const names: Record<string, string> = {};
  const aliases: Record<string, readonly string[]> = {};
  for (const characterId of ids) {
    const hit = api.peek(
      CharacterEndpoints.getProfile,
      { params: { characterId } },
      { allowStale: true },
    );
    if (hit) {
      names[characterId] = hit.value.name;
      aliases[characterId] = hit.value.aliases;
    }
  }
  return { names, aliases };
}
export function useCharacterDirectory(ids: string[], followEdits = false): CharacterDirectory {
  const { session } = useAuth();
  const userId = session?.user.userId;
  const sessionId = session?.session.sessionId;
  const ownerKey = `${userId}:${sessionId}`;
  const [state, setState] = useState<{
    ownerKey: string;
    names: Record<string, string>;
    aliases: Record<string, readonly string[]>;
  }>({
    ownerKey,
    names: {},
    aliases: {},
  });
  const signature = JSON.stringify([...new Set(ids)].sort());
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!followEdits) return;
    const changed = () => setRefresh((r) => r + 1);
    window.addEventListener('weiban:settings-updated', changed);
    return () => window.removeEventListener('weiban:settings-updated', changed);
  }, [followEdits]);
  useEffect(() => {
    let active = true;
    if (!userId || !sessionId) return;
    const owner = { userId, sessionId };
    const remember = (id: string, name: string, aliases: readonly string[]) =>
      setState((previous) => {
        const sameOwner = previous.ownerKey === ownerKey;
        return {
          ownerKey,
          names: { ...(sameOwner ? previous.names : {}), [id]: name },
          aliases: { ...(sameOwner ? previous.aliases : {}), [id]: aliases },
        };
      });
    const targets = JSON.parse(signature) as string[];
    void (async () => {
      for (let offset = 0; offset < targets.length; offset += 4) {
        if (!active) return;
        await Promise.all(
          targets.slice(offset, offset + 4).map(async (characterId) => {
            try {
              const hit = api.peek(
                CharacterEndpoints.getProfile,
                { params: { characterId } },
                { allowStale: true },
              );
              if (!hit) {
                const cached = await api
                  .cached(CharacterEndpoints.getProfile, {
                    params: { characterId },
                  })
                  .catch(() => undefined);
                if (!active || !api.owns(owner)) return;
                if (cached) remember(characterId, cached.name, cached.aliases);
              }
              const profile = await loadCharacterProfile(characterId, owner, refresh > 0);
              if (active && api.owns(owner)) remember(characterId, profile.name, profile.aliases);
            } catch {
              /* 离线或已不可见的角色仍保留通讯录入口。 */
            }
          }),
        );
      }
    })();
    return () => {
      active = false;
    };
  }, [signature, userId, sessionId, ownerKey, refresh]);
  const seeded = useMemo(
    () => memoryDirectory(JSON.parse(signature) as string[]),
    // signature 已涵盖 ids 的内容；ownerKey 换账号时重新从内存取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [signature, ownerKey],
  );
  return useMemo(
    () =>
      state.ownerKey === ownerKey
        ? {
            names: { ...seeded.names, ...state.names },
            aliases: { ...seeded.aliases, ...state.aliases },
          }
        : seeded,
    [ownerKey, seeded, state.aliases, state.names, state.ownerKey],
  );
}
export function useCharacterNames(ids: string[]) {
  return useCharacterDirectory(ids).names;
}
