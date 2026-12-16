import type { AdminCharacterWrite, FulfillRoleRequest } from '@weiban/contracts';
import { AppError } from '../../../platform/index.js';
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
 * 真人与非真人分类冲突时双向拒绝（M5）：不静默按虚构上架，也不把真人包降级为非真人。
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
      throw new AppError(
        'bad_request',
        '申请类型为真人角色，但提交的角色包为非真人分类，请核对真人类型后重新提交',
        { status: 422 },
      );
    }
    if (classification.basis === 'real_person') {
      throw new AppError(
        'bad_request',
        '提交的角色包为真人分类，与非真人申请类型冲突，禁止降级为非真人',
        { status: 422 },
      );
    }
    classification = { ...classification, basis: requestedBasis, realPersonKind: null };
  }
  const workSource =
    classification.basis === 'fictional' && sourceWork
      ? sourceWork
      : submission.card.data.profileExtra.workSource;
  const profileExtra = { ...submission.card.data.profileExtra };
  if (workSource !== undefined) profileExtra.workSource = workSource;
  else delete profileExtra.workSource;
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
        profileExtra,
      },
    },
    avatar: {
      imageMediaId: avatarMediaId,
      display: { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null },
    },
  };
}
