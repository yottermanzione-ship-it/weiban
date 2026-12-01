import { useEffect, useRef, useState } from 'react';
import dayjs from 'dayjs';
import { Link, useSearchParams } from 'react-router-dom';
import { FacetFilter, FilterChips } from '../ui/grid-controls.js';
import {
  Alert,
  Button,
  DatePicker,
  Input,
  Segmented,
  Select,
  Space,
  Table,
  Typography,
} from 'antd';
import {
  ClientLogAdminEndpoints as E,
  ClientLogKind,
  ClientLogListQuery,
  ClientLogVersion,
  clientLogDiagnosticLabel,
  type ClientLogIssue,
  type ClientRuntimeEvent,
} from '@weiban/contracts';
import type { z } from 'zod';
import { api } from '../data/client.js';
import { errorText, useRemote } from '../data/hooks.js';
import { DataTable, type ProColumns } from '../ui/table.js';
import { RecordDrawer } from '../ui/drawer.js';
import { Page, SectionCard } from '../ui/page.js';
import { formatDateTime } from '../ui/format.js';
import { userDisplayName } from './users/identity.js';

const states = { open: '待处理', resolved: '已处理', ignored: '已忽略' };
const kinds: Record<string, string> = {
  js_error: '脚本报错',
  unhandled_rejection: '未处理异常',
  render_error: '页面崩溃',
  chunk_load_error: '页面文件加载失败',
  api_failure: '请求失败',
  realtime_issue: '实时连接异常',
  call_timing: '通话延迟',
  app_crash: '安卓崩溃',
  push_issue: '推送异常',
};
type List = z.output<typeof E.list.response>;
export function RuntimeLogEvents({ events }: { events: ClientRuntimeEvent[] }) {
  return events.length ? (
    <Table
      rowKey="clientEventId"
      rowSelection={{ preserveSelectedRowKeys: false }}
      size="small"
      pagination={{ pageSize: 10 }}
      dataSource={events}
      scroll={{ x: 650 }}
      columns={[
        {
          title: '时间',
          dataIndex: 'occurredAt',
          render: (value: string) => formatDateTime(value),
        },
        {
          title: '问题',
          render: (_, e: ClientRuntimeEvent) =>
            `${clientLogDiagnosticLabel(e) ?? kinds[e.kind]} · ${e.code}`,
        },
        { title: '页面 / 接口', render: (_, e: ClientRuntimeEvent) => e.api?.route ?? e.page },
        {
          title: '版本 / 次数',
          render: (_, e: ClientRuntimeEvent) => `${e.version} (${e.build}) · ${e.count}`,
        },
      ]}
      expandable={{
        expandedRowRender: (e: ClientRuntimeEvent) => (
          <Space direction="vertical">
            <span>
              {e.environment.os} / {e.environment.browser} {e.environment.major} /{' '}
              {e.environment.screen} / {e.environment.language} / {e.environment.network}
            </span>
            {e.api && (
              <span>
                {e.api.method} · HTTP {e.api.status} · {e.api.durationMs} ms
              </span>
            )}
            {e.api?.requestId && <Typography.Text copyable>{e.api.requestId}</Typography.Text>}
            {e.call && (
              <span>
                停止说话到首段声音 {e.call.stopToAudioMs} ms · 最长上行间隔 {e.call.uploadGapMs} ms
              </span>
            )}
            {e.reconnects !== undefined && <span>重连 {e.reconnects} 次</span>}
            {e.offlineSeconds !== undefined && <span>断开 {e.offlineSeconds} 秒</span>}
            <pre>
              {e.frames.map((f) => `${f.file}:${f.line}:${f.column}`).join('\n') ||
                '没有可用代码坐标'}
            </pre>
          </Space>
        ),
      }}
    />
  ) : (
    <p>暂无运行记录（明细保留 30 天）</p>
  );
}
export function UserRuntimeLogs({ userId }: { userId: string }) {
  const remote = useRemote(E.user, { params: { userId }, networkOnly: true });
  return (
    <SectionCard title="最近的客户端报错（最多 50 条）">
      {remote.error && <Alert type="error" message={remote.error} />}
      <Button onClick={remote.refresh} loading={remote.loading}>
        刷新
      </Button>
      {!remote.loading && (
        <RuntimeLogEvents events={remote.data?.items.map((s) => s.event) ?? []} />
      )}
    </SectionCard>
  );
}
export function TicketRuntimeLogs({ ticketId }: { ticketId: string }) {
  const remote = useRemote(E.ticket, { params: { ticketId }, networkOnly: true });
  return (
    <SectionCard title="反馈附带的运行记录">
      {remote.error && <Alert type="error" message={remote.error} />}
      <Button onClick={remote.refresh} loading={remote.loading}>
        刷新
      </Button>
      {!remote.loading && <RuntimeLogEvents events={remote.data?.items ?? []} />}
    </SectionCard>
  );
}
export function ClientLogsPage() {
  const [params] = useSearchParams();
  const [filters, setFilters] = useState<z.input<typeof ClientLogListQuery>>({
    limit: 30,
    status: params.get('status') === 'open' ? 'open' : undefined,
  });
  const categories = filters.kinds?.split(',') ?? (filters.kind ? [filters.kind] : []);
  function setCategories(values: string[]) {
    setFilters((current) => ({
      ...current,
      kind: values.length === 1 ? ClientLogKind.parse(values[0]) : undefined,
      kinds: values.length > 1 ? values.join(',') : undefined,
    }));
  }
  const [versionSearch, setVersionSearch] = useState('');
  const [page, setPage] = useState<List & { revision: number }>();
  const [refreshIndex, setRefreshIndex] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<string>();
  const revision = useRef(0);
  async function load(cursor?: string) {
    const generation = ++revision.current;
    setLoading(true);
    setError('');
    try {
      const result = await api.call(E.list, { query: { ...filters, cursor }, networkOnly: true });
      if (revision.current === generation)
        setPage((previous) => ({
          ...result,
          revision: generation,
          items: cursor
            ? [
                ...new Map(
                  [...(previous?.items ?? []), ...result.items].map((item) => [
                    item.fingerprint,
                    item,
                  ]),
                ).values(),
              ]
            : result.items,
        }));
    } catch (e) {
      if (revision.current === generation) setError(errorText(e));
    } finally {
      if (revision.current === generation) setLoading(false);
    }
  }
  useEffect(() => {
    const requestRevision = revision;
    setPage(undefined);
    void load();
    return () => {
      requestRevision.current++;
    };
  }, [filters, refreshIndex]); // eslint-disable-line react-hooks/exhaustive-deps
  const columns: ProColumns<ClientLogIssue>[] = [
    {
      title: '问题',
      render: (_, r) => (
        <Button type="link" onClick={() => setSelected(r.fingerprint)}>
          {r.title}
        </Button>
      ),
    },
    { title: '端', dataIndex: 'appKind', width: 90 },
    {
      title: '次数 / 近30天登录人数',
      key: 'totalCount',
      sorter: true,
      sortDirections: ['descend', 'ascend'],
      sortOrder:
        filters.sort === 'count_desc' ? 'descend' : filters.sort === 'count_asc' ? 'ascend' : null,
      align: 'right',
      render: (_, r) => (
        <code>
          {r.totalCount} / {r.affectedUsers}
        </code>
      ),
      width: 170,
    },
    { title: '版本', render: (_, r) => `${r.firstVersion} → ${r.lastVersion}`, width: 160 },
    {
      title: '首次 / 最近',
      render: (_, r) => (
        <>
          {formatDateTime(r.firstSeenAt)}
          <br />
          {formatDateTime(r.lastSeenAt)}
        </>
      ),
      width: 180,
    },
    { title: '状态', render: (_, r) => states[r.status], width: 90 },
  ];
  const rows = page?.items ?? [];
  const hasFilters = Boolean(
    categories.length ||
    filters.status ||
    filters.appKind ||
    filters.version ||
    filters.since ||
    filters.until,
  );
  const versionOptions = new Set((page?.versions ?? []).map((v) => v.version));
  if (filters.version) versionOptions.add(filters.version);
  if (ClientLogVersion.safeParse(versionSearch.trim()).success)
    versionOptions.add(versionSearch.trim());
  return (
    <Page title="客户端异常" desc="仅技术信息；明细 30 天、问题 180 天；同类问题按指纹合并。">
      <Space wrap>
        <Select
          aria-label="端"
          placeholder="全部端"
          allowClear
          value={filters?.appKind}
          options={['web', 'pwa', 'android'].map((value) => ({ value, label: value }))}
          onChange={(appKind) => setFilters((f) => ({ ...f, appKind }))}
        />
        <Select
          aria-label="版本"
          placeholder="全部版本"
          allowClear
          showSearch
          onSearch={setVersionSearch}
          value={filters?.version}
          options={[...versionOptions].map((version) => ({ value: version, label: version }))}
          onChange={(version) => {
            setVersionSearch('');
            setFilters((f) => ({ ...f, version }));
          }}
        />
        <DatePicker.RangePicker
          aria-label="最近出现时间"
          placeholder={['最近出现起始时间', '最近出现结束时间']}
          value={
            filters.since && filters.until ? [dayjs(filters.since), dayjs(filters.until)] : null
          }
          showTime
          onChange={(range) =>
            setFilters((f) => ({
              ...f,
              since: range?.[0]?.toISOString(),
              until: range?.[1]?.toISOString(),
            }))
          }
        />
        <Button onClick={() => void load()} loading={loading}>
          刷新
        </Button>
      </Space>
      {error && <Alert type="error" showIcon message={error} />}
      {page && (
        <div className="cell-sub">
          今天新增问题 <code>{page.todayIssues}</code> 个
        </div>
      )}
      <SectionCard title="今日已上报会话的受影响比例">
        <p>分母仅为成功上报的会话，离线或未上报会话不在统计内。</p>
        <Space wrap>
          {page?.versions.map((v) => (
            <span key={v.version}>
              {v.version}：{v.affectedSessions} / {v.sessions}（
              {v.sessions ? ((100 * v.affectedSessions) / v.sessions).toFixed(1) : '0'}%）
            </span>
          ))}
        </Space>
      </SectionCard>
      <DataTable
        rowKey="fingerprint"
        columns={columns}
        data={rows}
        loading={loading}
        error={error}
        onRefresh={() => void load()}
        onSort={(key, order) => {
          if (key === 'totalCount' || !order)
            setFilters((current) => ({
              ...current,
              sort:
                order === 'descend' ? 'count_desc' : order === 'ascend' ? 'count_asc' : undefined,
            }));
        }}
        onRowClick={(row) => setSelected(row.fingerprint)}
        views={
          <Segmented<string>
            className="os-view-tabs"
            value={filters.status ?? 'all'}
            onChange={(value) =>
              setFilters((current) => ({
                ...current,
                status: value === 'all' ? undefined : (value as ClientLogIssue['status']),
              }))
            }
            options={[
              { value: 'all', label: '全部' },
              ...Object.entries(states).map(([value, label]) => ({ value, label })),
            ]}
          />
        }
        filters={
          <FacetFilter
            label="异常分类"
            value={categories}
            onChange={setCategories}
            options={Object.entries(kinds).map(([value, label]) => ({
              value,
              label,
            }))}
          />
        }
        chips={
          <FilterChips
            count={page?.nextCursor ? undefined : rows.length}
            chips={categories.map((value) => ({
              key: value,
              label: kinds[value],
              remove: () => setCategories(categories.filter((kind) => kind !== value)),
            }))}
            onClear={() => setCategories([])}
          />
        }
        exportCsv={{
          filename: '微伴客户端异常',
          fields: [
            { title: '分类', value: (row) => kinds[row.kind] },
            { title: '客户端', value: (row) => row.appKind },
            { title: '次数', value: (row) => row.totalCount },
            { title: '最近上报', value: (row) => formatDateTime(row.lastSeenAt) },
            { title: '状态', value: (row) => states[row.status] },
          ],
        }}
        emptyTitle={hasFilters ? '没有匹配的异常' : '暂无客户端异常'}
        emptyHint={hasFilters ? undefined : '收到新的客户端技术上报后会自动归类。'}
        emptyAction={
          hasFilters && (
            <Button
              onClick={() => {
                setFilters({ limit: 30 });
              }}
            >
              清空筛选
            </Button>
          )
        }
      />
      {page?.nextCursor && (
        <Button disabled={loading} onClick={() => void load(page.nextCursor!)}>
          加载更多
        </Button>
      )}
      {selected && (
        <IssueDrawer
          key={selected}
          fingerprint={selected}
          onClose={() => setSelected(undefined)}
          onChanged={(updated) => {
            if (!page || page.revision !== revision.current) {
              setRefreshIndex((value) => value + 1);
              return;
            }
            setPage((current) =>
              current?.revision === page.revision
                ? {
                    ...current,
                    items: current.items
                      .map((item) => (item.fingerprint === updated.fingerprint ? updated : item))
                      .filter((item) => !filters.status || item.status === filters.status),
                  }
                : current,
            );
          }}
        />
      )}
    </Page>
  );
}
export function IssueDrawer({
  fingerprint,
  onClose,
  onChanged,
}: {
  fingerprint: string;
  onClose: () => void;
  onChanged: (issue: ClientLogIssue) => void;
}) {
  const remote = useRemote(E.get, { params: { fingerprint }, networkOnly: true });
  const [saved, setSaved] = useState<ClientLogIssue>();
  const [status, setStatus] = useState<ClientLogIssue['status']>('open');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (remote.data) {
      setSaved(remote.data.issue);
      setStatus(remote.data.issue.status);
      setNote(remote.data.issue.note);
    }
  }, [remote.data]);
  async function save() {
    setBusy(true);
    setError('');
    try {
      const updated = await api.call(E.update, { params: { fingerprint }, body: { status, note } });
      setSaved(updated);
      setStatus(updated.status);
      setNote(updated.note);
      window.dispatchEvent(new Event('weiban-admin:client-issues-changed'));
      onChanged(updated);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const savedIssue = saved?.fingerprint === fingerprint ? saved : remote.data?.issue;
  return (
    <RecordDrawer
      open
      width={900}
      onClose={onClose}
      title={remote.data?.issue.title ?? '客户端问题'}
      loading={remote.loading}
    >
      {(remote.error || error) && <Alert type="error" message={error || remote.error} />}
      {remote.data && (
        <>
          <Space>
            <Select
              value={status}
              disabled={busy}
              options={Object.entries(states).map(([value, label]) => ({ value, label }))}
              onChange={setStatus}
            />
            <Button
              type="primary"
              loading={busy}
              disabled={status === savedIssue?.status && note.trim() === savedIssue.note}
              onClick={() => void save()}
            >
              保存
            </Button>
          </Space>
          <Input.TextArea
            aria-label="处理备注"
            disabled={busy}
            placeholder="处理备注"
            value={note}
            maxLength={1000}
            onChange={(e) => setNote(e.target.value)}
          />
          <SectionCard title="近 30 天次数">
            <Table
              rowKey="day"
              size="small"
              pagination={false}
              rowSelection={{ preserveSelectedRowKeys: false }}
              dataSource={remote.data.days}
              columns={[
                { title: '日期', dataIndex: 'day' },
                { title: '次数', dataIndex: 'count' },
                {
                  title: '趋势',
                  render: (_, day) => (
                    <meter
                      min={0}
                      max={Math.max(1, ...remote.data!.days.map((x) => x.count))}
                      value={day.count}
                    >
                      {day.count}
                    </meter>
                  ),
                },
              ]}
            />
          </SectionCard>
          <SectionCard title="最近 20 条样本">
            <RuntimeLogEvents events={remote.data.samples.map((s) => s.event)} />
          </SectionCard>
          <SectionCard title="受影响用户（最近 100 人）">
            <Space wrap>
              {remote.data.users.map((u) => (
                <Link key={u.userId} to={'/accounts?userId=' + u.userId + '&tab=runtime'}>
                  {userDisplayName(u.userId, { nickname: u.nickname, username: u.username })}
                </Link>
              ))}
            </Space>
          </SectionCard>
        </>
      )}
    </RecordDrawer>
  );
}
