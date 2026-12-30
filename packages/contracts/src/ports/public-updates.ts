/**
 * 公开动态端口（D-L3-02，SIM-03、ADM-03）。
 * - PublicUpdateReadPort：提供方 characters，使用方 ai-runtime（推演、聊天上下文、时间线、主动分享）。
 *   只返回 status = effective 且生效日期已到的动态；候选、驳回、撤回的动态永远不返回（SAFE-02）。
 * - 候选搜索使用契约 3.0 的 ModelGatewayMediaPort.webSearch（prd-answers.md 第 7 节的 WebSearchProvider），
 *   purpose = admin_public_update_search、billingOwner = platform。
 */
import type { Tx } from './common.js';
import type { PublicUpdateKind, PublicHighlights } from '../http/public-updates.js';

export interface EffectivePublicUpdate {
  updateId: string;
  characterId: string;
  kind: PublicUpdateKind;
  content: string;
  startDate: string;
  endDate: string | null;
  effectiveDate: string;
  sourceUrl: string;
  /** recent = 近期（尚未结束）；past = 已结束，角色以过去时提起（SIM-03 第 6 条）。 */
  phase: 'recent' | 'past';
}

export interface PublicUpdateReadPort {
  /** 临发圈时锁定该来源并核对有效状态，旧草稿本身不构成授权。 */
  publishable?(characterId: string, updateId: string, transaction?: Tx): Promise<boolean>;
  /** 用户私聊和资料页共用，只有自己的好友，忽略未确认的资料。 */
  highlights?(userId: string, characterId: string): Promise<PublicHighlights>;
  /** 角色人设的公开补充。与短期展示列表分开，保留最近作品和获奖，也能按明确提及的作品取回旧条目。 */
  personaHighlights?(
    userId: string,
    characterId: string,
    title?: string,
  ): Promise<PublicHighlights & { queryOnlyIds?: string[] }>;
  highlightsCurrent?(
    characterId: string,
    asOfDate: string,
    ids: string[],
    tx?: Tx,
  ): Promise<boolean>;
  /**
   * 某角色在 asOfDate（YYYY-MM-DD）已生效的公开动态，按开始日期倒序。
   * pastDays：结束超过这么多天的「经历」不再返回（默认 90）。
   */
  listEffective(
    characterId: string,
    asOfDate: string,
    opts?: { limit?: number; pastDays?: number; weiboOnly?: boolean },
  ): Promise<EffectivePublicUpdate[]>;
}
