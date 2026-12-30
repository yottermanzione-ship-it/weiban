/**
 * 年度回忆用的只读聚合（10-25）。实现在 chat 内部，跨模块只经 ChatRecapReadPort 拿数字：
 * 消息正文、adult 内容、加密载荷都不出这个模块。
 *
 * 可见口径照抄 ChatRead 的「此刻用户真的能看到」（chat/application/store.ts、read.ts）：
 * - 会话必须属于本人（conversations.owner_user_id）且本人有 user_conversation_states 行、是 user 参与者；
 * - 试聊会话（trial_expires_at 非空）在试聊结束后用户看不到，整段排除；
 * - 归档**不排除**：删除好友后归档的会话用户仍能打开读；
 * - 消息必须 status = normal、scope = normal（私密原文永不进入年度回忆）、seq 超过本人清空位置、
 *   不在本人隐藏清单里、不带 health / quirk_draft 标签；
 * - 系统提示（sender_kind = system）不计。
 *
 * 「你发言」按发送者参与者判定（participants.kind = 'user' AND ref_id = 本人），
 * 不把同一个群里的其他角色或别的用户的发言算成你。
 * 每条消息只统计一次：聚合直接落在 messages 行上，join 的 participants 是主键一对一，不会拆成多行。
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  Id,
  type ChatAnnualLetterEvidence,
  type ChatAnnualLetterEvidenceInput,
  type ChatAnnualLetterFragment,
  type ChatAnnualLetterVerifyInput,
  type ChatAnnualLetterVerifyResult,
  type ChatRecapAggregates,
  type ChatRecapNightCandidate,
  type ChatRecapReadPort,
  type ChatRecapWindow,
  type MessageContent,
} from '@weiban/contracts';
import { DATABASE, parseContract, safeTimeZone, type Database } from '../../../platform/index.js';
import { ChatStore } from './store.js';

/** Numeric offsets use ISO signs in Intl, but the opposite (POSIX) signs in
 * PostgreSQL text zones. Keep named zones intact to retain historical DST. */
function recapSqlTimeZone(value?: string): string {
  const zone = safeTimeZone(value);
  if (!/^[+−-]/u.test(zone)) return zone;
  const canonical = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
  const offset = /^([+-])(\d{2}:\d{2})$/.exec(canonical);
  if (!offset) return canonical;
  return `UTC${offset[1] === '+' ? '-' : '+'}${offset[2]}`;
}

/** 按用户个人时区（$4，默认 Asia/Shanghai）计算的本地墙上时间；夜间 / 按日聚合都以它为准。 */
const LOCAL_HOUR = `extract(hour FROM local_ts)`;
const IS_NIGHT = `(${LOCAL_HOUR} >= 22 OR ${LOCAL_HOUR} < 6)`;
/** 夜间时间轴：22:00 = 0，23:59 = 119，次日 00:00 = 120，次日 03:15 = 315。 */
const NIGHT_OFFSET = `CASE WHEN ${LOCAL_HOUR} >= 22
  THEN ((${LOCAL_HOUR} - 22) * 60 + extract(minute FROM local_ts))
  ELSE ((${LOCAL_HOUR} + 2) * 60 + extract(minute FROM local_ts)) END`;
/** 自然夜：22:00–23:59 记当天；00:00–05:59 记前一天。仅用于「几个晚上」，展示仍用真实日期。 */
const NIGHT_KEY = `CASE WHEN ${LOCAL_HOUR} >= 22 THEN local_ts::date ELSE (local_ts::date - 1) END`;

/** 可见消息的公共 CTE；$1 = 用户，$2 = 窗口起（含），$3 = 窗口止（不含），$4 = 用户个人时区。 */
const VISIBLE_CTE = `
WITH visible AS (
  SELECT m.id,
         m.created_at,
         c.id AS conversation_id,
         c.type AS conversation_type,
         c.character_id,
         (sp.kind = 'user' AND sp.ref_id = $1::uuid) AS is_user,
         sp.kind AS sender_kind,
         (m.created_at AT TIME ZONE $4) AS local_ts,
         (substring(m.id::text, 15, 1) = '5') AS migrated
    FROM chat.messages m
    JOIN chat.conversations c ON c.id = m.conversation_id
    JOIN chat.user_conversation_states ucs
      ON ucs.conversation_id = c.id AND ucs.user_id = $1::uuid
    JOIN chat.participants sp ON sp.id = m.sender_participant_id
   WHERE c.owner_user_id = $1::uuid
     AND c.trial_expires_at IS NULL
     AND EXISTS (
       SELECT 1 FROM chat.participants up
        WHERE up.conversation_id = c.id AND up.kind = 'user' AND up.ref_id = $1::uuid
     )
     AND m.created_at >= $2::timestamptz
     AND m.created_at < $3::timestamptz
     AND m.status = 'normal' AND m.recalled_at IS NULL
     AND m.sender_kind IN ('user', 'character') AND m.sender_kind = sp.kind
     AND sp.conversation_id = m.conversation_id
     AND m.scope = 'normal'
     AND m.seq > ucs.cleared_through_seq
     AND NOT (COALESCE(m.labels, '{}'::text[]) && ARRAY['health', 'quirk_draft']::text[])
     AND NOT EXISTS (
       SELECT 1 FROM chat.hidden_messages h
        WHERE h.message_id = m.id AND h.user_id = $1::uuid
     )
)`;

interface TotalsRow {
  total_messages: number;
  user_messages: number;
  character_messages: number;
  group_messages: number;
  direct_messages: number;
  character_count: number;
  active_days: number;
  night_count: number;
  migrated_messages: number;
}
interface MonthRow {
  month: number;
  count: number;
}
interface DayRow {
  date: string;
  user_messages: number;
  total_messages: number;
}
interface CharacterRow {
  character_id: string;
  user_messages: number;
  last_message_at: Date;
}
interface NightRow {
  date: string;
  time: string;
  night_offset_minutes: number;
  conversation_id: string;
  character_id: string | null;
  at: Date;
}
interface AnnualEvidenceSummaryRow {
  conversation_id: string;
  total_messages: number;
  user_messages: number;
  active_days: number;
  first_date: string | null;
  last_date: string | null;
}
interface AnnualSampleCandidateRow {
  id: string;
  seq: number;
  sender_kind: 'user' | 'character';
  status: string;
  content_ciphertext: Buffer | null;
  local_date: string;
  local_month: string;
  segment: number;
}

const DEFAULT_MAX_FRAGMENTS = 48;
const MAX_FRAGMENT_CHARS = 260;

/**
 * 全年早 / 中 / 晚三段均衡配额采样：
 * 按轮询方式从早（0）、中（1）、晚（2）三个时间段依次取样，确保只要各段有可见消息就一定有代表，
 * 空段或稀少段的剩余配额自动回补给其余时段，最终按消息序号升序输出。
 */
export function selectStratifiedAnnualFragments<T extends { seq: number }>(
  buckets: readonly [readonly T[], readonly T[], readonly T[]],
  maxFragments: number,
): T[] {
  const cap = Math.max(0, Math.trunc(maxFragments));
  if (cap === 0) return [];
  const cursors = [0, 0, 0];
  const picked: T[] = [];
  while (picked.length < cap) {
    let progressed = false;
    for (let seg = 0; seg < 3 && picked.length < cap; seg += 1) {
      const list = buckets[seg]!;
      const idx = cursors[seg]!;
      if (idx < list.length) {
        picked.push(list[idx]!);
        cursors[seg] = idx + 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  picked.sort((a, b) => a.seq - b.seq);
  return picked;
}

function annualFragmentText(content: MessageContent): string | null {
  switch (content.type) {
    case 'text':
      return content.text.trim();
    case 'letter':
      return `[书信] ${content.body.trim()}`;
    case 'daily_question':
      return `[每日一问] ${content.question.trim()}：${content.answer.trim()}`;
    default:
      return null;
  }
}

@Injectable()
export class ChatRecapService implements ChatRecapReadPort {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Optional() @Inject(ChatStore) private readonly store?: ChatStore,
  ) {}

  async recapCandidates(
    input: ChatRecapWindow & { afterUserId?: string; limit: number },
  ): Promise<{ userIds: string[] }> {
    const limit = Math.trunc(input.limit);
    if (!Number.isFinite(limit) || limit < 1 || limit > 1000) throw new Error('limit 超出范围');
    if (input.afterUserId !== undefined) parseContract(Id, input.afterUserId);
    const { rows } = await this.db.query<{ user_id: string }>(
      `SELECT DISTINCT c.owner_user_id::text AS user_id
         FROM chat.messages m
         JOIN chat.conversations c ON c.id = m.conversation_id
         JOIN chat.user_conversation_states ucs
           ON ucs.conversation_id = c.id AND ucs.user_id = c.owner_user_id
         JOIN chat.participants sp ON sp.id = m.sender_participant_id
        WHERE c.trial_expires_at IS NULL
          AND m.created_at >= $1::timestamptz
          AND m.created_at < $2::timestamptz
          AND ($3::uuid IS NULL OR c.owner_user_id > $3::uuid)
          AND m.status = 'normal' AND m.recalled_at IS NULL
          AND m.sender_kind IN ('user', 'character') AND m.sender_kind = sp.kind
          AND sp.conversation_id = m.conversation_id
          AND m.scope = 'normal'
          AND m.seq > ucs.cleared_through_seq
          AND NOT (COALESCE(m.labels, '{}'::text[]) && ARRAY['health', 'quirk_draft']::text[])
          AND NOT EXISTS (
            SELECT 1 FROM chat.hidden_messages h
             WHERE h.message_id = m.id AND h.user_id = c.owner_user_id
          )
        ORDER BY 1
        LIMIT $4::int`,
      [input.fromIso, input.toIso, input.afterUserId ?? null, limit],
    );
    return { userIds: rows.map((row) => row.user_id) };
  }

  async recapAggregates(userId: string, window: ChatRecapWindow): Promise<ChatRecapAggregates> {
    parseContract(Id, userId);
    const params = [userId, window.fromIso, window.toIso, recapSqlTimeZone(window.timeZone)];
    const [totals] = (
      await this.db.query<TotalsRow>(
        `${VISIBLE_CTE}
         SELECT count(*)::int AS total_messages,
                count(*) FILTER (WHERE is_user)::int AS user_messages,
                count(*) FILTER (WHERE sender_kind = 'character')::int AS character_messages,
                count(*) FILTER (WHERE conversation_type = 'group')::int AS group_messages,
                count(*) FILTER (WHERE conversation_type = 'direct')::int AS direct_messages,
                count(DISTINCT character_id) FILTER (WHERE conversation_type = 'direct')::int
                  AS character_count,
                count(DISTINCT local_ts::date) FILTER (WHERE is_user)::int AS active_days,
                count(DISTINCT ${NIGHT_KEY}) FILTER (WHERE is_user AND ${IS_NIGHT})::int
                  AS night_count,
                count(*) FILTER (WHERE migrated)::int AS migrated_messages
           FROM visible`,
        params,
      )
    ).rows;
    const months = (
      await this.db.query<MonthRow>(
        `${VISIBLE_CTE}
         SELECT extract(month FROM local_ts)::int AS month, count(*)::int AS count
           FROM visible
          WHERE is_user
          GROUP BY 1
          ORDER BY 1`,
        params,
      )
    ).rows;
    const days = (
      await this.db.query<DayRow>(
        `${VISIBLE_CTE}
         SELECT to_char(local_ts::date, 'YYYY-MM-DD') AS date,
                count(*) FILTER (WHERE is_user)::int AS user_messages,
                count(*)::int AS total_messages
           FROM visible
          GROUP BY local_ts::date
          ORDER BY user_messages DESC, local_ts::date DESC
          LIMIT 5`,
        params,
      )
    ).rows;
    const characters = (
      await this.db.query<CharacterRow>(
        `${VISIBLE_CTE}
         SELECT character_id::text AS character_id,
                count(*)::int AS user_messages,
                max(created_at) AS last_message_at
           FROM visible
          WHERE is_user AND conversation_type = 'direct' AND character_id IS NOT NULL
          GROUP BY character_id
          ORDER BY user_messages DESC, last_message_at DESC
          LIMIT 5`,
        params,
      )
    ).rows;
    const nights = (
      await this.db.query<NightRow>(
        `${VISIBLE_CTE}
         SELECT to_char(local_ts::date, 'YYYY-MM-DD') AS date,
                to_char(local_ts, 'HH24:MI') AS time,
                (${NIGHT_OFFSET})::int AS night_offset_minutes,
                conversation_id::text AS conversation_id,
                character_id::text AS character_id,
                created_at AS at
           FROM visible
          WHERE is_user AND ${IS_NIGHT}
          ORDER BY night_offset_minutes DESC, created_at DESC
          LIMIT 10`,
        params,
      )
    ).rows;
    const dates = (
      await this.db.query<{ date: string }>(
        `${VISIBLE_CTE}
         SELECT to_char(local_ts::date, 'YYYY-MM-DD') AS date
           FROM visible
          WHERE is_user
          GROUP BY local_ts::date
          ORDER BY local_ts::date`,
        params,
      )
    ).rows;

    const monthly = new Map(months.map((row) => [row.month, row.count]));
    const nightCandidates: ChatRecapNightCandidate[] = nights.map((row) => ({
      date: row.date,
      time: row.time,
      nightOffsetMinutes: row.night_offset_minutes,
      conversationId: row.conversation_id,
      characterId: row.character_id,
      atIso: row.at.toISOString(),
    }));
    return {
      totalMessages: totals?.total_messages ?? 0,
      userMessages: totals?.user_messages ?? 0,
      characterMessages: totals?.character_messages ?? 0,
      groupMessages: totals?.group_messages ?? 0,
      directMessages: totals?.direct_messages ?? 0,
      characterCount: totals?.character_count ?? 0,
      activeDays: totals?.active_days ?? 0,
      monthlyUserMessages: Array.from({ length: 12 }, (_, index) => ({
        month: index + 1,
        count: monthly.get(index + 1) ?? 0,
      })),
      topCharacters: characters.map((row) => ({
        characterId: row.character_id,
        userMessages: row.user_messages,
        lastMessageAt: row.last_message_at.toISOString(),
      })),
      busiestDays: days.map((row) => ({
        date: row.date,
        userMessages: row.user_messages,
        totalMessages: row.total_messages,
      })),
      nightCandidates,
      nightCount: totals?.night_count ?? 0,
      activeDates: dates.map((row) => row.date),
      migratedMessages: totals?.migrated_messages ?? 0,
    };
  }

  /**
   * 年度来信（2026-12）专用的私聊可见分层采样。
   * 仅读取同一用户同一角色活跃普通私聊内此刻仍可见的消息：
   * - 排除群聊、其他角色、试聊、已归档会话；
   * - 排除私密范围（scope = adult）、已撤回、本人隐藏（hidden_messages）、本人已清空（cleared_through_seq）、
   *   记忆删除屏障之前（minSeqExclusive）、health / quirk_draft 标签与系统消息；
   * - 按用户时区下的当地月份跨时段分层抽样，避免只看最近几轮对话。
   */
  async annualLetterEvidence(
    userId: string,
    characterId: string,
    input: ChatAnnualLetterEvidenceInput,
  ): Promise<ChatAnnualLetterEvidence> {
    parseContract(Id, userId);
    parseContract(Id, characterId);
    const timeZone = recapSqlTimeZone(input.timeZone);
    const minSeq = Math.max(0, Math.trunc(input.minSeqExclusive ?? 0));
    const maxFragments = Math.min(
      60,
      Math.max(4, Math.trunc(input.maxFragments ?? DEFAULT_MAX_FRAGMENTS)),
    );
    const empty: ChatAnnualLetterEvidence = {
      conversationId: null,
      totalMessages: 0,
      userMessages: 0,
      activeDays: 0,
      firstDate: null,
      lastDate: null,
      activeMonths: [],
      fragments: [],
    };
    return this.db.transaction(async (tx) => {
      const { rows: convRows } = await tx.query<{ id: string; cleared_through_seq: number }>(
        `SELECT c.id::text AS id, ucs.cleared_through_seq::bigint AS cleared_through_seq
           FROM chat.conversations c
           JOIN chat.user_conversation_states ucs
             ON ucs.conversation_id = c.id AND ucs.user_id = $1::uuid
          WHERE c.owner_user_id = $1::uuid
            AND c.type = 'direct'
            AND c.character_id = $2::uuid
            AND c.trial_expires_at IS NULL
            AND c.archived_at IS NULL
            AND EXISTS (
              SELECT 1 FROM chat.participants up
               WHERE up.conversation_id = c.id AND up.kind = 'user' AND up.ref_id = $1::uuid
            )
          LIMIT 1`,
        [userId, characterId],
      );
      const conv = convRows[0];
      if (!conv) return empty;
      const effectiveFloor = Math.max(Number(conv.cleared_through_seq ?? 0), minSeq);
      const baseParams = [conv.id, userId, input.fromIso, input.toIso, effectiveFloor, timeZone];
      const { rows: summaryRows } = await tx.query<AnnualEvidenceSummaryRow>(
        `WITH scoped AS (
           SELECT m.id,
                  m.seq,
                  sp.kind AS sender_kind,
                  (m.created_at AT TIME ZONE $6) AS local_ts
             FROM chat.messages m
             JOIN chat.participants sp ON sp.id = m.sender_participant_id
            WHERE m.conversation_id = $1::uuid
              AND m.created_at >= $3::timestamptz
              AND m.created_at < $4::timestamptz
              AND m.status = 'normal' AND m.recalled_at IS NULL
              AND m.sender_kind IN ('user', 'character') AND m.sender_kind = sp.kind
              AND sp.conversation_id = m.conversation_id
              AND m.scope = 'normal'
              AND m.seq > $5::bigint
              AND sp.kind IN ('user', 'character')
              AND NOT (COALESCE(m.labels, '{}'::text[]) && ARRAY['health', 'quirk_draft']::text[])
              AND NOT EXISTS (
                SELECT 1 FROM chat.hidden_messages h
                 WHERE h.message_id = m.id AND h.user_id = $2::uuid
              )
         )
         SELECT $1::text AS conversation_id,
                count(*)::int AS total_messages,
                count(*) FILTER (WHERE sender_kind = 'user')::int AS user_messages,
                count(DISTINCT local_ts::date)::int AS active_days,
                to_char(min(local_ts::date), 'YYYY-MM-DD') AS first_date,
                to_char(max(local_ts::date), 'YYYY-MM-DD') AS last_date
           FROM scoped`,
        baseParams,
      );
      const summary = summaryRows[0];
      if (!summary || summary.total_messages <= 0) {
        return { ...empty, conversationId: conv.id };
      }
      const { rows: monthRows } = await tx.query<{ month: string }>(
        `SELECT DISTINCT to_char((m.created_at AT TIME ZONE $6)::date, 'YYYY-MM') AS month
           FROM chat.messages m
           JOIN chat.participants sp ON sp.id = m.sender_participant_id
          WHERE m.conversation_id = $1::uuid
            AND m.created_at >= $3::timestamptz
            AND m.created_at < $4::timestamptz
            AND m.status = 'normal' AND m.recalled_at IS NULL
            AND m.sender_kind IN ('user', 'character') AND m.sender_kind = sp.kind
            AND sp.conversation_id = m.conversation_id
            AND m.scope = 'normal'
            AND m.seq > $5::bigint
            AND sp.kind IN ('user', 'character')
            AND NOT (COALESCE(m.labels, '{}'::text[]) && ARRAY['health', 'quirk_draft']::text[])
            AND NOT EXISTS (
              SELECT 1 FROM chat.hidden_messages h
               WHERE h.message_id = m.id AND h.user_id = $2::uuid
            )
          ORDER BY 1 ASC`,
        baseParams,
      );
      const activeMonths = monthRows.map((row) => row.month);
      if (input.summaryOnly || !this.store) {
        return {
          conversationId: conv.id,
          totalMessages: summary.total_messages,
          userMessages: summary.user_messages,
          activeDays: summary.active_days,
          firstDate: summary.first_date,
          lastDate: summary.last_date,
          activeMonths,
          fragments: [],
        };
      }
      // 全年早 / 中 / 晚三段分层抽样：将有效时间跨度按时间三等分（早=0、中=1、晚=2），
      // 每段内部按活跃月份兼顾早晚轮询，再在三段间均衡配额，保证全年各阶段均有代表且不被早段截断。
      const { rows: sampled } = await tx.query<AnnualSampleCandidateRow>(
        `WITH base AS (
           SELECT m.id,
                  m.seq,
                  m.created_at,
                  sp.kind AS sender_kind,
                  m.status,
                  m.content_ciphertext,
                  to_char((m.created_at AT TIME ZONE $6)::date, 'YYYY-MM-DD') AS local_date,
                  to_char((m.created_at AT TIME ZONE $6)::date, 'YYYY-MM') AS local_month
             FROM chat.messages m
             JOIN chat.participants sp ON sp.id = m.sender_participant_id
            WHERE m.conversation_id = $1::uuid
              AND m.created_at >= $3::timestamptz
              AND m.created_at < $4::timestamptz
              AND m.status = 'normal' AND m.recalled_at IS NULL
              AND m.sender_kind IN ('user', 'character') AND m.sender_kind = sp.kind
              AND sp.conversation_id = m.conversation_id
              AND m.scope = 'normal'
              AND m.seq > $5::bigint
              AND sp.kind IN ('user', 'character')
              AND (m.content_type IN ('text', 'letter', 'daily_question') OR m.content_type IS NULL)
              AND NOT (COALESCE(m.labels, '{}'::text[]) && ARRAY['health', 'quirk_draft']::text[])
              AND NOT EXISTS (
                SELECT 1 FROM chat.hidden_messages h
                 WHERE h.message_id = m.id AND h.user_id = $2::uuid
              )
         ),
         bounds AS (
           SELECT min(created_at) AS min_at,
                  max(created_at) AS max_at
             FROM base
         ),
         segmented AS (
           SELECT b.*,
                  CASE
                    WHEN bounds.max_at <= bounds.min_at THEN 0
                    ELSE LEAST(
                      2,
                      GREATEST(
                        0,
                        floor(
                          3.0 * extract(epoch FROM (b.created_at - bounds.min_at))
                          / extract(epoch FROM (bounds.max_at - bounds.min_at))
                        )::int
                      )
                    )
                  END AS segment
             FROM base b
             CROSS JOIN bounds
         ),
         month_ranked AS (
           SELECT s.*,
                  row_number() OVER (
                    PARTITION BY s.segment, s.local_month
                    ORDER BY CASE WHEN s.sender_kind = 'user' THEN 0 ELSE 1 END, s.seq ASC
                  ) AS early_rank,
                  row_number() OVER (
                    PARTITION BY s.segment, s.local_month
                    ORDER BY CASE WHEN s.sender_kind = 'user' THEN 0 ELSE 1 END, s.seq DESC
                  ) AS late_rank
             FROM segmented s
         ),
         segment_ranked AS (
           SELECT mr.*,
                  row_number() OVER (
                    PARTITION BY mr.segment
                    ORDER BY LEAST(mr.early_rank, mr.late_rank) ASC,
                             CASE WHEN mr.early_rank <= mr.late_rank THEN 0 ELSE 1 END ASC,
                             mr.local_month ASC,
                             mr.seq ASC
                  ) AS seg_rank
             FROM month_ranked mr
         )
         SELECT id::text AS id,
                seq::bigint AS seq,
                sender_kind,
                status,
                content_ciphertext,
                local_date,
                local_month,
                segment::int AS segment
           FROM segment_ranked
          WHERE seg_rank <= $7::int
          ORDER BY segment ASC, seg_rank ASC`,
        [...baseParams, maxFragments],
      );
      const contents = await this.store.messageContents(
        tx,
        userId,
        sampled.map((row) => ({
          id: row.id,
          status: row.status,
          contentCiphertext: row.content_ciphertext,
        })),
      );
      const buckets: [
        ChatAnnualLetterFragment[],
        ChatAnnualLetterFragment[],
        ChatAnnualLetterFragment[],
      ] = [[], [], []];
      for (const row of sampled) {
        const content = contents.get(row.id);
        if (!content) continue;
        const text = annualFragmentText(content);
        if (!text) continue;
        const seg = row.segment === 1 ? 1 : row.segment === 2 ? 2 : 0;
        buckets[seg].push({
          messageId: row.id,
          seq: Number(row.seq),
          senderKind: row.sender_kind,
          localDate: row.local_date,
          localMonth: row.local_month,
          text: text.slice(0, MAX_FRAGMENT_CHARS),
        });
      }
      const fragments = selectStratifiedAnnualFragments(buckets, maxFragments);
      return {
        conversationId: conv.id,
        totalMessages: summary.total_messages,
        userMessages: summary.user_messages,
        activeDays: summary.active_days,
        firstDate: summary.first_date,
        lastDate: summary.last_date,
        activeMonths,
        fragments,
      };
    });
  }

  /**
   * 年度来信证据复核（写前、落盘前、历史读信前调用）：
   * 仅返回此刻仍属于本人本角色活跃普通私聊、在年度窗口内、超过清空线与删除屏障、
   * 未撤回、未隐藏、非私密、非 health/quirk_draft 的消息 ID 与序号。
   */
  async verifyAnnualLetterMessages(
    userId: string,
    characterId: string,
    input: ChatAnnualLetterVerifyInput,
  ): Promise<ChatAnnualLetterVerifyResult> {
    parseContract(Id, userId);
    parseContract(Id, characterId);
    parseContract(Id, input.conversationId);
    const ids = [...new Set(input.messageIds)].filter((id) => Id.safeParse(id).success);
    if (!ids.length) {
      return { conversationId: input.conversationId, visible: [] };
    }
    const minSeq = Math.max(0, Math.trunc(input.minSeqExclusive ?? 0));
    return this.db.transaction(async (tx) => {
      const { rows: convRows } = await tx.query<{ id: string; cleared_through_seq: number }>(
        `SELECT c.id::text AS id, ucs.cleared_through_seq::bigint AS cleared_through_seq
           FROM chat.conversations c
           JOIN chat.user_conversation_states ucs
             ON ucs.conversation_id = c.id AND ucs.user_id = $1::uuid
          WHERE c.id = $3::uuid
            AND c.owner_user_id = $1::uuid
            AND c.type = 'direct'
            AND c.character_id = $2::uuid
            AND c.trial_expires_at IS NULL
            AND c.archived_at IS NULL
            AND EXISTS (
              SELECT 1 FROM chat.participants up
               WHERE up.conversation_id = c.id AND up.kind = 'user' AND up.ref_id = $1::uuid
            )
          LIMIT 1`,
        [userId, characterId, input.conversationId],
      );
      const conv = convRows[0];
      if (!conv) return { conversationId: null, visible: [] };
      const effectiveFloor = Math.max(Number(conv.cleared_through_seq ?? 0), minSeq);
      const { rows } = await tx.query<{ id: string; seq: string }>(
        `SELECT m.id::text AS id, m.seq::bigint AS seq
           FROM chat.messages m
           JOIN chat.participants sp ON sp.id = m.sender_participant_id
          WHERE m.conversation_id = $1::uuid
            AND m.id = ANY($2::uuid[])
            AND m.created_at >= $3::timestamptz
            AND m.created_at < $4::timestamptz
            AND m.status = 'normal' AND m.recalled_at IS NULL
            AND m.sender_kind IN ('user', 'character') AND m.sender_kind = sp.kind
            AND sp.conversation_id = m.conversation_id
            AND m.scope = 'normal'
            AND m.seq > $5::bigint
            AND sp.kind IN ('user', 'character')
            AND NOT (COALESCE(m.labels, '{}'::text[]) && ARRAY['health', 'quirk_draft']::text[])
            AND NOT EXISTS (
              SELECT 1 FROM chat.hidden_messages h
               WHERE h.message_id = m.id AND h.user_id = $6::uuid
            )`,
        [conv.id, ids, input.fromIso, input.toIso, effectiveFloor, userId],
      );
      return {
        conversationId: conv.id,
        visible: rows.map((row) => ({ messageId: row.id, seq: Number(row.seq) })),
      };
    });
  }
}
