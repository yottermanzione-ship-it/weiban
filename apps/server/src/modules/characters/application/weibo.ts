import { Inject, Injectable, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  AdminCharacterWrite,
  Id,
  type MuseWeiboBindingPage,
  type WeiboPublicationPort,
} from '@weiban/contracts';
import { and, eq, gt, inArray, lte, ne, or, sql } from 'drizzle-orm';
import {
  asDbTx,
  CLOCK,
  DATABASE,
  ENVELOPE_CRYPTO,
  PLATFORM_KEY_OWNER,
  newId,
  type Clock,
  type Database,
  type DbTx,
  type EnvelopeCrypto,
} from '../../../platform/index.js';
import { characters, eligibilityChanges, publicUpdates } from '../infra/db/schema.js';
import { parseLegacyCard } from '../domain/legacy-card.js';

const BINDING_SCAN_SIZE = 100;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEIBO_UID_RE = /^\d{5,20}$/;
const normalizeNickname = (value: string) => value.normalize('NFKC').trim().toLowerCase();
const publicPreset = and(
  eq(characters.kind, 'preset'),
  eq(characters.status, 'published'),
  sql`coalesce(${characters.eligibilityOverride}->>'realPersonKind', ${characters.realPersonKind})
      IS DISTINCT FROM 'private_person'`,
);
const verifiedPublicWeiboPreset = () =>
  and(
    eq(characters.kind, 'preset'),
    sql`${characters.ownerId} IS NULL`,
    eq(characters.status, 'published'),
    eq(characters.everPrivatePerson, false),
    sql`${characters.realPersonKind} IS DISTINCT FROM 'private_person'`,
    sql`coalesce(${characters.eligibilityOverride}->>'realPersonKind', ${characters.realPersonKind})
        IS DISTINCT FROM 'private_person'`,
    sql`NOT EXISTS (
      SELECT 1 FROM ${eligibilityChanges}
      WHERE ${eligibilityChanges.characterId} = ${characters.id}
      AND (${eligibilityChanges.beforeOverride}->>'realPersonKind'='private_person'
        OR ${eligibilityChanges.afterOverride}->>'realPersonKind'='private_person')
    )`,
  );
const bindingColumns = {
  id: characters.id,
  legacyCard: characters.legacyCard,
  publishedCiphertext: characters.publishedCiphertext,
  personaVersion: characters.personaVersion,
};

type BindingRow = Pick<typeof characters.$inferSelect, keyof typeof bindingColumns>;

/** H4-specific verified public-source import. Ordinary auto_search candidates still require review. */
@Injectable()
export class WeiboPublication implements WeiboPublicationPort {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENVELOPE_CRYPTO) private readonly crypto: EnvelopeCrypto,
    @Optional() @Inject(DATABASE) private readonly database?: Database,
  ) {}
  async sourceMatches(
    transaction: Parameters<WeiboPublicationPort['sourceMatches']>[0],
    input: Parameters<WeiboPublicationPort['sourceMatches']>[1],
  ) {
    const tx = asDbTx(transaction);
    const [role] = await tx.db
      .select(bindingColumns)
      .from(characters)
      .where(and(eq(characters.id, input.characterId), publicPreset))
      .for('share');
    const binding = role && (await this.publicBinding(tx, role));
    return (
      !!binding &&
      (binding.authorWeiboId
        ? binding.authorWeiboId === input.weiboUserId
        : binding.authorNickname.normalize('NFKC').toLowerCase() ===
          input.nickname.normalize('NFKC').toLowerCase())
    );
  }

  async listBindings(
    transaction: Parameters<WeiboPublicationPort['listBindings']>[0],
    cursor?: string,
  ): Promise<MuseWeiboBindingPage> {
    const tx = asDbTx(transaction);
    const rows = await tx.db
      .select(bindingColumns)
      .from(characters)
      .where(and(publicPreset, cursor ? gt(characters.id, cursor) : undefined))
      .orderBy(characters.id)
      .limit(BINDING_SCAN_SIZE);
    const items: MuseWeiboBindingPage['items'] = [];
    for (const row of rows) {
      const binding = await this.publicBinding(tx, row);
      if (binding) items.push(binding);
    }
    return {
      items,
      nextCursor: rows.length === BINDING_SCAN_SIZE ? rows.at(-1)!.id : null,
    };
  }

  private async publicBinding(
    tx: DbTx | undefined,
    role: BindingRow,
  ): Promise<MuseWeiboBindingPage['items'][number] | null> {
    if (role.legacyCard) {
      const legacy = parseLegacyCard(role.legacyCard);
      const marker = legacy?.weiboProfile;
      if (!legacy || !marker?.enabled) return null;
      return {
        characterId: role.id,
        name: (legacy.displayName || legacy.nickname || '未命名角色').slice(0, 32),
        authorNickname: marker.nickname,
        authorWeiboId: marker.userId ?? null,
      };
    }
    if (!role.publishedCiphertext) return null;
    const plain = await this.crypto.open(
      PLATFORM_KEY_OWNER,
      `character:${role.id}:published:${role.personaVersion}`,
      role.publishedCiphertext,
      tx,
    );
    try {
      const body = AdminCharacterWrite.parse(JSON.parse(plain.toString('utf8')));
      const marker = body.card?.data.profileExtra?.weibo;
      if (!marker) return null;
      return {
        characterId: role.id,
        name: body.name,
        authorNickname: marker.nickname,
        authorWeiboId: marker.userId ?? null,
      };
    } finally {
      plain.fill(0);
    }
  }
  async verifyPublicPosts(
    transaction: Parameters<NonNullable<WeiboPublicationPort['verifyPublicPosts']>>[0],
    input: Parameters<NonNullable<WeiboPublicationPort['verifyPublicPosts']>>[1],
  ): Promise<string[]> {
    if (!Id.safeParse(input.characterId).success || !DATE_RE.test(input.asOfDate)) return [];
    const unique = new Map<
      string,
      { updateId: string; authorNickname: string; authorWeiboId: string }
    >();
    for (const candidate of input.candidates) {
      if (
        !Id.safeParse(candidate.updateId).success ||
        !WEIBO_UID_RE.test(candidate.authorWeiboId) ||
        !candidate.authorNickname.trim() ||
        unique.has(candidate.updateId)
      )
        continue;
      unique.set(candidate.updateId, candidate);
      if (unique.size >= 50) break;
    }
    if (!unique.size) return [];
    const tx = transaction ? asDbTx(transaction) : undefined;
    const runner = tx?.db ?? this.database?.db;
    if (!runner) return [];
    const roleQuery = runner
      .select(bindingColumns)
      .from(characters)
      .where(and(eq(characters.id, input.characterId), verifiedPublicWeiboPreset()));
    const [role] = await (tx ? roleQuery.for('share') : roleQuery);
    if (!role) return [];
    const binding = await this.publicBinding(tx, role).catch(() => null);
    if (!binding?.authorNickname.trim()) return [];

    const candidates = [...unique.values()];
    let matched: typeof candidates;
    if (binding.authorWeiboId) {
      matched = candidates.filter((c) => c.authorWeiboId === binding.authorWeiboId);
    } else {
      const targetNick = normalizeNickname(binding.authorNickname);
      const byNick = candidates.filter((c) => normalizeNickname(c.authorNickname) === targetNick);
      if (!byNick.length) return [];
      // 旧卡未填写 UID 时，若其它已上架预设角色存在同名微博昵称，或显式绑定了该 UID，则拒绝归属避免重名混淆。
      const peers = await runner
        .select(bindingColumns)
        .from(characters)
        .where(
          and(
            ne(characters.id, input.characterId),
            eq(characters.kind, 'preset'),
            sql`${characters.ownerId} IS NULL`,
            eq(characters.status, 'published'),
            or(
              sql`(${characters.legacyCard} IS NOT NULL AND (${characters.legacyCard} ? 'weibo_profile_json' OR ${characters.legacyCard} ? 'weibo_nickname'))`,
              sql`${characters.publishedCiphertext} IS NOT NULL`,
            ),
          ),
        );
      const claimedWeiboIds = new Set<string>();
      for (const peer of peers) {
        const peerBinding = await this.publicBinding(tx, peer).catch(() => null);
        if (!peerBinding) continue;
        if (normalizeNickname(peerBinding.authorNickname) === targetNick) return [];
        if (peerBinding.authorWeiboId) claimedWeiboIds.add(peerBinding.authorWeiboId);
      }
      matched = byNick.filter((c) => !claimedWeiboIds.has(c.authorWeiboId));
    }
    if (!matched.length) return [];
    const updateIds = matched.map((c) => c.updateId);
    const updatesQuery = runner
      .select({ id: publicUpdates.id })
      .from(publicUpdates)
      .where(
        and(
          eq(publicUpdates.characterId, input.characterId),
          inArray(publicUpdates.id, updateIds),
          eq(publicUpdates.source, 'weibo_sync'),
          eq(publicUpdates.status, 'effective'),
          lte(publicUpdates.effectiveDate, input.asOfDate),
          lte(publicUpdates.startDate, input.asOfDate),
        ),
      );
    const effectiveRows = await (tx ? updatesQuery.for('share') : updatesQuery);
    return effectiveRows.map((row) => row.id);
  }
  async isEffective(
    transaction: Parameters<WeiboPublicationPort['isEffective']>[0],
    characterId: string,
    updateId: string,
  ): Promise<boolean> {
    const result = await asDbTx(transaction).query(
      `SELECT 1 FROM characters.public_updates
        WHERE id=$1 AND character_id=$2 AND source='weibo_sync' AND status='effective'
        FOR SHARE`,
      [updateId, characterId],
    );
    return !!result.rows[0];
  }
  async publish(
    transaction: Parameters<WeiboPublicationPort['publish']>[0],
    input: Parameters<WeiboPublicationPort['publish']>[1],
  ) {
    if (!(await this.sourceMatches(transaction, input))) throw new Error('weibo marker changed');
    const tx = asDbTx(transaction);
    const canonicalKey = (url: string) => `weibo:${createHash('sha256').update(url).digest('hex')}`;
    const key = canonicalKey(input.sourceUrl);
    const keys = [key, ...(input.sourceAliases ?? []).map(canonicalKey)];
    await tx.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('weibo-public-update:' || $1 || ':' || $2,0))",
      [input.characterId, key],
    );
    const old = (
      await tx.query<{ id: string; status: string }>(
        `SELECT id,status FROM characters.public_updates
          WHERE character_id=$1 AND source_key=ANY($2::text[]) AND source='weibo_sync'
          ORDER BY (status <> 'effective') DESC, (source_key=$3) DESC LIMIT 1`,
        [input.characterId, keys, key],
      )
    ).rows[0];
    if (old) return old.status === 'effective' ? old.id : null;
    const id = newId(),
      now = this.clock.now();
    await tx.db.insert(publicUpdates).values({
      id,
      characterId: input.characterId,
      kind: 'other',
      content: input.content.slice(0, 500),
      startDate: input.publishedOn,
      endDate: null,
      effectiveDate: input.publishedOn,
      sourceUrl: input.sourceUrl,
      sourceKey: key,
      source: 'weibo_sync',
      status: 'effective',
      reviewNote:
        input.origin === 'muse'
          ? 'Muse 已核实的公开来源投稿'
          : 'H4：带微博标记的公开来源同步；非人工审核',
      createdBy: null,
      reviewedBy: null,
      reviewedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    return id;
  }
}
