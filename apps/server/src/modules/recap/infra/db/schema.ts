/**
 * 年度回忆存储（10-25 会员 v6）。表在迁移 0141_recap_year_recaps.sql 里创建。
 *
 * 只存加密后的整份载荷（统计 + 文案，按用户 DEK 信封加密）与三列明文元信息：
 * 哪一年、什么时候生成、什么时候被本人确认看过。没有明文正文、没有角色名。
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  customType,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

const bytes = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

export const recapSchema = pgSchema('recap');

export const yearRecaps = recapSchema.table(
  'year_recaps',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id').notNull(),
    /** 统计年度（2026 = 2026-01-01 00:00 至 2026-12-31 22:00 北京时间）。 */
    year: integer('year').notNull(),
    /** 整份载荷（JSON）按该用户 DEK 加密；只有本人能解开。 */
    payloadCiphertext: bytes('payload_ciphertext').notNull(),
    generatedAt: timestamp('generated_at', { withTimezone: true }).notNull(),
    /** 推送送达（尝试）时间；投递失败不影响行本身。 */
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    /** 本人确认看过的时间；null = 待自动展示。 */
    seenAt: timestamp('seen_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    unique('year_recaps_owner_year_idx').on(t.userId, t.year),
    index('year_recaps_pending_idx').on(t.userId, t.generatedAt),
    check('year_recaps_year_range', sql`${t.year} BETWEEN 2026 AND 9999`),
    check('year_recaps_version', sql`${t.version} >= 1`),
  ],
);

/**
 * 年度来信存储（2026-12，迁移 0205_recap_annual_letters.sql）。
 * 与 year_recaps 隔离：按 (user_id, character_id, year) 唯一；正文与角色名加密存于 payload_ciphertext。
 */
export const annualLetters = recapSchema.table(
  'annual_letters',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id').notNull(),
    characterId: uuid('character_id').notNull(),
    year: integer('year').notNull(),
    contactEpoch: uuid('contact_epoch').notNull(),
    conversationId: uuid('conversation_id'),
    status: text('status').notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    requestKey: uuid('request_key'),
    requestKeys: uuid('request_keys')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    retryAt: timestamp('retry_at', { withTimezone: true }),
    retryRound: integer('retry_round').notNull().default(0),
    payloadCiphertext: bytes('payload_ciphertext'),
    usageRecordId: uuid('usage_record_id'),
    chargedMicros: bigint('charged_micros', { mode: 'number' }),
    modelKey: text('model_key'),
    failureCode: text('failure_code'),
    failureMessage: text('failure_message'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    generatedAt: timestamp('generated_at', { withTimezone: true }),
    declinedAt: timestamp('declined_at', { withTimezone: true }),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    unique('annual_letters_owner_char_year').on(t.userId, t.characterId, t.year),
    index('annual_letters_owner_char_year_idx').on(t.userId, t.characterId, t.year),
    index('annual_letters_owner_status_idx').on(t.userId, t.status),
    index('annual_letters_character_idx').on(t.characterId),
    index('annual_letters_conversation_status_idx').on(t.conversationId, t.status),
    check('annual_letters_year_range', sql`${t.year} BETWEEN 2026 AND 9999`),
    check(
      'annual_letters_status_check',
      sql`${t.status} IN ('declined', 'generating', 'ready', 'failed')`,
    ),
    check('annual_letters_attempt_nonneg', sql`${t.attemptCount} >= 0`),
    check('annual_letters_version', sql`${t.version} >= 1`),
  ],
);
