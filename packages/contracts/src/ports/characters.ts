import type { PortResult, Tx } from './common.js';
import type { AdminScenarioMode } from '../http/admin-content.js';

/** 7.1：运行时读取平台维护的情景预设；不读取用户内容，支持调用方事务。 */
export interface ScenarioModeReadPort {
  listScenarioModes(tx?: Tx): Promise<AdminScenarioMode[]>;
}
import type { CharacterCard } from '../character-card.js';
import type { LegacyDialogueExample, LegacyKnowledgeEntry } from '../legacy-character-card.js';
import type {
  AdminCharacterWrite,
  CharacterClassification,
  CharacterClassificationInput,
  CharacterProfile,
  CharacterSummary,
} from '../http/characters.js';
import type { CharacterRelation, SupplementConflict } from '../http/character-extras.js';
import type {
  RoleRequestFulfillmentCheck,
  RoleRequestPersonaDiagnostics,
} from '../http/role-requests.js';
import type {
  PlazaOfficialPersona,
  PlazaSnapshot,
  PlazaSnapshotClassification,
} from '../http/plaza.js';

/** 通知显示专用：只返回名字，不加载头像或向调用方提供角色卡上下文，不派生供应商调用。 */
export interface CharacterNameReadPort {
  getDisplayName(userId: string, characterId: string, tx?: Tx): Promise<string | null>;
}

/** 旧卡角色的世界书与示例对话（旧库两张附属表）。没有旧卡时两个数组都为空。 */
export interface LegacyRuntimeContext {
  lorebook: LegacyKnowledgeEntry[];
  examples: LegacyDialogueExample[];
}

/** AI 运行时生成回复所需的角色数据。 */
export interface CharacterForRuntime {
  profile: CharacterProfile;
  classification: CharacterClassification;
  /**
   * 新卡（WB-Card）角色为卡片正文；旧卡角色为 null。
   * 旧卡角色不转新卡，运行时直接读 `legacyCard` 的旧字段。
   */
  card: CharacterCard | null;
  /**
   * 旧卡整行（旧库 characters_v2 的 JSON）。非 null 表示这是旧卡角色，**旧卡就是运行格式**；
   * 新卡角色为 null。
   */
  legacyCard: Record<string, unknown> | null;
  personaVersion: number;
  /** 备用开场白（未配置模型时用，CHR-03 第 6 条）。旧卡角色取 opening_messages_json。 */
  fallbackGreetings: string[];
  /** 当前用户的「我的补充设定」（CHR-09，L6 前为 null）。只是自由文本，永不参与硬性边界判定。 */
  userSupplement: string | null;
}

/** 提供方：characters。 */
export interface CharacterReadPort {
  /** 用户视角的角色数据：预设角色对所有人可读；自定义角色只有创建者可读，否则返回 null。 */
  getForRuntime(userId: string, characterId: string): Promise<CharacterForRuntime | null>;
  /**
   * 旧卡角色（有 legacy_card）的世界书与示例对话，直接来自旧库两张附属表。
   * 没有旧卡或没有数据时返回空数组。可选：测试桩可以不实现。
   */
  getLegacyContext?(characterId: string): Promise<LegacyRuntimeContext>;
  /** 可选事务用于资格闸门：锁定当前分类，与消息/模式写入共享同一提交。 */
  getClassification(characterId: string, tx?: Tx): Promise<CharacterClassification | null>;
  /** 添加资格：上架预设或本人可用自定义角色；可共享调用方事务并锁定角色行。 */
  canAdd(userId: string, characterId: string, tx?: Tx): Promise<boolean>;
  getProfiles(userId: string, characterIds: string[]): Promise<CharacterProfile[]>;
}

// ---------- 3.0：关系网（SOC-01）、作品链接、广场（L4～L7） ----------

/**
 * 关系网读取。提供方 characters；调用方 ai-runtime（群聊、朋友圈互评、私聊提起、名片、共享记忆、拉群）、
 * policy（识图认人名单）、chat 不调用。userId 用于带上该用户为自定义角色设定的关系。
 */
export interface CharacterRelationReadPort {
  /** 两个角色之间的关系；没有为 null。 */
  getRelation(
    userId: string,
    characterAId: string,
    characterBId: string,
  ): Promise<CharacterRelation | null>;
  /** 某角色的全部关系（预设之间 + 该用户设定的自定义之间）。 */
  listRelations(userId: string, characterId: string): Promise<CharacterRelation[]>;
  /** 多个角色涉及的可见关系，每条双向关系只返回一次。 */
  listRelationsForCharacters(userId: string, characterIds: string[]): Promise<CharacterRelation[]>;
}

/** 作品链接库读取（MED-05）。只返回 enabled 且最近一次检查通过的链接。 */
export interface CharacterWorkLinkReadPort {
  listUsableWorkLinks(characterId: string): Promise<
    Array<{
      workLinkId: string;
      title: string;
      url: string;
      source: string | null;
      appHint: 'music' | 'video' | 'web';
      coverMediaId: string | null;
    }>
  >;
  /** 可访问性检查结果回写（AI / 定时任务）。 */
  recordLinkCheck(workLinkId: string, ok: boolean): Promise<void>;
}

/** 预设角色默认音色（MED-03）。 */
export interface CharacterVoiceReadPort {
  getDefaultVoiceId(characterId: string): Promise<string | null>;
  /** 只返回音色键和已被其他角色指定的音色 ID，不向素材层传人设、昵称或联系人。 */
  voiceScope(
    characterId: string | null,
    candidateIds: string[],
    tx?: Tx,
    checkUnassignedLegacy?: boolean,
  ): Promise<{
    defaultKey: string | null;
    /** 只有未指定媒体主键的旧预设，才允许按供应商键兼容查询。 */
    legacyKey: boolean;
    assignedElsewhere: string[];
    /** 尚未迁入默认绑定的其他旧预设，占用这些媒体主键或供应商键。 */
    legacyElsewhere: string[];
  }>;
}

/**
 * 广场配合（persona-plaza.md 第 2 节，D-L7-03）。提供方 characters；调用方只有 plaza。
 * 幂等键：createFromSnapshot / applyVariant 以 plaza 的 adoptionId 为幂等键，重试不会建出两个角色。
 */
export type RequestedPresetPublishResult =
  | { status: 'checking'; retryAfterSeconds: number }
  | {
      status: 'check_failed';
      failedChecks: RoleRequestFulfillmentCheck[];
      personaDiagnostics?: RoleRequestPersonaDiagnostics;
    }
  | { status: 'completed' };

export interface CharacterPlazaPort {
  /** 读取申请已暂存的草稿（用于带头像重试去重与避免重复抓图）。 */
  inspectRequestedPreset?(requestId: string): Promise<{
    characterId: string;
    revision: number;
    status: string;
    body: AdminCharacterWrite;
    avatarMediaId: string | null;
    avatarSourceHash: string | null;
  } | null>;
  /** 持有申请锁时写入唯一草稿。 */
  stageRequestedPreset?(
    tx: Tx,
    input: {
      adminId: string;
      requestId: string;
      body?: AdminCharacterWrite;
      expectedRevision?: number;
      avatarSourceHash?: string | null;
    },
  ): Promise<{ characterId: string; revision: number; reusedAvatar?: boolean }>;
  /** 仅在同一发布事务中结案；回调负责锁住申请并核对状态。 */
  publishRequestedPreset?(
    input: {
      adminId: string;
      requestId: string;
      characterId: string;
      revision: number;
      resume?: true;
    },
    complete: (tx: Tx) => Promise<void>,
  ): Promise<RequestedPresetPublishResult>;
  discardRequestedPreset?(tx: Tx, requestId: string): Promise<void>;
  /** 按白名单生成自定义角色快照；everPrivatePerson = true 返回 forbidden。 */
  buildPublishSnapshot(
    userId: string,
    characterId: string,
  ): Promise<
    PortResult<Extract<PlazaSnapshot, { kind: 'custom_character' }>, 'not_found' | 'forbidden'>
  >;
  /** 预设改版快照（用户的补充设定）；没有补充设定返回 not_found。 */
  buildVariantSnapshot(
    userId: string,
    presetCharacterId: string,
  ): Promise<PortResult<Extract<PlazaSnapshot, { kind: 'preset_variant' }>, 'not_found'>>;
  /** 按快照新建自定义角色（origin = plaza_copy，分类锁定只能更严，数据库触发器保证）。 */
  createFromSnapshot(input: {
    userId: string;
    snapshot: PlazaSnapshot;
    origin: { workId: string; version: number; authorName: string };
    idempotencyKey: string;
  }): Promise<PortResult<{ characterId: string }, 'preset_not_found'>>;
  /** 应用改版：写入用户对预设角色的补充设定。 */
  applyVariant(input: {
    userId: string;
    presetCharacterId: string;
    variantText: string;
    origin: { workId: string; version: number; authorName: string };
    idempotencyKey: string;
    /**
     * 3.1：改版快照的 PlazaPresetVariantSnapshot.childFeaturesDetected（可选，省略视为 false）。
     * 与预设分类取更严的一边，只存在这位用户的补充设定上，运行时分类按更严处理，不写回预设角色。
     */
    childFeaturesDetected?: boolean;
  }): Promise<PortResult<void, 'not_found'>>;
  /** 更新到新版本：替换人设类字段（分类只会更严）。 */
  updateFromSnapshot(input: {
    userId: string;
    characterId: string;
    snapshot: PlazaSnapshot;
    version: number;
  }): Promise<PortResult<void, 'not_found' | 'classification_loosened'>>;
  /** 管理员更正（ADM-09 第 6 条）：只能更严；变化后照常发 characters.character_classification_changed。 */
  tightenClassification(
    characterId: string,
    classification: CharacterClassificationInput,
    reason: string,
  ): Promise<PortResult<void, 'not_found' | 'classification_loosened'>>;
  /** 来源关系：plaza 用于找下游角色、显示来源标注。 */
  getPlazaOrigin(characterId: string): Promise<{ workId: string; version: number } | null>;
  /** 自定义角色当前分类（发布新版本时与上一版比较）。 */
  getSnapshotClassification(characterId: string): Promise<PlazaSnapshotClassification | null>;
  /**
   * 3.5（角色广场「微伴角色」tab）：符合条件的已上架预设角色 ID（角色库默认顺序，最多 1000 个）。
   * 可选：未实现时「微伴角色」tab 返回 service_unavailable。
   */
  listOfficialIds?(query: { q?: string; categoryId?: string }): Promise<string[]>;
  /** 3.5：按给定顺序返回这些已上架预设角色的卡片（不存在 / 未上架的跳过）。 */
  getOfficialCards?(userId: string, characterIds: string[]): Promise<CharacterSummary[]>;
  /** 3.5：已上架预设角色的资料 + 公开的基本人设摘要；不存在 / 未上架返回 null。 */
  getOfficialProfile?(
    userId: string,
    characterId: string,
  ): Promise<{ profile: CharacterProfile; persona: PlazaOfficialPersona } | null>;
}

/** 补充设定写入（importer 导入结果确认、plaza 应用改版之外的系统写入）。提供方 characters。 */
export interface CharacterSupplementPort {
  getSupplement(userId: string, characterId: string): Promise<string | null>;
}

// ---------- 3.1 补登（此前是服务器内部令牌，积压 ㉕ / ㉖ / ㉝） ----------

/**
 * 3.1：补充设定冲突项写入（T-079 / T-081 已实现的 CHARACTER_SUPPLEMENT_CONFLICTS 转为契约）。提供方 characters；调用方 ai-runtime。
 * 流程：用户保存补充设定 → characters 清空旧冲突、发 characters.supplement_changed(saved) → ai-runtime 对比公开资料 →
 * 调本端口写入。expectedTextSha256 是 ai-runtime 对比时读到的补充设定原文的 sha256（十六进制）；与当前不一致（用户又改过）
 * 时返回 stale、不写入。写入后 characters 发 data.changed(section = supplement)。
 */
export interface CharacterSupplementConflictsWritePort {
  setConflicts(
    userId: string,
    characterId: string,
    conflicts: SupplementConflict[],
    expectedTextSha256?: string,
  ): Promise<PortResult<void, 'not_found' | 'stale'>>;
}

/**
 * 3.1：儿童特征检出写回（T-089 已实现的 CHARACTER_CHILD_FEATURES_WRITER 转为契约）。提供方 characters；调用方 ai-runtime。
 * 只能从否变是；只对用户自己的自定义角色生效（预设角色不写回，见 PlazaPresetVariantSnapshot.childFeaturesDetected）。
 * 返回是否发生了变化；变化时照常发 characters.character_classification_changed。
 */
export interface CharacterChildFeaturesWritePort {
  markChildFeaturesDetected(userId: string, characterId: string): Promise<boolean>;
}

/** T-103：独立试聊会话授权。快照角色仅当前用户可用，不代表正式好友。 */
export interface CharacterTrialReadPort {
  getTrial(
    input: { userId: string; characterId: string; conversationId: string },
    tx?: Tx,
  ): Promise<{ epoch: string; expiresAt: string } | null>;
}

/** T-103：characters 结束试聊时，同一事务清除 ai-runtime 的临时回复数据。由装配入口绑定。 */
export interface CharacterTrialCleanupPort {
  purgeTrial(
    tx: Tx,
    input: { userId: string; characterId: string; conversationId: string },
  ): Promise<void>;
}

/**
 * 3.1（积压 ㉖）：「发布新版本」时生成人设更新摘要的可选 AI 接入点。提供方 ai-runtime（T-081 的 PersonaUpdateSummaryService）；
 * 调用方 characters（管理员发布预设角色新人设版本时）。characters 是底层，不 import ai-runtime：令牌定义在 characters，
 * 由装配入口绑定；未绑定或返回 null 时用管理员填写的摘要或「资料已更新」兜底，不阻塞发布。
 * 用平台账户计费（purpose = admin_persona_check）；幂等键 = characterId + version。
 */
export interface PersonaUpdateSummarizerPort {
  summarize(input: {
    adminId: string;
    characterId: string;
    before: CharacterCard | null;
    after: CharacterCard;
    version: number;
  }): Promise<string | null>;
}

/**
 * 5.5（T-20261104b）：站内搜索的查询。由服务端平台内核标准化（NFKC、大小写、空白与固定标点；
 * 拼音在本地生成），各投影的提供方用同一套打分，分数可以直接比较。
 */
export interface SiteSearchTextQuery {
  key: string;
  chars: number;
  ascii: boolean;
  hasCjk: boolean;
  pinyin: string;
  tooLong: boolean;
}

/** 5.5：角色投影的一条命中（每个角色只给最好的一条）。 */
export interface CharacterSearchNameHit {
  characterId: string;
  /** official = 已上架预设；own = 本人的非试聊自定义角色（只会出现在本人的查询里）。 */
  scope: 'official' | 'own';
  displayName: string;
  score: number;
  match: 'exact' | 'prefix' | 'pinyin' | 'initials' | 'contains';
  /** 不是名字本身命中时，命中的别名 / 关键词。 */
  matchedTerm: { text: string; kind: 'alias' | 'keyword' } | null;
  /** 本站已审核资料生成的一句身份说明；没有为 null。 */
  identity: string | null;
  /** 5.6：后台人工关联的实体键（只有官方角色可能有）；没有为 null。 */
  entityKey: string | null;
  /** 5.6：实体登记的第一条公开出处；没有为 null。 */
  sourceUrl: string | null;
}

/** 5.5：错字近似（只用于「你是否想找」，不进结果）。 */
export interface CharacterSearchTypoHit {
  text: string;
  kind: 'homophone' | 'edit';
  scope: 'official' | 'own';
}

/** 5.5：结果卡片（重新核对过资格）。 */
export interface CharacterSearchCard {
  summary: CharacterSummary;
  scope: 'official' | 'own';
  /** 本人角色是从广场复制来的：来源作品 ID；否则 null。 */
  plazaWorkId: string | null;
}

/**
 * 5.5：站内搜索的角色一侧（提供方 characters，调用方 plaza 的聚合层）。
 * 官方角色只算已上架预设；本人角色只按 owner 查，私人卡片、导入资料绝不进别人的结果。
 * 不调用模型、不收费。
 */
export interface CharacterSearchPort {
  /** 名字 / 别名 / 关键词命中（精确、前缀、拼音、首字母、包含），每个角色一条，最多 400 个角色。 */
  matchNames(userId: string, query: SiteSearchTextQuery): Promise<CharacterSearchNameHit[]>;
  /** 错字近似（同音字、单处编辑），只给建议用。 */
  typoNames(userId: string, query: SiteSearchTextQuery): Promise<CharacterSearchTypoHit[]>;
  /** 按给定顺序返回结果卡片；不再可搜（下架、不是本人、试聊）的跳过。 */
  searchCards(userId: string, characterIds: string[]): Promise<CharacterSearchCard[]>;
  /**
   * 5.6：按公开资料标识查后台登记的实体（站外候选合并用）。没登记的标识不返回；
   * 返回的 characterIds 只含仍上架的官方角色。只读、不调用模型。
   */
  resolveEntities(identifiers: string[]): Promise<CharacterSearchEntity[]>;
}

/** 5.6（T-20261104e）：后台登记的搜索实体（经核实的公开资料标识或平台人工关联）。 */
export interface CharacterSearchEntity {
  entityKey: string;
  displayName: string;
  /** 后台核实的身份说明；没填为 null。 */
  identity: string | null;
  sources: Array<{ url: string; title: string; site: string | null }>;
  /** 本次查询里命中这个实体的标识。 */
  identifiers: string[];
  /** 关联且仍上架的官方角色（按关联先后）。 */
  characterIds: string[];
}
