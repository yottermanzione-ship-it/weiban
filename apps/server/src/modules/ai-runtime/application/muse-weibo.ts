import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type {
  ContactsReadPort,
  IdentityAccountStatusPort,
  MomentsCharacterPort,
  MediaSystemPort,
  MuseWeiboImageDiagnostics,
  MuseWeiboReceipt,
  MuseWeiboSubmission,
  WeiboPublicationPort,
} from '@weiban/contracts';
import { MEDIA_LIMITS } from '@weiban/contracts';
import { createHash } from 'node:crypto';
import {
  AppError,
  CLOCK,
  DATABASE,
  EVENT_BUS,
  JOB_QUEUE,
  newId,
  type Clock,
  type Database,
  type DbTx,
  type EventBus,
  type JobQueue,
} from '../../../platform/index.js';
import { localDate } from '../../../platform/time/local-time.js';
import { WEIBO_PUBLICATION_PORT } from '../../characters/index.js';
import { CONTACTS_READ_PORT } from '../../contacts/index.js';
import { IDENTITY_ACCOUNT_STATUS_PORT } from '../../identity/index.js';
import { MOMENTS_CHARACTER_PORT } from '../../moments/index.js';
import { LinkPreviewService, MEDIA_SYSTEM_PORT, WeiboStorageFull } from '../../media/index.js';
import { publicWeiboTextAllowed, weiboPostIdentity } from '../domain/weibo.js';
import { weiboImageKey } from '../domain/weibo-media.js';

const JOB = 'ai.muse_weibo_publish';
const CONTACT_JOB = 'ai.muse_weibo_contact';

interface ContactBackfill {
  userId: string;
  characterId: string;
  epoch: string;
  afterId: string | null;
}
const RECIPIENTS_PER_PASS = 50;
const RECEIPTS_PER_PASS = 15;
const RETRY_DELAY_MS = 5 * 60_000;
const MAX_IMAGE_ATTEMPTS = 6;
const QUOTA_LINK_ONLY = 'image_capacity_original_link';

interface InboxRow {
  id: string;
  character_id: string;
  author_nickname: string;
  author_weibo_id: string;
  source_url: string;
  image_urls: string[];
  image_media_ids: string[];
  last_error: string | null;
  image_attempts: number;
  image_lease_until: Date | null;
  next_attempt_at: Date;
  text: string;
  published_on: string;
  accepted_at: Date;
  state: MuseWeiboReceipt['state'];
  public_update_id: string | null;
  recipient_cursor: string | null;
}

function receipt(row: InboxRow): MuseWeiboReceipt {
  return {
    receiptId: row.id,
    characterId: row.character_id,
    state: row.state,
    acceptedAt: row.accepted_at.toISOString(),
    imageCount: row.image_urls.length,
    storedImageCount: row.image_media_ids.length,
    lastError: row.last_error,
    imageAttempts: row.image_attempts,
    maxImageAttempts: MAX_IMAGE_ATTEMPTS,
    failedImageIndex:
      row.last_error && row.image_media_ids.length < row.image_urls.length
        ? row.image_media_ids.length + 1
        : null,
  };
}

@Injectable()
export class MuseWeiboService implements OnModuleInit {
  private readonly logger = new Logger(MuseWeiboService.name);

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(JOB_QUEUE) private readonly jobs: JobQueue,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(WEIBO_PUBLICATION_PORT) private readonly publication: WeiboPublicationPort,
    @Inject(CONTACTS_READ_PORT) private readonly contacts: ContactsReadPort,
    @Inject(IDENTITY_ACCOUNT_STATUS_PORT) private readonly accounts: IdentityAccountStatusPort,
    @Inject(MOMENTS_CHARACTER_PORT) private readonly moments: MomentsCharacterPort,
    @Inject(LinkPreviewService) private readonly fetcher: LinkPreviewService,
    @Inject(MEDIA_SYSTEM_PORT) private readonly media: MediaSystemPort,
  ) {}

  async onModuleInit() {
    await this.jobs.work(JOB, () => this.sweep());
    await this.jobs.schedule(JOB, '* * * * *');
    await this.jobs.work<ContactBackfill>(CONTACT_JOB, ({ data }) => this.backfillContact(data));
    this.bus.subscribe({
      consumer: 'ai.muse_weibo_contact_accepted',
      eventType: 'contacts.contact_accepted',
      handle: async ({ payload }, tx) => {
        // 刻意清空并重新添加的关系，保留用户删除历史的结果。
        if (payload.mode !== 'new') return;
        const { userId, characterId, conversationId } = payload;
        const active = await this.contacts.getActiveContact(userId, characterId, tx);
        if (active?.conversationId !== conversationId) return;
        const epoch = await this.contacts.getActiveContactEpoch(userId, characterId, tx);
        if (epoch)
          await this.enqueueBackfill(
            { userId, characterId, epoch: epoch.version, afterId: null },
            tx,
          );
      },
    });
  }

  private async enqueueBackfill(data: ContactBackfill, tx?: DbTx) {
    await this.jobs.send(CONTACT_JOB, data, {
      ...(tx ? { tx } : {}),
      retryLimit: 6,
      retryBackoff: true,
    });
  }

  async backfillContact(data: ContactBackfill): Promise<void> {
    const available = await this.db.query<InboxRow>(
      `SELECT *,published_on::text FROM ai_runtime.muse_weibo_inbox
        WHERE character_id=$1 AND public_update_id IS NOT NULL AND state IN ('publishing','published')
        AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3`,
      [data.characterId, data.afterId, RECIPIENTS_PER_PASS],
    );
    for (const candidate of available.rows) {
      await this.db.transaction(async (tx) => {
        if (!(await this.sourceMatches(tx, candidate))) return;
        const item = await this.lock(tx, candidate.id);
        if (!item?.public_update_id || !['publishing', 'published'].includes(item.state)) return;
        if (
          (await this.contacts.getActiveContactEpoch(data.userId, data.characterId, tx))
            ?.version !== data.epoch ||
          (await this.accounts.isBanned?.(data.userId, tx))
        )
          return;
        if (!(await this.publication.isEffective(tx, data.characterId, item.public_update_id)))
          return;
        await this.writeFeed(tx, data.userId, item, item.public_update_id, 'history');
      });
    }
    if (available.rows.length === RECIPIENTS_PER_PASS) {
      await this.enqueueBackfill({ ...data, afterId: available.rows.at(-1)!.id });
    }
  }

  async submit(input: MuseWeiboSubmission): Promise<MuseWeiboReceipt> {
    const source = weiboPostIdentity(input.sourceUrl, input.authorWeiboId);
    if (!source)
      throw new AppError('bad_request', '请提供有效的微博原帖链接；手机链接须同时提交作者 UID');
    const { sourceUrl, authorId } = source;
    if (input.publishedOn > localDate(this.clock.now(), 'Asia/Shanghai'))
      throw new AppError('bad_request', '原帖日期不能在将来');
    if (!publicWeiboTextAllowed(input.text))
      throw new AppError('bad_request', '投稿含需清除的隐私或指令内容');
    const imageUrls = (input.images ?? []).map(({ url }) => url);
    if (imageUrls.some((url) => !weiboImageKey(url) || new URL(url).port || new URL(url).hash))
      throw new AppError('bad_request', '图片须为新浪或微博图床的 HTTPS 原图地址');
    if (new Set(imageUrls.map((url) => weiboImageKey(url))).size !== imageUrls.length)
      throw new AppError('bad_request', '原帖图片列表含重复图片');

    return this.db.transaction(async (tx) => {
      const now = this.clock.now();
      const find = async () =>
        (
          await tx.query<InboxRow>(
            'SELECT *,published_on::text FROM ai_runtime.muse_weibo_inbox WHERE character_id=$1 AND source_url=$2',
            [input.characterId, sourceUrl],
          )
        ).rows[0];
      const old = await find();
      if (old) return this.replay(old, input);
      if (
        !(await this.publication.sourceMatches(tx, {
          characterId: input.characterId,
          nickname: input.authorNickname,
          weiboUserId: authorId,
        }))
      )
        throw new AppError(
          'character_not_available',
          '角色未公开发布，或微博作者与角色已配置的公开账号不符',
        );
      const inserted = (
        await tx.query<InboxRow>(
          `INSERT INTO ai_runtime.muse_weibo_inbox
          (id,character_id,author_nickname,author_weibo_id,source_url,text,published_on,accepted_at,next_attempt_at,image_urls)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9)
          ON CONFLICT (character_id,source_url) DO NOTHING RETURNING *`,
          [
            newId(),
            input.characterId,
            input.authorNickname,
            authorId,
            sourceUrl,
            input.text,
            input.publishedOn,
            now,
            imageUrls,
          ],
        )
      ).rows[0];
      return inserted ? receipt(inserted) : this.replay((await find())!, input);
    });
  }

  private replay(row: InboxRow, input: MuseWeiboSubmission): MuseWeiboReceipt {
    if (
      row.text !== input.text ||
      row.published_on !== input.publishedOn ||
      JSON.stringify(row.image_urls) !== JSON.stringify((input.images ?? []).map(({ url }) => url))
    )
      throw new AppError(
        'conflict',
        '同一角色的该条微博已经接受；重试时请保留原文、日期及图片顺序',
      );
    return receipt(row);
  }

  listBindings(cursor?: string) {
    return this.db.transaction((tx) => this.publication.listBindings(tx, cursor));
  }

  async get(receiptId: string): Promise<MuseWeiboReceipt> {
    const row = (
      await this.db.query<InboxRow>('SELECT * FROM ai_runtime.muse_weibo_inbox WHERE id=$1', [
        receiptId,
      ])
    ).rows[0];
    if (!row) throw new AppError('not_found', '微博投稿回执不存在');
    return receipt(row);
  }

  /**
   * 后台诊断：按回执号重新抓一次原图，返回每张图的地址、HTTP 状态、失败类别和耗时。
   * 只给管理员排查用，不保存图片、不改回执状态、不返回正文。
   */
  async imageDiagnostics(receiptId: string): Promise<MuseWeiboImageDiagnostics> {
    const row = (
      await this.db.query<InboxRow>('SELECT * FROM ai_runtime.muse_weibo_inbox WHERE id=$1', [
        receiptId,
      ])
    ).rows[0];
    if (!row) throw new AppError('not_found', '微博投稿回执不存在');
    const images: MuseWeiboImageDiagnostics['images'] = [];
    for (const [index, url] of row.image_urls.entries()) {
      const diagnostic = await this.fetcher.safeFetchDetailed(
        url,
        MEDIA_LIMITS.imageMaxBytes,
        'weibo-image',
      );
      images.push({
        position: index + 1,
        url,
        key: weiboImageKey(url),
        ok: diagnostic.result?.status === 200,
        status: diagnostic.result?.status ?? null,
        error: diagnostic.error,
        elapsedMs: diagnostic.elapsedMs,
        finalUrl: diagnostic.result?.finalUrl.href ?? null,
        contentType: diagnostic.result?.contentType ?? null,
        bytes: diagnostic.result?.body.length ?? null,
      });
    }
    return {
      receiptId: row.id,
      state: row.state,
      acceptedAt: row.accepted_at.toISOString(),
      imageCount: row.image_urls.length,
      storedImageCount: row.image_media_ids.length,
      lastError: row.last_error,
      imageAttempts: row.image_attempts,
      images,
    };
  }

  async sweep(): Promise<void> {
    const due = await this.db.query<InboxRow>(
      `SELECT *,published_on::text FROM ai_runtime.muse_weibo_inbox
        WHERE state IN ('queued','publishing','blocked') AND next_attempt_at <= $1
        AND (image_lease_until IS NULL OR image_lease_until <= $1)
        ORDER BY next_attempt_at,accepted_at,id LIMIT $2`,
      [this.clock.now(), RECEIPTS_PER_PASS],
    );
    for (const candidate of due.rows) {
      const { id } = candidate;
      try {
        await this.advance(candidate);
      } catch {
        // 日志只放回执号；正文和正文相关的错误细节均不进日志。
        this.logger.warn(`Muse 微博发布暂未完成，稍后重试（回执 ${id}）`);
        await this.db.query(
          `UPDATE ai_runtime.muse_weibo_inbox SET next_attempt_at=$2
            WHERE id=$1 AND state IN ('queued','publishing','blocked') AND next_attempt_at<=$3`,
          [id, new Date(this.clock.nowMs() + RETRY_DELAY_MS), this.clock.now()],
        );
      }
    }
  }

  private async advance(candidate: InboxRow): Promise<void> {
    const { id } = candidate;
    if (!(await this.prepareImages(candidate))) return;
    const row = await this.db.transaction(async (tx) => {
      // 按角色彻底删除的加锁顺序，先锁角色，再锁投稿。
      const eligible = await this.sourceMatches(tx, candidate);
      const item = await this.lock(tx, id);
      if (!item || ['published', 'withdrawn', 'failed'].includes(item.state)) return null;
      if (!eligible) {
        await this.defer(tx, id);
        return null;
      }
      const updateId =
        item.public_update_id ??
        (await this.publication.publish(tx, {
          characterId: item.character_id,
          nickname: item.author_nickname,
          weiboUserId: item.author_weibo_id,
          sourceUrl: item.source_url,
          sourceAliases: weiboPostIdentity(item.source_url)!.sourceAliases,
          origin: 'muse',
          content: item.text || '点击查看原帖图片或视频。',
          publishedOn: item.published_on,
        }));
      if (!updateId || !(await this.publication.isEffective(tx, item.character_id, updateId))) {
        await this.updateState(tx, id, 'withdrawn');
        return null;
      }
      await tx.query(
        `UPDATE ai_runtime.muse_weibo_inbox SET state='publishing', public_update_id=$2 WHERE id=$1`,
        [id, updateId],
      );
      return item;
    });
    if (!row) return;

    const recipients = await this.contacts.listActiveRecipients(
      row.character_id,
      row.recipient_cursor,
      RECIPIENTS_PER_PASS,
    );
    let previous = row.recipient_cursor;
    for (const recipient of recipients) {
      const progressed = await this.db.transaction(async (tx) => {
        const eligible = await this.sourceMatches(tx, row);
        const item = await this.lock(tx, id);
        if (item?.state !== 'publishing' || item.recipient_cursor !== previous) return false;
        if (!eligible) {
          await this.defer(tx, id);
          return false;
        }
        const updateId = item.public_update_id!;
        // 从通讯录读取的候选只是快照；领取之后的删除、重新添加或封禁不能穿透。
        const active = await this.contacts.getActiveContactEpoch(
          recipient.userId,
          item.character_id,
          tx,
        );
        if (
          active?.version === recipient.epoch &&
          !(await this.accounts.isBanned?.(recipient.userId, tx))
        ) {
          if (!(await this.publication.isEffective(tx, item.character_id, updateId))) {
            await this.updateState(tx, id, 'withdrawn');
            return false;
          }
          // 首次加好友和公开扫尾作业可能重叠，先接受的旧稿仍按历史送达。
          const delivery = item.accepted_at < new Date(active.acceptAfter) ? 'history' : 'live';
          await this.writeFeed(tx, recipient.userId, item, updateId, delivery);
        }
        await tx.query('UPDATE ai_runtime.muse_weibo_inbox SET recipient_cursor=$2 WHERE id=$1', [
          id,
          recipient.userId,
        ]);
        return true;
      });
      if (!progressed) return;
      previous = recipient.userId;
    }

    if (recipients.length < RECIPIENTS_PER_PASS) {
      await this.db.query(
        `UPDATE ai_runtime.muse_weibo_inbox SET state='published',recipient_cursor=NULL
          WHERE id=$1 AND state='publishing' AND recipient_cursor IS NOT DISTINCT FROM $2::uuid`,
        [id, previous],
      );
    } else {
      // 已推进的长队列让其它投稿先获得一轮处理机会。
      await this.db.query(
        `UPDATE ai_runtime.muse_weibo_inbox SET next_attempt_at=$2
          WHERE id=$1 AND state='publishing' AND recipient_cursor=$3`,
        [id, new Date(this.clock.nowMs() + 1000), previous],
      );
    }
  }

  private async writeFeed(
    tx: DbTx,
    userId: string,
    item: InboxRow,
    updateId: string,
    museWeibo: 'live' | 'history',
  ) {
    const posted = await this.moments.createPost(tx, {
      ownerUserId: userId,
      characterId: item.character_id,
      text: item.text || (item.image_media_ids.length ? '' : '点击查看原帖图片或视频。'),
      imageMediaIds: item.image_media_ids,
      link: {
        url: item.source_url,
        title: `微博原帖 · ${item.published_on}`,
        source: '微博',
        coverMediaId: null,
        appHint: 'web',
      },
      sourceRef: { kind: 'public_update', id: updateId },
      forwardedPublic: true,
      museWeibo,
      idempotencyKey: `muse-weibo:${item.id}`,
    });
    if (!posted.ok) throw new Error('active contact changed');
  }

  private async prepareImages(candidate: InboxRow): Promise<boolean> {
    if (
      candidate.image_media_ids.length === candidate.image_urls.length ||
      candidate.last_error === QUOTA_LINK_ONLY
    )
      return true;
    // Count claims, including interrupted work. A stale sweep cannot skip the retry delay.
    const lease = newId();
    const now = this.clock.now();
    const item = await this.db.transaction(async (tx) => {
      const eligible = await this.sourceMatches(tx, candidate);
      const current = await this.lock(tx, candidate.id);
      if (!current || !['queued', 'blocked'].includes(current.state)) return null;
      if (
        current.image_media_ids.length === current.image_urls.length ||
        current.last_error === QUOTA_LINK_ONLY
      )
        return current;
      if (
        current.next_attempt_at > now ||
        (current.image_lease_until && current.image_lease_until > now)
      )
        return null;
      if (current.image_attempts >= MAX_IMAGE_ATTEMPTS) {
        const reason = current.last_error ?? 'image_attempt_interrupted';
        await tx.query(
          `UPDATE ai_runtime.muse_weibo_inbox
           SET state='failed',image_lease_id=NULL,image_lease_until=NULL,last_error=$2 WHERE id=$1`,
          [current.id, reason],
        );
        this.logger.warn({
          event: 'muse_weibo_images_exhausted',
          receiptId: current.id,
          characterId: current.character_id,
          imagePosition: current.image_media_ids.length + 1,
          attempts: current.image_attempts,
          reason,
        });
        return null;
      }
      if (!eligible) {
        await this.defer(tx, current.id);
        return null;
      }
      const claimed = await tx.query<InboxRow>(
        `UPDATE ai_runtime.muse_weibo_inbox
         SET image_lease_id=$2,image_lease_until=$3,image_attempts=image_attempts+1 WHERE id=$1 RETURNING *`,
        [current.id, lease, new Date(now.getTime() + RETRY_DELAY_MS)],
      );
      return claimed.rows[0] ?? null;
    });
    if (!item) return false;
    if (
      item.image_media_ids.length === item.image_urls.length ||
      item.last_error === QUOTA_LINK_ONLY
    )
      return true;
    const stored = [...item.image_media_ids];
    let reason = 'image_fetch_failed';
    try {
      for (let position = stored.length; position < item.image_urls.length; position++) {
        const sourceUrl = item.image_urls[position]!;
        const response = await this.fetcher.safeFetch(
          sourceUrl,
          MEDIA_LIMITS.imageMaxBytes,
          'weibo-image',
        );
        if (!response || response.status !== 200) {
          if (response) reason = `image_http_${response.status}`;
          throw new Error(reason);
        }
        const mime = response.contentType.split(';')[0]!.trim().toLowerCase();
        reason = 'image_invalid';
        if (
          !weiboImageKey(response.finalUrl.href) ||
          response.finalUrl.port ||
          response.finalUrl.hash ||
          !(MEDIA_LIMITS.imageMimeTypes as readonly string[]).includes(mime)
        )
          throw new Error(reason);
        // A receipt+position identity survives retries even if a worker loses its lease after storing.
        const originalWeiboImageKey = createHash('sha256')
          .update(item.id + ':' + position)
          .digest('hex');
        const object = await this.media.putObject({
          ownerUserId: null,
          purpose: 'weibo_material',
          bytes: response.body,
          mimeType: mime,
          originalWeiboImageKey,
        });
        stored.push(object.mediaId);
        const saved = await this.db.query(
          `UPDATE ai_runtime.muse_weibo_inbox SET image_media_ids=$3,image_lease_until=$4
           WHERE id=$1 AND image_lease_id=$2 AND state IN ('queued','blocked')`,
          [item.id, lease, stored, new Date(this.clock.nowMs() + RETRY_DELAY_MS)],
        );
        if (!saved.rowCount) return false;
        reason = 'image_fetch_failed';
      }
      await this.db.query(
        `UPDATE ai_runtime.muse_weibo_inbox SET image_lease_id=NULL,image_lease_until=NULL,last_error=NULL
         WHERE id=$1 AND image_lease_id=$2`,
        [item.id, lease],
      );
      return true;
    } catch (error) {
      // Only actual quota exhaustion (even after a tiny preview) falls back to the
      // original link. Leave real fetch/permission/decoder failures on their retry path.
      if (error instanceof WeiboStorageFull) {
        const released = await this.db.query(
          `UPDATE ai_runtime.muse_weibo_inbox SET image_lease_id=NULL,image_lease_until=NULL,last_error=$3
             WHERE id=$1 AND image_lease_id=$2 AND state IN ('queued','blocked')`,
          [item.id, lease, QUOTA_LINK_ONLY],
        );
        if (released.rowCount)
          this.logger.warn({
            event: 'muse_weibo_capacity',
            stored: stored.length,
            total: item.image_urls.length,
          });
        return !!released.rowCount;
      }
      const saved = await this.db.query(
        `UPDATE ai_runtime.muse_weibo_inbox
         SET image_lease_id=NULL,image_lease_until=NULL,last_error=$3,next_attempt_at=$4,
             state=CASE WHEN image_attempts >= $5 THEN 'failed' ELSE state END
         WHERE id=$1 AND image_lease_id=$2`,
        [item.id, lease, reason, new Date(this.clock.nowMs() + RETRY_DELAY_MS), MAX_IMAGE_ATTEMPTS],
      );
      if (saved.rowCount)
        this.logger.warn({
          event:
            item.image_attempts >= MAX_IMAGE_ATTEMPTS
              ? 'muse_weibo_images_exhausted'
              : 'muse_weibo_image_failed',
          receiptId: item.id,
          characterId: item.character_id,
          imagePosition: stored.length + 1,
          attempts: item.image_attempts,
          reason,
        });
      return false;
    }
  }

  private async lock(tx: DbTx, id: string): Promise<InboxRow | undefined> {
    return (
      await tx.query<InboxRow>(
        'SELECT *,published_on::text FROM ai_runtime.muse_weibo_inbox WHERE id=$1 FOR UPDATE',
        [id],
      )
    ).rows[0];
  }

  private sourceMatches(tx: DbTx, item: InboxRow) {
    return this.publication.sourceMatches(tx, {
      characterId: item.character_id,
      nickname: item.author_nickname,
      weiboUserId: item.author_weibo_id,
    });
  }

  private async defer(tx: DbTx, id: string) {
    await tx.query(
      `UPDATE ai_runtime.muse_weibo_inbox SET state='blocked',next_attempt_at=$2 WHERE id=$1`,
      [id, new Date(this.clock.nowMs() + RETRY_DELAY_MS)],
    );
  }

  private async updateState(tx: DbTx, id: string, state: 'withdrawn') {
    await tx.query(
      'UPDATE ai_runtime.muse_weibo_inbox SET state=$2,recipient_cursor=NULL WHERE id=$1',
      [id, state],
    );
  }
}
