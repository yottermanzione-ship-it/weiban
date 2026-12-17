import { useEffect, useState } from 'react';
import { Alert, AutoComplete, Button, Collapse, Tag } from 'antd';
import dayjs from 'dayjs';
import { ModelAccessAdminEndpoints, type LeaderboardSnapshotStatus } from '@weiban/contracts';
import { api } from '../../data/client.js';
import { errorText, useRemote } from '../../data/hooks.js';
import { SectionCard, useToast } from '../../ui/page.js';

const fmt = (iso: string) => dayjs(iso).format('YYYY-MM-DD HH:mm');

export function LeaderboardSourceCard() {
  const remote = useRemote(ModelAccessAdminEndpoints.getLeaderboardStatus);
  const [status, setStatus] = useState<LeaderboardSnapshotStatus | null>(null);
  const current = status ?? remote.data;

  return (
    <SectionCard title="参榜模型" desc="每六小时同步 Arena 官方数据">
      {remote.error && <Alert type="error" showIcon message={remote.error} />}
      {current && <SnapshotStatus status={current} onStatus={setStatus} />}
    </SectionCard>
  );
}

function SnapshotStatus({
  status,
  onStatus,
}: {
  status: LeaderboardSnapshotStatus;
  onStatus: (next: LeaderboardSnapshotStatus) => void;
}) {
  return (
    <div className="leaderboard-status">
      <div>
        <strong>榜单版本 </strong>
        {status.snapshot ? (
          <span>
            {status.snapshot.method === 'fetch'
              ? `官方发布日期 ${status.snapshot.publishedAt ?? '未知'} · 抓取于`
              : '历史手工导入于'}{' '}
            {fmt(status.snapshot.fetchedAt)}（{status.snapshot.entries} 条）
          </span>
        ) : (
          <span>还没有有效榜单数据（用户端显示暂无排名）</span>
        )}
      </div>
      {status.source && (
        <a href={status.source.url} target="_blank" rel="noreferrer">
          {status.source.label} 榜单
        </a>
      )}
      {!status.lastError && status.lastAttemptAt && status.snapshot?.method === 'fetch' && (
        <div className="cell-sub">
          {status.lastOutcome === 'updated'
            ? '最近一次同步已更新'
            : status.lastOutcome === 'unchanged'
              ? '官方榜单未变'
              : '最近一次成功核验'}{' '}
          {fmt(status.lastAttemptAt)}
        </div>
      )}
      {status.lastError && (
        <Alert
          type="warning"
          showIcon
          style={{ margin: '8px 0' }}
          message={`最近一次同步失败${status.lastAttemptAt ? `（${fmt(status.lastAttemptAt)}）` : ''}：${status.lastError}`}
          description={status.snapshot ? '用户端继续使用最后有效榜单。' : '等待下次定时同步。'}
        />
      )}
      <Collapse
        ghost
        defaultActiveKey={['match']}
        size="small"
        items={[
          {
            key: 'match',
            label: status.snapshot
              ? `文本聊天模型 · 已匹配 ${status.matched.length} · 待匹配 ${status.unmatched.length}`
              : `等待榜单数据 · ${status.eligibleCount ?? 0} 个文本聊天模型`,
            children: (
              <div className="leaderboard-match">
                {status.matched.map((m) => (
                  <Tag key={m.modelKey} color="green">
                    {m.relativeRank}. {m.displayName}（原榜第 {m.rank} 名 · {m.arenaModelName}）
                  </Tag>
                ))}
                {status.unmatched.length > 0 && (
                  <div className="leaderboard-unmatched">
                    <div className="field-help" style={{ marginBottom: 6 }}>
                      以下文本模型需要核对名称。可选择候选或填写 Arena 使用的名称。
                    </div>
                    {status.unmatched.map((m) => (
                      <UnmatchedRow key={m.modelKey} item={m} onStatus={onStatus} />
                    ))}
                  </div>
                )}
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}

function UnmatchedRow({
  item,
  onStatus,
}: {
  item: LeaderboardSnapshotStatus['unmatched'][number];
  onStatus: (next: LeaderboardSnapshotStatus) => void;
}) {
  const toast = useToast();
  const [value, setValue] = useState(item.arenaModelName ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => setValue(item.arenaModelName ?? ''), [item.arenaModelName]);
  const options = (item.suggestions ?? []).map((s) => ({
    value: s.name,
    label: `${s.name}（原榜第 ${s.rank} 名 · 相似 ${Math.round(s.score * 100)}%）`,
  }));
  async function save(next: string | null) {
    setSaving(true);
    setError('');
    try {
      const status = await api.call(ModelAccessAdminEndpoints.updateArenaName, {
        params: { modelKey: item.modelKey },
        body: { arenaModelName: next },
      });
      onStatus(status);
      toast.success(next ? '已保存榜单匹配' : '已改为自动匹配');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <div
      style={{
        display: 'flex',
        gap: 8,
        alignItems: 'center',
        flexWrap: 'wrap',
        marginBottom: 8,
      }}
    >
      <span className="leaderboard-model-name">{item.displayName}</span>
      <AutoComplete
        value={value}
        options={options}
        filterOption={(input, option) =>
          option?.value.toLowerCase().includes(input.toLowerCase()) ?? false
        }
        onChange={(v) => setValue(v ?? '')}
        aria-label="榜单模型名"
        placeholder="输入或选择榜单上的模型名"
        style={{ width: 'min(360px, 100%)' }}
        allowClear
      />
      <Button
        type="primary"
        size="small"
        loading={saving}
        onClick={() => void save(value.trim() || null)}
      >
        保存匹配
      </Button>
      {item.arenaModelName && (
        <Button size="small" disabled={saving} onClick={() => void save(null)}>
          恢复自动
        </Button>
      )}
      {error && <span style={{ color: '#cf1322' }}>{error}</span>}
    </div>
  );
}
