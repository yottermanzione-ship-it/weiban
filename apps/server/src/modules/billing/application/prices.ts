/**
 * 价目表（billing.md 第 4 节）：版本草稿、修改、发布；当前生效版本；按版本取某模型的价格。
 * 规则：任一时刻只有一个 active；已生效过（active / retired）的版本不可修改（409 price_version_immutable）；
 * 发布新版本时原生效版本自动停用。
 */
import { Inject, Injectable } from '@nestjs/common';
import { PRICE_PUBLISH_LOCK_SQL } from './price-publishing.js';
import type { PriceTable, PriceUnit } from '@weiban/contracts';
import { microsToPoints, type AdminPriceVersion } from '@weiban/contracts';
import { and, asc, desc, eq } from 'drizzle-orm';
import {
  AppError,
  AUDIT_LOG,
  CLOCK,
  DATABASE,
  newId,
  type AuditLog,
  type Clock,
  type Database,
  type DbTx,
} from '../../../platform/index.js';
import {
  NO_DISCOUNT_BP,
  discountActiveAt,
  validatePriceItems,
  type PriceBand,
  type PriceRow,
} from '../domain/rules.js';
import { modelDiscounts, priceItems, priceVersions } from '../infra/db/schema.js';

type VersionRow = typeof priceVersions.$inferSelect;
type ItemRow = typeof priceItems.$inferSelect;

export interface PriceItemInput {
  modelKey: string;
  unit: PriceUnit;
  priceMicros: number;
  costMicros: number;
  band: PriceBand | null;
}

function toRow(item: ItemRow): PriceRow {
  return {
    modelKey: item.modelKey,
    unit: item.unit as PriceUnit,
    band: (item.band as PriceBand | null) ?? null,
    priceMicros: item.priceMicros,
    costMicros: item.costMicros,
  };
}

@Injectable()
export class PriceService {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ---------- 计价用 ----------

  /** 当前生效的版本（事务内读）。 */
  async activeVersion(tx: DbTx): Promise<VersionRow | null> {
    const [row] = await tx.db
      .select()
      .from(priceVersions)
      .where(eq(priceVersions.status, 'active'));
    return row ?? null;
  }

  /** 某版本里某模型的全部价格。 */
  async modelPrices(tx: DbTx, priceVersionId: string, modelKey: string): Promise<PriceRow[]> {
    const rows = await tx.db
      .select()
      .from(priceItems)
      .where(and(eq(priceItems.priceVersionId, priceVersionId), eq(priceItems.modelKey, modelKey)));
    return rows.map(toRow);
  }

  /**
   * 3.22：某模型在某时刻生效的折扣（× 10000；没有或不在时间窗内 = 10000 原价）。
   * 报价、冻结都从这里取，结算用冻结时锁定的值（holds.discount_bp）。
   */
  async discountBp(tx: DbTx, modelKey: string, at: Date): Promise<number> {
    const [row] = await tx.db
      .select()
      .from(modelDiscounts)
      .where(eq(modelDiscounts.modelKey, modelKey));
    return row && discountActiveAt(row, at) ? row.rateBp : NO_DISCOUNT_BP;
  }

  // ---------- 用户端 ----------

  async publicTable(): Promise<PriceTable> {
    const [version] = await this.database.db
      .select()
      .from(priceVersions)
      .where(eq(priceVersions.status, 'active'));
    if (!version) throw new AppError('not_found', '暂无生效的价目表');
    const items = await this.itemsOf(version.id);
    return {
      priceVersionId: version.id,
      versionLabel: version.versionLabel,
      effectiveFrom: (version.effectiveFrom ?? version.createdAt).toISOString(),
      items: items.map((i) => ({
        modelKey: i.modelKey,
        unit: i.unit as PriceUnit,
        priceMicros: i.priceMicros,
        band: (i.band as PriceBand | null) ?? null,
        points: microsToPoints(i.priceMicros),
      })),
    };
  }

  // ---------- 管理端 ----------

  /** 当前生效的价目表（含成本），供 prices:read 自动化凭证只读。 */
  async activeAdminTable(): Promise<AdminPriceVersion> {
    const [version] = await this.database.db
      .select()
      .from(priceVersions)
      .where(eq(priceVersions.status, 'active'));
    if (!version) throw new AppError('not_found', '暂无生效的价目表');
    return this.toAdmin(version, await this.itemsOf(version.id));
  }

  async list(): Promise<AdminPriceVersion[]> {
    const versions = await this.database.db
      .select()
      .from(priceVersions)
      .orderBy(desc(priceVersions.createdAt), desc(priceVersions.id));
    const result: AdminPriceVersion[] = [];
    for (const v of versions) result.push(this.toAdmin(v, await this.itemsOf(v.id)));
    return result;
  }

  async createDraft(
    operatorUserId: string,
    input: { versionLabel: string; note: string | null; items: PriceItemInput[] },
  ): Promise<AdminPriceVersion> {
    this.assertValid(input.items);
    const now = this.clock.now();
    const id = newId();
    return this.database.transaction(async (tx) => {
      await tx.db.insert(priceVersions).values({
        id,
        versionLabel: input.versionLabel,
        status: 'draft',
        effectiveFrom: null,
        note: input.note,
        createdAt: now,
        createdBy: operatorUserId,
      });
      await this.insertItems(tx, id, input.items);
      await this.audit.record(
        {
          module: 'billing',
          action: 'price_version.created',
          actorType: 'admin',
          actorId: operatorUserId,
          targetType: 'price_version',
          targetId: id,
          details: { items: input.items.length },
        },
        tx,
      );
      return this.load(tx, id);
    });
  }

  /** 仅追加平台专用零价项。保留全部旧价和档位，发布锁内复查基线及草稿。 */
  async ensureBenefitPrice(actor: string) {
    const key = 'weiban/v1-free';
    const active = await this.database.transaction(async (tx) => {
      const version = await this.activeVersion(tx);
      return version
        ? { id: version.id, items: (await this.itemsOf(version.id, tx)).map(toRow) }
        : null;
    });
    const prior = active?.items.filter((i) => i.modelKey === key) ?? [];
    const units = [
      'input_tokens_per_million',
      'cached_input_tokens_per_million',
      'output_tokens_per_million',
    ] as const;
    if (prior.length) {
      if (
        prior.length === units.length &&
        units.every((unit) =>
          prior.some(
            (i) => i.unit === unit && !i.band && i.priceMicros === 0 && i.costMicros === 0,
          ),
        )
      )
        return;
      throw new AppError('conflict', '发现同名模型的非零定价或不完整价目，已停止绑定');
    }
    const items: PriceItemInput[] = [
      ...(active?.items ?? []),
      ...units.map((unit) => ({ unit, modelKey: key, priceMicros: 0, costMicros: 0, band: null })),
    ];
    const draft = await this.createDraft(actor, {
      versionLabel: 'V1 Free ' + newId().slice(-12),
      note: '保留原价，新增普通单聊 V1 Free 的三项零价格',
      items,
    });
    await this.activate(actor, draft.priceVersionId, null, {
      versionId: active?.id ?? null,
      items,
    });
  }

  async updateDraft(
    operatorUserId: string,
    priceVersionId: string,
    patch: { note?: string | null; items?: PriceItemInput[] },
  ): Promise<AdminPriceVersion> {
    if (patch.items) this.assertValid(patch.items);
    return this.database.transaction(async (tx) => {
      const version = await this.lockVersion(tx, priceVersionId);
      if (version.status !== 'draft') {
        throw new AppError('price_version_immutable', '已生效或已停用的价目表不可修改，请新建版本');
      }
      if (patch.note !== undefined) {
        await tx.db
          .update(priceVersions)
          .set({ note: patch.note })
          .where(eq(priceVersions.id, priceVersionId));
      }
      if (patch.items) {
        await tx.db.delete(priceItems).where(eq(priceItems.priceVersionId, priceVersionId));
        await this.insertItems(tx, priceVersionId, patch.items);
      }
      await this.audit.record(
        {
          module: 'billing',
          action: 'price_version.updated',
          actorType: 'admin',
          actorId: operatorUserId,
          targetType: 'price_version',
          targetId: priceVersionId,
        },
        tx,
      );
      return this.load(tx, priceVersionId);
    });
  }

  /**
   * 发布（null = 立即生效）。暂不支持「预约将来生效」：effectiveFrom 晚于现在返回 400（见 docs/backend/billing.md）。
   * 重复发布同一个已生效版本直接返回（幂等）；已停用的版本不能再发布（409）。
   * 契约要求的「目录中启用的模型缺少价格时 422」需要模型目录（model-access），billing 不能调用 model-access，
   * 留给 D-L0-08 / D-L0-13 在管理后台或网关侧检查（交接说明）。
   */
  async activate(
    operatorUserId: string,
    priceVersionId: string,
    effectiveFrom: string | null,
    expected?: { versionId: string | null; items: PriceItemInput[] },
  ): Promise<AdminPriceVersion> {
    const now = this.clock.now();
    const from = effectiveFrom ? new Date(effectiveFrom) : now;
    if (from.getTime() > now.getTime()) {
      throw new AppError('bad_request', '暂不支持预约生效，请在生效时间到了以后再发布', {
        details: { issues: [{ path: 'effectiveFrom', message: '不能晚于现在' }] },
      });
    }
    return this.database.transaction(async (tx) => {
      await tx.query(PRICE_PUBLISH_LOCK_SQL);
      const version = await this.lockVersion(tx, priceVersionId);
      if (version.status === 'active') return this.load(tx, priceVersionId);
      if (version.status === 'retired') {
        throw new AppError('price_version_immutable', '已停用的价目表不能再发布，请复制后新建版本');
      }
      const items = await this.itemsOf(priceVersionId, tx);
      if (items.length === 0) throw new AppError('bad_request', '价目表没有任何价格，不能发布');
      if (expected) {
        const current = await this.activeVersion(tx);
        const signature = (item: PriceItemInput) =>
          JSON.stringify([item.modelKey, item.unit, item.priceMicros, item.costMicros, item.band]);
        if (
          (current?.id ?? null) !== expected.versionId ||
          items.length !== expected.items.length ||
          items.some((item, i) => signature(toRow(item)) !== signature(expected.items[i]!))
        )
          throw new AppError('conflict', '价目表已有变更，请重新核对后再试');
      }
      // 所有版本行按固定顺序加锁后再切换，避免两个发布同时进行
      await tx.query(`SELECT id FROM billing.price_versions WHERE status = 'active' FOR UPDATE`);
      await tx.db
        .update(priceVersions)
        .set({ status: 'retired', retiredAt: now })
        .where(eq(priceVersions.status, 'active'));
      await tx.db
        .update(priceVersions)
        .set({ status: 'active', effectiveFrom: from })
        .where(eq(priceVersions.id, priceVersionId));
      await this.audit.record(
        {
          module: 'billing',
          action: 'price_version.activated',
          actorType: 'admin',
          actorId: operatorUserId,
          targetType: 'price_version',
          targetId: priceVersionId,
        },
        tx,
      );
      return this.load(tx, priceVersionId);
    });
  }

  // ---------- 内部 ----------

  private assertValid(items: PriceItemInput[]): void {
    const problems = validatePriceItems(items);
    if (problems.length > 0) {
      throw new AppError('bad_request', '价目表内容不正确', {
        details: { issues: problems.map((message) => ({ path: 'items', message })) },
      });
    }
  }

  private async insertItems(tx: DbTx, versionId: string, items: PriceItemInput[]): Promise<void> {
    if (items.length === 0) return;
    await tx.db.insert(priceItems).values(
      items.map((item, index) => ({
        id: newId(),
        priceVersionId: versionId,
        modelKey: item.modelKey,
        unit: item.unit,
        band: item.band,
        priceMicros: item.priceMicros,
        costMicros: item.costMicros,
        sortOrder: index,
      })),
    );
  }

  private async lockVersion(tx: DbTx, id: string): Promise<VersionRow> {
    const [row] = await tx.db
      .select()
      .from(priceVersions)
      .where(eq(priceVersions.id, id))
      .for('update');
    if (!row) throw new AppError('not_found', '价目表版本不存在');
    return row;
  }

  private async itemsOf(versionId: string, tx?: DbTx): Promise<ItemRow[]> {
    return (tx?.db ?? this.database.db)
      .select()
      .from(priceItems)
      .where(eq(priceItems.priceVersionId, versionId))
      .orderBy(asc(priceItems.sortOrder));
  }

  private async load(tx: DbTx, id: string): Promise<AdminPriceVersion> {
    const [row] = await tx.db.select().from(priceVersions).where(eq(priceVersions.id, id));
    if (!row) throw new AppError('not_found', '价目表版本不存在');
    return this.toAdmin(row, await this.itemsOf(id, tx));
  }

  private toAdmin(v: VersionRow, items: ItemRow[]): AdminPriceVersion {
    return {
      priceVersionId: v.id,
      versionLabel: v.versionLabel,
      status: v.status as AdminPriceVersion['status'],
      effectiveFrom: v.effectiveFrom?.toISOString() ?? null,
      note: v.note,
      items: items.map((i) => ({
        modelKey: i.modelKey,
        unit: i.unit as PriceUnit,
        priceMicros: i.priceMicros,
        costMicros: i.costMicros,
        points: microsToPoints(i.priceMicros),
        costPoints: microsToPoints(i.costMicros),
        band: (i.band as PriceBand | null) ?? null,
      })),
      createdAt: v.createdAt.toISOString(),
    };
  }
}
