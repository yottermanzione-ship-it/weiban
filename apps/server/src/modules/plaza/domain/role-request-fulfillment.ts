import type { AdminCharacterWrite, FulfillRoleRequest } from '@weiban/contracts';
import { AppError } from '../../../platform/index.js';
import type { RoleRequestRow } from '../infra/db/schema.js';

function normalize(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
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
  if (
    /[\r\n]|https?:\/\/|www\.|[^\s]+@[^\s]+\./iu.test(request.roleName + request.sourceWork) ||
    normalize(submission.name) !== normalize(request.roleName) ||
    (request.basis && classification.basis !== request.basis) ||
    (request.categoryId && submission.categoryId !== request.categoryId) ||
    (sourceWork && !submission.works.some((work) => normalize(work) === sourceWork)) ||
    (classification.basis === 'fictional' &&
      (!profileExtra.workSource?.trim() ||
        (sourceWork && normalize(profileExtra.workSource) !== sourceWork)))
  )
    throw new AppError('bad_request', '角色名称、类型、分类或出处与申请不一致', { status: 422 });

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
