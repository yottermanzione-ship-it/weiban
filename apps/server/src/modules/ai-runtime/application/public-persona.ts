import type { CharacterForRuntime, PublicUpdateReadPort } from '@weiban/contracts';
import {
  activityIntent,
  mentionedTitle,
  protectWhereabouts,
  roleActivityParts,
} from '../domain/role-activity.js';

/** 公开人设由角色共享，不进入用户补充设定、私密对话或关怀提示。只有活跃好友能取得。 */
export async function publicPersona(
  port: PublicUpdateReadPort | undefined,
  userId: string,
  role: CharacterForRuntime,
  query: string,
) {
  const intent = activityIntent(query);
  if (intent === 'private') return { profile: '', turn: protectWhereabouts, sources: undefined };
  if (
    role.profile.kind !== 'preset' ||
    role.classification?.basis !== 'real_person' ||
    role.classification.realPersonKind !== 'celebrity'
  )
    return roleActivityParts(null, query, intent === 'public');
  const characterId = role.profile.characterId;
  const updates = await (
    port?.personaHighlights
      ? port.personaHighlights(userId, characterId, mentionedTitle(query))
      : port?.highlights?.(userId, characterId)
  )?.catch(() => null);
  return roleActivityParts(updates ?? null, query, intent === 'public');
}
