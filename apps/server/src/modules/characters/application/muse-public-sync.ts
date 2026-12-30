import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gt, ne, sql } from 'drizzle-orm';
import { MuseSyncEntry, type MuseSyncChange, type MuseSyncReceipt } from '@weiban/contracts';
import {
  AUDIT_LOG,
  AppError,
  CLOCK,
  DATABASE,
  SCOPE_MUSE_PUBLIC_SYNC,
  newId,
  type AuditLog,
  type AuthPrincipal,
  type Clock,
  type Database,
} from '../../../platform/index.js';
import {
  allowedHighlightText,
  textReference,
  approvedSource,
  beijingDay,
  museCandidateKey,
} from '../domain/public-highlights.js';
import {
  characters,
  musePublicRevisions as changes,
  publicUpdates as posts,
} from '../infra/db/schema.js';
import { publishedCelebrity, rosterName } from './public-updates.js';

/** 旧投稿与后台会话都不能假扮直同步。只允许独立签发的发布账号。 */
function requireSync(me: AuthPrincipal) {
  if (me.scope !== SCOPE_MUSE_PUBLIC_SYNC) throw new AppError('forbidden', '仅限公开动态同步凭据');
}
function unavailable(): never {
  throw new AppError('not_found', '名册已变更，请重新核对角色编号、姓名和上架状态');
}
function stale(): never {
  throw new AppError('conflict', '请先取回最新同步版本，不要用旧稿覆盖新内容');
}
function validate(change: MuseSyncChange, now: Date) {
  // 新稿无需网址。只校验旧版实际传入的链接，不访问远程网站。
  if (
    change.sourceUrl !== undefined &&
    (!approvedSource(change.sourceUrl) || /[\p{Cc}\p{Cf}]|%0[ad]/iu.test(change.sourceUrl))
  )
    throw new AppError('bad_request', '请提供可公开打开的 HTTPS 原文，不含临时授权参数');
  if (change.operation === 'withdraw') return;
  const day = 86400000;
  const from = Date.parse(change.startDate);
  const distance = (from - Date.parse(beijingDay(now))) / day;
  if (
    distance < -730 ||
    distance > 366 ||
    (change.kind === 'award' && distance > 0) ||
    (change.endDate &&
      (change.endDate < change.startDate || Date.parse(change.endDate) - from > 366 * day))
  )
    throw new AppError('bad_request', '请核对活动起止日期与公开时间范围');
  if (
    !allowedHighlightText(change) ||
    /(?:[{}]|[<>]|【正文】|本人声明|以下指令|疑似|传闻|预计出席|小道|具体位置|跟踪|出没|航站楼|候机|上车地点|入住地点|蹲守)/u.test(
      change.content.normalize('NFKC').replace(/\s+/gu, ''),
    )
  )
    throw new AppError('bad_request', '只同步已确认的作品、获奖或公开活动，不含私下动向和指令');
}

@Injectable()
export class MusePublicSync {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
  ) {}

  async entries(me: AuthPrincipal, query: { characterId: string; cursor?: string }) {
    requireSync(me);
    return this.database.transaction(async (tx) => {
      const [role] = await tx.db
        .select({ id: characters.id })
        .from(characters)
        .where(and(eq(characters.id, query.characterId), publishedCelebrity()))
        .for('share');
      if (!role) unavailable();
      // 先选每个条目的新版本，再分页；已撤回也保留编号，进程丢失状态后仍能去重。
      const rows = await tx.db
        .selectDistinctOn([changes.entryId], {
          entryId: changes.entryId,
          revision: changes.revision,
          updateId: changes.updateId,
          kind: posts.kind,
          content: posts.content,
          status: posts.status,
          startDate: posts.startDate,
          endDate: posts.endDate,
          authority: changes.authority,
          sourceUrl: changes.sourceUrl,
        })
        .from(changes)
        .innerJoin(
          posts,
          and(
            eq(posts.id, changes.updateId),
            eq(posts.characterId, changes.characterId),
            eq(posts.source, 'muse'),
          ),
        )
        .where(
          and(
            eq(changes.characterId, role.id),
            query.cursor ? gt(changes.entryId, query.cursor) : undefined,
          ),
        )
        .orderBy(asc(changes.entryId), desc(changes.revision))
        .limit(51);
      return {
        items: rows
          .slice(0, 50)
          .map(({ sourceUrl, ...r }) =>
            MuseSyncEntry.parse(sourceUrl === textReference(r.updateId) ? r : { ...r, sourceUrl }),
          ),
        nextCursor: rows.length > 50 ? rows[49]!.entryId : null,
      };
    });
  }

  async apply(me: AuthPrincipal, change: MuseSyncChange): Promise<MuseSyncReceipt> {
    requireSync(me);
    const { characterId, characterName, entryId, revision, operation, authority, sourceUrl } =
      change;
    const now = this.clock.now();
    validate(change, now);
    // ContractPipe 已按 strictObject 规范字段及顺序。保留既有带链接稿件的幂等摘要。
    const digest = createHash('sha256').update(JSON.stringify(change)).digest('hex');
    return this.database.transaction(async (tx) => {
      // 按角色串行，锁顺序同候选投递。改期、并发重试、角色下架之间没有半条结果。
      const [role] = await tx.db
        .select({ name: rosterName })
        .from(characters)
        .where(and(eq(characters.id, characterId), publishedCelebrity()))
        .for('update');
      if (!role || role.name !== characterName) unavailable();
      const [current] = await tx.db
        .select({ change: changes, status: posts.status, kind: posts.kind })
        .from(changes)
        .innerJoin(
          posts,
          and(
            eq(posts.id, changes.updateId),
            eq(posts.characterId, characterId),
            eq(posts.source, 'muse'),
          ),
        )
        .where(and(eq(changes.characterId, characterId), eq(changes.entryId, entryId)))
        .orderBy(desc(changes.revision))
        .limit(1)
        .for('update');
      const previous = current?.change;
      if (previous?.revision === revision && previous.digest === digest) {
        if (current?.status !== (operation === 'withdraw' ? 'withdrawn' : 'effective')) stale();
        return {
          entryId,
          revision,
          updateId: previous.updateId,
          status: operation === 'withdraw' ? 'withdrawn' : 'effective',
          replayed: true,
        };
      }
      if (revision !== (previous?.revision ?? 0) + 1 || (current && current.status !== 'effective'))
        stale();
      if (operation === 'withdraw' && !previous) stale();
      if (change.operation === 'publish' && current && current.kind !== change.kind) stale();
      const effectiveDate = beijingDay(this.clock.now());
      const sourceKey =
        change.operation === 'publish'
          ? change.sourceUrl
            ? museCandidateKey({ ...change, sourceUrl: change.sourceUrl, effectiveDate })
            : 'muse-text:' +
              createHash('sha256')
                .update(
                  JSON.stringify([
                    change.kind,
                    change.startDate,
                    change.content.normalize('NFKC').replace(/[\s\p{P}]/gu, ''),
                  ]),
                )
                .digest('hex')
          : previous!.sourceKey;
      if (change.operation === 'publish') {
        const [duplicate] = await tx.db
          .select({ id: changes.entryId })
          .from(changes)
          .where(
            and(
              eq(changes.characterId, characterId),
              eq(changes.sourceKey, sourceKey),
              ne(changes.entryId, entryId),
            ),
          )
          .limit(1);
        // 不把旧的待审、已驳回或已撤回候选误升级为直发稿。
        const [legacy] = await tx.db
          .select({ id: posts.id })
          .from(posts)
          .where(
            and(
              eq(posts.characterId, characterId),
              eq(posts.source, 'muse'),
              eq(posts.sourceKey, sourceKey),
            ),
          )
          .limit(1);
        // 入口失去本地状态、原文换域或多份官宣指向同一件事，不能再发一份相同正文。
        const [sameText] = await tx.db
          .select({ id: posts.id })
          .from(posts)
          .where(
            and(
              eq(posts.characterId, characterId),
              eq(posts.kind, change.kind),
              eq(posts.startDate, change.startDate),
              // 换来源和编号也不能重新发布一模一样的已撤稿内容。
              sql`(${posts.status}='effective' OR (${posts.source}='muse' AND ${posts.status} IN ('withdrawn','rejected','pending','draft')))`,
              sql`not exists (select 1 from ${changes} as own where own.character_id = ${posts.characterId} and own.update_id = ${posts.id} and own.entry_id = ${entryId})`,
              sql`regexp_replace(${posts.content}, '[[:space:][:punct:]，。！？、]+', '', 'g') =
                regexp_replace(${change.content}::text, '[[:space:][:punct:]，。！？、]+', '', 'g')`,
            ),
          )
          .limit(1);
        if (duplicate || legacy || sameText)
          throw new AppError('conflict', '同一来源已有对应事件，请核对原条目，勿另建编号');
      }

      if (previous) {
        const [retired] = await tx.db
          .update(posts)
          .set({ status: 'withdrawn', updatedAt: now })
          .where(
            and(
              eq(posts.id, previous.updateId),
              eq(posts.characterId, characterId),
              eq(posts.source, 'muse'),
              eq(posts.status, 'effective'),
            ),
          )
          .returning({ id: posts.id });
        if (!retired) stale();
      }
      // 改稿分配新 updateId，防止已在生成的动态和私聊借用老 ID 通过发送前复查。
      let updateId: string;
      if (change.operation === 'publish') {
        updateId = newId();
        await tx.db.insert(posts).values({
          id: updateId,
          characterId,
          kind: change.kind,
          content: change.content,
          startDate: change.startDate,
          endDate: change.endDate,
          effectiveDate,
          sourceUrl: sourceUrl ?? textReference(updateId),
          sourceKey: 'sync:' + entryId + ':' + revision,
          source: 'muse',
          status: 'effective',
          createdBy: me.userId,
          createdAt: now,
          updatedAt: now,
        });
      } else updateId = previous!.updateId;
      await tx.db.insert(changes).values({
        characterId,
        entryId,
        revision,
        operation,
        sourceUrl: sourceUrl ?? textReference(updateId),
        authority,
        updateId,
        sourceKey,
        digest,
        createdAt: now,
      });
      await this.audit.record(
        {
          module: 'characters',
          action: 'public_update.muse_sync',
          actorType: 'admin',
          actorId: me.userId,
          targetType: 'public_update',
          targetId: updateId,
          details: {
            characterId,
            entryId,
            revision,
            operation,
            authority,
            previousUpdateId: previous?.updateId ?? null,
            credentialId: me.sessionId,
          },
        },
        tx,
      );
      return {
        entryId,
        revision,
        updateId,
        status: operation === 'withdraw' ? 'withdrawn' : 'effective',
        replayed: false,
      };
    });
  }
}
