import type { AdminCharacterWrite, FulfillRoleRequest } from '@weiban/contracts';
import { AppError } from '../../../platform/index.js';
import type { RoleRequestRow } from '../infra/db/schema.js';

const unsafeRequestIdentity = /[\r\n]|https?:\/\/|www\.|[^\s]+@[^\s]+\./iu;

function normalize(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

function matchesRequestedWorks(sourceWork: string, works: string[], allowList: boolean): boolean {
  const submittedWorks = new Set(works.map(normalize));
  if (submittedWorks.has(sourceWork)) return true;
  if (!allowList) return false;
  const requestedWorks = new Set(sourceWork.split(/[,、]/u).map((work) => work.trim()));
  return (
    requestedWorks.size > 1 &&
    !requestedWorks.has('') &&
    [...requestedWorks].every((work) => submittedWorks.has(work))
  );
}

function sourceKey(value: string): string {
  const url = new URL(value);
  return url.origin + url.pathname;
}

function referenceLinks(text: string): string[] {
  const links: string[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s)\]<>，。；、]+/giu)) {
    try {
      links.push(sourceKey(match[0]));
    } catch {
      // The applicant's prose may contain URL-like text.
    }
  }
  return links;
}

export function requestedCharacter(
  request: RoleRequestRow,
  submission: NonNullable<FulfillRoleRequest['character']>,
): AdminCharacterWrite {
  const sourceWork = normalize(request.sourceWork);
  const { classification, card } = submission;
  const { admin, recognition, social, modes, profileExtra, prompting, knowledge } = card.data;
  const fields: string[] = [];
  const unsafeName = unsafeRequestIdentity.test(request.roleName);
  const unsafeSource = unsafeRequestIdentity.test(request.sourceWork);
  if (unsafeName) fields.push('request.roleName');
  if (unsafeSource) fields.push('request.sourceWork');
  // Preserve the original guard for patterns that start in one field and end in the other.
  if (
    !unsafeName &&
    !unsafeSource &&
    unsafeRequestIdentity.test(request.roleName + request.sourceWork)
  )
    fields.push('request.roleNameAndSourceWork');
  if (normalize(submission.name) !== normalize(request.roleName)) fields.push('character.name');
  if (request.basis && classification.basis !== request.basis)
    fields.push('character.classification.basis');
  if (request.categoryId && submission.categoryId !== request.categoryId)
    fields.push('character.categoryId');
  if (
    sourceWork &&
    !matchesRequestedWorks(sourceWork, submission.works, classification.basis === 'real_person')
  )
    fields.push('character.works');
  if (
    classification.basis === 'fictional' &&
    (!profileExtra.workSource?.trim() ||
      (sourceWork && normalize(profileExtra.workSource) !== sourceWork))
  )
    fields.push('character.card.data.profileExtra.workSource');
  if (fields.length)
    throw new AppError('bad_request', '角色名称、类型、分类或出处与申请不一致', {
      status: 422,
      details: { fields },
    });

  if (
    classification.realPersonKind === 'private_person' ||
    recognition.selfReferenceMediaIds?.length ||
    recognition.selfPublicImages?.length ||
    social.voiceId ||
    social.stickerPacks?.length ||
    modes.adminAllowlist.length ||
    modes.modeOverrides ||
    profileExtra.weibo ||
    prompting ||
    admin.importSource ||
    admin.extensions ||
    admin.creationMethod.startsWith('imported') ||
    knowledge.entries.some((entry) => entry.confidence === 'userSource')
  )
    throw new AppError('bad_request', '自动制作只接受原创角色卡及许可的公开内容', { status: 422 });

  const submittedLinks = new Set(referenceLinks(`${request.referenceText}\n${request.note}`));
  const sources = [
    ...(admin.sourceList ?? []),
    ...knowledge.entries.flatMap((entry) => entry.sources ?? []),
  ];
  for (const { url } of sources) {
    const link = new URL(url);
    if (
      link.protocol !== 'https:' ||
      link.username ||
      link.password ||
      submittedLinks.has(sourceKey(url))
    )
      throw new AppError('bad_request', '请使用独立查证的公开来源，勿直接公开申请附带的参考链接', {
        status: 422,
      });
  }
  const prose = normalize(
    JSON.stringify({
      ...submission,
      card: {
        ...card,
        data: {
          ...card.data,
          admin: { ...admin, sourceList: undefined },
          knowledge: {
            ...knowledge,
            entries: knowledge.entries.map((entry) => ({ ...entry, sources: undefined })),
          },
        },
      },
    }),
  );
  if (
    /https?:\/\/|(?:file|data|blob):/iu.test(prose) ||
    [request.referenceText, request.note].some((raw) => {
      const excerpt = normalize(raw);
      return excerpt.length >= 16 && prose.includes(excerpt);
    })
  )
    throw new AppError('bad_request', '请重新撰写公开角色资料，勿复制申请附带的资料或链接', {
      status: 422,
    });

  return {
    ...submission,
    name: request.roleName,
    avatar: {
      imageMediaId: null,
      display: { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null },
    },
  };
}
