import { useRef, useState } from 'react';
import { Alert, AutoComplete, Button, Collapse, Tag } from 'antd';
import dayjs from 'dayjs';
import { ModelAccessAdminEndpoints, type LeaderboardSnapshotStatus } from '@weiban/contracts';
import { api } from '../../data/client.js';
import { errorText } from '../../data/hooks.js';
import { useVisibleRefresh } from '../../app/use-visible-refresh.js';
import { SectionCard, useToast } from '../../ui/page.js';

const fmt = (iso: string) => dayjs(iso).format('YYYY-MM-DD HH:mm');

type UnmatchedModel = LeaderboardSnapshotStatus['unmatched'][number];
type MatchDrafts = Record<string, { item: UnmatchedModel; value: string }>;

export function LeaderboardSourceCard() {
  const [status, setStatus] = useState<LeaderboardSnapshotStatus>();
  const [error, setError] = useState('');
  const [drafts, setDrafts] = useState<MatchDrafts>({});
  const revision = useRef(0);
  const activeWrites = useRef(0);
  const savedDrafts = useRef(new Map<string, MatchDrafts[string]>());
  const refresh = useVisibleRefresh(null, async (signal) => {
    if (activeWrites.current) return;
    const requestedAt = revision.current;
    const isCurrent = () => !signal.aborted && requestedAt === revision.current;
    try {
      const next = await api.call(ModelAccessAdminEndpoints.getLeaderboardStatus, { signal });
      if (isCurrent()) {
        setStatus(next);
        setError('');
        if (savedDrafts.current.size) {
          const saved = savedDrafts.current;
          savedDrafts.current = new Map();
          setDrafts((current) => {
            const pending = { ...current };
            for (const [key, draft] of saved) if (pending[key] === draft) delete pending[key];
            return pending;
          });
        }
      }
    } catch (e) {
      if (isCurrent()) setError(errorText(e));
    }
  });

  function editDraft(item: UnmatchedModel, value: string) {
    setDrafts((current) => ({ ...current, [item.modelKey]: { item, value } }));
  }

  async function saveMatch(item: UnmatchedModel, arenaModelName: string | null) {
    const draft = drafts[item.modelKey];
    revision.current++;
    activeWrites.current++;
    try {
      await api.call(ModelAccessAdminEndpoints.updateArenaName, {
        params: { modelKey: item.modelKey },
        body: { arenaModelName },
      });
      if (draft) savedDrafts.current.set(item.modelKey, draft);
    } finally {
      revision.current++;
      if (--activeWrites.current === 0) refresh();
    }
  }

  return (
    <SectionCard title="参榜模型" desc="每六小时同步 Arena 官方数据">
      {error && <Alert type="error" showIcon message={error} />}
      {status && (
        <SnapshotStatus status={status} drafts={drafts} onEdit={editDraft} onSave={saveMatch} />
      )}
    </SectionCard>
  );
}

function SnapshotStatus({
  status,
  drafts,
  onEdit,
  onSave,
}: {
  status: LeaderboardSnapshotStatus;
  drafts: MatchDrafts;
  onEdit: (item: UnmatchedModel, value: string) => void;
  onSave: (item: UnmatchedModel, value: string | null) => Promise<void>;
}) {
  const editable = new Map(status.unmatched.map((item) => [item.modelKey, item]));
  // A sync can move an edited model into the matched list. Keep its draft until the operator saves it.
  for (const { item } of Object.values(drafts)) {
    if (!editable.has(item.modelKey)) editable.set(item.modelKey, item);
  }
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
                {editable.size > 0 && (
                  <div className="leaderboard-unmatched">
                    <div className="field-help" style={{ marginBottom: 6 }}>
                      以下文本模型需要核对名称。可选择候选或填写 Arena 使用的名称。
                    </div>
                    {[...editable.values()].map((item) => (
                      <UnmatchedRow
                        key={item.modelKey}
                        item={item}
                        value={drafts[item.modelKey]?.value ?? item.arenaModelName ?? ''}
                        onEdit={onEdit}
                        onSave={onSave}
                      />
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
  value,
  onEdit,
  onSave,
}: {
  item: UnmatchedModel;
  value: string;
  onEdit: (item: UnmatchedModel, value: string) => void;
  onSave: (item: UnmatchedModel, value: string | null) => Promise<void>;
}) {
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const options = (item.suggestions ?? []).map((s) => ({
    value: s.name,
    label: `${s.name}（原榜第 ${s.rank} 名 · 相似 ${Math.round(s.score * 100)}%）`,
  }));
  async function save(next: string | null) {
    setSaving(true);
    setError('');
    try {
      await onSave(item, next);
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
        onChange={(v) => onEdit(item, v ?? '')}
        disabled={saving}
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
