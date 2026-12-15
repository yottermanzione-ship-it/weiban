import type { AdminCharacterWrite, FulfillRoleRequest } from '@weiban/contracts';
import type { RoleRequestRow } from '../infra/db/schema.js';

function splitWorks(sourceWork: string): string[] {
  return sourceWork
    .split(/[,、]/u)
    .map((work) => work.trim())
    .filter(Boolean);
}

/**
 * 制作申请的类型、分类和作品以申请单为准；名字以角色包为准。
 * 申请内容只用于认人（申请人常把备注写进名字栏），卡名是认准后的干净人名/角色名，
 * 不再用申请原文覆盖（2026-12-15）。头像由 service 抓取后以 mediaId 传入。
 */
export function requestedCharacter(
  request: RoleRequestRow,
  submission: NonNullable<FulfillRoleRequest['character']>,
  avatarMediaId: string | null = null,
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
  const { avatarUrl: _avatarUrl, ...rest } = submission;
  return {
    ...rest,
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
      imageMediaId: avatarMediaId,
      display: { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null },
    },
  };
}
