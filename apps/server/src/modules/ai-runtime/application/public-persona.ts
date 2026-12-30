import type { CharacterForRuntime, PublicUpdateReadPort } from '@weiban/contracts';
import {
  activityIntent,
  mentionedTitle,
  protectWhereabouts,
  roleActivityParts,
} from '../domain/role-activity.js';

/** 只决定是否发起查询。原始公众身份、所有者、展示名和全部私人标注历史由资料服务核实。 */
export function legacyPublicRole(role: CharacterForRuntime) {
  return (
    role.profile.kind === 'preset' &&
    !!role.legacyCard &&
    role.profile.categoryId === 'celebrity' &&
    role.classification?.basis === 'fictional' &&
    role.classification.realPersonKind === null
  );
}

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
    (!legacyPublicRole(role) &&
      (role.classification?.basis !== 'real_person' ||
        role.classification.realPersonKind !== 'celebrity'))
  )
    return roleActivityParts(null, query, intent === 'public');
  const characterId = role.profile.characterId;
  const updates = await (
    port?.personaHighlights
      ? port.personaHighlights(userId, characterId, mentionedTitle(query))
      : legacyPublicRole(role)
        ? undefined
        : port?.highlights?.(userId, characterId)
  )?.catch(() => null);
  return roleActivityParts(updates ?? null, query, intent === 'public');
}
