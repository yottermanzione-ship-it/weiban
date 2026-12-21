import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  CharacterEndpoints,
  CharacterSupplementEndpoints,
  PersonaUpdateEndpoints,
  type UserSupplement,
} from '@weiban/contracts';
import { api } from '../data/client.js';
import { useUpdates } from '../data/updates.js';
import { friendlyError, requestErrorCode, useRemote } from '../data/use-remote.js';
import { AlertDialog, Dialog, showSnackbar, showToast } from './toast.js';
import { CountTextarea, SubPageLayer } from './edit-page.js';
import { NavBar } from './shell-kit.js';
import { SupplementSourceNote, VariantPublishLink } from './plaza.js';
import { useCharacterPersona } from './character-persona.js';
import { PersonaCard, personaHasBody } from './persona-card.js';

/*
 * 我的补充设定（CHR-09，import.md 第 3 节）。契约里补充设定是一段文字，这里按行拆成「一条一条」显示和编辑。
 * 自定义角色没有补充设定：导入资料确认后直接合并进人设。
 */

function splitLines(text: string) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

type Stored = UserSupplement | null;
type Draft = { index: number; text: string; base: Stored };
const writable = (data: Stored | undefined): data is Stored => data === null || !!data?.revision;
export function SupplementPage() {
  const { characterId = '' } = useParams();
  return <SupplementEditor key={api.ownerKey() + '|' + characterId} characterId={characterId} />;
}
function SupplementEditor({ characterId }: { characterId: string }) {
  const navigate = useNavigate();
  const profile = useRemote(CharacterEndpoints.getProfile, { params: { characterId } });
  const custom = profile.data?.kind === 'custom';
  const hasProfile = !!profile.data;
  const original = useCharacterPersona(characterId);
  const [data, setData] = useState<Stored>();
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [editing, setEditing] = useState<Draft | null>(null);
  const [confirmClear, setConfirmClear] = useState<UserSupplement | null>(null);
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(false);
  const [refreshing, setRefreshing] = useState(true);
  const [conflict, setConflict] = useState(false);
  const active = useRef(false),
    saving = useRef(false),
    sequence = useRef(0);
  const owner = api.ownerKey();
  const current = () => active.current && api.ownerKey() === owner;
  const retry = () => setRevision((n) => n + 1);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useUpdates((update) => {
    const change = update.data as { section?: string; characterId?: string } | undefined;
    if (
      update.type === 'data.changed' &&
      change?.section === 'supplement' &&
      change.characterId === characterId
    )
      retry();
  });
  useEffect(() => {
    if (custom || !hasProfile || pending) return;
    const read = ++sequence.current,
      controller = new AbortController();
    const live = () =>
      !controller.signal.aborted && api.ownerKey() === owner && read === sequence.current;
    setRefreshing(true);
    setLoadError('');
    void api
      .call(CharacterSupplementEndpoints.getSupplement, {
        params: { characterId },
        networkOnly: true,
        signal: controller.signal,
      })
      .then((value) => {
        if (live()) setData(value);
      })
      .catch((e) => {
        if (live()) setLoadError(friendlyError(e));
      })
      .finally(() => {
        if (live()) setRefreshing(false);
      });
    return () => controller.abort();
  }, [characterId, custom, owner, pending, hasProfile, revision]);
  const lines = splitLines(data?.text ?? '');
  const ready =
    !!profile.data &&
    !profile.error &&
    !custom &&
    !pending &&
    !refreshing &&
    !loadError &&
    writable(data);
  const changed =
    !!editing && (conflict || (writable(data) && editing.base?.revision !== data?.revision));
  const editingLines = splitLines(editing?.base?.text ?? '');
  const line = editing?.text.trim().replace(/\r?\n/g, ' ') ?? '';
  const nextLines =
    editing && editing.index >= 0
      ? editingLines.map((s, i) => (i === editing.index ? line : s))
      : [...editingLines, line];
  const excess = nextLines.join('\n').length - 5000;
  function open(index: number) {
    if (!ready || !writable(data)) return;
    setError('');
    setConflict(false);
    setEditing({ index, text: lines[index] ?? '', base: data });
  }
  async function save(
    base: Stored,
    next: string[],
    done: string | null = '已保存',
  ): Promise<Stored | undefined> {
    if (!current() || !writable(base) || saving.current) return;
    const text = next.join('\n');
    if (text.length > 5000) {
      setError('设定合计超过 5000 字，请减少 ' + (text.length - 5000) + ' 字。');
      return;
    }
    if (!text && !base) return;
    saving.current = true;
    sequence.current++;
    setPending(true);
    setError('');
    try {
      let result: Stored = null;
      if (!text && base?.revision) {
        await api.call(CharacterSupplementEndpoints.deleteSupplement, {
          params: { characterId },
          query: { expectedRevision: base.revision },
        });
      } else {
        result = await api.call(CharacterSupplementEndpoints.putSupplement, {
          params: { characterId },
          body: { text, expectedRevision: base?.revision ?? null },
        });
      }
      if (!current()) return;
      setData(result);
      setEditing(null);
      setConfirmClear(null);
      setConflict(false);
      if (done) showToast(done);
      return result;
    } catch (e) {
      if (!current()) return;
      const stale = requestErrorCode(e) === 'conflict';
      setConflict(stale);
      setConfirmClear(null);
      setError(stale ? '设定已在其他地方修改，请核对最新内容。' : friendlyError(e));
      return;
    } finally {
      saving.current = false;
      if (current()) {
        setPending(false);
        retry();
      }
    }
  }
  async function removeLine(draft: Draft) {
    const before = splitLines(draft.base?.text ?? '');
    const result = await save(
      draft.base,
      before.filter((_, i) => i !== draft.index),
      null,
    );
    if (result === undefined || !current()) return;
    showSnackbar({
      text: '已删除这条设定',
      onAction: () => {
        if (current() && !saving.current) void save(result, before, '已恢复');
      },
    });
  }
  const conflictOf = (s: string) => data?.conflicts.find((c) => s.includes(c.supplementValue));
  const failure =
    profile.error ||
    loadError ||
    (!refreshing && !custom && data !== undefined && !writable(data)
      ? '服务暂未支持安全编辑，请刷新后再试。'
      : '');
  return (
    <main className="supplement-page">
      <NavBar
        title="我的补充设定"
        fallback={`/characters/${characterId}`}
        onBack={() => navigate(-1)}
      />
      {profile.data?.name && <h2 className="supplement-owner">{profile.data.name}</h2>}
      {custom && <p className="hint">导入的资料会合并进 TA 的人设。</p>}
      {!custom && !failure && data === undefined && (
        <span className="spinner" role="status" aria-label="正在读取补充设定" />
      )}
      {!custom && data !== undefined && (
        <>
          {lines.length ? (
            <>
              <h2 className="section-label">已添加的设定</h2>
              <div className="panel rows">
                {lines.map((s, i) => (
                  <button
                    key={i + '-' + s}
                    className="row-button"
                    disabled={!ready}
                    onClick={() => open(i)}
                  >
                    <span className="overview-name">
                      {s}
                      {conflictOf(s) && <small className="hint">与公开资料冲突，不生效</small>}
                    </span>
                  </button>
                ))}
              </div>
            </>
          ) : (
            <p className="hint">还没有补充设定</p>
          )}
          {data?.plazaSource && <SupplementSourceNote characterId={characterId} />}
        </>
      )}
      {!editing && error && <p role="alert">{error}</p>}
      {(custom || ready || !!data) && !failure && (
        <div className="button-row">
          {(custom || ready) && (
            <Link
              className="button tonal"
              to={`/imports/new?kind=supplement&characterId=${characterId}`}
            >
              导入资料
            </Link>
          )}
          {!custom && (
            <button disabled={!ready} onClick={() => open(-1)}>
              手写一条
            </button>
          )}
        </div>
      )}
      {ready && lines.length > 0 && <VariantPublishLink characterId={characterId} />}
      {!custom && original.source && personaHasBody(original.source) && (
        <>
          <h2 className="section-label">TA 的原设定</h2>
          <PersonaCard source={original.source} hideHead />
        </>
      )}
      {ready && data && lines.length > 0 && (
        <button className="danger danger-row" onClick={() => setConfirmClear(data)}>
          删除全部补充设定
        </button>
      )}
      {!editing && failure && (
        <div className="state-retry">
          <p role="alert">{failure}</p>
          <button className="primary" onClick={profile.error ? profile.refresh : retry}>
            重新加载
          </button>
        </div>
      )}
      {editing && (
        <SubPageLayer
          title={editing.index < 0 ? '手写一条' : '编辑设定'}
          pending={pending}
          canSave={
            !!ready &&
            !changed &&
            !!line &&
            excess <= 0 &&
            (editing.index < 0 || line !== editingLines[editing.index])
          }
          onCancel={() => {
            if (!pending) {
              setEditing(null);
              setConflict(false);
              setError('');
            }
          }}
          onSave={() => {
            if (ready && !changed && line && excess <= 0) void save(editing.base, nextLines);
          }}
        >
          <CountTextarea
            label={editing.index < 0 ? '手写一条' : '编辑设定'}
            value={editing.text}
            maxLength={5000}
            allowOverflow
            disabled={pending}
            onChange={(text) => setEditing({ ...editing, text })}
          />
          {excess > 0 && <p role="alert">合计超过 5000 字，请减少 {excess} 字。</p>}
          {(error || failure) && <p role="alert">{failure || error}</p>}
          {failure && (
            <button type="button" onClick={profile.error ? profile.refresh : retry}>
              重新加载
            </button>
          )}
          {changed && ready && writable(data) && (
            <div className="supplement-conflict">
              <h2 className="section-label">最新设定</h2>
              <p className="pre-wrap">{data?.text || '其他设备已清空设定'}</p>
              <button
                type="button"
                className="text-button"
                disabled={!line}
                onClick={() => {
                  setEditing({ ...editing, base: data, index: -1 });
                  setConflict(false);
                  setError('');
                }}
              >
                保留最新内容，把我的输入另加一条
              </button>
            </div>
          )}
          {editing.index >= 0 && !changed && (
            <button
              type="button"
              disabled={!ready}
              className="danger danger-row subpage-danger"
              onClick={() => void removeLine(editing)}
            >
              删除这条设定
            </button>
          )}
        </SubPageLayer>
      )}
      {confirmClear && (
        <AlertDialog
          title="删除全部补充设定？"
          message={<p className="hint">删除后，TA 会回到原本的设定。</p>}
          confirmLabel="删除全部"
          pending={pending}
          onCancel={() => {
            if (!pending) setConfirmClear(null);
          }}
          onConfirm={() => {
            if (ready) void save(confirmClear, []);
          }}
        />
      )}
    </main>
  );
}

/** 资料页「资料已更新 ●」（CHR-10），点开显示更新摘要，看过后消失。 */
export function PersonaUpdateBadge({ characterId }: { characterId: string }) {
  const updates = useRemote(PersonaUpdateEndpoints.listPersonaUpdates, {
    params: { characterId },
    networkOnly: true,
  });
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(false);
  if (!updates.data || updates.data.unseenCount === 0 || seen) return null;
  return (
    <>
      <button
        className="text-button persona-update"
        onClick={() => {
          setOpen(true);
          void api
            .call(PersonaUpdateEndpoints.markPersonaUpdatesSeen, { params: { characterId } })
            .catch(() => {});
        }}
      >
        资料已更新 <span className="red-dot" aria-hidden />
      </button>
      {open && (
        <Dialog
          title="资料已更新"
          actions={[
            {
              label: '知道了',
              tone: 'primary',
              onClick: () => {
                setOpen(false);
                setSeen(true);
              },
            },
          ]}
        >
          {updates.data.items.slice(0, updates.data.unseenCount || 3).map((note) => (
            <p key={note.personaVersion}>
              {note.summary}
              <small className="hint">
                {' '}
                {new Date(note.publishedAt).toLocaleDateString('zh-CN')}
              </small>
            </p>
          ))}
        </Dialog>
      )}
    </>
  );
}
