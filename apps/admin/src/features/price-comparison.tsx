import { Alert, Table } from 'antd';
import {
  ModelAccessAdminEndpoints,
  type AdminModel,
  type AdminPriceVersion,
  type PriceUnit,
} from '@weiban/contracts';
import type { z } from 'zod';
import { yuanToMicros } from '@weiban/client-core';
import { useRemote } from '../data/hooks.js';
import { RecordDrawer } from '../ui/drawer.js';
import { MICROS_PER_YUAN } from '../ui/format.js';

type PriceItem = z.infer<typeof AdminPriceVersion>['items'][number];
type Range = { min: number; max: number };

export const voiceCallKey = 'voice/cascade-call';
export function pricedByComponent(model: Pick<AdminModel, 'modelKey' | 'tags'>) {
  return model.modelKey === voiceCallKey && model.tags.includes('pipeline:call');
}

const number = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 6 });
const money = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 6 });
const formatMicros = (micros: number) => money.format(micros / MICROS_PER_YUAN);

function rangeText(min: number, max: number, format: (value: number) => string) {
  const first = format(min);
  const last = format(max);
  return first === last ? first : `${first}～${last}`;
}

export function saleMultiple(range?: Range | null) {
  return range ? rangeText(range.min, range.max, (n) => number.format(n)) + ' 倍' : '—';
}

function difference(min: number, max: number, format: (value: number) => string) {
  if (min === 0 && max === 0) return '持平';
  if (min >= 0) return '赚 ' + rangeText(min, max, format) + ' 元';
  if (max <= 0) return '亏 ' + rangeText(-max, -min, format) + ' 元';
  return `亏 ${format(-min)} 元至赚 ${format(max)} 元`;
}

export function differencePerYuan(range?: Range | null) {
  return range ? difference(range.min - 1, range.max - 1, (n) => number.format(n)) : '—';
}

function unitComparison(sale: number, costs: number[]) {
  const min = Math.min(...costs);
  const max = Math.max(...costs);
  const positive = costs.filter((cost) => cost > 0);
  const multiple =
    max === 0
      ? '零成本'
      : saleMultiple({ min: sale / max, max: sale / Math.min(...positive) }) +
        (min === 0 ? '（另有零成本线路）' : '');
  return {
    cost: rangeText(min, max, formatMicros),
    sale: formatMicros(sale),
    difference: difference(sale - max, sale - min, formatMicros),
    multiple,
  };
}

export function draftComparison(saleYuan?: number | null, costYuan?: number | null) {
  if (saleYuan == null || costYuan == null) return '填写售价和成本后可预估差价';
  try {
    const row = unitComparison(yuanToMicros(String(saleYuan)), [yuanToMicros(String(costYuan))]);
    return `按填入价格，每单位${row.difference} · ${row.multiple === '零成本' ? row.multiple : '售价是成本的 ' + row.multiple}`;
  } catch {
    return '售价和成本需为非负金额，最多六位小数';
  }
}

const cacheUnits: PriceUnit[] = [
  'cached_input_tokens_per_million',
  'cache_write_5m_tokens_per_million',
  'cache_write_1h_tokens_per_million',
];

function unitRows(model: AdminModel, items: PriceItem[]) {
  const routes = model.routes?.filter((route) => route.enabled) ?? [];
  const costRates = routes.length ? routes.map((route) => route.costRates) : [null];
  const discountBp = Math.round((model.discountActive ? (model.discount?.rate ?? 1) : 1) * 10_000);
  // A cache unit without its own price falls back to the input price. Show it separately
  // if it has a route-specific cost or a band that only covers part of the week.
  const fallback = cacheUnits.filter(
    (unit) =>
      !items.some((item) => item.unit === unit && !item.band) &&
      (costRates.some((rates) => rates?.[unit] != null) ||
        items.some((item) => item.unit === unit)),
  );
  return items.flatMap((item, index) => {
    const units = item.unit === 'input_tokens_per_million' ? [item.unit, ...fallback] : [item.unit];
    const sale = Number((BigInt(item.priceMicros) * BigInt(discountBp) + 9999n) / 10000n);
    return units.map((unit) => {
      const costs = costRates.map(
        (rates) => rates?.[unit] ?? rates?.[item.unit] ?? item.costMicros,
      );
      const band = item.band;
      const days =
        band?.weekdays.length === 7
          ? '每天'
          : band?.weekdays.map((day) => '周' + '一二三四五六日'[day - 1]).join('、');
      const schedule = band ? `${band.name} · ${days} ${band.start}–${band.end}` : '基础价';
      return {
        key: `${index}-${unit}`,
        unit,
        schedule: unit === item.unit ? schedule : '无专属时段价时按输入 · ' + schedule,
        ...unitComparison(sale, costs),
      };
    });
  });
}

export function UnitPriceDrawer({
  modelKey,
  displayName,
  activeItems,
  versionLoading,
  versionError,
  unitLabels,
  onClose,
}: {
  modelKey: string;
  displayName: string;
  activeItems: PriceItem[];
  versionLoading: boolean;
  versionError?: string;
  unitLabels: Record<string, string>;
  onClose: () => void;
}) {
  const model = useRemote(ModelAccessAdminEndpoints.modelDetail, { params: { modelKey } });
  const composite = model.data && pricedByComponent(model.data);
  const rows =
    model.data && !composite
      ? unitRows(
          model.data,
          activeItems.filter((item) => item.modelKey === modelKey),
        )
      : [];
  const error = versionError || model.error;
  return (
    <RecordDrawer
      open
      onClose={onClose}
      title={displayName + ' · 单价明细'}
      subtitle="每行按同一份用量比较。差价等于售价减采购成本，1 元对应 100 积分。"
      width={920}
    >
      {composite ? (
        <Alert
          type="info"
          showIcon
          message="组合通话按组件计费"
          description="语音识别、文本回复和语音合成分别按各自模型的用量结算。请查看这三个组件的单价和差价。"
        />
      ) : error ? (
        <Alert type="error" showIcon message={error} />
      ) : (
        <Table
          size="small"
          rowKey="key"
          dataSource={rows}
          loading={model.loading || versionLoading}
          pagination={false}
          scroll={{ x: 750 }}
          locale={{ emptyText: '当前生效价目表没有这个模型的单价。' }}
          columns={[
            {
              title: '计价单位',
              width: 210,
              render: (_, row) => (
                <div className="cell-main">
                  <span>{unitLabels[row.unit] ?? row.unit}</span>
                  <span className="cell-sub">{row.schedule}</span>
                </div>
              ),
            },
            { title: '采购成本（元）', dataIndex: 'cost', align: 'right' },
            { title: '售价（元）', dataIndex: 'sale', align: 'right' },
            { title: '每单位差价', dataIndex: 'difference', align: 'right' },
            { title: '售价是成本的几倍', dataIndex: 'multiple', align: 'right' },
          ]}
        />
      )}
      {!error && rows.length > 0 && (
        <p className="cell-sub">
          售价已计入当前生效的模型折扣。成本取启用线路登记的采购价，未单独设置时沿用价目表成本。范围表示线路间差异，零成本表示登记金额为
          0 元。未单列的缓存用量随普通输入计价。
        </p>
      )}
    </RecordDrawer>
  );
}
