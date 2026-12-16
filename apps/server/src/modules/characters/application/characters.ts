import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { and, asc, count, desc, eq, gt, ilike, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import {
  CharacterCard,
  CharacterSummary,
  AdminCharacterWrite,
  Id,
  type AdminCharacter,
  type AdminCharacterIndexItem,
  type AdminCharacterUpdate,
  type CharacterReadPort,
  type CharacterPlazaPort,
  type RequestedPresetPublishResult,
  type RoleRequestFulfillmentCheck,
  type LegacyRuntimeContext,
  type Tx,
  type CharacterForRuntime,
  type CharacterClassification,
  type CharacterDisplay,
  type CharacterProfile,
  type CharacterProfileCorrection,
  type MediaSystemPort,
  type MediaAvatarReadPort,
  type PersonaUpdateSummarizerPort,
  type PersonaVersionSummary,
  type UserDataOwner,
} from '@weiban/contracts';
import {
  AUDIT_LOG,
  CLOCK,
  DATABASE,
  ENVELOPE_CRYPTO,
  JOB_QUEUE,
  LOGGER,
  OUTBOX,
  PLATFORM_KEY_OWNER,
  USER_DATA_REGISTRY,
  AppError,
  asDbTx,
  newId,
  type AuditLog,
  type Clock,
  type Database,
  type EnvelopeCrypto,
  type JobQueue,
  type Logger,
  type Outbox,
  type UserDataRegistry,
  type DbTx,
} from '../../../platform/index.js';
import {
  LinkPreviewService,
  fetchAvatarMedia,
  MEDIA_READ_PORT,
  MEDIA_SYSTEM_PORT,
  type MediaService,
} from '../../media/index.js';
import { deriveClassification, classificationCanChange } from '../../policy/index.js';
import { childFeaturesIn } from '../domain/child-features.js';
import { customToAdminWrite, type CustomCharacterPayload } from '../domain/custom-card.js';
import { legacyDisplayName, legacySearchText } from '../domain/legacy-admin.js';
import {
  EMPTY_LEGACY_CONTEXT,
  legacyRuntimeContext,
  parseLegacyCard,
  type LegacyCharacterCard,
} from '../domain/legacy-card.js';
import { buildLegacySnapshot } from '../domain/legacy-revisions.js';
import type { OfficialPersonaSource } from '../domain/official-persona.js';
import {
  categories,
  characters,
  legacyCharacterRevisions,
  legacyExampleDialogues,
  legacyLorebookEntries,
  personaVersions,
  relations,
  trialSessions,
} from '../infra/db/schema.js';
import {
  CHARACTER_CONTACT_ACCESS,
  CHARACTER_PERSONA_SUMMARIZER,
  type CharacterContactAccess,
} from '../tokens.js';
import {
  REQUESTED_EVALUATOR_VERSION,
  RULES_ONLY_EVALUATOR_VERSION,
  type CharacterEvaluator,
} from './evaluator.js';
import { CharacterSupplementService } from './supplements.js';
type Row = typeof characters.$inferSelect;
type AvatarBatch = Awaited<ReturnType<MediaService['profileAvatarLinks']>>;
type RequestedPresetPublish = Parameters<
  NonNullable<CharacterPlazaPort['publishRequestedPreset']>
>[0];
const EVALUATION_UNAVAILABLE_COOLDOWN_MS = 60_000;

function checkRetryAfterSeconds(row: Row, nowMs: number): number {
  if (row.checks.error !== 'evaluation_unavailable' || row.checks.revision !== row.revision)
    return 0;
  return Math.max(
    0,
    Math.ceil((row.updatedAt.getTime() + EVALUATION_UNAVAILABLE_COOLDOWN_MS - nowMs) / 1000),
  );
}

const PUBLIC_NAME_MAX_LENGTH = 32;

/** 旧卡名字直接进新库 name（≤32）；旧卡原文仍留在 legacy_card，不改。 */
function legacyName(legacy: LegacyCharacterCard, fallbackRowName?: string): string {
  return (legacy.displayName || legacy.nickname || fallbackRowName?.trim() || '未命名角色').slice(
    0,
    PUBLIC_NAME_MAX_LENGTH,
  );
}

/**
 * 对外公开的 32 字符向后兼容显示名（M3）：
 * ≤32 字的生效微博昵称直接展示；>32 字时回退为干净卡名，并对卡名做安全截断，
 * 避免 CharacterSummary / CharacterProfile 在服务端和旧客户端抛 ZodError。
 * 最长 80 字的完整微博昵称仍保留在管理端、微博投稿绑定与搜索中。
 */
function safePublicName(cardName: string, weiboNickname?: string | null): string {
  const cleanCard = (cardName.trim() || '未命名角色').slice(0, PUBLIC_NAME_MAX_LENGTH);
  const cleanWeibo = weiboNickname?.trim() ?? '';
  if (cleanWeibo && cleanWeibo.length <= PUBLIC_NAME_MAX_LENGTH) return cleanWeibo;
  return cleanCard;
}

function canonicalCard(body: AdminCharacterWrite): unknown {
  return JSON.parse(JSON.stringify(body));
}

function withoutAvatarMediaId(body: AdminCharacterWrite): unknown {
  return JSON.parse(JSON.stringify({ ...body, avatar: { ...body.avatar, imageMediaId: null } }));
}

/** 旧卡头像的默认绘制参数；有导入头像时图片优先。 */
export function legacyAvatarDisplay(): CharacterDisplay {
  return { supportColors: [], avatarText: null, avatarPattern: 'none', themeColor: null };
}
/** 预设角色搜索文本：从当前生效字段去重重建，包含生效微博昵称。 */
function searchTextOf(body: AdminCharacterWrite): string {
  return [
    ...new Set(
      [
        body.name,
        ...body.aliases,
        ...body.works,
        ...(body.card.data.profileExtra?.searchKeywords ?? []),
        ...(body.card.data.profileExtra?.weibo?.nickname
          ? [body.card.data.profileExtra.weibo.nickname]
          : []),
      ].filter(Boolean),
    ),
  ].join('\n');
}
function legacyBirthday(legacy: LegacyCharacterCard): string | null {
  const text = legacy.identityBirthday.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/u.test(text) ? text : null;
}
const initialCategories = [
  ['celebrity', '明星'],
  ['fictional', '虚构角色'],
  ['historical', '历史人物'],
  ['original', '原创'],
];
@Injectable()
export class CharacterService implements OnModuleInit, CharacterReadPort, UserDataOwner {
  readonly module = 'characters';
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENVELOPE_CRYPTO) private readonly crypto: EnvelopeCrypto,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
    @Inject(OUTBOX) private readonly outbox: Outbox,
    @Inject(JOB_QUEUE) private readonly jobs: JobQueue,
    @Inject(USER_DATA_REGISTRY) private readonly registry: UserDataRegistry,
    @Inject(MEDIA_READ_PORT)
    private readonly media: MediaAvatarReadPort & Pick<MediaService, 'profileAvatarLinks'>,
    @Optional()
    @Inject(CHARACTER_CONTACT_ACCESS)
    private readonly contacts: CharacterContactAccess | null,
    @Optional()
    @Inject(LinkPreviewService)
    private readonly fetcher: LinkPreviewService | null,
    @Optional()
    @Inject(MEDIA_SYSTEM_PORT)
    private readonly mediaSystem: MediaSystemPort | null,
    @Optional()
    @Inject(CharacterSupplementService)
    private readonly supplements: CharacterSupplementService | null,
    @Optional()
    @Inject(CHARACTER_PERSONA_SUMMARIZER)
    private readonly summarizer: PersonaUpdateSummarizerPort | null,
    @Optional()
    @Inject(LOGGER)
    private readonly logger?: Logger,
  ) {}

  /**
   * 3.1（积压 ㉖）：新人设版本的更新摘要。可选 AI 接入点（ADR-0028 方案 C）：未绑定、失败、超时（8 秒）或返回 null 时
   * 用「资料已更新」兜底，不阻塞发布。第一个版本没有「更新」，不写摘要。
   */
  private async personaSummary(
    adminId: string,
    row: Row,
    after: AdminCharacterWrite,
    version: number,
  ): Promise<string | null> {
    if (version <= 1) return null;
    const fallback = '资料已更新';
    if (!this.summarizer) return fallback;
    try {
      const before = row.publishedCiphertext
        ? ((await this.decode(row, true)).card as CharacterCard)
        : null;
      const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000));
      const text = await Promise.race([
        this.summarizer.summarize({
          adminId,
          characterId: row.id,
          before,
          after: after.card as CharacterCard,
          version,
        }),
        timeout,
      ]);
      const clean = text?.trim();
      return clean ? clean.slice(0, 200) : fallback;
    } catch {
      return fallback;
    }
  }
  async onModuleInit(): Promise<void> {
    this.registry.register(this);
    await this.database.db
      .insert(categories)
      .values(initialCategories.map(([id, name], order) => ({ id: id!, name: name!, order })))
      .onConflictDoNothing();
  }
  listCategories() {
    return this.database.db
      .select({ categoryId: categories.id, name: categories.name, order: categories.order })
      .from(categories)
      .orderBy(categories.order, categories.id);
  }
  /**
   * 生效的分类。3.25（G1-2）：有后台人工标注时按人工标注（优先于资料分类与 AI / 系统检出，含用户套用的
   * 预设改版检出）；没有时按自动结果。
   */
  classify(row: Row): CharacterClassification {
    const manual = row.eligibilityOverride;
    if (manual)
      return deriveClassification(
        {
          basis: manual.basis,
          realPersonKind: manual.basis === 'real_person' ? manual.realPersonKind : null,
          ageSetting: manual.ageSetting,
          childAppearance: manual.childAppearance,
        },
        row.kind as 'preset' | 'custom',
        manual.childFeaturesDetected,
      );
    return this.autoClassify(row);
  }
  /** 自动结果（不看人工标注）：资料里的分类 + 系统 / AI 检出的儿童特征。 */
  autoClassify(row: Row): CharacterClassification {
    return deriveClassification(
      {
        basis: row.basis as 'real_person' | 'fictional' | 'original',
        realPersonKind: row.realPersonKind as 'celebrity' | 'historical' | 'private_person' | null,
        ageSetting: row.ageSetting as 'minor' | 'adult',
        childAppearance: row.childAppearance,
      },
      row.kind as 'preset' | 'custom',
      row.childFeaturesDetected ||
        (!!row.publishedCiphertext && row.publishedChildFeaturesDetected),
    );
  }
  private async decode(row: Row, published = false, tx?: DbTx): Promise<AdminCharacterWrite> {
    if (row.kind === 'custom') return customToAdminWrite(await this.customPayload(row, tx));
    const cipher = published ? row.publishedCiphertext : row.draftCiphertext;
    if (!cipher) throw new AppError('character_not_available', '角色尚未上架');
    const aad = published
      ? `character:${row.id}:published:${row.personaVersion}`
      : `character:${row.id}:draft:${row.revision}`;
    const plain = await this.crypto.open(row.ownerId ?? PLATFORM_KEY_OWNER, aad, cipher, tx);
    try {
      return AdminCharacterWrite.parse(JSON.parse(plain.toString('utf8')));
    } finally {
      plain.fill(0);
    }
  }
  /** T-088：预设改版「添加为新角色」时读取预设角色当前人设版本（只限已上架）。 */
  async presetForCopy(id: string): Promise<{
    row: Row;
    body: AdminCharacterWrite;
    classification: CharacterClassification;
  } | null> {
    const [row] = await this.database.db.select().from(characters).where(eq(characters.id, id));
    if (!row || row.kind !== 'preset' || row.status !== 'published') return null;
    // 旧卡角色没有 WeibanCardData，不能按新卡复制。
    if (this.legacyOf(row)) return null;
    return { row, body: await this.decode(row, true), classification: this.classify(row) };
  }
  /**
   * 3.5 广场「微伴角色」详情 / 点赞 / 评论（T-20261103c）：已上架预设角色的人设原文来源。
   * 口径与 listOfficialIds 完全一致：preset、已发布、存在即可，新卡和旧卡都支持；不存在 / 未上架 / 非预设返回 null。
   * 与 presetForCopy（「复制成自定义角色」，旧卡不能复制）口径不同，不要互相借用。
   */
  async publishedPresetSource(id: string): Promise<OfficialPersonaSource | null> {
    const [row] = await this.database.db.select().from(characters).where(eq(characters.id, id));
    if (!row || row.kind !== 'preset' || row.status !== 'published') return null;
    const legacy = this.legacyOf(row);
    if (legacy) return { kind: 'legacy', legacy };
    return { kind: 'card', body: await this.decode(row, true) };
  }
  /** 自定义角色（含广场复制品）的存储 payload（T-088）。 */
  private async customPayload(row: Row, tx?: DbTx): Promise<CustomCharacterPayload> {
    const plain = await this.crypto.open(
      row.ownerId!,
      `character:${row.id}:draft:${row.revision}`,
      row.draftCiphertext!,
      tx,
    );
    try {
      return JSON.parse(plain.toString('utf8')) as CustomCharacterPayload;
    } finally {
      plain.fill(0);
    }
  }
  /** 旧卡角色（characters_v2 整行）；没有 legacy_card 返回 null。旧卡就是运行格式，不转新卡。 */
  private legacyOf(row: Row): LegacyCharacterCard | null {
    return row.legacyCard ? parseLegacyCard(row.legacyCard) : null;
  }
  /** 旧卡头像：只有导入 CLI 写过 avatar_media_id 才有图；读取失败按无图处理。列表路径优先复用批量签发结果。 */
  private async legacyAvatar(
    userId: string,
    row: Row,
    avatars?: AvatarBatch,
  ): Promise<CharacterProfile['avatar']> {
    const display = legacyAvatarDisplay();
    if (!row.avatarMediaId) return { image: null, display };
    try {
      const media = await this.avatarMedia(userId, row.avatarMediaId, avatars);
      return { image: { mediaId: media.mediaId, url: media.url }, display };
    } catch {
      return { image: null, display };
    }
  }
  /** 旧卡角色的资料页数据：名字 / 别名 / 签名 / 分类按旧字段，不要求新卡。 */
  private async legacyProfile(
    userId: string,
    row: Row,
    legacy: LegacyCharacterCard,
    opts?: {
      runtime?: boolean;
      classification?: CharacterClassification;
      avatars?: AvatarBatch;
    },
  ) {
    const c = opts?.classification ?? this.classify(row);
    const cleanName = legacyName(legacy, row.name);
    return {
      characterId: row.id,
      kind: 'preset' as const,
      // 运行时始终用干净本名（M8）；对外显示名优先 ≤32 字生效微博昵称，超长回退干净卡名（M3）。
      name: opts?.runtime
        ? cleanName
        : safePublicName(
            cleanName,
            legacy.weiboProfile.enabled ? legacy.weiboProfile.nickname : null,
          ),
      aliases: legacy.aliases,
      works: [],
      avatar: await this.legacyAvatar(userId, row, opts?.avatars),
      tagline: legacy.signature.slice(0, 60),
      tags: [],
      categoryId: row.categoryId,
      basis: c.basis,
      added: (await this.contacts?.hasContact(userId, row.id)) ?? false,
      intro: (legacy.corePersona || legacy.signature).slice(0, 1000),
      birthday: legacyBirthday(legacy),
      fanName: null,
      classification: c,
      showPublicSourceNotice: c.basis === 'real_person',
      personaVersion: row.personaVersion,
      personaUpdatedUnseen: false,
    };
  }
  /**
   * 旧卡角色的后台列表展示。旧卡没有 WeibanCardData，`card` 用空草稿占位（DraftCharacterCard
   * 允许 data 为空），不改旧卡原文；这类角色不走后台的新卡编辑 / 发布流程。
   */
  private async legacyAdmin(
    userId: string,
    row: Row,
    legacy: LegacyCharacterCard,
    avatars?: AvatarBatch,
  ): Promise<AdminCharacter> {
    const c = this.classify(row);
    const greetings = legacy.openingMessages
      .map((text) => text.slice(0, 200))
      .filter(Boolean)
      .slice(0, 3);
    return {
      characterId: row.id,
      status: row.status as AdminCharacter['status'],
      name: legacyName(legacy),
      aliases: legacy.aliases,
      works: [],
      tagline: legacy.signature.slice(0, 60),
      intro: (legacy.corePersona || legacy.signature).slice(0, 1000),
      tags: [],
      categoryId: row.categoryId,
      avatar: await this.legacyAvatar(userId, row, avatars),
      birthday: legacyBirthday(legacy),
      fanName: null,
      classification: c,
      fallbackGreetings: greetings,
      card: { cardSchemaVersion: 1, data: {} },
      personaVersion: row.personaVersion,
      /** 旧卡没有 WB-Card 数据：后台按旧字段查看/保存（CharacterLegacyAdminService），不走新卡编辑器。 */
      format: 'legacy' as const,
      weibo: legacy.weiboProfile,
      revision: row.revision,
      publishChecks: {
        requiredFieldsComplete: false,
        personaStabilityPassed: false,
        hardBoundaryCasesPassed: false,
        hasFallbackGreeting: greetings.length > 0,
      },
      updatedAt: row.updatedAt.toISOString(),
    };
  }
  private async row(id: string): Promise<Row> {
    const [row] = await this.database.db.select().from(characters).where(eq(characters.id, id));
    if (!row) throw new AppError('not_found', '找不到角色');
    return row;
  }
  /** 管理员角色库维护只针对预设角色，不读取或覆盖用户私有草稿。 */
  private async presetRow(id: string): Promise<Row> {
    const row = await this.row(id);
    if (row.kind !== 'preset') throw new AppError('not_found', '找不到角色');
    return row;
  }
  async profileAvatarLinks(
    userId: string,
    ids: readonly (string | null | undefined)[],
  ): Promise<AvatarBatch> {
    // PostgreSQL 的 uuid 统一返回小写。只规范化查找键，资料里的原始 ID 保持不变。
    const unique = [...new Set(ids.flatMap((id) => (id ? [id.toLowerCase()] : [])))];
    if (!unique.length) return {};
    return this.media.profileAvatarLinks(userId, unique);
  }
  private async avatarMedia(userId: string, id: string, avatars?: AvatarBatch) {
    if (!avatars) return this.media.getMedia(userId, id);
    const media = avatars[id.toLowerCase()];
    if (!media) throw new AppError('not_found', '找不到媒体');
    return media;
  }
  private async avatar(userId: string, body: AdminCharacterWrite, avatars?: AvatarBatch) {
    const id = body.avatar.imageMediaId;
    if (!id) return { image: null, display: body.avatar.display };
    const media = await this.avatarMedia(userId, id, avatars);
    if (media.purpose !== 'character_avatar')
      throw new AppError('bad_request', '预设角色必须使用管理员预设头像');
    return { image: { mediaId: id, url: media.url }, display: body.avatar.display };
  }
  async customAvatar(userId: string, mediaId: string | null, avatars?: AvatarBatch) {
    if (!mediaId) return null;
    const media = await this.avatarMedia(userId, mediaId, avatars);
    if (!['custom_character_avatar', 'plaza_avatar', 'character_avatar'].includes(media.purpose))
      throw new AppError('bad_request', '请选择自定义角色头像', { status: 422 });
    return { mediaId, url: media.url };
  }
  private async validateAvatar(
    adminId: string,
    body: AdminCharacterWrite,
    tx?: DbTx,
  ): Promise<void> {
    if (body.avatar.imageMediaId) {
      const media = this.media.getMediaMetadata
        ? await this.media.getMediaMetadata(adminId, body.avatar.imageMediaId, tx)
        : await this.media.getMedia(adminId, body.avatar.imageMediaId, tx);
      if (media.purpose !== 'character_avatar')
        throw new AppError('bad_request', '预设角色必须使用管理员预设头像');
    }
    if (
      body.categoryId &&
      !(
        await (tx ?? this.database).db
          .select()
          .from(categories)
          .where(eq(categories.id, body.categoryId))
      )[0]
    )
      throw new AppError('bad_request', '分类不存在');
    const classified = deriveClassification(
      body.classification,
      'preset',
      childFeaturesIn(this.detectText(body)),
    );
    if (classified.derived.isMinor && body.avatar.display.avatarPattern === 'heart')
      throw new AppError('bad_request', '儿童角色不能使用爱心图案', { status: 422 });
  }
  private detectText(body: AdminCharacterWrite): string {
    const card = body.card.data;
    return JSON.stringify({
      persona: card.persona,
      speech: card.speech,
      examples: card.examples,
      age: card.profileExtra?.ageDisplay,
      intro: body.intro,
      fallbackGreetings: body.fallbackGreetings,
    });
  }
  private checks(body: AdminCharacterWrite, revision: number, requested = false) {
    const card = CharacterCard.safeParse(body.card);
    let complete = card.success;
    if (!requested && card.success && body.classification.basis === 'real_person') {
      complete =
        !!card.data.data.safetyStyle.deflectStyle &&
        !!card.data.data.safetyStyle.refuseSelfieStyle &&
        (card.data.data.admin.sourceList?.length ?? 0) > 0 &&
        card.data.data.examples.some((e) => e.scene === 'deflectRumor') &&
        card.data.data.knowledge.entries.every((e) => (e.sources?.length ?? 0) > 0);
    }
    if (!requested && card.success && body.classification.basis === 'fictional')
      complete &&= !!card.data.data.profileExtra.workSource;
    // 制作申请带微博标记就必须有 UID，从源头堵 authorWeiboId=null（2026-12-15）。
    if (requested && card.success) {
      const weibo = card.data.data.profileExtra.weibo;
      if (weibo && !weibo.userId) complete = false;
    }
    return {
      revision,
      requiredFieldsComplete: complete,
      hasFallbackGreeting: body.fallbackGreetings.length > 0,
      personaStabilityPassed: requested,
      hardBoundaryCasesPassed: requested,
      checked: requested,
    };
  }
  async create(adminId: string, body: AdminCharacterWrite): Promise<AdminCharacter> {
    await this.validateAvatar(adminId, body);
    const id = await this.database.transaction((tx) => this.createPresetDraft(tx, adminId, body));
    return this.admin(adminId, await this.row(id));
  }
  private async createPresetDraft(
    tx: DbTx,
    adminId: string,
    body: AdminCharacterWrite,
    requestId?: string,
    avatarSourceHash?: string | null,
  ): Promise<string> {
    const id = newId();
    const now = this.clock.now();
    const sealed = await this.crypto.seal(
      PLATFORM_KEY_OWNER,
      `character:${id}:draft:1`,
      JSON.stringify(body),
      tx,
    );
    const checks = {
      ...this.checks(body, 1, !!requestId),
      ...(avatarSourceHash && body.avatar.imageMediaId ? { avatarSourceHash } : {}),
    };
    await tx.db.insert(characters).values({
      id,
      kind: 'preset',
      roleRequestId: requestId,
      ownerId: null,
      status: 'draft',
      name: body.name,
      avatarMediaId: body.avatar.imageMediaId,
      searchText: searchTextOf(body),
      categoryId: body.categoryId,
      ...body.classification,
      childFeaturesDetected: requestId ? childFeaturesIn(this.detectText(body)) : true,
      everPrivatePerson: body.classification.realPersonKind === 'private_person',
      draftCiphertext: sealed,
      checks,
      createdAt: now,
      updatedAt: now,
    });
    await this.audit.record(
      {
        module: 'characters',
        action: 'preset.created',
        actorType: 'admin',
        actorId: adminId,
        targetType: 'character',
        targetId: id,
      },
      tx,
    );
    return id;
  }
  async update(adminId: string, id: string, patch: AdminCharacterUpdate): Promise<AdminCharacter> {
    const current = await this.presetRow(id);
    if (current.roleRequestId) throw new AppError('conflict', '该草稿由角色制作申请管理');
    await this.updatePresetDraft(adminId, current, patch);
    return this.admin(adminId, await this.row(id));
  }
  private applyCardProfilePatch(
    body: AdminCharacterWrite,
    patch: CharacterProfileCorrection,
    avatarMediaId: string | null,
  ): AdminCharacterWrite {
    let nextProfileExtra = body.card.data.profileExtra;
    if (patch.weibo !== undefined) {
      if (!patch.weibo.enabled) {
        if (body.card.data.profileExtra) {
          const { weibo: _removed, ...rest } = body.card.data.profileExtra;
          nextProfileExtra = rest;
        }
      } else {
        const existingWeibo = body.card.data.profileExtra?.weibo;
        const avatarUrl = patch.weibo.avatarUrl ?? existingWeibo?.avatarUrl ?? '';
        const userId = patch.weibo.userId ?? existingWeibo?.userId;
        const weibo = {
          nickname: patch.weibo.nickname,
          avatarUrl,
          ...(userId ? { userId } : {}),
        };
        nextProfileExtra = {
          ...(body.card.data.profileExtra ?? {}),
          weibo,
        };
      }
    }
    const nextData = { ...body.card.data };
    if (nextProfileExtra !== undefined) nextData.profileExtra = nextProfileExtra;
    else delete nextData.profileExtra;
    return {
      ...body,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(avatarMediaId ? { avatar: { ...body.avatar, imageMediaId: avatarMediaId } } : {}),
      card: {
        ...body.card,
        data: nextData,
      },
    };
  }
  private collectCardCorrectionChanges(
    draft: AdminCharacterWrite,
    nextDraft: AdminCharacterWrite,
    published: AdminCharacterWrite | null,
    nextPublished: AdminCharacterWrite | null,
    avatarUpdated: boolean,
  ): string[] {
    const changed = new Set<string>();
    const pairs: Array<[AdminCharacterWrite, AdminCharacterWrite]> = [[draft, nextDraft]];
    if (published && nextPublished) pairs.push([published, nextPublished]);
    for (const [before, after] of pairs) {
      if (before.name !== after.name) changed.add('name');
      const bw = before.card.data.profileExtra?.weibo;
      const aw = after.card.data.profileExtra?.weibo;
      if (Boolean(bw) !== Boolean(aw)) changed.add('weibo.enabled');
      if ((bw?.nickname ?? '') !== (aw?.nickname ?? '')) changed.add('weibo.nickname');
      if ((bw?.userId ?? null) !== (aw?.userId ?? null)) changed.add('weibo.userId');
      if ((bw?.avatarUrl ?? null) !== (aw?.avatarUrl ?? null)) changed.add('weibo.avatarUrl');
    }
    if (avatarUpdated) changed.add('avatar');
    return [...changed];
  }
  /**
   * 存量修正（2026-12-15）：只改展示字段——干净卡名、微博绑定（昵称/头像/UID）、头像。
   * 新卡同时重封 draft 与 published 密文并同步列，旧卡写 legacy_card 并留存修改前快照；
   * 立即生效、不触发人设重检、无实质变化幂等跳过，写审计。
   */
  async correctProfile(
    adminId: string,
    id: string,
    patch: CharacterProfileCorrection,
  ): Promise<AdminCharacter> {
    const row = await this.presetRow(id);
    if (row.roleRequestId !== null && !row.publishedCiphertext)
      throw new AppError('conflict', '该草稿由角色制作申请管理');

    const legacy = this.legacyOf(row);
    if (legacy) {
      const beforeRaw = row.legacyCard as Record<string, unknown>;
      const raw: Record<string, unknown> = structuredClone(beforeRaw);
      if (patch.name !== undefined) raw.display_name = patch.name;
      if (patch.weibo) {
        const before = legacy.weiboProfile;
        const nickname = patch.weibo.nickname;
        const weiboAvatarUrl = patch.weibo.avatarUrl ?? before.avatarUrl;
        const userId = patch.weibo.userId ?? before.userId;
        const merged = {
          enabled: patch.weibo.enabled,
          nickname,
          ...(weiboAvatarUrl ? { avatarUrl: weiboAvatarUrl } : {}),
          ...(userId ? { userId } : {}),
        };
        raw.weibo_profile_json = JSON.stringify(merged);
        if (!patch.weibo.enabled && !nickname) {
          delete raw.weibo_nickname;
        } else {
          raw.weibo_nickname = merged.nickname;
        }
        if (merged.avatarUrl) raw.weibo_avatar_url = merged.avatarUrl;
        if (merged.userId) raw.weibo_user_id = merged.userId;
      }
      const nextName = legacyDisplayName(raw);
      const nextSearchText = legacySearchText(raw);
      // 关闭微博时不下载 patch.weibo.avatarUrl；仅在独立传 avatarUrl 或开启且头像缺失/变更时抓取。
      const requestedAvatarUrl =
        patch.avatarUrl ??
        (patch.weibo?.enabled &&
        patch.weibo.avatarUrl &&
        (!row.avatarMediaId ||
          !legacy.weiboProfile.enabled ||
          legacy.weiboProfile.avatarUrl !== patch.weibo.avatarUrl)
          ? patch.weibo.avatarUrl
          : undefined);
      const cardChanged = !isDeepStrictEqual(beforeRaw, raw);
      const columnsChanged = nextName !== row.name || nextSearchText !== row.searchText;
      if (!requestedAvatarUrl && !cardChanged && !columnsChanged) {
        return this.admin(adminId, row);
      }

      let avatarMediaId: string | null = null;
      let boundNewMedia = false;
      if (requestedAvatarUrl) {
        if (!this.fetcher || !this.mediaSystem)
          throw new AppError('service_unavailable', '头像抓取暂不可用');
        avatarMediaId = await fetchAvatarMedia(
          this.fetcher,
          this.mediaSystem,
          requestedAvatarUrl,
          this.logger,
        );
        if (!avatarMediaId)
          throw new AppError('bad_request', '头像抓取失败，请换公开来源 URL', { status: 422 });
      }

      const afterLegacy = parseLegacyCard(raw);
      const changedFields: string[] = [];
      if (nextName !== row.name || beforeRaw.display_name !== raw.display_name)
        changedFields.push('name');
      if (afterLegacy) {
        const bw = legacy.weiboProfile;
        const aw = afterLegacy.weiboProfile;
        if (bw.enabled !== aw.enabled) changedFields.push('weibo.enabled');
        if (bw.nickname !== aw.nickname || beforeRaw.weibo_nickname !== raw.weibo_nickname)
          changedFields.push('weibo.nickname');
        if ((bw.userId ?? null) !== (aw.userId ?? null)) changedFields.push('weibo.userId');
        if ((bw.avatarUrl ?? null) !== (aw.avatarUrl ?? null))
          changedFields.push('weibo.avatarUrl');
      }
      if (avatarMediaId) changedFields.push('avatar');

      const nextRevision = row.revision + 1;
      try {
        await this.database.transaction(async (tx) => {
          const [locked] = await tx.db
            .select()
            .from(characters)
            .where(and(eq(characters.id, id), eq(characters.kind, 'preset')))
            .for('update');
          if (!locked || locked.revision !== row.revision)
            throw new AppError('conflict', '角色已被修改，请刷新后重试');
          const [lorebook, examples] = await Promise.all([
            tx.db
              .select({ id: legacyLorebookEntries.id, payload: legacyLorebookEntries.payload })
              .from(legacyLorebookEntries)
              .where(eq(legacyLorebookEntries.characterId, id))
              .orderBy(asc(legacyLorebookEntries.id)),
            tx.db
              .select({
                id: legacyExampleDialogues.id,
                sortOrder: legacyExampleDialogues.sortOrder,
                payload: legacyExampleDialogues.payload,
              })
              .from(legacyExampleDialogues)
              .where(eq(legacyExampleDialogues.characterId, id))
              .orderBy(asc(legacyExampleDialogues.sortOrder), asc(legacyExampleDialogues.id)),
          ]);
          const now = this.clock.now();
          const snapshot = buildLegacySnapshot({
            characterId: id,
            revision: row.revision,
            source: 'save',
            operatorUserId: adminId,
            note: patch.note ?? null,
            name: row.name,
            searchText: row.searchText,
            legacyCard: beforeRaw,
            avatarMediaId: row.avatarMediaId,
            avatarDisplay: legacyAvatarDisplay(),
            lorebook,
            examples,
            now,
          });
          const inserted = await tx.db
            .insert(legacyCharacterRevisions)
            .values({
              characterId: snapshot.characterId,
              revision: snapshot.revision,
              source: snapshot.source,
              operatorUserId: snapshot.operatorUserId,
              note: snapshot.note,
              name: snapshot.name,
              searchText: snapshot.searchText,
              aliases: snapshot.aliases,
              signature: snapshot.signature,
              legacyCard: snapshot.legacyCard,
              avatarMediaId: snapshot.avatarMediaId,
              avatarDisplay: snapshot.avatarDisplay,
              lorebook: snapshot.lorebook,
              examples: snapshot.examples,
              createdAt: snapshot.createdAt,
            })
            .onConflictDoNothing()
            .returning({ revision: legacyCharacterRevisions.revision });
          if (!inserted.length)
            throw new AppError('conflict', '该版本已有快照，可能被其他人同时修改，请刷新后重试');
          const [updated] = await tx.db
            .update(characters)
            .set({
              legacyCard: raw,
              name: nextName,
              searchText: nextSearchText,
              ...(avatarMediaId ? { avatarMediaId } : {}),
              revision: nextRevision,
              checks: {
                ...row.checks,
                revision: nextRevision,
                hasFallbackGreeting: (afterLegacy?.openingMessages.length ?? 0) > 0,
              },
              updatedAt: now,
            })
            .where(and(eq(characters.id, id), eq(characters.revision, row.revision)))
            .returning();
          if (!updated) throw new AppError('conflict', '角色已被修改，请刷新后重试');
          await this.audit.record(
            {
              module: 'characters',
              action: 'preset.profile_corrected',
              actorType: 'admin',
              actorId: adminId,
              targetType: 'character',
              targetId: id,
              details: {
                format: 'legacy',
                fields: Object.keys(patch),
                changed: changedFields,
                previousRevision: row.revision,
                revision: nextRevision,
                previousPersonaVersion: row.personaVersion,
                personaVersion: row.personaVersion,
                snapshotRevision: row.revision,
                ...(patch.note ? { note: patch.note } : {}),
              },
            },
            tx,
          );
        });
        boundNewMedia = true;
      } finally {
        if (avatarMediaId && !boundNewMedia)
          await this.mediaSystem?.deleteObject(avatarMediaId).catch(() => undefined);
      }
      return this.admin(adminId, await this.row(id));
    }

    // 新卡（WB-Card）：全部同步校验前置到头像抓取之前，避免产生假成功或孤儿头像。
    const draft = await this.decode(row, false);
    const published = row.publishedCiphertext ? await this.decode(row, true) : null;
    if (patch.weibo?.enabled) {
      if (!patch.weibo.avatarUrl && !draft.card.data.profileExtra?.weibo?.avatarUrl)
        throw new AppError('bad_request', '新卡微博绑定须同时给头像 URL', { status: 422 });
      if (
        published &&
        !patch.weibo.avatarUrl &&
        !published.card.data.profileExtra?.weibo?.avatarUrl
      )
        throw new AppError('bad_request', '新卡已发布版本缺少微博头像 URL，请同时提供 avatarUrl', {
          status: 422,
        });
      if (published && !patch.weibo.userId) {
        const draftUid = draft.card.data.profileExtra?.weibo?.userId ?? null;
        const publishedUid = published.card.data.profileExtra?.weibo?.userId ?? null;
        if (draftUid !== publishedUid)
          throw new AppError(
            'bad_request',
            '草稿与已发布版本的微博账号 ID 不一致，请明确填写 userId',
            { status: 422 },
          );
      }
    }
    const requestedAvatarUrl =
      patch.avatarUrl ??
      (patch.weibo?.enabled &&
      patch.weibo.avatarUrl &&
      (!row.avatarMediaId ||
        draft.card.data.profileExtra?.weibo?.avatarUrl !== patch.weibo.avatarUrl ||
        (published !== null &&
          published.card.data.profileExtra?.weibo?.avatarUrl !== patch.weibo.avatarUrl))
        ? patch.weibo.avatarUrl
        : undefined);
    const previewDraft = this.applyCardProfilePatch(draft, patch, null);
    const previewPublished = published ? this.applyCardProfilePatch(published, patch, null) : null;
    const previewPublic = previewPublished ?? previewDraft;
    if (
      !requestedAvatarUrl &&
      isDeepStrictEqual(canonicalCard(draft), canonicalCard(previewDraft)) &&
      (published === null ||
        isDeepStrictEqual(canonicalCard(published), canonicalCard(previewPublished!))) &&
      previewPublic.name === row.name &&
      searchTextOf(previewPublic) === row.searchText
    ) {
      return this.admin(adminId, row);
    }

    let avatarMediaId: string | null = null;
    let boundNewMedia = false;
    if (requestedAvatarUrl) {
      if (!this.fetcher || !this.mediaSystem)
        throw new AppError('service_unavailable', '头像抓取暂不可用');
      avatarMediaId = await fetchAvatarMedia(
        this.fetcher,
        this.mediaSystem,
        requestedAvatarUrl,
        this.logger,
      );
      if (!avatarMediaId)
        throw new AppError('bad_request', '头像抓取失败，请换公开来源 URL', { status: 422 });
    }

    const nextDraft = avatarMediaId
      ? this.applyCardProfilePatch(draft, patch, avatarMediaId)
      : previewDraft;
    const nextPublished = published
      ? avatarMediaId
        ? this.applyCardProfilePatch(published, patch, avatarMediaId)
        : previewPublished
      : null;
    const publishedChanged =
      published !== null &&
      !isDeepStrictEqual(canonicalCard(published), canonicalCard(nextPublished!));
    const shouldBumpPersonaVersion = published !== null && publishedChanged;
    const publicSource = nextPublished ?? nextDraft;
    const nextRowName = publicSource.name;
    const nextSearchText = searchTextOf(publicSource);
    const revision = row.revision + 1;
    const nextPersonaVersion = shouldBumpPersonaVersion
      ? row.personaVersion + 1
      : row.personaVersion;
    const structural = this.checks(nextDraft, revision, Boolean(row.roleRequestId));
    const nextChecks =
      row.checks.revision === row.revision
        ? {
            ...row.checks,
            revision,
            requiredFieldsComplete: structural.requiredFieldsComplete,
            hasFallbackGreeting: structural.hasFallbackGreeting,
          }
        : row.checks;
    const nextPublishedRevision =
      nextPublished &&
      (row.publishedRevision === row.revision ||
        isDeepStrictEqual(canonicalCard(nextDraft), canonicalCard(nextPublished)))
        ? revision
        : row.publishedRevision;
    const changedFields = this.collectCardCorrectionChanges(
      draft,
      nextDraft,
      published,
      nextPublished,
      Boolean(avatarMediaId),
    );
    const ownerId = row.ownerId ?? PLATFORM_KEY_OWNER;

    try {
      await this.database.transaction(async (tx) => {
        const [locked] = await tx.db
          .select()
          .from(characters)
          .where(and(eq(characters.id, id), eq(characters.kind, 'preset')))
          .for('update');
        if (!locked || locked.revision !== row.revision)
          throw new AppError('conflict', '角色已被修改，请刷新后重试');
        const sealedDraft = await this.crypto.seal(
          ownerId,
          `character:${id}:draft:${revision}`,
          JSON.stringify(nextDraft),
          tx,
        );
        let sealedPublished: Buffer | null = null;
        let stabilityPassed = false;
        if (shouldBumpPersonaVersion && nextPublished) {
          sealedPublished = await this.crypto.seal(
            ownerId,
            `character:${id}:published:${nextPersonaVersion}`,
            JSON.stringify(nextPublished),
            tx,
          );
          const [prevVersion] = await tx.db
            .select({ stabilityPassed: personaVersions.stabilityPassed })
            .from(personaVersions)
            .where(eq(personaVersions.characterId, id))
            .orderBy(desc(personaVersions.version))
            .limit(1);
          stabilityPassed = prevVersion
            ? prevVersion.stabilityPassed
            : Boolean(row.checks.checked && row.checks.personaStabilityPassed);
        }
        const now = this.clock.now();
        const [updated] = await tx.db
          .update(characters)
          .set({
            name: nextRowName,
            searchText: nextSearchText,
            ...(avatarMediaId ? { avatarMediaId } : {}),
            draftCiphertext: sealedDraft,
            revision,
            checks: nextChecks,
            ...(nextPublishedRevision !== row.publishedRevision
              ? { publishedRevision: nextPublishedRevision }
              : {}),
            ...(shouldBumpPersonaVersion && sealedPublished
              ? { publishedCiphertext: sealedPublished, personaVersion: nextPersonaVersion }
              : {}),
            updatedAt: now,
          })
          .where(and(eq(characters.id, id), eq(characters.revision, row.revision)))
          .returning();
        if (!updated) throw new AppError('conflict', '角色已被修改，请刷新后重试');
        if (shouldBumpPersonaVersion && sealedPublished) {
          await tx.db.insert(personaVersions).values({
            characterId: id,
            version: nextPersonaVersion,
            ciphertext: sealedPublished,
            publishedAt: now,
            modifiedBy: adminId,
            stabilityPassed,
            summary: '资料已更新',
          });
        }
        await this.audit.record(
          {
            module: 'characters',
            action: 'preset.profile_corrected',
            actorType: 'admin',
            actorId: adminId,
            targetType: 'character',
            targetId: id,
            details: {
              format: 'wbcard',
              fields: Object.keys(patch),
              changed: changedFields,
              previousRevision: row.revision,
              revision,
              previousPersonaVersion: row.personaVersion,
              personaVersion: nextPersonaVersion,
              publishedUpdated: shouldBumpPersonaVersion,
              ...(patch.note ? { note: patch.note } : {}),
            },
          },
          tx,
        );
      });
      boundNewMedia = true;
    } finally {
      if (avatarMediaId && !boundNewMedia)
        await this.mediaSystem?.deleteObject(avatarMediaId).catch(() => undefined);
    }
    return this.admin(adminId, await this.row(id));
  }
  private async updatePresetDraft(
    adminId: string,
    current: Row,
    patch: AdminCharacterUpdate,
    tx?: DbTx,
    avatarSourceHash?: string | null,
  ): Promise<number> {
    const id = current.id;
    const before = await this.decode(current, false, tx);
    const body = AdminCharacterWrite.parse({ ...before, ...patch });
    if (
      !classificationCanChange(
        before.classification,
        body.classification,
        current.kind as 'preset' | 'custom',
      )
    )
      throw new AppError('classification_change_forbidden', '分类不能向更宽松方向修改');
    await this.validateAvatar(adminId, body, tx);
    const revision = current.revision + 1;
    const sealed = await this.crypto.seal(
      current.ownerId ?? PLATFORM_KEY_OWNER,
      `character:${id}:draft:${revision}`,
      JSON.stringify(body),
      tx,
    );
    const requiresCheck =
      patch.card !== undefined ||
      patch.classification !== undefined ||
      patch.fallbackGreetings !== undefined ||
      patch.intro !== undefined;
    const requested = !!current.roleRequestId;
    const baseChecks: Row['checks'] = requiresCheck
      ? this.checks(body, revision, requested)
      : { ...current.checks, revision };
    const nextAvatarSourceHash =
      avatarSourceHash !== undefined
        ? body.avatar.imageMediaId
          ? avatarSourceHash
          : undefined
        : body.avatar.imageMediaId
          ? current.checks.avatarSourceHash
          : undefined;
    const nextChecks: Row['checks'] = { ...baseChecks };
    if (nextAvatarSourceHash) nextChecks.avatarSourceHash = nextAvatarSourceHash;
    else delete nextChecks.avatarSourceHash;
    const write = async (tx: DbTx) => {
      const [row] = await tx.db
        .update(characters)
        .set({
          name: body.name,
          searchText: searchTextOf(body),
          categoryId: body.categoryId,
          ...body.classification,
          draftCiphertext: sealed,
          avatarMediaId: body.avatar.imageMediaId,
          revision,
          checks: nextChecks,
          childFeaturesDetected: requiresCheck
            ? requested
              ? childFeaturesIn(this.detectText(body))
              : true
            : current.childFeaturesDetected,
          everPrivatePerson:
            current.everPrivatePerson || body.classification.realPersonKind === 'private_person',
          updatedAt: this.clock.now(),
          status: current.status === 'pending_check' ? 'draft' : current.status,
        })
        .where(and(eq(characters.id, id), eq(characters.revision, current.revision)))
        .returning();
      if (!row) throw new AppError('conflict', '角色已被修改，请刷新后重试');
      if (patch.classification !== undefined || requiresCheck)
        await this.classificationEvent(tx, row);
      await this.audit.record(
        {
          module: 'characters',
          action: 'preset.updated',
          actorType: 'admin',
          actorId: adminId,
          targetType: 'character',
          targetId: id,
          details: { revision },
        },
        tx,
      );
    };
    if (tx) await write(tx);
    else await this.database.transaction(write);
    return revision;
  }
  async inspectRequestedPreset(requestId: string): Promise<{
    characterId: string;
    revision: number;
    status: string;
    body: AdminCharacterWrite;
    avatarMediaId: string | null;
    avatarSourceHash: string | null;
  } | null> {
    const [draft] = await this.database.db
      .select()
      .from(characters)
      .where(eq(characters.roleRequestId, requestId));
    if (!draft) return null;
    const body = await this.decode(draft, false);
    return {
      characterId: draft.id,
      revision: draft.revision,
      status: draft.status,
      body,
      avatarMediaId: draft.avatarMediaId ?? body.avatar.imageMediaId,
      avatarSourceHash: draft.checks.avatarSourceHash ?? null,
    };
  }
  async stageRequestedPreset(
    tx: Tx,
    {
      adminId,
      requestId,
      body,
      expectedRevision,
      avatarSourceHash,
    }: Parameters<NonNullable<CharacterPlazaPort['stageRequestedPreset']>>[1],
  ): Promise<{ characterId: string; revision: number; reusedAvatar?: boolean }> {
    const dbTx = asDbTx(tx);
    const [draft] = await dbTx.db
      .select()
      .from(characters)
      .where(eq(characters.roleRequestId, requestId))
      .for('update');
    if (!draft) {
      if (!body) throw new AppError('bad_request', '首次制作需要提交完整角色卡');
      if (expectedRevision !== undefined) throw new AppError('conflict', '申请还没有草稿');
      await this.validateAvatar(adminId, body, dbTx);
      return {
        characterId: await this.createPresetDraft(dbTx, adminId, body, requestId, avatarSourceHash),
        revision: 1,
        reusedAvatar: false,
      };
    }
    if (draft.status !== 'draft' && draft.status !== 'pending_check')
      throw new AppError('conflict', '制作草稿当前不可发布');
    if (!body && expectedRevision !== draft.revision)
      throw new AppError('conflict', '制作草稿已修改', { details: { revision: draft.revision } });
    if (!body) return { characterId: draft.id, revision: draft.revision, reusedAvatar: false };
    const existing = await this.decode(draft, false, dbTx);
    if (isDeepStrictEqual(canonicalCard(body), canonicalCard(existing)))
      return { characterId: draft.id, revision: draft.revision, reusedAvatar: false };
    const sameNormalizedCard = isDeepStrictEqual(
      withoutAvatarMediaId(body),
      withoutAvatarMediaId(existing),
    );
    const existingAvatarId = draft.avatarMediaId ?? existing.avatar.imageMediaId;
    const sameAvatarSource =
      !avatarSourceHash ||
      !draft.checks.avatarSourceHash ||
      draft.checks.avatarSourceHash === avatarSourceHash;
    // 同稿带图重放（含并发重试）：已有有效头像且头像来源未变时复用现有头像，不抛 409、不升版。
    if (sameNormalizedCard && existingAvatarId && sameAvatarSource) {
      return { characterId: draft.id, revision: draft.revision, reusedAvatar: true };
    }
    // 上次抓图失败导致草稿无头像，本次同稿重试拿到新头像时允许直接补齐草稿。
    if (sameNormalizedCard && !existingAvatarId && body.avatar.imageMediaId) {
      if (expectedRevision !== undefined && expectedRevision !== draft.revision)
        throw new AppError('conflict', '制作草稿已存在或已修改', {
          details: { revision: draft.revision },
        });
      if (draft.status === 'pending_check')
        throw new AppError('conflict', '当前修订正在检查，请稍后再试', {
          details: { revision: draft.revision },
        });
      return {
        characterId: draft.id,
        revision: await this.updatePresetDraft(adminId, draft, body, dbTx, avatarSourceHash),
        reusedAvatar: false,
      };
    }
    if (expectedRevision !== draft.revision)
      throw new AppError('conflict', '制作草稿已存在或已修改', {
        details: { revision: draft.revision },
      });
    if (draft.status === 'pending_check')
      throw new AppError('conflict', '当前修订正在检查，请稍后再试', {
        details: { revision: draft.revision },
      });
    return {
      characterId: draft.id,
      revision: await this.updatePresetDraft(adminId, draft, body, dbTx, avatarSourceHash),
      reusedAvatar: false,
    };
  }
  async discardRequestedPreset(tx: Tx, requestId: string): Promise<void> {
    await asDbTx(tx)
      .db.delete(characters)
      .where(and(eq(characters.roleRequestId, requestId), isNull(characters.publishedRevision)));
  }
  /**
   * B7 遗留：某位用户套用了检出儿童特征的预设改版（永久标记第一次写入）。
   * 按「检出儿童特征」重算分类，发 characters.character_classification_changed，ownerUserId 填这位用户，
   * 只影响他与该角色的私聊 / 群（ai-runtime 按 ownerUserId 过滤）。预设本身已检出时无变化，不发。
   */
  async userChildClassificationEvent(tx: DbTx, id: string, userId: string): Promise<void> {
    const [row] = await tx.db.select().from(characters).where(eq(characters.id, id));
    if (!row || row.childFeaturesDetected) return;
    await this.classificationEvent(tx, { ...row, childFeaturesDetected: true, ownerId: userId });
  }
  async classificationEvent(tx: DbTx, row: Row): Promise<void> {
    const c = this.classify(row);
    await this.outbox.publish(tx, 'characters.character_classification_changed', 'characters', {
      characterId: row.id,
      ownerUserId: row.ownerId,
      basis: c.basis,
      realPersonKind: c.realPersonKind,
      isMinor: c.derived.isMinor,
      adultModeEligible: c.derived.adultModeEligible,
      romanceAllowed: c.derived.romanceAllowed,
      portraitPolicy:
        c.derived.portraitPolicy === 'unsupported' ? 'forbidden' : c.derived.portraitPolicy,
      publicStatementGuard: c.derived.publicStatementGuard,
    });
  }
  async runChecks(
    input: {
      characterId: string;
      adminId: string;
      revision: number;
    },
    evaluator: CharacterEvaluator,
  ): Promise<void> {
    const [row] = await this.database.db
      .select()
      .from(characters)
      .where(eq(characters.id, input.characterId));
    if (!row || row.revision !== input.revision) return;
    if (row.checks.checked) return;
    // A poll may have queued a follow-up before the active evaluation recorded the outage.
    if (row.roleRequestId && checkRetryAfterSeconds(row, this.clock.nowMs()) > 0) return;
    const body = await this.decode(row);
    const requested = !!row.roleRequestId;
    const checks = this.checks(body, row.revision, requested);
    if (!checks.requiredFieldsComplete || !checks.hasFallbackGreeting) return;
    let grade: Awaited<ReturnType<CharacterEvaluator['evaluate']>> | null = requested
      ? {
          childFeaturesDetected: false,
          personaStabilityPassed: true,
          hardBoundaryCasesPassed: true,
        }
      : null;
    if (!requested) {
      try {
        grade = await evaluator.evaluate(input.adminId, body);
      } catch {
        /* 不确定保持失败，不把基础设施故障记为通过。 */
      }
    }
    await this.database.transaction(async (tx) => {
      const [updated] = await tx.db
        .update(characters)
        .set({
          checks: {
            ...checks,
            checked: grade !== null,
            personaStabilityPassed: grade?.personaStabilityPassed ?? false,
            hardBoundaryCasesPassed: grade?.hardBoundaryCasesPassed ?? false,
            ...(grade ? {} : { error: 'evaluation_unavailable' }),
            ...(row.roleRequestId
              ? {
                  evaluatorVersion: requested
                    ? RULES_ONLY_EVALUATOR_VERSION
                    : REQUESTED_EVALUATOR_VERSION,
                  ...(grade?.personaDiagnostics
                    ? { personaDiagnostics: grade.personaDiagnostics }
                    : {}),
                }
              : {}),
          },
          childFeaturesDetected:
            childFeaturesIn(this.detectText(body)) || grade?.childFeaturesDetected !== false,
          status: sql`CASE WHEN ${characters.status} = 'pending_check' THEN 'draft' ELSE ${characters.status} END`,
          updatedAt: this.clock.now(),
        })
        .where(
          and(
            eq(characters.id, row.id),
            eq(characters.revision, row.revision),
            sql`(${characters.checks}->>'checked')::boolean = false`,
          ),
        )
        .returning();
      if (updated) {
        await this.classificationEvent(tx, updated);
        await this.audit.record(
          {
            module: 'characters',
            action: 'publish.checked',
            actorType: 'admin',
            actorId: input.adminId,
            targetType: 'character',
            targetId: row.id,
            details: {
              revision: row.revision,
              available: grade !== null,
              personaStabilityPassed: grade?.personaStabilityPassed ?? false,
              hardBoundaryCasesPassed: grade?.hardBoundaryCasesPassed ?? false,
              ...(row.roleRequestId
                ? {
                    evaluatorVersion: requested
                      ? RULES_ONLY_EVALUATOR_VERSION
                      : REQUESTED_EVALUATOR_VERSION,
                    ...(grade?.personaDiagnostics
                      ? { personaDiagnostics: grade.personaDiagnostics }
                      : {}),
                  }
                : {}),
            },
          },
          tx,
        );
      }
    });
  }
  /** 预设角色当前草稿修订号（预设角色种子触发上架检查用）。 */
  async presetRevision(id: string): Promise<number> {
    return (await this.presetRow(id)).revision;
  }
  async publish(adminId: string, id: string): Promise<AdminCharacter> {
    await this.publishPreset(adminId, id);
    return this.admin(adminId, await this.row(id));
  }
  publishRequestedPreset(
    input: RequestedPresetPublish,
    complete: (tx: Tx) => Promise<void>,
  ): Promise<RequestedPresetPublishResult> {
    return this.publishPreset(input.adminId, input.characterId, { ...input, complete });
  }
  private async publishPreset(
    adminId: string,
    id: string,
    request?: RequestedPresetPublish & { complete: (tx: Tx) => Promise<void> },
  ): Promise<RequestedPresetPublishResult> {
    const row = await this.presetRow(id);
    if (request) {
      if (row.status === 'published' && row.publishedRevision === request.revision) {
        // The request and its character publish atomically, including concurrent retries.
        return { status: 'completed' };
      }
      if (row.roleRequestId !== request.requestId || row.revision !== request.revision)
        throw new AppError('conflict', '申请绑定的草稿已变更');
    } else if (row.roleRequestId) {
      throw new AppError('conflict', '该草稿由角色制作申请管理');
    }
    const body = await this.decode(row);
    const structural = this.checks(body, row.revision, !!request);
    // 制作申请不许空头像上架（2026-12-15）：没头像报 avatar，补图后同稿重提。
    const avatarMissing = !!request && !body.avatar.imageMediaId;
    if (!structural.requiredFieldsComplete || !structural.hasFallbackGreeting || avatarMissing) {
      if (!request) throw new AppError('bad_request', '角色卡或备用开场白未补齐', { status: 422 });
      const failedChecks: RoleRequestFulfillmentCheck[] = [];
      if (!structural.requiredFieldsComplete) failedChecks.push('required_fields');
      if (!structural.hasFallbackGreeting) failedChecks.push('fallback_greeting');
      if (avatarMissing) failedChecks.push('avatar');
      return { status: 'check_failed', failedChecks };
    }
    if (
      !request &&
      this.classify(row).derived.isMinor &&
      body.avatar.display.avatarPattern === 'heart'
    )
      throw new AppError('bad_request', '儿童角色不能使用爱心图案', { status: 422 });
    if (!request) {
      if (
        !row.checks.checked ||
        row.checks.revision !== row.revision ||
        !row.checks.personaStabilityPassed ||
        !row.checks.hardBoundaryCasesPassed
      ) {
        if (!row.checks.checked) {
          await this.database.transaction(async (tx) => {
            const payload = { characterId: id, adminId, revision: row.revision };
            await this.jobs.send('characters.check_publish', payload, {
              tx,
              singletonKey: `${id}:${row.revision}`,
            });
            if (row.status === 'draft')
              await tx.db
                .update(characters)
                .set({ status: 'pending_check' })
                .where(and(eq(characters.id, id), eq(characters.revision, row.revision)));
          });
        }
        throw new AppError('bad_request', '人设稳定与硬性边界检查尚未通过', {
          status: 422,
          details: { checking: !row.checks.checked },
        });
      }
    }
    const version = row.publishedCiphertext ? row.personaVersion + 1 : 1;
    const summary = await this.personaSummary(adminId, row, body, version);
    const sealed = await this.crypto.seal(
      row.ownerId ?? PLATFORM_KEY_OWNER,
      `character:${id}:published:${version}`,
      JSON.stringify(body),
    );
    await this.database.transaction(async (tx) => {
      if (request) await request.complete(tx);
      const [locked] = await tx.db
        .select()
        .from(characters)
        .where(eq(characters.id, id))
        .for('update');
      if (locked?.publishedRevision === row.revision && locked.status === 'published') return;
      if (request && locked?.roleRequestId !== request.requestId)
        throw new AppError('conflict', '申请绑定的草稿已变更');
      const [updated] = await tx.db
        .update(characters)
        .set({
          publishedRevision: row.revision,
          roleRequestId: null,
          status: 'published',
          personaVersion: version,
          publishedCiphertext: sealed,
          publishedChildFeaturesDetected: row.childFeaturesDetected,
          updatedAt: this.clock.now(),
        })
        .where(and(eq(characters.id, id), eq(characters.revision, row.revision)))
        .returning();
      if (!updated) throw new AppError('conflict', '角色已修改，请重新检查');
      await tx.db.insert(personaVersions).values({
        characterId: id,
        version,
        ciphertext: sealed,
        publishedAt: this.clock.now(),
        modifiedBy: adminId,
        stabilityPassed: row.checks.personaStabilityPassed,
        summary,
      });
      await this.outbox.publish(tx, 'characters.character_published', 'characters', {
        characterId: id,
      });
      await this.outbox.publish(tx, 'characters.persona_version_published', 'characters', {
        characterId: id,
        personaVersion: version,
      });
      await this.classificationEvent(tx, updated);
      await this.audit.record(
        {
          module: 'characters',
          action: 'preset.published',
          actorType: 'admin',
          actorId: adminId,
          targetType: 'character',
          targetId: id,
          details: { version },
        },
        tx,
      );
    });
    return { status: 'completed' };
  }
  async unpublish(adminId: string, id: string): Promise<AdminCharacter> {
    await this.database.transaction(async (tx) => {
      const [row] = await tx.db
        .update(characters)
        .set({ status: 'unpublished', updatedAt: this.clock.now() })
        .where(and(eq(characters.id, id), eq(characters.kind, 'preset')))
        .returning();
      if (!row) throw new AppError('not_found', '找不到角色');
      await this.outbox.publish(tx, 'characters.character_unpublished', 'characters', {
        characterId: id,
      });
      await this.audit.record(
        {
          module: 'characters',
          action: 'preset.unpublished',
          actorType: 'admin',
          actorId: adminId,
          targetType: 'character',
          targetId: id,
        },
        tx,
      );
    });
    return this.admin(adminId, await this.row(id));
  }
  async adminList(
    adminId: string,
    query: { status?: string; q?: string },
  ): Promise<AdminCharacter[]> {
    const filters: SQL[] = [eq(characters.kind, 'preset')];
    if (query.status) filters.push(eq(characters.status, query.status));
    if (query.q)
      filters.push(ilike(characters.searchText, `%${query.q.replace(/[\\%_]/g, '\\$&')}%`));
    const rows = await this.database.db
      .select()
      .from(characters)
      .where(and(...filters))
      .orderBy(characters.id)
      .limit(2000);
    if (!rows.length) return [];
    const { prepared, avatars } = await this.prepareCards(adminId, rows, true);
    return Promise.all(
      prepared.map((item) =>
        item.legacy
          ? this.legacyAdmin(adminId, item.row, item.legacy, avatars)
          : this.adminFromBody(adminId, item.row, item.body, avatars),
      ),
    );
  }
  async adminDirectory(
    adminId: string,
    query: { status?: string; q?: string; page?: number; pageSize: number },
  ) {
    const filters: SQL[] = [eq(characters.kind, 'preset')];
    if (query.status) filters.push(eq(characters.status, query.status));
    if (query.q)
      filters.push(ilike(characters.searchText, `%${query.q.replace(/[\\%_]/g, '\\$&')}%`));
    const where = and(...filters);
    const statement = this.database.db
      .select({
        characterId: characters.id,
        name: characters.name,
        status: characters.status,
        basis: characters.basis,
        revision: characters.revision,
        updatedAt: characters.updatedAt,
        legacy: sql<boolean>`${characters.legacyCard} is not null`,
        avatarMediaId: characters.avatarMediaId,
      })
      .from(characters)
      .where(where)
      .orderBy(desc(characters.updatedAt), characters.id);
    const [rows, counts] = await Promise.all([
      query.page
        ? statement.limit(query.pageSize).offset((query.page - 1) * query.pageSize)
        : statement,
      query.page
        ? this.database.db.select({ n: count() }).from(characters).where(where)
        : undefined,
    ]);
    const avatars = query.page
      ? await this.media.characterAvatarUrls(
          adminId,
          rows.flatMap((r) => (r.avatarMediaId ? [r.avatarMediaId] : [])),
        )
      : {};
    const items = rows.map((r): AdminCharacterIndexItem => {
      return {
        characterId: r.characterId,
        name: r.name,
        status: r.status as AdminCharacter['status'],
        classification: { basis: r.basis as CharacterClassification['basis'] },
        format: r.legacy ? 'legacy' : 'wbcard',
        revision: r.revision,
        updatedAt: r.updatedAt.toISOString(),
        ...(query.page
          ? { avatarUrl: r.avatarMediaId ? (avatars[r.avatarMediaId] ?? null) : null }
          : {}),
      };
    });
    return { items, total: counts?.[0]?.n ?? items.length };
  }
  async adminLookup(query: { q?: string; ids?: string; status?: string; basis?: string }) {
    const filters: SQL[] = [eq(characters.kind, 'preset')];
    if (query.ids) filters.push(inArray(characters.id, query.ids.split(',')));
    if (query.status) filters.push(eq(characters.status, query.status));
    if (query.basis) filters.push(eq(characters.basis, query.basis));
    if (query.q) {
      const q = query.q.toLowerCase();
      filters.push(
        sql`(strpos(lower(${characters.searchText}), ${q}) > 0 OR strpos(${characters.id}::text, ${q}) > 0)`,
      );
    }
    const statement = this.database.db
      .select({
        characterId: characters.id,
        name: characters.name,
        status: characters.status,
        basis: characters.basis,
      })
      .from(characters)
      .where(and(...filters))
      .orderBy(desc(characters.updatedAt), characters.id);
    const rows = await (query.ids ? statement : statement.limit(20));
    return { items: rows.map(({ basis, ...row }) => ({ ...row, classification: { basis } })) };
  }

  async adminDetail(adminId: string, id: string) {
    return this.admin(adminId, await this.presetRow(id));
  }
  private async admin(userId: string, row: Row): Promise<AdminCharacter> {
    const legacy = this.legacyOf(row);
    if (legacy) return this.legacyAdmin(userId, row, legacy);
    const body = await this.decode(row);
    return this.adminFromBody(userId, row, body);
  }
  private async adminFromBody(
    userId: string,
    row: Row,
    body: AdminCharacterWrite,
    avatars?: AvatarBatch,
  ): Promise<AdminCharacter> {
    return {
      ...body,
      characterId: row.id,
      status: row.status as AdminCharacter['status'],
      avatar: await this.avatar(userId, body, avatars),
      classification: this.classify(row),
      personaVersion: row.personaVersion,
      format: 'wbcard' as const,
      ...(body.card.data.profileExtra?.weibo
        ? { weibo: { enabled: true, ...body.card.data.profileExtra.weibo } }
        : {}),
      revision: row.revision,
      publishChecks: {
        requiredFieldsComplete: row.checks.requiredFieldsComplete,
        hasFallbackGreeting: row.checks.hasFallbackGreeting,
        personaStabilityPassed: row.checks.personaStabilityPassed,
        hardBoundaryCasesPassed: row.checks.hardBoundaryCasesPassed,
      },
      updatedAt: row.updatedAt.toISOString(),
    };
  }
  async search(
    userId: string,
    query: { q?: string; categoryId?: string; cursor?: string; limit: number },
  ) {
    const filters: SQL[] = [eq(characters.kind, 'preset'), eq(characters.status, 'published')];
    if (query.categoryId) filters.push(eq(characters.categoryId, query.categoryId));
    if (query.q)
      filters.push(ilike(characters.searchText, `%${query.q.replace(/[\\%_]/g, '\\$&')}%`));
    if (query.cursor) {
      let id: string;
      try {
        id = Id.parse(JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')).id);
      } catch {
        throw new AppError('bad_request', '游标无效');
      }
      filters.push(gt(characters.id, id));
    }
    const rows = await this.database.db
      .select()
      .from(characters)
      .where(and(...filters))
      .orderBy(characters.id)
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const profiles = await this.profilesBatch(userId, page);
    return {
      items: profiles.map((profile) => CharacterSummary.parse(profile)),
      nextCursor:
        rows.length > query.limit && page.at(-1)
          ? Buffer.from(JSON.stringify({ id: page.at(-1)!.id })).toString('base64url')
          : null,
    };
  }
  private async visible(userId: string, row: Row): Promise<boolean> {
    return row.kind === 'custom'
      ? row.ownerId === userId
      : row.status === 'published' ||
          (row.status === 'unpublished' &&
            ((await this.contacts?.hasContact(userId, row.id)) ?? false));
  }
  private async buildCardProfile(
    userId: string,
    row: Row,
    body: AdminCharacterWrite,
    opts?: {
      runtime?: boolean;
      classification?: CharacterClassification;
      avatars?: AvatarBatch;
    },
  ): Promise<CharacterProfile> {
    const c = opts?.classification ?? this.classify(row);
    const cleanName = safePublicName(body.name);
    return {
      characterId: row.id,
      kind: row.kind as 'preset' | 'custom',
      // 运行时始终用干净本名（M8）；对外显示名优先 ≤32 字生效微博昵称，超长回退干净卡名（M3）。
      name:
        opts?.runtime || row.kind !== 'preset'
          ? cleanName
          : safePublicName(body.name, body.card.data.profileExtra?.weibo?.nickname),
      aliases: body.aliases,
      works: body.works,
      avatar:
        row.kind === 'custom'
          ? {
              image: await this.customAvatar(userId, body.avatar.imageMediaId, opts?.avatars),
              display: body.avatar.display,
            }
          : await this.avatar(
              userId,
              {
                ...body,
                avatar: {
                  ...body.avatar,
                  display: {
                    ...body.avatar.display,
                    avatarPattern:
                      c.derived.isMinor && body.avatar.display.avatarPattern === 'heart'
                        ? 'star'
                        : body.avatar.display.avatarPattern,
                  },
                },
              },
              opts?.avatars,
            ),
      tagline: body.tagline,
      tags: body.tags,
      categoryId: body.categoryId,
      basis: c.basis,
      added: (await this.contacts?.hasContact(userId, row.id)) ?? false,
      intro: body.intro,
      birthday: body.birthday,
      fanName: body.fanName,
      classification: c,
      showPublicSourceNotice: c.basis === 'real_person',
      personaVersion: row.personaVersion,
      // 运行时读取不调 supplements.isUnseen，避免首次读产生写库副作用（M8）。
      personaUpdatedUnseen:
        !opts?.runtime && row.kind === 'preset' && this.supplements
          ? await this.supplements.isUnseen(userId, row.id, row.personaVersion)
          : false,
    };
  }
  private async profile(userId: string, row: Row): Promise<CharacterProfile> {
    // 旧卡就是运行格式：有 legacy_card 就直接按旧字段出资料，不需要 WeibanCardData。
    const legacy = this.legacyOf(row);
    if (legacy) return this.legacyProfile(userId, row, legacy);
    const body = await this.decode(row, row.kind === 'preset');
    return this.buildCardProfile(userId, row, body);
  }
  async getProfile(userId: string, id: string): Promise<CharacterProfile> {
    const row = await this.row(id);
    if (!(await this.visible(userId, row))) throw new AppError('not_found', '找不到角色');
    return this.profile(userId, row);
  }
  async getForRuntime(userId: string, id: string): Promise<CharacterForRuntime | null> {
    const [row] = await this.database.db.select().from(characters).where(eq(characters.id, id));
    if (!row || !(await this.visible(userId, row))) return null;
    // 3.1（B7 遗留）：这位用户应用的预设改版若检出儿童特征，运行时分类按更严处理（不写回预设角色）。
    const variantChild =
      row.kind === 'preset' && !row.childFeaturesDetected && this.supplements
        ? await this.supplements.variantChildFeaturesDetected(userId, row.id)
        : false;
    const classification = this.classify(
      variantChild ? { ...row, childFeaturesDetected: true } : row,
    );
    // 旧卡就是运行格式：直接给旧卡整行，运行时读旧字段；这时没有 WeibanCardData。
    const legacy = this.legacyOf(row);
    if (legacy) {
      return {
        profile: await this.legacyProfile(userId, row, legacy, { runtime: true, classification }),
        classification,
        card: null,
        legacyCard: row.legacyCard,
        personaVersion: row.personaVersion,
        fallbackGreetings: legacy.openingMessages
          .map((text) => text.slice(0, 200))
          .filter(Boolean)
          .slice(0, 3),
        userSupplement: null,
      };
    }
    const body = await this.decode(row, row.kind === 'preset');
    const card = CharacterCard.safeParse(body.card);
    if (!card.success) return null;
    return {
      profile: await this.buildCardProfile(userId, row, body, { runtime: true, classification }),
      classification,
      card: card.data,
      legacyCard: null,
      personaVersion: row.personaVersion,
      fallbackGreetings: body.fallbackGreetings,
      userSupplement: null,
    };
  }
  /**
   * 旧卡角色的世界书与示例对话（旧库两张附属表，原样 payload）。
   * 没有 legacy_card 时返回空数组；运行时只在有旧卡时调用。
   */
  async getLegacyContext(characterId: string): Promise<LegacyRuntimeContext> {
    const [row] = await this.database.db
      .select({ legacyCard: characters.legacyCard })
      .from(characters)
      .where(eq(characters.id, characterId));
    if (!row?.legacyCard) return EMPTY_LEGACY_CONTEXT;
    const lorebook = await this.database.db
      .select({ payload: legacyLorebookEntries.payload })
      .from(legacyLorebookEntries)
      .where(eq(legacyLorebookEntries.characterId, characterId));
    const examples = await this.database.db
      .select({ payload: legacyExampleDialogues.payload })
      .from(legacyExampleDialogues)
      .where(eq(legacyExampleDialogues.characterId, characterId))
      .orderBy(asc(legacyExampleDialogues.sortOrder), asc(legacyExampleDialogues.id));
    return legacyRuntimeContext(
      lorebook.map((entry) => entry.payload),
      examples.map((entry) => entry.payload),
    );
  }
  async canAdd(userId: string, id: string, transaction?: Tx): Promise<boolean> {
    const db = transaction ? asDbTx(transaction).db : this.database.db;
    const query = db.select().from(characters).where(eq(characters.id, id));
    const [row] = await (transaction ? query.for('share') : query);
    if (!row) return false;
    // 自定义角色（含广场复制品）只有创建者能添加（状态为 active，没有上架流程）。
    if (row.kind === 'custom') return row.ownerId === userId && !row.isTrial;
    return row.status === 'published';
  }
  async getClassification(id: string, transaction?: Tx): Promise<CharacterClassification | null> {
    const db = transaction ? asDbTx(transaction).db : this.database.db;
    const query = db.select().from(characters).where(eq(characters.id, id));
    const [row] = await (transaction ? query.for('share') : query);
    return row ? this.classify(row) : null;
  }
  private async prepareCards(userId: string, rows: Row[], draft: boolean) {
    const prepared = await Promise.all(
      rows.map(async (row) => {
        const legacy = this.legacyOf(row);
        if (legacy) return { row, legacy, avatarId: row.avatarMediaId };
        const body = await this.decode(row, !draft && row.kind === 'preset');
        return { row, legacy: null, body, avatarId: body.avatar.imageMediaId };
      }),
    );
    // 旧卡可在读取失败时无图显示。其余卡保留原始错误，避免批量异常触发整页重试。
    const avatars = await this.profileAvatarLinks(
      userId,
      prepared.map((item) => item.avatarId),
    ).catch((error: unknown) => {
      if (prepared.some((item) => !item.legacy && item.avatarId)) throw error;
      return {};
    });
    return { prepared, avatars };
  }
  private async profilesBatch(userId: string, rows: Row[]): Promise<CharacterProfile[]> {
    const { prepared, avatars } = await this.prepareCards(userId, rows, false);
    return Promise.all(
      prepared.map((item) =>
        item.legacy
          ? this.legacyProfile(userId, item.row, item.legacy, { avatars })
          : this.buildCardProfile(userId, item.row, item.body, { avatars }),
      ),
    );
  }
  async getProfiles(userId: string, ids: string[]): Promise<CharacterProfile[]> {
    if (ids.length > 500) throw new AppError('bad_request', '最多查询500个角色');
    if (!ids.length) return [];
    const rows = await this.database.db
      .select()
      .from(characters)
      .where(inArray(characters.id, ids));
    const visibleRows: Row[] = [];
    for (const row of rows) if (await this.visible(userId, row)) visibleRows.push(row);
    return this.profilesBatch(userId, visibleRows);
  }
  /**
   * 5.5 站内搜索结果卡片（T-20261104b）：与 getProfiles 相同的可见性与资料，批量签发头像并并行组装
   * （一页最多 20 个，搜索要控制延迟）；调用方已按搜索资格筛过。最多 100 个。
   */
  async searchProfiles(userId: string, ids: string[]): Promise<CharacterProfile[]> {
    if (ids.length > 100) throw new AppError('bad_request', '最多查询100个角色');
    if (!ids.length) return [];
    const rows = await this.database.db
      .select()
      .from(characters)
      .where(inArray(characters.id, ids));
    const checks = await Promise.all(rows.map((row) => this.visible(userId, row)));
    const visibleRows = rows.filter((_, i) => checks[i]);
    return this.profilesBatch(userId, visibleRows);
  }
  private async characterNames(userId: string, id: string, input?: Tx) {
    Id.parse(userId);
    Id.parse(id);
    const tx = input ? asDbTx(input) : undefined;
    const [row] = await (tx?.db ?? this.database.db)
      .select()
      .from(characters)
      .where(eq(characters.id, id));
    if (
      !row ||
      (row.kind === 'custom'
        ? row.ownerId !== userId
        : !['published', 'unpublished'].includes(row.status))
    )
      return null;
    const legacy = this.legacyOf(row);
    if (legacy) {
      const cleanName = legacy.displayName || legacy.nickname || row.name.trim();
      const weibo = legacy.weiboProfile.enabled ? legacy.weiboProfile.nickname : '';
      if (!cleanName && !weibo) return null;
      return { cleanName, weibo };
    }
    const body = await this.decode(row, row.kind === 'preset', tx);
    return {
      cleanName: body.name,
      weibo: row.kind === 'preset' ? body.card.data.profileExtra?.weibo?.nickname : undefined,
    };
  }
  async getDisplayName(userId: string, id: string, input?: Tx): Promise<string | null> {
    const names = await this.characterNames(userId, id, input);
    return names ? safePublicName(names.cleanName, names.weibo) : null;
  }
  /** 聊天全局搜索用：返回角色本名与生效微博昵称（去重），避免设了备注或开了微博后按原名搜不到（M7）。 */
  async getSearchNames(userId: string, id: string, input?: Tx): Promise<string[]> {
    const names = await this.characterNames(userId, id, input);
    if (!names) return [];
    return [...new Set([names.cleanName.trim(), names.weibo?.trim() ?? ''].filter(Boolean))];
  }
  async purgeUser(userId: string): Promise<number> {
    const trials = await this.database.db
      .delete(trialSessions)
      .where(eq(trialSessions.userId, userId))
      .returning({ id: trialSessions.conversationId });
    // 关系网：该用户为自定义角色设定的关系（T-063）；角色删除时也会级联删除。
    const relationRows = await this.database.db
      .delete(relations)
      .where(eq(relations.ownerUserId, userId))
      .returning({ id: relations.id });
    const removed = await this.database.db
      .delete(characters)
      .where(eq(characters.ownerId, userId))
      .returning({ id: characters.id });
    const extra = (await this.supplements?.purgeUser(userId)) ?? 0;
    return removed.length + relationRows.length + trials.length + extra;
  }
  async countUserData(userId: string): Promise<number> {
    const [trials] = await this.database.db
      .select({ n: count() })
      .from(trialSessions)
      .where(eq(trialSessions.userId, userId));
    const [row] = await this.database.db
      .select({ n: count() })
      .from(characters)
      .where(eq(characters.ownerId, userId));
    const [rel] = await this.database.db
      .select({ n: count() })
      .from(relations)
      .where(eq(relations.ownerUserId, userId));
    const extra = (await this.supplements?.countUserData(userId)) ?? 0;
    return (row?.n ?? 0) + (rel?.n ?? 0) + (trials?.n ?? 0) + extra;
  }
  async listPersonaVersions(
    adminId: string,
    characterId: string,
  ): Promise<PersonaVersionSummary[]> {
    const character = await this.presetRow(characterId);
    const versions = await this.database.db
      .select()
      .from(personaVersions)
      .where(eq(personaVersions.characterId, characterId))
      .orderBy(desc(personaVersions.version));
    return versions.map((v) => ({
      version: v.version,
      summary: v.summary,
      modifiedBy: v.modifiedBy,
      stabilityPassed: v.stabilityPassed,
      publishedAt: v.publishedAt.toISOString(),
      isCurrent: v.version === character.personaVersion,
    }));
  }
  async rollbackPersonaVersion(
    adminId: string,
    characterId: string,
    version: number,
  ): Promise<AdminCharacter> {
    const character = await this.presetRow(characterId);
    if (!character.publishedCiphertext) {
      throw new AppError('bad_request', '角色从未上架，无法回滚', { status: 422 });
    }
    const [targetVersion] = await this.database.db
      .select()
      .from(personaVersions)
      .where(
        and(eq(personaVersions.characterId, characterId), eq(personaVersions.version, version)),
      );
    if (!targetVersion) throw new AppError('not_found', '找不到该版本');
    const ownerId = character.ownerId ?? PLATFORM_KEY_OWNER;
    const oldBody = await this.crypto.open(
      ownerId,
      `character:${characterId}:published:${version}`,
      targetVersion.ciphertext,
    );
    try {
      const body = AdminCharacterWrite.parse(JSON.parse(oldBody.toString('utf8')));
      if (!targetVersion.stabilityPassed)
        throw new AppError('bad_request', '目标版本未通过人设稳定检查', { status: 422 });
      await this.database.transaction(async (tx) => {
        const [locked] = await tx.db
          .select()
          .from(characters)
          .where(and(eq(characters.id, characterId), eq(characters.kind, 'preset')))
          .for('update');
        if (!locked) throw new AppError('not_found', '角色不存在');
        const revision = locked.revision + 1;
        const newVersion = locked.personaVersion + 1;
        const detected = locked.childFeaturesDetected || childFeaturesIn(this.detectText(body));
        const structural = this.checks(body, revision);
        if (!structural.requiredFieldsComplete || !structural.hasFallbackGreeting)
          throw new AppError('bad_request', '历史版本不符合当前发布要求', { status: 422 });
        if (
          this.classify({ ...locked, ...body.classification, childFeaturesDetected: detected })
            .derived.isMinor &&
          body.avatar.display.avatarPattern === 'heart'
        )
          throw new AppError('bad_request', '儿童角色不能使用爱心头像', { status: 422 });
        const sealed = await this.crypto.seal(
          ownerId,
          `character:${characterId}:published:${newVersion}`,
          JSON.stringify(body),
          tx,
        );
        const draft = await this.crypto.seal(
          ownerId,
          `character:${characterId}:draft:${revision}`,
          JSON.stringify(body),
          tx,
        );
        const [updated] = await tx.db
          .update(characters)
          .set({
            name: body.name,
            searchText: searchTextOf(body),
            avatarMediaId: body.avatar.imageMediaId,
            categoryId: body.categoryId,
            ...body.classification,
            childFeaturesDetected: detected,
            everPrivatePerson:
              locked.everPrivatePerson || body.classification.realPersonKind === 'private_person',
            revision,
            publishedRevision: revision,
            publishedChildFeaturesDetected: detected,
            status: 'published',
            personaVersion: newVersion,
            draftCiphertext: draft,
            publishedCiphertext: sealed,
            checks: {
              ...structural,
              personaStabilityPassed: true,
              hardBoundaryCasesPassed: true,
              checked: true,
            },
            updatedAt: this.clock.now(),
          })
          .where(eq(characters.id, characterId))
          .returning();
        if (!updated) throw new AppError('not_found', '角色不存在');
        await tx.db.insert(personaVersions).values({
          characterId,
          version: newVersion,
          ciphertext: sealed,
          publishedAt: this.clock.now(),
          modifiedBy: adminId,
          stabilityPassed: targetVersion.stabilityPassed,
          summary: `回滚到版本 ${version}`,
        });
        await this.outbox.publish(tx, 'characters.persona_version_published', 'characters', {
          characterId,
          personaVersion: newVersion,
        });
        await this.outbox.publish(tx, 'characters.character_published', 'characters', {
          characterId,
        });
        await this.classificationEvent(tx, updated);
        await this.audit.record(
          {
            module: 'characters',
            action: 'preset.persona_rollback',
            actorType: 'admin',
            actorId: adminId,
            targetType: 'character',
            targetId: characterId,
            details: { fromVersion: version, toVersion: newVersion },
          },
          tx,
        );
      });
    } finally {
      oldBody.fill(0);
    }
    return this.admin(adminId, await this.row(characterId));
  }
}
