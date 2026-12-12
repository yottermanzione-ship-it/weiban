import type { AdminCharacterWrite, FulfillRoleRequest } from '@weiban/contracts';
import type { RoleRequestRow } from '../infra/db/schema.js';

function splitWorks(sourceWork: string): string[] {
  return sourceWork
    .split(/[,、]/u)
    .map((work) => work.trim())
    .filter(Boolean);
}

/**
 * 制作申请以申请单为准填名字、类型、分类和作品；角色包提供人设与开场白。
 * 这里不再因包里的字段与申请不同而拒绝，避免 Muse 反复改包。
 */
export function requestedCharacter(
  request: RoleRequestRow,
  submission: NonNullable<FulfillRoleRequest['character']>,
): AdminCharacterWrite {
  const sourceWork = request.sourceWork.trim();
  const requestedBasis = request.basis;
  let classification = submission.classification;
  if (requestedBasis && requestedBasis !== classification.basis) {
    if (requestedBasis === 'real_person') {
      // 真人分类必须有 realPersonKind；包里没有就不强行改，避免写坏数据库。
      if (classification.realPersonKind)
        classification = { ...classification, basis: requestedBasis };
    } else {
      classification = { ...classification, basis: requestedBasis, realPersonKind: null };
    }
  }
  const workSource =
    classification.basis === 'fictional' && sourceWork
      ? sourceWork
      : submission.card.data.profileExtra.workSource;
  return {
    ...submission,
    name: request.roleName,
    categoryId: request.categoryId ?? submission.categoryId,
    works: sourceWork ? splitWorks(sourceWork) : submission.works,
    classification,
    card: {
      ...submission.card,
      data: {
        ...submission.card.data,
        profileExtra: {
          ...submission.card.data.profileExtra,
          workSource,
        },
      },
    },
    avatar: {
      imageMediaId: null,
      display: { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null },
    },
  };
}
