import { Inject, Injectable } from '@nestjs/common';
import {
  Id,
  type CharacterForRuntime,
  type ContactsReadPort,
  type IdentityAccountStatusPort,
  type MomentsReadPort,
  type Tx,
  type WeiboPublicationPort,
} from '@weiban/contracts';
import { asDbTx, CLOCK, DATABASE, type Clock, type Database } from '../../../platform/index.js';
import { localDate } from '../../../platform/time/local-time.js';
import { WEIBO_PUBLICATION_PORT } from '../../characters/index.js';
import { CONTACTS_READ_PORT } from '../../contacts/index.js';
import { IDENTITY_ACCOUNT_STATUS_PORT } from '../../identity/index.js';
import { MOMENTS_READ_PORT } from '../../moments/index.js';
import { activityIntent } from '../domain/role-activity.js';
import {
  roleWeiboParts,
  shiftBeijingDate,
  WEIBO_AMBIENT_WINDOW_DAYS,
  WEIBO_CANDIDATE_LIMIT,
  WEIBO_QUERY_MAX_ITEMS,
  WEIBO_QUERY_WINDOW_DAYS,
  weiboIntent,
  type RoleWeiboParts,
  type WeiboSources,
} from '../domain/role-weibo.js';
import { weiboPostIdentity } from '../domain/weibo.js';

interface MuseWeiboRow {
  character_id: string;
  author_nickname: string;
  author_weibo_id: string;
  source_url: string;
  text: string;
  published_on: string;
  accepted_at: Date;
  public_update_id: string;
  image_media_ids: (string | null)[];
}

const EMPTY_PARTS: RoleWeiboParts = { profile: '', turn: '', sources: undefined };

/**
 * 角色对本人「已由 Muse 同步到朋友圈」公开微博的自然感知与发送前撤回保护。
 *
 * 三重口径联动：
 * 1) ai_runtime.muse_weibo_inbox：只读本角色已进入 publishing/published 且有 public_update_id 的正式 Muse 投稿，保留原帖日期与完整原文；
 * 2) characters（WeiboPublicationPort.verifyPublicPosts）：核验角色仍为已上架、非私人（含历史标注）、绑定仍匹配且不重名混淆、public_updates 仍 effective；
 * 3) moments（MomentsReadPort.listVisibleForwardedPublicSourceIds）：核验当前活跃好友的朋友圈确实存在且可见该条原文转发。
 */
@Injectable()
export class PublicWeiboService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(WEIBO_PUBLICATION_PORT) private readonly publication: WeiboPublicationPort,
    @Inject(MOMENTS_READ_PORT) private readonly moments: MomentsReadPort,
    @Inject(CONTACTS_READ_PORT) private readonly contacts: ContactsReadPort,
    @Inject(IDENTITY_ACCOUNT_STATUS_PORT) private readonly accounts: IdentityAccountStatusPort,
  ) {}

  async forChat(userId: string, role: CharacterForRuntime, query: string): Promise<RoleWeiboParts> {
    if (activityIntent(query) === 'private') return EMPTY_PARTS;
    if (role.profile.kind !== 'preset' || role.classification?.realPersonKind === 'private_person')
      return EMPTY_PARTS;
    const characterId = role.profile.characterId;
    if (!Id.safeParse(userId).success || !Id.safeParse(characterId).success) return EMPTY_PARTS;
    const asked = weiboIntent(query) === 'ask';
    if (
      (await this.accounts.getAccountStatus(userId)) !== 'active' ||
      (await this.accounts.isBanned?.(userId)) ||
      !(await this.contacts.getActiveContact(userId, characterId))
    )
      return EMPTY_PARTS;

    const asOfDate = localDate(this.clock.now(), 'Asia/Shanghai');
    const lookback = asked ? WEIBO_QUERY_WINDOW_DAYS : WEIBO_AMBIENT_WINDOW_DAYS;
    const oldest = shiftBeijingDate(asOfDate, -lookback);
    const { rows } = await this.db.query<MuseWeiboRow>(
      `SELECT character_id, author_nickname, author_weibo_id, source_url, text,
              published_on::text AS published_on, accepted_at, public_update_id, image_media_ids
         FROM ai_runtime.muse_weibo_inbox
        WHERE character_id = $1
          AND public_update_id IS NOT NULL
          AND state IN ('publishing', 'published')
          AND published_on <= $2::date
          AND published_on >= $3::date
        ORDER BY published_on DESC, accepted_at DESC, id DESC
        LIMIT $4`,
      [characterId, asOfDate, oldest, WEIBO_CANDIDATE_LIMIT],
    );
    if (!rows.length) return roleWeiboParts({ asOfDate, items: [] }, query, asked);

    const byUpdateId = new Map<string, MuseWeiboRow>();
    for (const row of rows) {
      if (byUpdateId.has(row.public_update_id)) continue;
      const identity = weiboPostIdentity(row.source_url, row.author_weibo_id);
      if (!identity || identity.authorId !== row.author_weibo_id) continue;
      byUpdateId.set(row.public_update_id, row);
    }
    const candidates = [...byUpdateId.values()];
    if (!candidates.length) return roleWeiboParts({ asOfDate, items: [] }, query, asked);

    const effectiveIds = await this.publication.verifyPublicPosts?.(null, {
      characterId,
      asOfDate,
      candidates: candidates.map((row) => ({
        updateId: row.public_update_id,
        authorNickname: row.author_nickname,
        authorWeiboId: row.author_weibo_id,
      })),
    });
    if (!effectiveIds?.length) return roleWeiboParts({ asOfDate, items: [] }, query, asked);

    const visibleIds = await this.moments.listVisibleForwardedPublicSourceIds?.(
      userId,
      characterId,
      effectiveIds,
    );
    if (!visibleIds?.length) return roleWeiboParts({ asOfDate, items: [] }, query, asked);

    const visibleSet = new Set(visibleIds);
    const items = candidates
      .filter((row) => visibleSet.has(row.public_update_id))
      .map((row) => ({
        updateId: row.public_update_id,
        publishedOn: row.published_on,
        text: row.text,
        imageCount: row.image_media_ids.filter(Boolean).length,
        sourceUrl: row.source_url,
        acceptedAtMs: row.accepted_at.getTime(),
      }));
    return roleWeiboParts({ asOfDate, items }, query, asked);
  }

  /** 发送 / 合成前复核：撤回、下架、删除、改绑、封禁、过期关系或跨日都会立即失效。 */
  async isCurrent(
    userId: string,
    characterId: string,
    refs: WeiboSources,
    transaction?: Tx,
  ): Promise<boolean> {
    if (
      !Id.safeParse(userId).success ||
      !Id.safeParse(characterId).success ||
      !refs.ids.length ||
      refs.ids.length > WEIBO_QUERY_MAX_ITEMS ||
      new Set(refs.ids).size !== refs.ids.length ||
      refs.ids.some((id) => !Id.safeParse(id).success) ||
      refs.day !== localDate(this.clock.now(), 'Asia/Shanghai')
    )
      return false;

    // 锁顺序对齐既有模块：accounts / contacts → characters / public_updates → muse_weibo_inbox → moments.posts。
    if (
      (await this.accounts.getAccountStatus(userId, transaction)) !== 'active' ||
      (await this.accounts.isBanned?.(userId, transaction)) ||
      !(await this.contacts.getActiveContact(userId, characterId, transaction))
    )
      return false;

    const runner = transaction ? asDbTx(transaction) : this.db;
    const readInbox = async (lock: boolean) => {
      const { rows } = await runner.query<
        Pick<
          MuseWeiboRow,
          'public_update_id' | 'author_nickname' | 'author_weibo_id' | 'source_url'
        >
      >(
        `SELECT public_update_id, author_nickname, author_weibo_id, source_url
           FROM ai_runtime.muse_weibo_inbox
          WHERE character_id = $1
            AND public_update_id = ANY($2::uuid[])
            AND state IN ('publishing', 'published')
            AND published_on <= $3::date${lock ? ' FOR SHARE' : ''}`,
        [characterId, refs.ids, refs.day],
      );
      const map = new Map<string, (typeof rows)[number]>();
      for (const row of rows) {
        const identity = weiboPostIdentity(row.source_url, row.author_weibo_id);
        if (!identity || identity.authorId !== row.author_weibo_id) continue;
        if (!map.has(row.public_update_id)) map.set(row.public_update_id, row);
      }
      return map;
    };

    const initial = await readInbox(false);
    if (initial.size !== refs.ids.length) return false;

    // 锁顺序对齐角色彻底删除与 Muse 投递：先锁 characters/public_updates，再锁 muse_weibo_inbox 与 moments.posts。
    const effectiveIds = await this.publication.verifyPublicPosts?.(transaction ?? null, {
      characterId,
      asOfDate: refs.day,
      candidates: refs.ids.map((id) => {
        const row = initial.get(id)!;
        return {
          updateId: id,
          authorNickname: row.author_nickname,
          authorWeiboId: row.author_weibo_id,
        };
      }),
    });
    if (!effectiveIds || effectiveIds.length !== refs.ids.length) return false;

    if (transaction) {
      const locked = await readInbox(true);
      if (locked.size !== refs.ids.length) return false;
      for (const id of refs.ids) {
        const a = initial.get(id);
        const b = locked.get(id);
        if (
          !a ||
          !b ||
          a.author_weibo_id !== b.author_weibo_id ||
          a.author_nickname !== b.author_nickname ||
          a.source_url !== b.source_url
        )
          return false;
      }
    }

    const visibleIds = await this.moments.listVisibleForwardedPublicSourceIds?.(
      userId,
      characterId,
      refs.ids,
      transaction,
    );
    return !!visibleIds && visibleIds.length === refs.ids.length;
  }
}
