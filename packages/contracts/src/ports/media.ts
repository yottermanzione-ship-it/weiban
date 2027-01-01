import type { LinkPreview, MediaObject, MediaPurpose } from '../http/media.js';
import type { Voice } from '../http/assets.js';
import type { Tx } from './common.js';

/** 媒体元数据（不含短期下载链接；事务内校验与写路径按此读取，不签发无用链接）。 */
export interface MediaMetadata {
  mediaId: string;
  purpose: MediaPurpose;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
}

/** media 提供：验证头像归属及取得短期访问链接。不存在/无权访问时统一 not_found。 */
export interface MediaReadPort {
  getMedia(userId: string, mediaId: string, tx?: Tx): Promise<MediaObject>;
  /** 仅读取用户有权访问的 ready 媒体元数据，不签发下载链接；持有事务时必须传 tx。 */
  getMediaMetadata?(userId: string, mediaId: string, tx?: Tx): Promise<MediaMetadata>;
  /** 批量读取用户有权访问的 ready 媒体元数据（一次 SQL），不签发下载链接；持有事务时必须传 tx。 */
  getMediaMetadataMany?(
    userId: string,
    mediaIds: readonly string[],
    tx?: Tx,
  ): Promise<Record<string, MediaMetadata>>;
}

/** 角色目录批量签发当前页头像，保留既有接收者和用途校验。 */
export interface MediaAvatarReadPort extends MediaReadPort {
  characterAvatarUrls(userId: string, ids: readonly string[]): Promise<Record<string, string>>;
}

/**
 * 3.0：系统读写媒体（L5，D-L5-01）。提供方 media；调用方 model-access（取图给识图、存生成结果）、ai-runtime、
 * chat（校验用户发送的 mediaId 归属与用途）、moments、growth、library、importer、plaza。
 */
export interface MediaSystemPort {
  /** 校验某用户能否把这个媒体用于某用途（发消息、发朋友圈）；不属于本人或用途不符返回 false。持有事务时必须传 tx。 */
  canUse(
    userId: string,
    mediaId: string,
    allowedPurposes: MediaPurpose[],
    tx?: Tx,
  ): Promise<boolean>;
  /** 校验归属与用途并同时返回元数据（不含下载链接）；不可用时返回 null。持有事务时必须传 tx。 */
  findUsable?(
    userId: string,
    mediaId: string,
    allowedPurposes: MediaPurpose[],
    tx?: Tx,
  ): Promise<MediaMetadata | null>;
  /** 批量校验归属与用途并返回可用媒体元数据（一次 SQL，不含下载链接）。持有事务时必须传 tx。 */
  findUsableMany?(
    userId: string,
    mediaIds: readonly string[],
    allowedPurposes: MediaPurpose[],
    tx?: Tx,
  ): Promise<Record<string, MediaMetadata>>;
  /** 读取原始字节（识图、语音识别、导入截图）。只在服务器内部使用。 */
  readBytes(mediaId: string): Promise<{ bytes: Uint8Array; mimeType: string }>;
  /** 保存系统生成的文件（角色发图、角色语音、宠物照片）。 */
  putObject(input: {
    ownerUserId: string | null;
    purpose: MediaPurpose;
    bytes: Uint8Array;
    mimeType: string;
    durationMs?: number;
    /** Validated public source. The media service only persists a reference, never a second copy. */
    weiboSourceUrl?: string;
    /** Stable receipt/position ID preserved across retries. */
    originalWeiboImageKey?: string;
  }): Promise<MediaObject>;
  /** 复制一份给另一用途（「添加到表情」、广场公开头像 plaza_avatar）。 */
  copyObject(input: {
    mediaId: string;
    ownerUserId: string | null;
    purpose: MediaPurpose;
  }): Promise<MediaObject>;
  /** 物理删除（导入截图随原文删除、作品删除时的公开头像）。 */
  deleteObject(mediaId: string, tx?: Tx): Promise<void>;
}

/** 3.0：语音转文字结果写入（MED-03）。提供方 media；调用方 ai-runtime。写入后 media 发 media.transcript_ready 更新。 */
export interface MediaTranscriptPort {
  setTranscript(input: {
    mediaId: string;
    status: 'ready' | 'failed' | 'unavailable';
    text: string | null;
  }): Promise<void>;
  getTranscript(
    mediaId: string,
    /** 调用方持有事务时必须传入，读取转写及解密密钥使用同一连接。 */
    tx?: Tx,
  ): Promise<{ status: 'pending' | 'ready' | 'failed' | 'unavailable'; text: string | null }>;
}

/** 3.0：素材库读取（ai-runtime 选表情包、growth 选卡面、calls 读兜底音频）。 */
export interface MediaAssetReadPort {
  listStickersForCharacter(
    characterId: string,
  ): Promise<Array<{ stickerId: string; mediaId: string; description: string; tags?: string[] }>>;
  listUserVoices(
    userId: string,
    characterId?: string | null,
  ): Promise<{ items: Voice[]; dedicatedVoiceId?: string | null }>;
  /** 只返回本角色已核准的音色。MiMo 复刻也可引用角色唯一的旧平台样音。 */
  messageVoiceId?(
    characterId: string,
    voiceId: string,
    modelKey: string,
    tx?: Tx,
    expectedSampleId?: string,
  ): Promise<string | null>;
  /** 仅供管理端绑定与回显，不返回合成信息。 */
  getVoiceForBinding(voiceId: string): Promise<{ name: string; enabled: boolean } | null>;
  /** 不传角色时仅匹配通用音色。 */
  getVoice(
    voiceId: string,
    characterId?: string | null,
    tx?: Tx,
  ): Promise<{
    voiceId: string;
    name: string;
    providerVoiceKey: string;
    modelKey: string;
    enabled: boolean;
    careFallbackMediaId: string | null;
    /** Internal-only: encrypted reference sample and migration provenance. */
    sampleMediaId?: string | null;
    tags?: string[];
  } | null>;
  /**
   * 按供应商音色键找已启用的媒体音色。旧卡角色的 voice_json / qwen_voice_id 存的是供应商
   * 音色 id，不是 media.voices 的主键；音色解析先按主键找，找不到再按这个键找。
   */
  findEnabledVoiceByProviderKey?(
    providerVoiceKey: string,
    characterId?: string | null,
  ): Promise<{ voiceId: string } | null>;
  listCardTemplates(
    kind: string,
    portraitFreeOnly: boolean,
    /** 历史人物发图只允许古风插画；省略时不限制风格。 */
    classicalStyleOnly?: boolean,
  ): Promise<Array<{ templateId: string; mediaId: string }>>;
}

/** 3.0：链接预览与可访问性检查（MED-05）。提供方 media。 */
export interface LinkPreviewPort {
  /** 安全抓取网页封面并转存为本人 chat_image；复用同名 HTTP 设施及其 SSRF、大小、转码与限流保护。 */
  previewForUser?(userId: string, url: string): Promise<LinkPreview>;
  preview(url: string): Promise<{
    reachable: boolean;
    title: string | null;
    description: string | null;
    source: string | null;
  }>;
}
