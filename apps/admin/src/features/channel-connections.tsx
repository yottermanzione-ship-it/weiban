import { useState } from 'react';
import { Select } from 'antd';
import {
  AdminChannelEndpoints,
  type AdminChannelConnection,
  type AdminChannelStatus,
  type ChannelId,
} from '@weiban/contracts';
import { useRemote } from '../data/hooks.js';
import { formatDateTime } from '../ui/format.js';
import { Page, StatusTag, type StatusTone } from '../ui/page.js';
import { DataTable, type ProColumns } from '../ui/table.js';
import { UserIdentity, UserPicker, shortUserId } from './users/identity.js';

const channels: Record<ChannelId, string> = { wechat: '微信', weibo: '微博', qq: 'QQ' };
const states: Record<AdminChannelStatus, { label: string; tone: StatusTone }> = {
  bound: { label: '已绑定', tone: 'success' },
  issue: { label: '连接报错', tone: 'error' },
  pending: { label: '等待配对', tone: 'processing' },
  pairing_issue: { label: '待配对 · 连接报错', tone: 'warning' },
  expired: { label: '需更新配对码', tone: 'warning' },
  revoked: { label: '授权已失效', tone: 'error' },
  unbound: { label: '已解绑', tone: 'default' },
  paused: { label: '转接已暂停', tone: 'warning' },
};

const columns: ProColumns<AdminChannelConnection>[] = [
  {
    title: '用户',
    width: 210,
    render: (_, row) => (
      <UserIdentity userId={row.userId} label={row.user ?? undefined} deleted={!row.user} fit />
    ),
  },
  {
    title: '渠道',
    width: 115,
    render: (_, row) => (
      <div className="cell-main">
        <span className="cell-title">{channels[row.channel as ChannelId] ?? '其他渠道'}</span>
        <span className="cell-sub">
          {row.source === 'legacy' ? '原站转接' : row.source === 'native' ? '新版直连' : '来源未知'}
        </span>
      </div>
    ),
  },
  {
    title: '状态',
    width: 150,
    render: (_, row) => {
      const state = states[row.status as AdminChannelStatus];
      return (
        <div className="cell-main">
          <span>
            <StatusTag tone={state?.tone}>{state?.label ?? '未知状态'}</StatusTag>
          </span>
          {(row.status === 'bound' ||
            row.status === 'issue' ||
            row.status === 'pending' ||
            row.status === 'pairing_issue') &&
            (row.integration === 'not_integrated' || row.integration === 'not_configured') && (
              <span className="cell-sub">
                {row.integration === 'not_configured' ? '通道配置缺失' : '此账号的通道未开放'}
              </span>
            )}
        </div>
      );
    },
  },
  {
    title: '绑定角色',
    width: 150,
    render: (_, row) =>
      row.characterName ?? (row.characterId ? '角色 ' + shortUserId(row.characterId) : '—'),
  },
  { title: '最近通信', width: 170, render: (_, row) => formatDateTime(row.lastActivityAt) },
  { title: '最近检查 / 状态变化', width: 180, render: (_, row) => formatDateTime(row.lastCheckAt) },
  { title: '记录更新', width: 170, render: (_, row) => formatDateTime(row.updatedAt) },
];

export function ChannelConnectionsPage() {
  const [channel, setChannel] = useState<ChannelId>();
  const [status, setStatus] = useState<AdminChannelStatus>();
  const [userId, setUserId] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const { data, loading, error, refresh } = useRemote(AdminChannelEndpoints.list, {
    query: { channel, status, userId: userId || undefined, page, pageSize },
  });
  return (
    <Page
      title="渠道连接"
      desc="最近通信包括收发消息及 QQ 配对，原站转接只记录来信。微信记录最近轮询，微博和 QQ 记录最近一次连接检查或状态变化。"
    >
      <DataTable
        columns={columns}
        data={data?.items}
        rowKey={(row) => row.source + ':' + row.id}
        loading={loading}
        error={error}
        onRefresh={refresh}
        views={
          data &&
          (status
            ? `符合条件的连接记录 ${data.total} 条`
            : `已绑定用户 ${data.boundUsers} 人 · 绑定 ${data.boundConnections} 条 · 全部记录 ${data.total} 条`)
        }
        filters={
          <>
            <UserPicker
              value={userId}
              onChange={(value) => {
                setUserId(value);
                setPage(1);
              }}
            />
            <Select<ChannelId>
              aria-label="筛选渠道"
              placeholder="全部渠道"
              allowClear
              style={{ minWidth: 120 }}
              value={channel}
              options={Object.entries(channels).map(([value, label]) => ({ value, label }))}
              onChange={(value) => {
                setChannel(value);
                setPage(1);
              }}
            />
            <Select<AdminChannelStatus>
              aria-label="筛选连接状态"
              placeholder="全部状态"
              allowClear
              style={{ minWidth: 150 }}
              value={status}
              options={Object.entries(states).map(([value, item]) => ({
                value,
                label: item.label,
              }))}
              onChange={(value) => {
                setStatus(value);
                setPage(1);
              }}
            />
          </>
        }
        emptyTitle="没有符合条件的渠道连接"
        emptyHint="可以更换用户、渠道或状态再查看。"
        pagination={{
          current: page,
          pageSize,
          total: data?.total ?? 0,
          showSizeChanger: true,
          pageSizeOptions: [10, 25, 50, 100],
          showTotal: (total) => '共 ' + total + ' 条连接记录',
        }}
        onPageChange={(next, size) => {
          setPage(size === pageSize ? next : 1);
          setPageSize(size);
        }}
      />
    </Page>
  );
}
