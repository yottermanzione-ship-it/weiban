import { useEffect, useRef, useState } from 'react';
import dayjs from 'dayjs';
import { useSearchParams } from 'react-router-dom';
import { FacetFilter, FilterChips } from '../../ui/grid-controls.js';
import {
  Alert,
  AutoComplete,
  Button,
  Checkbox,
  Collapse,
  DatePicker,
  Form,
  Input,
  InputNumber,
  Modal,
  Select,
  Segmented,
  Space,
  Switch,
  Tag,
  type FormInstance,
} from 'antd';
import {
  PlusOutlined,
  MinusCircleOutlined,
  ArrowUpOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import { ApiFailure } from '@weiban/client-core';
import {
  ModelAccessAdminEndpoints,
  RouteBillingBounds,
  type AdminModel,
  type AdminModelLabel,
  type AdminModelPreview,
  type AdminModelTestResult,
  type ModelScenario,
  type ModelRates,
  type ModelsDevMatch,
  type ModelRoute,
  type RouteCostRates,
  type Upstream,
} from '@weiban/contracts';
import { api } from '../../data/client.js';
import { errorText, useRemote } from '../../data/hooks.js';
import { useFormFeedback } from '../../data/form-feedback.js';
import type { IssuePath } from '../../data/issues.js';
import { useListSelection } from '../../data/list-selection.js';
import { listModelPage, parseAdminModelPreviews } from './list-parse.js';
import { DataTable, type ProColumns } from '../../ui/table.js';
import { DrawerActions, RecordDrawer } from '../../ui/drawer.js';
import {
  FieldHelp,
  FormSection,
  HelpTip,
  StatusTag,
  useDangerConfirm,
  useToast,
} from '../../ui/page.js';
import { formatPercent, formatPoints } from '../../ui/format.js';
import {
  CAPABILITY_LABELS,
  SCENARIO_LABELS,
  UNAVAILABLE_DETAIL_HINTS,
  UNAVAILABLE_DETAIL_LABELS,
  UPSTREAM_STATE_LABELS,
  VISION_REQUIRED_SCENARIOS,
  editableServiceRates,
  modelDisplayName,
  toWrite,
  upstreamState,
} from './shared.js';
import {
  BoundsFields,
  DEFAULT_CONTEXT_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_VISION_IMAGES,
  boundsToForm,
  formToBounds,
  isTextOnlyBounds,
  type BoundsFormValues,
} from './billing-bounds.js';
import { autoModelKey } from './model-key.js';
import {
  ModelsDevBar,
  ModelsDevPanel,
  PLATFORM_MAX_OUTPUT,
  useModelsDevMatch,
} from './models-dev.js';
import { ImportModelsButton } from './import.js';
import { useDeleteModels } from './delete-models.js';
import { RouteCostFields, costDraftOf, costRatesOf, type RouteCostDraft } from './route-costs.js';
import {
  SERVICE_UNIT_LABELS,
  ServicePriceFields,
  SearchBoundsFields,
  isSearchKind,
  isSearchOnlyBounds,
  searchFormToBounds,
  type ServicePriceDraft,
} from './service-pricing.js';

/** 3.22：按场景筛选（模型「可用于哪些场景」）。 */
type UseFilter = 'all' | ModelScenario;

/** 3.22：限时折扣「5 折」写法。 */
function discountLabel(rate: number) {
  const tenth = Math.round(rate * 100) / 10;
  return `${Number.isInteger(tenth) ? tenth.toFixed(0) : tenth.toFixed(1)} 折`;
}

function ratesOf(
  input?: number | null,
  output?: number | null,
  cache?: number | null,
  cacheWrite5m?: number | null,
  cacheWrite1h?: number | null,
): ModelRates | null {
  if (input == null && output == null && cache == null) return null;
  return {
    input: input ?? 0,
    output: output ?? 0,
    cache: cache ?? 0,
    // 3.24：缓存写入价可不填（null = 按输入价计）
    cacheWrite5m: cacheWrite5m ?? null,
    cacheWrite1h: cacheWrite1h ?? null,
  };
}

/** 3.24：这些原因要去模型抽屉里改计费上限，状态标签可以点开直接定位。 */
const BOUNDS_DETAILS = [
  'billing_bounds_missing',
  'billing_bounds_paused',
  'output_limit_too_small',
];

/** 3.24：文本聊天 / 私密模式模型缺识图能力（用户发的图片会发不出去）。 */
function lacksVision(scenarios: readonly string[] | undefined, capabilities: readonly string[]) {
  return (
    (scenarios ?? []).some((s) => (VISION_REQUIRED_SCENARIOS as readonly string[]).includes(s)) &&
    !capabilities.includes('vision')
  );
}

export function ModelsTab({
  upstreams,
  accountDirectory = upstreams,
  upstreamsError = '',
  refreshUpstreams,
}: {
  upstreams: Upstream[];
  accountDirectory?: Upstream[];
  upstreamsError?: string;
  refreshUpstreams: () => void;
}) {
  const toast = useToast();
  const confirm = useDangerConfirm();
  const [params, setParams] = useSearchParams();
  const linkedModel = params.get('modelKey');
  const [use, setUse] = useState<UseFilter>('all');
  const [status, setStatus] = useState<'all' | 'on' | 'off'>('all');
  const [query, setQuery] = useState('');
  const [vendors, setVendors] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [sort, setSort] = useState<
    | 'priority'
    | 'priority_desc'
    | 'name_asc'
    | 'name_desc'
    | 'reply_asc'
    | 'reply_desc'
    | 'multiplier_asc'
    | 'multiplier_desc'
  >('priority');
  const filter = {
    q: query.trim(),
    scenario: use === 'all' ? undefined : use,
    status: status === 'all' ? undefined : status,
  };
  const remote = useRemote(listModelPage, { query: { ...filter, page, pageSize, sort } });
  const { models: parsed, issues: invalidModels } = parseAdminModelPreviews(remote.data?.items);
  const pageModels = parsed.filter((m) => !m.deletedAt);
  const list = vendors.length
    ? pageModels.filter((model) => vendors.includes(model.vendorName))
    : pageModels;
  const loading = remote.loading;
  const loadError = remote.error;
  const selection = useListSelection<Pick<AdminModelLabel, 'modelKey' | 'displayName'>>(
    JSON.stringify([filter, vendors]),
    list,
    (m) => m.modelKey,
  );

  const [editing, setEditing] = useState<string | null>(null);
  const [savingNew, setSavingNew] = useState(false);
  useEffect(() => {
    if (linkedModel) {
      setSavingNew(false);
      setFocusBounds(false);
      setEditing(linkedModel);
    }
  }, [linkedModel]);
  const [focusBounds, setFocusBounds] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const openEditor = (target: AdminModelPreview | 'new', bounds = false) => {
    setFocusBounds(bounds);
    if (target === 'new') setSavingNew(true);
    else setEditing(target.modelKey);
  };
  const closeEditor = () => {
    setEditing(null);
    setSavingNew(false);
    if (linkedModel)
      setParams(
        (next) => {
          next.delete('modelKey');
          return next;
        },
        { replace: true },
      );
  };
  const [error, setError] = useState('');
  const [deleteVersion, setDeleteVersion] = useState(0);
  const refresh = () => {
    remote.refresh();
    refreshUpstreams();
  };
  useEffect(() => {
    if (!remote.data) return;
    const lastPage = Math.max(1, Math.ceil(remote.data.total / pageSize));
    if (page > lastPage) setPage(lastPage);
  }, [page, pageSize, remote.data]);

  async function selectMatching() {
    try {
      await selection.selectAll(
        async () =>
          (await api.call(ModelAccessAdminEndpoints.modelSelection, { query: filter })).items,
      );
    } catch (e) {
      toast.error(errorText(e));
    }
  }
  // 7.11：逐条线路测试模型（账号测试通过但模型调用失败的定位入口）。
  const [testing, setTesting] = useState<{
    model: AdminModelPreview;
    loading: boolean;
    result: AdminModelTestResult | null;
    error: string;
  } | null>(null);
  const runModelTest = async (m: AdminModelPreview) => {
    setTesting({ model: m, loading: true, result: null, error: '' });
    try {
      const result = await api.call(ModelAccessAdminEndpoints.testModel, {
        params: { modelKey: m.modelKey },
      });
      setTesting({ model: m, loading: false, result, error: '' });
    } catch (e) {
      setTesting({ model: m, loading: false, result: null, error: errorText(e) });
    }
  };
  const askDelete = useDeleteModels((keys) => {
    selection.select(selection.keys.filter((key) => !keys.includes(String(key))));
    setDeleteVersion((v) => v + 1);
    refresh();
  });

  const accountById = new Map(accountDirectory.map((account) => [account.upstreamId, account]));

  async function setEnabled(m: AdminModelPreview, enabled: boolean) {
    setError('');
    try {
      const model = await api.call(ModelAccessAdminEndpoints.modelDetail, {
        params: { modelKey: m.modelKey },
      });
      await api.call(ModelAccessAdminEndpoints.upsertModel, {
        params: { modelKey: m.modelKey },
        body: { ...toWrite(model), expectedRevision: model.catalogRevision, enabled },
      });
      toast.success(enabled ? '已上架' : '已下架');
      refresh();
    } catch (e) {
      setError(errorText(e));
    }
  }

  const columns: ProColumns<AdminModelPreview>[] = [
    {
      title: '模型',
      key: 'name',
      sorter: true,
      sortOrder: sort === 'name_asc' ? 'ascend' : sort === 'name_desc' ? 'descend' : null,
      fixed: 'left',
      width: 265,
      render: (_, m) => (
        <div className="cell-main">
          <span className="cell-title">
            {/* 3.27：显示名去掉 `#deleted:` 后缀；副行照原样显示完整模型键，方便核对。 */}
            {modelDisplayName(m)}
          </span>
          <span className="cell-sub">
            {m.vendorName} · <span className="mono">{m.modelKey}</span>
          </span>
        </div>
      ),
    },
    {
      title: '优先级',
      key: 'priority',
      sorter: true,
      sortOrder: sort === 'priority' ? 'ascend' : sort === 'priority_desc' ? 'descend' : null,
      width: 85,
      render: (_, m) => m.sortOrder,
    },
    {
      key: 'state',
      title: '状态',
      width: 116,
      render: (_, m) => {
        const detail = m.availability?.detail;
        const showDetail = m.enabled && detail && detail !== 'model_removed';
        return (
          <div className="cell-main model-status">
            <span>
              <StatusTag tone={m.enabled ? (showDetail ? 'warning' : 'success') : 'default'}>
                {m.enabled ? (showDetail ? '暂不可用' : '已上架') : '已下架'}
              </StatusTag>
            </span>
            {showDetail &&
              (BOUNDS_DETAILS.includes(detail) ? (
                <span
                  role="button"
                  tabIndex={0}
                  className="tag-link status-reason"
                  title={`${UNAVAILABLE_DETAIL_HINTS[detail] ?? ''}（点击直接填写）`}
                  onClick={(e) => {
                    e.stopPropagation();
                    openEditor(m, true);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') openEditor(m, true);
                  }}
                >
                  {UNAVAILABLE_DETAIL_LABELS[detail] ?? detail} ›
                </span>
              ) : (
                <span className="status-reason" title={UNAVAILABLE_DETAIL_HINTS[detail] ?? ''}>
                  {UNAVAILABLE_DETAIL_LABELS[detail] ?? detail}
                </span>
              ))}
            {m.enabled && lacksVision(m.scenarios, m.capabilities) && (
              <span
                className="status-reason warn"
                title="勾了文本聊天 / 私密模式但没有识图能力：用户发的图片会发不出去"
              >
                缺识图能力
              </span>
            )}
          </div>
        );
      },
    },
    {
      title: '上游线路',
      width: 245,
      render: (_, m) => {
        const routes = m.routes?.length
          ? m.routes
          : [
              {
                upstreamId: m.upstreamId,
                upstreamModelId: m.upstreamModelId,
                enabled: true,
                priority: 1,
              },
            ];
        return routes.map((r) => {
          const account = accountById.get(r.upstreamId);
          const missing = m.usageMissing?.find(
            (item) =>
              item.upstreamId === r.upstreamId && item.upstreamModelId === r.upstreamModelId,
          );
          return (
            <div key={r.upstreamId} className="cell-main">
              <span>
                优先级 {r.priority} · {account?.name ?? '账号名称未读取'}
              </span>
              <span className="cell-sub">
                {account?.deletedAt
                  ? '账号已删除'
                  : !r.enabled
                    ? '线路已停用'
                    : account
                      ? '账号' + UPSTREAM_STATE_LABELS[upstreamState(account)]
                      : '账号状态未读取'}{' '}
                · <span className="mono">{r.upstreamModelId}</span>
              </span>
              {missing && (
                <span
                  className="status-reason warn"
                  title={
                    missing.since ? dayjs(missing.since).format('YYYY-MM-DD HH:mm') : undefined
                  }
                >
                  连续 {missing.streak} 次成功调用缺少完整用量
                </span>
              )}
            </div>
          );
        });
      },
    },
    {
      title: '能力',
      width: 100,
      render: (_, m) =>
        ['文字', ...m.capabilities.map((c) => CAPABILITY_LABELS[c] ?? c)].join(' · '),
    },
    {
      title: (
        <span>
          可用场景
          <HelpTip text="用户在「模型配置」里，每个场景只能选勾选了该场景的模型。" />
        </span>
      ),
      width: 160,
      render: (_, m) =>
        (m.scenarios ?? []).map((s) => SCENARIO_LABELS[s] ?? s).join('、') || (
          <span className="cell-sub">未勾选（用户选不到）</span>
        ),
    },
    {
      title: (
        <span>
          售价 / 计费单位
          <HelpTip text="文本按每百万 token；服务按显示的每次/万字/分钟/张计价。1 元 = 100 积分。" />
        </span>
      ),
      width: 170,
      render: (_, m) =>
        m.rates && !isSearchKind(upstreams.find((u) => u.upstreamId === m.upstreamId)?.kind) ? (
          <span className="cell-main">
            <span>
              入 {m.rates.input.toFixed(2)} · 出 {m.rates.output.toFixed(2)}
            </span>
            <span className="cell-sub">
              缓存 {m.rates.cache.toFixed(2)}
              {m.rates.cacheWrite5m != null || m.rates.cacheWrite1h != null
                ? ` · 写 ${m.rates.cacheWrite5m?.toFixed(2) ?? '同输入'}${
                    m.rates.cacheWrite1h != null ? ` / 1h ${m.rates.cacheWrite1h.toFixed(2)}` : ''
                  }`
                : ''}
              {m.hasTimeBands ? ' · 有分时价' : ''}
            </span>
          </span>
        ) : (
          <span className="cell-main">
            {m.serviceRates?.length ? (
              m.serviceRates.map((r, i) => (
                <span className="cell-sub" key={`${r.unit}:${i}`}>
                  {/* 4.6：服务器比页面新时可能有页面还不认识的单位（读成 unsupported），提示刷新而不是整行消失 */}
                  {r.unit === 'unsupported'
                    ? '新计价单位（刷新页面后显示）'
                    : SERVICE_UNIT_LABELS[r.unit]}
                  ：{r.price} 元{r.hasTimeBands ? ' · 分时价' : ''}
                </span>
              ))
            ) : (
              <span className="cell-sub">暂无单价</span>
            )}
          </span>
        ),
    },
    {
      title: '约每条回复',
      width: 100,
      key: 'reply',
      sorter: true,
      sortOrder: sort === 'reply_asc' ? 'ascend' : sort === 'reply_desc' ? 'descend' : null,
      render: (_, m) =>
        m.pointsPerReply == null ? '—' : `${formatPoints(m.pointsPerReply * 10_000)} 积分`,
    },
    {
      title: (
        <span>
          限时折扣
          <HelpTip text="生效期间按「售价 × 折扣」扣费，成本不变；到期自动恢复原价。" />
        </span>
      ),
      width: 130,
      render: (_, m) =>
        m.discount ? (
          <span className="cell-main">
            <span>
              <Tag color={m.discountActive ? 'red' : 'default'}>
                {discountLabel(m.discount.rate)}
                {m.discountActive
                  ? ' · 进行中'
                  : Date.parse(m.discount.endsAt) <= Date.now()
                    ? ' · 已结束'
                    : ' · 未开始'}
              </Tag>
            </span>
            <span className="cell-sub">至 {dayjs(m.discount.endsAt).format('MM-DD HH:mm')}</span>
          </span>
        ) : (
          '—'
        ),
    },
    {
      title: (
        <span>
          展示倍率
          <HelpTip text="用户选模型时看到的「×倍率」，只展示不参与扣费。手填优先；不填按 (0.8×输入售价+0.2×输出售价) ÷ 基准模型同算式自动算。" />
        </span>
      ),
      width: 100,
      key: 'multiplier',
      sorter: true,
      sortOrder:
        sort === 'multiplier_asc' ? 'ascend' : sort === 'multiplier_desc' ? 'descend' : null,
      render: (_, m) =>
        m.displayMultiplier == null ? (
          '—'
        ) : (
          <span className="cell-main">
            <span>×{m.displayMultiplier.toFixed(2)}</span>
            <span className="cell-sub">{m.displayMultiplierManual != null ? '手填' : '自动'}</span>
          </span>
        ),
    },
    {
      title: '操作',
      width: 198,
      fixed: 'right',
      render: (_, m) => (
        <div className="model-row-actions">
          <Button
            type="link"
            size="small"
            onClick={(e) => {
              e.stopPropagation();
              void runModelTest(m);
            }}
          >
            测试
          </Button>
          <Button
            type="link"
            size="small"
            onClick={(e) => {
              e.stopPropagation();
              openEditor(m);
            }}
          >
            编辑
          </Button>
          {m.enabled ? (
            <Button
              type="link"
              size="small"
              danger
              onClick={(e) => {
                e.stopPropagation();
                confirm({
                  title: `下架「${modelDisplayName(m)}」？`,
                  content:
                    '下架后，选了这个模型的场景会显示「暂不可用」，用户需要重新选择（不会自动换成别的模型）。',
                  okText: '下架',
                  onOk: () => setEnabled(m, false),
                });
              }}
            >
              下架
            </Button>
          ) : (
            <Button
              type="link"
              size="small"
              onClick={(e) => {
                e.stopPropagation();
                void setEnabled(m, true);
              }}
            >
              上架
            </Button>
          )}
          <Button
            type="link"
            size="small"
            danger
            onClick={(e) => {
              e.stopPropagation();
              void askDelete([m]);
            }}
          >
            删除
          </Button>
        </div>
      ),
    },
  ];

  /**
   * 3.27：空状态只在「接口成功返回、确实一个模型都没有」时出现。
   * 读取中 / 读取失败 / 只是筛选没匹配到，都不能说「还没有模型」。
   */
  const emptyState = loadError
    ? {
        emptyTitle: '模型列表没加载出来',
        emptyHint: '原因见上方红条；点「刷新」重试。一直失败请把这条错误交给开发。',
      }
    : loading
      ? { emptyTitle: '正在读取模型…' }
      : filter.q || filter.status || filter.scenario
        ? {
            emptyTitle: '没有符合筛选的模型',
            emptyHint: '模型是有的，只是当前的搜索词 / 场景 / 状态没匹配到；换个条件试试。',
          }
        : {
            emptyTitle: '还没有模型',
            emptyHint:
              '先在「上游账号」里添加一条线路，再点「添加模型」，填上模型名和每百万 token 的价格。',
            emptyAction: (
              <Button type="primary" onClick={() => openEditor('new')}>
                添加第一个模型
              </Button>
            ),
          };

  return (
    <div className="tab-body">
      <div className="tab-head">
        <div className="tab-desc">
          <strong>模型</strong>
          <span>每个模型可以挂多条上游线路；价格按「每百万 token 的人民币价格」填写。</span>
        </div>
        <Space size={8}>
          <ImportModelsButton
            loadModels={async () =>
              (await api.call(ModelAccessAdminEndpoints.listModels, { query: { view: 'active' } }))
                .items
            }
            upstreams={upstreams}
            onDone={refresh}
            icon={<UploadOutlined />}
          />
          <Button type="primary" icon={<PlusOutlined />} onClick={() => openEditor('new')}>
            添加模型
          </Button>
        </Space>
      </div>
      <details
        className="workspace-options"
        onToggle={(event) => setOptionsOpen(event.currentTarget.open)}
      >
        <summary>参考资料与倍率设置</summary>
        {optionsOpen && (
          <>
            <ModelsDevBar />
            <MultiplierBase key={deleteVersion} onSaved={refresh} />
          </>
        )}
      </details>
      {upstreamsError && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="上游账号列表没加载出来"
          description={`${upstreamsError}（可刷新重新读取账号名称）`}
        />
      )}
      {invalidModels.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={`有 ${invalidModels.length} 个模型的数据不符合契约，暂时没有列出来`}
          description={
            <>
              <div className="cell-sub">
                服务器刚更新过时，先刷新页面（Ctrl +
                F5）再看；刷新后仍有，把下面这几行发给技术负责人。
              </div>
              {invalidModels.slice(0, 5).map((item) => (
                <div key={item.modelKey} className="cell-sub">
                  <span className="mono">{item.modelKey}</span>：{item.message}
                </div>
              ))}
              {invalidModels.length > 5 && (
                <div className="cell-sub">
                  还有 {invalidModels.length - 5} 个，修好这些再看下一条。
                </div>
              )}
            </>
          }
        />
      )}
      <DataTable<AdminModelPreview>
        showTools
        rowKey="modelKey"
        columns={columns}
        data={list}
        loading={loading}
        error={error || loadError}
        onRefresh={refresh}
        onRowClick={openEditor}
        selectedKeys={selection.keys}
        selectionHint={
          vendors.length === 0 && (
            <Button type="link" size="small" onClick={() => void selectMatching()}>
              选择全部匹配模型
            </Button>
          )
        }
        onSelectionChange={(keys) => selection.select(keys)}
        pagination={{
          current: page,
          pageSize,
          total: remote.data?.total ?? 0,
          pageSizeOptions: [20, 50, 100],
          onChange: (p, n) => {
            selection.changePage();
            setPage(n === pageSize ? p : 1);
            setPageSize(n);
          },
        }}
        onSort={(key, direction) => {
          setPage(1);
          if (key === 'priority') setSort(direction === 'descend' ? 'priority_desc' : 'priority');
          else if (!direction) setSort('priority');
          else if (key === 'name' || key === 'reply' || key === 'multiplier') {
            setSort(`${key}_${direction === 'ascend' ? 'asc' : 'desc'}`);
          }
        }}
        batchActions={() => (
          <Button
            size="small"
            danger
            disabled={loading}
            onClick={() => void askDelete(selection.rows)}
          >
            批量删除（{selection.rows.length}）
          </Button>
        )}
        expandable={{
          expandedRowRender: (row) => <ModelQuoteCards modelKey={row.modelKey} />,
          expandRowByClick: false,
        }}
        exportCsv={{
          filename: '微伴模型目录',
          fields: [
            { title: '模型', value: modelDisplayName },
            { title: '模型键', value: (row) => row.modelKey },
            { title: '厂商', value: (row) => row.vendorName },
            { title: '优先级', value: (row) => row.sortOrder },
            { title: '状态', value: (row) => (row.enabled ? '已上架' : '已下架') },
          ],
        }}
        views={
          <Segmented<'all' | 'on' | 'off'>
            className="os-view-tabs"
            value={status}
            onChange={(value) => {
              setPage(1);
              setStatus(value);
            }}
            options={[
              { value: 'all', label: '全部' },
              { value: 'on', label: '已上架' },
              { value: 'off', label: '已下架' },
            ]}
          />
        }
        filters={
          <>
            <Input.Search
              allowClear
              placeholder="搜索模型名"
              value={query}
              onChange={(e) => {
                setPage(1);
                setQuery(e.target.value.slice(0, 200));
              }}
            />
            <Select
              style={{ width: 130 }}
              value={use}
              onChange={(v) => {
                setPage(1);
                setUse(v);
              }}
              options={[
                { value: 'all', label: '全部场景' },
                ...Object.entries(SCENARIO_LABELS).map(([value, label]) => ({
                  value: value as ModelScenario,
                  label,
                })),
              ]}
            />
            <FacetFilter
              label="厂商（本页）"
              value={vendors}
              onChange={setVendors}
              options={[...new Set([...pageModels.map((model) => model.vendorName), ...vendors])]
                .sort()
                .map((value) => ({
                  value,
                  label: value,
                  count: pageModels.filter((model) => model.vendorName === value).length,
                }))}
            />
          </>
        }
        chips={
          <FilterChips
            count={vendors.length ? list.length : remote.data?.total}
            chips={[
              ...(query
                ? [
                    {
                      key: 'q',
                      label: '搜索：' + query,
                      remove: () => {
                        setQuery('');
                        setPage(1);
                      },
                    },
                  ]
                : []),
              ...vendors.map((value) => ({
                key: value,
                label: value,
                remove: () => setVendors(vendors.filter((vendor) => vendor !== value)),
              })),
            ]}
            onClear={() => {
              setQuery('');
              setUse('all');
              setStatus('all');
              setVendors([]);
              setPage(1);
            }}
          />
        }
        emptyTitle={vendors.length ? '本页没有匹配模型' : emptyState.emptyTitle}
        emptyHint={vendors.length ? undefined : emptyState.emptyHint}
        emptyAction={
          vendors.length ? (
            <Button onClick={() => setVendors([])}>清空厂商筛选</Button>
          ) : (
            emptyState.emptyAction
          )
        }
      />
      {(savingNew || editing) && (
        <ModelEditor
          key={editing ?? 'new'}
          modelKey={editing}
          upstreams={upstreams}
          focusBounds={focusBounds}
          onClose={closeEditor}
          onSaved={() => {
            closeEditor();
            toast.success('已保存');
            refresh();
          }}
        />
      )}
      <Modal
        open={!!testing}
        title={testing ? `测试模型：${modelDisplayName(testing.model)}` : '测试模型'}
        footer={null}
        width={760}
        onCancel={() => setTesting(null)}
        destroyOnHidden
      >
        {testing?.loading && <div className="cell-sub">正在依次请求每条线路（最多 20 秒/条）…</div>}
        {testing?.error && <Alert type="error" showIcon message={testing.error} />}
        {testing?.result?.skipped && (
          <Alert type="info" showIcon message={testing.result.skipped} />
        )}
        {testing?.result?.routes.map((r) => (
          <div
            key={`${r.upstreamId}:${r.upstreamModelId}`}
            style={{ padding: '10px 0', borderBottom: '1px solid #f0f0f0' }}
          >
            <Space size={8} wrap>
              <Tag color={r.ok ? 'green' : 'red'}>{r.ok ? '成功' : '失败'}</Tag>
              <span>{accountById.get(r.upstreamId)?.name ?? r.upstreamName}</span>
              <span className="mono">{r.upstreamModelId}</span>
              <span>{r.latencyMs} ms</span>
              {r.statusCode !== null && <span>HTTP {r.statusCode}</span>}
              {r.errorCode && <Tag>{r.errorCode}</Tag>}
              {r.inputTokens !== null && (
                <span className="cell-sub">
                  {r.inputTokens} / {r.outputTokens ?? '?'} token
                </span>
              )}
            </Space>
            {r.errorMessage && <div className="cell-sub">{r.errorMessage}</div>}
          </div>
        ))}
      </Modal>
    </div>
  );
}

/** 3.17：展示倍率的基准模型（倍率 = 1.00 的那个，16 号文档建议 GPT-6 Sol）。 */
function MultiplierBase({ onSaved }: { onSaved: () => void }) {
  const models = useRemote(ModelAccessAdminEndpoints.listModels, { query: { view: 'active' } });
  const toast = useToast();
  const remote = useRemote(ModelAccessAdminEndpoints.getDisplayMultiplierSettings);
  const [value, setValue] = useState<string | null | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const current = value === undefined ? (remote.data?.baseModelKey ?? null) : value;
  async function save() {
    setSaving(true);
    setError('');
    try {
      await api.call(ModelAccessAdminEndpoints.updateDisplayMultiplierSettings, {
        body: { baseModelKey: current },
      });
      toast.success('已保存基准模型');
      remote.refresh();
      onSaved();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="filter-bar" style={{ marginBottom: 12 }}>
      <Space wrap>
        <span>
          倍率基准模型
          <HelpTip text="选一个模型作为 ×1.00，其他模型没手填倍率时按它自动换算。只影响用户看到的倍率，不影响扣费。" />
        </span>
        <Select
          allowClear
          showSearch
          style={{ width: 280 }}
          placeholder="未设置（自动倍率不显示）"
          value={current ?? undefined}
          onChange={(v?: string) => setValue(v ?? null)}
          loading={models.loading}
          options={(models.data?.items ?? [])
            .filter((m) => !m.deletedAt && m.rates)
            .map((m) => ({ value: m.modelKey, label: `${m.displayName}（${m.modelKey}）` }))}
        />
        <Button loading={saving} disabled={value === undefined} onClick={() => void save()}>
          保存
        </Button>
        {(error || remote.error) && <Alert type="error" showIcon message={error || remote.error} />}
      </Space>
    </div>
  );
}

interface RouteDraft {
  upstreamId: string;
  upstreamModelId: string;
  weight: number;
  enabled: boolean;
  costRates: RouteCostDraft;
  /** form = 用结构化表单填计费上限；json = 高级模式，直接编辑 JSON（语音、图片等特殊模型）。 */
  boundsMode: 'form' | 'json';
  bounds: BoundsFormValues;
  billingBoundsDraft: string;
  /** 打开抽屉时这条线路已有的计费上限（不是表单字段，只用于保留暂停标记和精确核对时间）。 */
  origin?: RouteBillingBounds | null;
}

interface ModelFormValues {
  modelKey?: string;
  displayName: string;
  vendorName: string;
  tags?: string;
  sortOrder?: number;
  leaderboardRank?: number | null;
  capabilities: string[];
  scenarios: ModelScenario[];
  routes: RouteDraft[];
  discountOn?: boolean;
  discountRate?: number | null;
  discountRange?: [dayjs.Dayjs, dayjs.Dayjs] | null;
  billingMode?: 'token' | 'service';
  serviceRates?: ServicePriceDraft[];
  priceInput?: number | null;
  priceOutput?: number | null;
  priceCache?: number | null;
  displayMultiplierManual?: number | null;
  priceCacheWrite5m?: number | null;
  priceCacheWrite1h?: number | null;
}

function routeDraftOf(
  route: {
    upstreamId: string;
    upstreamModelId: string;
    weight: number;
    enabled: boolean;
    billingBounds?: RouteBillingBounds | null;
    costRates?: RouteCostRates | null;
  },
  ctx: { vision: boolean },
): RouteDraft {
  const bounds = route.billingBounds ?? null;
  const json = bounds != null && !isTextOnlyBounds(bounds) && !isSearchOnlyBounds(bounds);
  return {
    upstreamId: route.upstreamId,
    upstreamModelId: route.upstreamModelId,
    weight: route.weight,
    enabled: route.enabled,
    costRates: costDraftOf(route.costRates),
    boundsMode: json ? 'json' : 'form',
    bounds: boundsToForm(bounds, { vision: ctx.vision }),
    billingBoundsDraft: json ? JSON.stringify(bounds, null, 2) : '',
    origin: bounds,
  };
}

function needsBounds(route: RouteDraft): boolean {
  return !route.origin || Boolean(route.origin.pauseReason);
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
type AdminModelDiscount = NonNullable<AdminModel['discount']>;

interface ModelWizardProps {
  model: AdminModel | null;
  /** 3.26：现有模型的键（新建时自动生成的模型键避开它们，免得覆盖已有模型）。 */
  existingKeys: string[];
  upstreams: Upstream[];
  /** 打开后直接定位到计费上限（从列表里点「需配置计费上限」进来）。 */
  focusBounds?: boolean;
  onClose: () => void;
  onSaved: () => void;
}

function ModelEditor({
  modelKey,
  ...wizard
}: Omit<ModelWizardProps, 'model' | 'existingKeys'> & { modelKey: string | null }) {
  const detail = useRemote(
    ModelAccessAdminEndpoints.modelDetail,
    { params: { modelKey: modelKey ?? '' } },
    modelKey !== null,
  );
  const modelKeys = useRemote(ModelAccessAdminEndpoints.modelSelection, {}, modelKey === null);
  const request = modelKey === null ? modelKeys : detail;
  if (!request.data) {
    return (
      <RecordDrawer open title="模型配置" onClose={wizard.onClose}>
        {request.error ? (
          <Alert
            type="error"
            showIcon
            message={request.error}
            action={<Button onClick={request.refresh}>重试</Button>}
          />
        ) : (
          '正在读取…'
        )}
      </RecordDrawer>
    );
  }
  return (
    <ModelWizard
      {...wizard}
      model={detail.data ?? null}
      existingKeys={(modelKeys.data?.items ?? []).map((item) => item.modelKey)}
    />
  );
}

export function ModelWizard({
  model,
  existingKeys,
  upstreams,
  focusBounds,
  onClose,
  onSaved,
}: ModelWizardProps) {
  const [form] = Form.useForm<ModelFormValues>();
  const feedback = useFormFeedback(form, {
    mapPath: (path) => {
      const routes = (form.getFieldValue('routes') as RouteDraft[] | undefined) ?? [];
      const boundsPath = (index: number, rest: IssuePath): IssuePath => {
        if (routes[index]?.boundsMode === 'json') return ['routes', index, 'billingBoundsDraft'];
        const [a, b] = rest;
        if (a === 'text' && typeof b === 'string') return ['routes', index, 'bounds', b];
        if (a === 'search') return ['routes', index, 'bounds', 'searchMaxResults'];
        return ['routes', index, 'bounds', 'contextTokens'];
      };
      const [head, second, third] = path;
      if (head === 'routes' && typeof second === 'number')
        return third === 'billingBounds' ? boundsPath(second, path.slice(3)) : path;
      if (head === 'billingBounds') return boundsPath(0, path.slice(1));
      if (head === 'upstreamId' || head === 'upstreamModelId') return ['routes', 0, head];
      if (head === 'rates' && typeof second === 'string') return [`price${capitalize(second)}`];
      return path;
    },
  });
  const [saving, setSaving] = useState(false);
  // 3.24：文本聊天 / 私密模式模型缺识图能力时先提示一次
  const [confirmVision, setConfirmVision] = useState(false);
  const [upstreamModels, setUpstreamModels] = useState<
    Record<string, { items?: string[]; error?: string }>
  >({});
  const fetchingModels = useRef(new Set<string>());
  const [confirmBands, setConfirmBands] = useState(false);
  // 3.26：models.dev 自动预填过的值（字段路径 → 值）；当前值还等于它时，换了模型名可以再次覆盖
  const devDraft = useRef(
    new Map<string, { name: (string | number)[]; original: unknown; applied: unknown }>(),
  );
  const manualFields = useRef(new Set<string>());
  const [autoApplied, setAutoApplied] = useState('');

  const vision = model?.capabilities.includes('vision') ?? false;
  const [initialRoutes] = useState<RouteDraft[]>(() => {
    const ctx = { vision };
    return model?.routes?.length
      ? [...model.routes].sort((a, b) => a.priority - b.priority).map((r) => routeDraftOf(r, ctx))
      : [
          routeDraftOf(
            {
              upstreamId: model?.upstreamId ?? upstreams[0]?.upstreamId ?? '',
              upstreamModelId:
                model?.upstreamModelId ??
                (isSearchKind(upstreams[0]?.kind)
                  ? upstreams[0]?.kind === 'deepseek_search'
                    ? 'deepseek-search'
                    : 'bocha-search'
                  : ''),
              weight: 100,
              enabled: true,
              billingBounds: model?.billingBounds ?? null,
            },
            ctx,
          ),
        ];
  });

  const initialSearch = isSearchKind(
    upstreams.find((u) => u.upstreamId === initialRoutes[0]?.upstreamId)?.kind,
  );

  useEffect(() => {
    if (!focusBounds) return;
    // 等抽屉滑出动画结束再滚动。
    const timer = window.setTimeout(() => {
      const routes = (form.getFieldValue('routes') as RouteDraft[] | undefined) ?? [];
      const index = Math.max(0, routes.findIndex(needsBounds));
      const target =
        routes[index]?.boundsMode === 'json'
          ? ['routes', index, 'billingBoundsDraft']
          : ['routes', index, 'bounds', 'contextTokens'];
      form.scrollToField(target, { behavior: 'smooth', block: 'center', focus: true });
    }, 400);
    return () => window.clearTimeout(timer);
  }, [focusBounds, form]);

  async function loadUpstreamModels(upstreamId: string) {
    if (!upstreamId || upstreamModels[upstreamId]?.items || fetchingModels.current.has(upstreamId))
      return;
    function update(result: { items?: string[]; error?: string }) {
      setUpstreamModels((current) => ({ ...current, [upstreamId]: result }));
    }
    const kind = upstreams.find((u) => u.upstreamId === upstreamId)?.kind;
    if (isSearchKind(kind)) {
      update({ items: [kind === 'deepseek_search' ? 'deepseek-search' : 'bocha-search'] });
      return;
    }
    fetchingModels.current.add(upstreamId);
    update({});
    try {
      const r = await api.call(ModelAccessAdminEndpoints.listUpstreamModels, {
        params: { upstreamId },
      });
      update({ items: r.items.map((i) => i.id) });
    } catch (e) {
      update({
        error:
          e instanceof ApiFailure && e.code === 'upstream_test_failed'
            ? '拉不到这个账号的模型列表，请手动填写模型名'
            : errorText(e),
      });
    } finally {
      fetchingModels.current.delete(upstreamId);
    }
  }

  async function save(force = false, visionOk = false) {
    const checked = await feedback.validate();
    if (!checked) return;
    // getFieldsValue(true) 带上不是表单字段的 origin。
    const values = form.getFieldsValue(true) as ModelFormValues;
    if (!visionOk && lacksVision(values.scenarios, values.capabilities)) {
      setConfirmVision(true);
      return;
    }
    setConfirmVision(false);
    const tokenRates =
      values.billingMode === 'service'
        ? null
        : ratesOf(
            values.priceInput,
            values.priceOutput,
            values.priceCache,
            values.priceCacheWrite5m,
            values.priceCacheWrite1h,
          );
    const changedTokenRates =
      tokenRates &&
      Object.entries(tokenRates).some(
        ([unit, rate]) => (rate ?? null) !== (model?.rates?.[unit as keyof ModelRates] ?? null),
      )
        ? tokenRates
        : null;
    const changedServiceRates =
      values.billingMode === 'service'
        ? (values.serviceRates ?? []).filter(
            (rate) =>
              rate.price !== model?.serviceRates?.find((old) => old.unit === rate.unit)?.price,
          )
        : [];
    if (
      !force &&
      ((changedTokenRates && model?.hasTimeBands) ||
        changedServiceRates.some((r) =>
          model?.serviceRates?.some((old) => old.unit === r.unit && old.hasTimeBands),
        ))
    ) {
      setConfirmBands(true);
      return;
    }
    const routes: ModelRoute[] = [];
    for (const [index, route] of values.routes.entries()) {
      let billingBounds: ModelRoute['billingBounds'] = null;
      if (route.boundsMode === 'json') {
        const text = (route.billingBoundsDraft ?? '').trim();
        if (text) {
          try {
            billingBounds = JSON.parse(text) as RouteBillingBounds;
          } catch {
            feedback.reportField(
              ['routes', index, 'billingBoundsDraft'],
              'JSON 写得不对：检查引号、逗号、括号是否成对',
              `第 ${index + 1} 条线路的计费上限 JSON 写得不对`,
            );
            return;
          }
        }
      } else {
        const kind = upstreams.find((u) => u.upstreamId === route.upstreamId)?.kind;
        billingBounds =
          isSearchKind(kind) || isSearchOnlyBounds(route.origin)
            ? searchFormToBounds(route.bounds.searchMaxResults, route.bounds.resume, route.origin)
            : formToBounds(route.bounds, route.origin);
      }
      routes.push({
        upstreamId: route.upstreamId,
        upstreamModelId: (route.upstreamModelId ?? '').trim(),
        priority: index + 1,
        weight: route.weight,
        enabled: route.enabled,
        billingBounds,
        costRates: costRatesOf(route.costRates),
      });
    }
    const primary = routes[0];
    if (!primary) {
      feedback.setError('至少要有一条上游线路');
      return;
    }
    // 3.26（G3-3）：模型键不让管理员填，新建时按「出品方 / 上游模型名」自动生成
    const key =
      model?.modelKey ??
      (values.modelKey?.trim() ||
        autoModelKey(values.vendorName, primary.upstreamModelId, new Set(existingKeys)));
    // 3.22：限时折扣。开关关掉且原来有折扣 → 取消；没动过 → 不传（不改）。
    let discount: AdminModelDiscount | null | undefined;
    if (values.discountOn) {
      const [start, end] = values.discountRange ?? [];
      if (!values.discountRate || !start || !end) {
        feedback.reportField(['discountRange'], '填写折扣和起止时间', '限时折扣没填完整');
        return;
      }
      discount = {
        rate: values.discountRate,
        startsAt: start.toISOString(),
        endsAt: end.toISOString(),
      };
    } else if (model?.discount) discount = null;
    setSaving(true);
    feedback.clear();
    try {
      await api.call(ModelAccessAdminEndpoints.upsertModel, {
        params: { modelKey: key },
        body: {
          expectedRevision: model ? model.catalogRevision : null,
          modelKey: key,
          displayName: values.displayName.trim(),
          vendorName: values.vendorName.trim(),
          upstreamId: primary.upstreamId,
          upstreamModelId: primary.upstreamModelId,
          billingBounds: primary.billingBounds ?? null,
          capabilities: values.capabilities as AdminModel['capabilities'],
          tags: (values.tags ?? '')
            .split(/[,，、\s]+/)
            .map((t) => t.trim())
            .filter(Boolean)
            .slice(0, 10),
          leaderboardRank: values.leaderboardRank ?? null,
          sortOrder: values.sortOrder ?? model?.sortOrder ?? 0,
          defaultFor: [],
          scenarios: values.scenarios,
          enabled: model ? model.enabled : true,
          ...(discount !== undefined ? { discount } : {}),
          ...(changedServiceRates.length
            ? {
                serviceRates: changedServiceRates.map((r) => ({
                  unit: r.unit,
                  price: r.price!,
                  cost: r.cost ?? null,
                })),
              }
            : {}),
          rates: changedTokenRates,
          ...(changedTokenRates && model?.costRates ? { costRates: model.costRates } : {}),
          displayMultiplierManual: values.displayMultiplierManual ?? null,
          routes,
        },
      });
      onSaved();
    } catch (e) {
      feedback.report(e);
    } finally {
      setSaving(false);
      setConfirmBands(false);
    }
  }

  /** 厂商 / 模型名 / 能力变化时，顺手预填模型键、最多图片数。 */
  function onValuesChange(changed: Partial<ModelFormValues>) {
    const changedRoutes = (changed.routes ?? []) as Array<Partial<RouteDraft> | undefined>;
    const identityChanged =
      'vendorName' in changed || changedRoutes[0]?.upstreamModelId !== undefined;
    const loose = form as unknown as FormInstance;
    for (const [key, draft] of devDraft.current) {
      if (!Object.is(loose.getFieldValue(draft.name), draft.applied)) {
        manualFields.current.add(key);
        devDraft.current.delete(key);
      } else if (identityChanged) {
        loose.setFieldValue(draft.name, draft.original);
        devDraft.current.delete(key);
      }
    }
    for (const field of [
      'priceInput',
      'priceOutput',
      'priceCache',
      'priceCacheWrite5m',
      'capabilities',
    ] as const)
      if (field in changed) manualFields.current.add(field);
    changedRoutes.forEach((route, index) => {
      for (const field of Object.keys(route?.bounds ?? {}))
        manualFields.current.add(`routes.${index}.bounds.${field}`);
    });
    if (identityChanged) setAutoApplied('');
    const routes = (form.getFieldValue('routes') as RouteDraft[] | undefined) ?? [];
    const vendor = (form.getFieldValue('vendorName') as string | undefined) ?? '';
    if (changedRoutes[0]?.upstreamId) {
      const kind = upstreams.find((u) => u.upstreamId === changedRoutes[0]?.upstreamId)?.kind;
      if (isSearchKind(kind)) {
        form.setFieldValue('billingMode', 'service');
        if (!(form.getFieldValue('serviceRates') as unknown[] | undefined)?.length)
          form.setFieldValue('serviceRates', [{ unit: 'search_call', price: null, cost: null }]);
        if (!model) {
          form.setFieldValue('capabilities', ['web_search']);
          form.setFieldValue('scenarios', []);
          if (!form.getFieldValue(['routes', 0, 'upstreamModelId']))
            form.setFieldValue(
              ['routes', 0, 'upstreamModelId'],
              kind === 'deepseek_search' ? 'deepseek-search' : 'bocha-search',
            );
          if (!form.getFieldValue('vendorName'))
            form.setFieldValue('vendorName', kind === 'deepseek_search' ? 'DeepSeek' : 'Bocha');
        }
      }
    }

    if (!model && ('vendorName' in changed || changedRoutes[0]?.upstreamModelId !== undefined)) {
      form.setFieldValue(
        'modelKey',
        autoModelKey(vendor, routes[0]?.upstreamModelId, new Set(existingKeys)),
      );
    }

    routes.forEach((route, index) => {
      if (route.boundsMode !== 'form') return;
      if ('capabilities' in changed && !route.origin) {
        const hasVision = (changed.capabilities ?? []).includes('vision');
        form.setFieldValue(
          ['routes', index, 'bounds', 'maxImages'],
          hasVision ? DEFAULT_VISION_IMAGES : 0,
        );
      }
    });
  }

  const billingMode = Form.useWatch('billingMode', form) as 'token' | 'service' | undefined;
  const routeDrafts = Form.useWatch('routes', form) as RouteDraft[] | undefined;
  const services = Form.useWatch('serviceRates', form) as ServicePriceDraft[] | undefined;
  const routeServices = Array.from(
    new Set([
      ...editableServiceRates(model?.serviceRates).map((rate) => rate.unit),
      ...(billingMode === 'service' ? (services ?? []).map((rate) => rate.unit) : []),
    ]),
  );
  const firstModelName = Form.useWatch(['routes', 0, 'upstreamModelId'], form) as
    string | undefined;
  const vendorWatch = Form.useWatch('vendorName', form) as string | undefined;
  const keyWatch = Form.useWatch('modelKey', form) as string | undefined;
  const devMatch = useModelsDevMatch(
    billingMode === 'service' ? undefined : firstModelName,
    vendorWatch,
  );

  /**
   * 3.26（G3-1）：把 models.dev 的官方数据填进表单。
   * auto（新建时匹配到自动填）：只填空着的、或还是默认值 / 上次自动填的格子，不覆盖管理员手改的；
   * manual（点「用这些数据填入」）：有数据的项全部覆盖。
   */
  function applyMatch(match: ModelsDevMatch, mode: 'auto' | 'manual') {
    // 字段路径是动态拼的（线路下标），用不带字段类型的表单实例
    const loose = form as unknown as FormInstance;
    const updates: Array<{ name: (string | number)[]; value: unknown }> = [];
    const remember = (name: (string | number)[], value: unknown) => {
      const key = name.join('.');
      const current: unknown = loose.getFieldValue(name);
      const entry = devDraft.current.get(key);
      const original = entry && Object.is(current, entry.applied) ? entry.original : current;
      devDraft.current.set(key, { name, original, applied: value });
      updates.push({ name, value });
    };
    const set = (name: (string | number)[], value: unknown, defaults: unknown[] = []) => {
      if (value == null) return;
      const key = name.join('.');
      const current: unknown = loose.getFieldValue(name);
      const entry = devDraft.current.get(key);
      const untouched =
        !manualFields.current.has(key) &&
        (current == null ||
          current === '' ||
          defaults.includes(current) ||
          (entry && Object.is(current, entry.applied)));
      if (mode === 'manual' || untouched) remember(name, value);
    };
    set(['priceInput'], match.priceCny.input);
    set(['priceOutput'], match.priceCny.output);
    set(['priceCache'], match.priceCny.cacheRead);
    set(['priceCacheWrite5m'], match.priceCny.cacheWrite);
    if (!(form.getFieldValue('displayName') as string | undefined)?.trim())
      remember(['displayName'], match.name.slice(0, 60));
    if (!(form.getFieldValue('vendorName') as string | undefined)?.trim()) {
      const vendor = match.providerName.slice(0, 40);
      updates.push({ name: ['vendorName'], value: vendor });
      // setFields 不触发 onValuesChange：模型键在这里跟着出品方重算
      if (!model)
        updates.push({
          name: ['modelKey'],
          value: autoModelKey(
            vendor,
            form.getFieldValue(['routes', 0, 'upstreamModelId']) as string | undefined,
            new Set(existingKeys),
          ),
        });
    }
    const capabilities = (form.getFieldValue('capabilities') as string[] | undefined) ?? [];
    let vision = capabilities.includes('vision');
    if (
      match.supportsImage != null &&
      (mode === 'manual' ||
        (!model && match.supportsImage && !manualFields.current.has('capabilities')))
    ) {
      vision = match.supportsImage;
      const next = vision
        ? [...new Set([...capabilities, 'vision'])]
        : capabilities.filter((c) => c !== 'vision');
      if (next.length !== capabilities.length) remember(['capabilities'], next);
    }
    const routes = (form.getFieldValue('routes') as RouteDraft[] | undefined) ?? [];
    routes.forEach((route, index) => {
      if (route.boundsMode !== 'form') return;
      if (route.upstreamModelId?.trim() !== firstModelName?.trim()) return;
      if (mode === 'auto' && route.origin) return;
      set(['routes', index, 'bounds', 'contextTokens'], match.contextTokens, [
        DEFAULT_CONTEXT_TOKENS,
      ]);
      set(
        ['routes', index, 'bounds', 'maxOutputTokens'],
        match.maxOutputTokens == null ? null : Math.min(PLATFORM_MAX_OUTPUT, match.maxOutputTokens),
        [DEFAULT_MAX_OUTPUT_TOKENS],
      );
      if (match.supportsImage != null)
        set(['routes', index, 'bounds', 'maxImages'], vision ? DEFAULT_VISION_IMAGES : 0, [
          0,
          DEFAULT_VISION_IMAGES,
        ]);
    });
    loose.setFields(updates.map((u) => ({ ...u, errors: [] })));
    setAutoApplied(match.providerId + '/' + match.modelId);
  }

  // 新建模型：匹配到就自动预填（编辑已有模型不自动改，点按钮才填）
  useEffect(() => {
    if (model || billingMode === 'service' || devMatch.kind !== 'found') return;
    applyMatch(devMatch.match, 'auto');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [devMatch, billingMode]);
  const devApplied =
    devMatch.kind === 'found' &&
    autoApplied === devMatch.match.providerId + '/' + devMatch.match.modelId;

  return (
    <RecordDrawer
      form={form}
      draftKey={`model:${model?.modelKey ?? 'new'}`}
      open
      onClose={onClose}
      title={model ? `编辑模型 · ${model.displayName}` : '添加模型'}
      width={760}
      footer={
        <DrawerActions
          onCancel={onClose}
          onSubmit={() => void save()}
          saving={saving}
          submitText={model ? '保存' : '保存并上架'}
          error={feedback.error}
        />
      }
    >
      {feedback.error && <Alert type="error" showIcon message={feedback.error} />}
      <Form<ModelFormValues>
        form={form}
        layout="vertical"
        initialValues={{
          modelKey: model?.modelKey ?? '',
          displayName: model?.displayName ?? (initialSearch ? 'Web Search' : ''),
          vendorName:
            model?.vendorName ??
            (initialSearch
              ? upstreams.find((u) => u.upstreamId === initialRoutes[0]?.upstreamId)?.kind ===
                'deepseek_search'
                ? 'DeepSeek'
                : 'Bocha'
              : ''),
          tags: model?.tags.join('，') ?? '',
          sortOrder: model?.sortOrder ?? 0,
          leaderboardRank: model?.leaderboardRank ?? null,
          capabilities: model?.capabilities ?? (initialSearch ? ['web_search'] : []),
          scenarios: model?.scenarios ?? (initialSearch ? [] : ['chat', 'voice_call', 'private']),
          routes: initialRoutes,
          discountOn: !!model?.discount,
          discountRate: model?.discount?.rate ?? 0.5,
          discountRange: model?.discount
            ? [dayjs(model.discount.startsAt), dayjs(model.discount.endsAt)]
            : null,
          billingMode: initialSearch
            ? 'service'
            : model?.rates
              ? 'token'
              : editableServiceRates(model?.serviceRates).length
                ? 'service'
                : 'token',
          serviceRates: editableServiceRates(model?.serviceRates).length
            ? editableServiceRates(model?.serviceRates).map((r) => ({ ...r }))
            : [{ unit: 'search_call', price: null, cost: null }],
          priceInput: model?.rates?.input ?? null,
          priceOutput: model?.rates?.output ?? null,
          priceCache: model?.rates?.cache ?? null,
          priceCacheWrite5m: model?.rates?.cacheWrite5m ?? null,
          priceCacheWrite1h: model?.rates?.cacheWrite1h ?? null,
          displayMultiplierManual: model?.displayMultiplierManual ?? null,
        }}
        onValuesChange={onValuesChange}
      >
        <FormSection title="上游线路" />
        <Form.List name="routes">
          {(fields, { add, remove, move }) => (
            <div className="route-list">
              {fields.map((field, index) => {
                const upstreamId =
                  routeDrafts?.[field.name]?.upstreamId ?? initialRoutes[index]?.upstreamId;
                const availableModels = upstreamId ? upstreamModels[upstreamId] : undefined;
                return (
                  <div className="route-row" key={field.key}>
                    <div className="route-head">
                      <span className="route-index">线路 {index + 1}</span>
                      <Space size={4}>
                        <Button
                          size="small"
                          type="text"
                          icon={<ArrowUpOutlined />}
                          disabled={index === 0}
                          onClick={() => move(index, index - 1)}
                        />
                        <Button
                          size="small"
                          type="text"
                          danger
                          icon={<MinusCircleOutlined />}
                          disabled={fields.length === 1}
                          onClick={() => remove(field.name)}
                        />
                      </Space>
                    </div>
                    <div className="route-fields">
                      <Form.Item
                        name={[field.name, 'upstreamId']}
                        label="上游账号"
                        rules={[{ required: true, message: '选择上游账号' }]}
                        style={{ marginBottom: 8 }}
                      >
                        <Select
                          placeholder="上游账号"
                          onSelect={(id: string) => {
                            if (id !== upstreamId) {
                              const kind = upstreams.find((row) => row.upstreamId === id)?.kind;
                              const modelName =
                                kind === 'deepseek_search'
                                  ? 'deepseek-search'
                                  : kind === 'bocha_search'
                                    ? 'bocha-search'
                                    : '';
                              form.setFieldValue(
                                ['routes', field.name, 'upstreamModelId'],
                                modelName,
                              );
                              form.setFieldValue(['routes', field.name, 'costRates'], {});
                              if (!model && index === 0)
                                form.setFieldValue(
                                  'modelKey',
                                  autoModelKey(
                                    form.getFieldValue('vendorName') as string | undefined,
                                    modelName,
                                    new Set(existingKeys),
                                  ),
                                );
                            }
                            void loadUpstreamModels(id);
                          }}
                          options={upstreams.map((u) => ({
                            value: u.upstreamId,
                            label: `${u.name}${
                              upstreamState(u) === 'normal'
                                ? ''
                                : `（${UPSTREAM_STATE_LABELS[upstreamState(u)]}）`
                            }`,
                          }))}
                        />
                      </Form.Item>
                      <Form.Item
                        name={[field.name, 'upstreamModelId']}
                        label="上游模型名"
                        rules={[
                          { required: true, whitespace: true, message: '填写这个账号那边的模型名' },
                          { max: 128, message: '模型名最多 128 个字符' },
                        ]}
                        style={{ marginBottom: 8 }}
                      >
                        <AutoComplete
                          allowClear
                          placeholder="选择或输入模型名"
                          options={(availableModels?.items ?? []).map((id) => ({
                            value: id,
                            label: id,
                          }))}
                          onFocus={() => {
                            if (upstreamId) void loadUpstreamModels(upstreamId);
                          }}
                          status={availableModels?.error ? 'warning' : undefined}
                          filterOption={(input, option) =>
                            String(option?.value ?? '')
                              .toLowerCase()
                              .includes(input.toLowerCase())
                          }
                        />
                      </Form.Item>
                      <Form.Item
                        name={[field.name, 'weight']}
                        label="权重"
                        style={{ marginBottom: 8 }}
                      >
                        <InputNumber min={1} max={1000} precision={0} style={{ width: '100%' }} />
                      </Form.Item>
                      <Form.Item
                        name={[field.name, 'enabled']}
                        label="状态"
                        valuePropName="checked"
                        style={{ marginBottom: 8 }}
                      >
                        <Checkbox>启用这条线路</Checkbox>
                      </Form.Item>
                    </div>
                    <RouteBoundsEditor
                      form={form}
                      name={field.name}
                      index={index}
                      upstreams={upstreams}
                    />
                    <RouteCostFields
                      name={field.name}
                      model={model}
                      showTokens={billingMode !== 'service' || !!model?.rates}
                      services={routeServices}
                    />
                  </div>
                );
              })}
              <Button
                type="dashed"
                block
                onClick={() => {
                  const routes = (form.getFieldValue('routes') as RouteDraft[] | undefined) ?? [];
                  const capabilities =
                    (form.getFieldValue('capabilities') as string[] | undefined) ?? [];
                  add(
                    routeDraftOf(
                      {
                        upstreamId:
                          upstreams.find((u) => !routes.some((r) => r.upstreamId === u.upstreamId))
                            ?.upstreamId ??
                          upstreams[0]?.upstreamId ??
                          '',
                        upstreamModelId: '',
                        weight: 100,
                        enabled: true,
                        billingBounds: null,
                      },
                      { vision: capabilities.includes('vision') },
                    ),
                  );
                }}
              >
                再加一条备用线路
              </Button>
            </div>
          )}
        </Form.List>

        {billingMode !== 'service' && (
          <ModelsDevPanel
            state={devMatch}
            autoApplied={devApplied}
            onApply={(match) => applyMatch(match, 'manual')}
          />
        )}
        <FormSection title="显示与用途" />
        <div className="form-two">
          <Form.Item
            name="displayName"
            label="显示名"
            rules={[
              { required: true, whitespace: true, message: '填写显示名' },
              { max: 60, message: '显示名最多 60 个字' },
              { pattern: /^[\x20-\x7e]+$/u, message: '模型名称请使用英文' },
            ]}
          >
            <Input maxLength={60} placeholder="例：Gemini 3.8 Flash" />
          </Form.Item>
          <Form.Item
            name="vendorName"
            label="出品方（厂商）"
            rules={[
              { required: true, whitespace: true, message: '填写出品方' },
              { max: 40, message: '出品方最多 40 个字' },
              { pattern: /^[\x20-\x7e]+$/u, message: '厂商名称请使用英文' },
            ]}
          >
            <Input maxLength={40} placeholder="例：Google" />
          </Form.Item>
        </div>
        <Form.Item name="modelKey" hidden>
          <Input />
        </Form.Item>
        <Form.Item name="capabilities" label="能力">
          <Checkbox.Group
            options={Object.entries(CAPABILITY_LABELS).map(([value, label]) => ({ value, label }))}
          />
        </Form.Item>
        <Form.Item name="scenarios" label="可用于哪些场景">
          <Checkbox.Group
            options={Object.entries(SCENARIO_LABELS).map(([value, label]) => ({ value, label }))}
          />
        </Form.Item>
        <VisionWarning form={form} />
        <div className="form-two">
          <Form.Item
            name="tags"
            label="标签"
            rules={[
              {
                validator: (_, value: string | undefined) => {
                  const tags = (value ?? '').split(/[,，、\s]+/).filter(Boolean);
                  if (tags.length > 10) return Promise.reject(new Error('标签最多 10 个'));
                  if (tags.some((t) => t.length > 16))
                    return Promise.reject(new Error('每个标签最多 16 个字'));
                  return Promise.resolve();
                },
              },
            ]}
          >
            <Input placeholder="例：便宜，快" />
          </Form.Item>
          <Form.Item name="sortOrder" label="排序">
            <InputNumber precision={0} style={{ width: '100%' }} />
          </Form.Item>
        </div>
        <div className="form-two">
          <Form.Item name="leaderboardRank" label="历史手填名次（不参与排名）">
            <InputNumber
              min={1}
              max={9999}
              precision={0}
              style={{ width: '100%' }}
              placeholder="旧字段已停用"
              disabled
            />
          </Form.Item>
        </div>

        <FormSection title="售价" />
        <Form.Item name="billingMode" label="本次编辑计价类型">
          <Select
            options={[
              { value: 'token', label: '文字单价（元/百万 token）' },
              { value: 'service', label: '服务单价（次 / 万字 / 分钟 / 张）' },
            ]}
          />
        </Form.Item>
        {billingMode === 'service' && <ServicePriceFields showCost={false} />}
        <div hidden={billingMode === 'service'}>
          <div className="form-three">
            <Form.Item name="priceInput" label="输入（元）">
              <InputNumber
                min={0}
                max={100_000}
                step={0.01}
                style={{ width: '100%' }}
                placeholder="0"
              />
            </Form.Item>
            <Form.Item name="priceOutput" label="输出（元）">
              <InputNumber
                min={0}
                max={100_000}
                step={0.01}
                style={{ width: '100%' }}
                placeholder="0"
              />
            </Form.Item>
            <Form.Item name="priceCache" label="缓存命中（元）">
              <InputNumber
                min={0}
                max={100_000}
                step={0.01}
                style={{ width: '100%' }}
                placeholder="0"
              />
            </Form.Item>
          </div>
          <div className="form-two">
            <Form.Item name="priceCacheWrite5m" label="缓存写入 · 5 分钟（元，可不填）">
              <InputNumber
                min={0}
                max={100_000}
                step={0.01}
                style={{ width: '100%' }}
                placeholder="同输入价"
              />
            </Form.Item>
            <Form.Item name="priceCacheWrite1h" label="缓存写入 · 1 小时（元，可不填）">
              <InputNumber
                min={0}
                max={100_000}
                step={0.01}
                style={{ width: '100%' }}
                placeholder="同输入价"
              />
            </Form.Item>
          </div>
          <Form.Item name="displayMultiplierManual" label="展示倍率（可不填）">
            <Space.Compact>
              <InputNumber
                min={0}
                max={1000}
                step={0.01}
                precision={2}
                style={{ width: 160 }}
                placeholder="自动"
              />
              <Button onClick={() => form.setFieldValue('displayMultiplierManual', null)}>
                改为自动
              </Button>
            </Space.Compact>
          </Form.Item>
        </div>
        <FormSection title="限时折扣" />
        <div className="form-three">
          <Form.Item name="discountOn" label="开启折扣" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item name="discountRate" label="折扣">
            <InputNumber
              min={0.01}
              max={0.99}
              step={0.05}
              precision={2}
              style={{ width: '100%' }}
            />
          </Form.Item>
          <Form.Item name="discountRange" label="起止时间">
            <DatePicker.RangePicker
              showTime={{ format: 'HH:mm' }}
              format="YYYY-MM-DD HH:mm"
              placeholder={['开始', '结束']}
              style={{ width: '100%' }}
            />
          </Form.Item>
        </div>
        <Collapse
          ghost
          size="small"
          items={[
            {
              key: 'advanced',
              label: '高级',
              children: (
                <div className="readonly-field">
                  <span className="field-label">模型键</span>
                  <span className="mono">
                    {model?.modelKey ?? (keyWatch || '（填好出品方和上游模型名后自动生成）')}
                  </span>
                </div>
              ),
            },
          ]}
        />
      </Form>
      {confirmVision && (
        <Alert
          type="warning"
          showIcon
          message="这个模型勾了文本聊天 / 私密模式，但没有识图能力"
          description="用户发的图片随这两个场景的模型发送，选了它的用户发图会失败。建议在「能力」里勾上识图（模型确实能看图时）。"
          action={
            <Space>
              <Button size="small" onClick={() => setConfirmVision(false)}>
                回去修改
              </Button>
              <Button size="small" type="primary" onClick={() => void save(false, true)}>
                仍然保存
              </Button>
            </Space>
          }
        />
      )}
      {confirmBands && (
        <Alert
          type="warning"
          showIcon
          message="这个模型现在有分时价"
          description="仅本次编辑的计费单位将改为全天统一价，未提交单位与其他模型价格保留。"
          action={
            <Space>
              <Button size="small" onClick={() => setConfirmBands(false)}>
                取消
              </Button>
              <Button size="small" type="primary" onClick={() => void save(true, true)}>
                继续保存
              </Button>
            </Space>
          }
        />
      )}
    </RecordDrawer>
  );
}

/** 3.24：文本聊天 / 私密模式模型缺识图能力的即时提示。 */
function VisionWarning({ form }: { form: FormInstance<ModelFormValues> }) {
  const scenarios = Form.useWatch('scenarios', form) as string[] | undefined;
  const capabilities = (Form.useWatch('capabilities', form) as string[] | undefined) ?? [];
  if (!lacksVision(scenarios, capabilities)) return null;
  return (
    <Alert
      type="warning"
      showIcon
      style={{ marginBottom: 16 }}
      message="文本聊天 / 私密模式的模型需要识图能力"
      description="不再有单独的「图片识别」场景：用户发的图片直接发给文本聊天（私密模式下发给私密模式）的模型。这个模型没勾识图，选了它的用户发图会失败。"
    />
  );
}

/** 一条线路的计费上限：默认结构化表单；折叠项里可以改用 JSON。 */
function RouteBoundsEditor({
  form,
  name,
  index,
  upstreams,
}: {
  form: FormInstance<ModelFormValues>;
  name: number;
  index: number;
  upstreams: Upstream[];
}) {
  const routeUpstream = Form.useWatch(['routes', name, 'upstreamId'], form) as string | undefined;
  const mode =
    (Form.useWatch(['routes', name, 'boundsMode'], form) as RouteDraft['boundsMode'] | undefined) ??
    'form';
  const bounds = Form.useWatch(['routes', name, 'bounds'], form) as BoundsFormValues | undefined;
  const origin = (form.getFieldValue(['routes', name]) as RouteDraft | undefined)?.origin ?? null;
  const search =
    isSearchKind(upstreams.find((u) => u.upstreamId === routeUpstream)?.kind) ||
    isSearchOnlyBounds(origin);
  const preview =
    mode === 'form' && bounds
      ? JSON.stringify(
          search
            ? searchFormToBounds(bounds.searchMaxResults, bounds.resume, origin)
            : formToBounds(bounds, origin),
          null,
          2,
        )
      : '';
  const [openKeys, setOpenKeys] = useState<string[]>(mode === 'json' ? ['json'] : []);

  function switchMode(json: boolean) {
    const route = form.getFieldValue(['routes', name]) as RouteDraft;
    if (json) {
      if (!route.billingBoundsDraft?.trim())
        form.setFieldValue(
          ['routes', name, 'billingBoundsDraft'],
          JSON.stringify(
            search
              ? searchFormToBounds(route.bounds.searchMaxResults, route.bounds.resume, route.origin)
              : formToBounds(route.bounds, route.origin),
            null,
            2,
          ),
        );
      form.setFieldValue(['routes', name, 'boundsMode'], 'json');
      setOpenKeys(['json']);
      return;
    }
    // 切回表单：JSON 是普通文字模型的格式时，把数字带回表单。
    try {
      const parsed = RouteBillingBounds.safeParse(JSON.parse(route.billingBoundsDraft || 'null'));
      if (parsed.success && (isTextOnlyBounds(parsed.data) || isSearchOnlyBounds(parsed.data)))
        form.setFieldValue(
          ['routes', name, 'bounds'],
          boundsToForm(parsed.data, { vision: false }),
        );
    } catch {
      /* JSON 写坏了就保留表单里原来的数字 */
    }
    form.setFieldValue(['routes', name, 'boundsMode'], 'form');
  }

  return (
    <div className="route-bounds" id={`route-bounds-${index}`}>
      <div className="route-bounds-head">
        <span>计费上限</span>
        <HelpTip
          text={
            search
              ? '搜索每次最多预留一次调用费用，结果条数不是计费次数；没有搜索上限时调用会被拒绝。'
              : '系统按上下文长度/最大输出预留费用，结束按实际用量结算；没有上限时调用会被拒绝。'
          }
        />
      </div>
      {!origin && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="核对并保存计费上限后启用"
        />
      )}
      {origin?.pauseReason && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="这条线路以前因为「没法确认实际用量」被系统暂停了。"
          description="现在上游没报用量时系统按估算计费、不再暂停线路（升级时会自动恢复）。如果还看到这条，勾选「已重新核对」和上面的「启用这条线路」后保存即可恢复。"
        />
      )}
      <Form.Item name={[name, 'boundsMode']} hidden>
        <Input />
      </Form.Item>
      {mode === 'form' ? (
        search ? (
          <SearchBoundsFields name={name} paused={Boolean(origin?.pauseReason)} />
        ) : (
          <BoundsFields name={name} paused={Boolean(origin?.pauseReason)} />
        )
      ) : (
        <div className="field-note" style={{ marginBottom: 12 }}>
          当前使用 JSON 计费上限
        </div>
      )}
      <Collapse
        ghost
        size="small"
        activeKey={openKeys}
        onChange={(keys) => setOpenKeys(Array.isArray(keys) ? keys : [keys])}
        items={[
          {
            key: 'json',
            label: '高级 JSON',
            forceRender: true,
            children: (
              <>
                <Space style={{ marginBottom: 8 }}>
                  <Switch size="small" checked={mode === 'json'} onChange={switchMode} />
                  <span>
                    {mode === 'json' ? '正在使用 JSON（关掉回到表单）' : '改用 JSON 填写'}
                  </span>
                </Space>
                {mode === 'json' ? (
                  <Form.Item
                    name={[name, 'billingBoundsDraft']}
                    extra={<FieldHelp>格式 billing-bounds-v1</FieldHelp>}
                  >
                    <Input.TextArea
                      rows={10}
                      className="mono"
                      placeholder='{"format":"billing-bounds-v1", …}'
                    />
                  </Form.Item>
                ) : (
                  <>
                    <Form.Item name={[name, 'billingBoundsDraft']} hidden>
                      <Input />
                    </Form.Item>
                    <div className="field-help" style={{ marginBottom: 4 }}>
                      按上面表单生成、保存时会提交的内容：
                    </div>
                    <pre className="json-preview">{preview}</pre>
                  </>
                )}
              </>
            ),
          },
        ]}
      />
    </div>
  );
}

function ModelQuoteCards({ modelKey }: { modelKey: string }) {
  const remote = useRemote(ModelAccessAdminEndpoints.modelDetail, { params: { modelKey } });
  const model = remote.data;
  if (remote.error)
    return (
      <Alert
        type="error"
        showIcon
        message={remote.error}
        action={<Button onClick={remote.refresh}>重试</Button>}
      />
    );
  if (!model)
    return (
      <div role="status" className="cell-sub">
        正在读取报价…
      </div>
    );
  const tokens = [
    ['input', '输入'],
    ['output', '输出'],
    ['cache', '缓存读取'],
    ['cacheWrite5m', '缓存写入 · 5 分钟'],
    ['cacheWrite1h', '缓存写入 · 1 小时'],
  ] as const;
  const quotes = [
    ...tokens.flatMap(([key, label]) =>
      model.rates?.[key] == null
        ? []
        : [
            {
              key,
              label: label + ' / 百万 token',
              sale: model.rates[key],
              cost: model.costRates?.[key],
            },
          ],
    ),
    ...(model.serviceRates ?? []).map((rate) => ({
      key: rate.unit,
      label: rate.unit === 'unsupported' ? '新计费单位' : SERVICE_UNIT_LABELS[rate.unit],
      sale: rate.price,
      cost: rate.cost,
    })),
  ];
  if (!quotes.length) return <span className="cell-sub">现行价目表还没有配置此模型</span>;
  return (
    <div className="os-quote-grid">
      {quotes.map((quote, index) => (
        <div className="os-quote" key={quote.key + ':' + index}>
          <strong>{quote.label}</strong>
          <span>
            用户价 <b className="mono">¥{quote.sale}</b>
          </span>
          <span>
            成本价 <b className="mono">{quote.cost == null ? '—' : '¥' + quote.cost}</b>
          </span>
          <span>
            毛利率{' '}
            <b className="mono">
              {formatPercent(
                quote.sale > 0 && quote.cost != null
                  ? (quote.sale - quote.cost) / quote.sale
                  : undefined,
              )}
            </b>
          </span>
        </div>
      ))}
    </div>
  );
}
