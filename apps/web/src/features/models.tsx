import { useRef, useState, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { OldIcon } from './old-icons.js';
import { ApiFailure } from '@weiban/client-core';
import { GroupHeader, MenuGroup, MenuRow, NavBar, TextTabs } from './shell-kit.js';
import { formatPoints, multiplierText } from './points.js';
import { showToast } from './toast.js';
import { FreeChatChoice, useFreeChat, useFreeChatReplacement } from './free-chat.js';
import { SelectionHelp } from './selection-help.js';
import { ModelAccessEndpoints, type ModelInfo, type ModelScenario } from '@weiban/contracts';
import { api } from '../data/client.js';
import { useRemote, friendlyError } from '../data/use-remote.js';
import { useChat } from '../app/chat.js';
import { useCharacterNames } from '../data/character-names.js';
import { CharacterAvatar } from './character-avatar.js';
import { MODEL_UNAVAILABLE_SHORT } from './model-unavailable.js';

/** 模型名后的「暂不可用」小标签（3.25：不写具体原因，原因只给后台看）。 */
function UnavailableTag() {
  return <span className="tag-unavailable">{MODEL_UNAVAILABLE_SHORT}</span>;
}

/**
 * 3.22：每个场景单独选模型（不做多模态「直接听语音 / 直接生成」）。
 * 3.24 去掉「图片识别」：你发的图片直接交给文本聊天（私密模式下交给私密模式）的模型看。
 */
export const SCENARIOS: Array<{ key: ModelScenario; label: string; hint: string }> = [
  {
    key: 'chat',
    label: '文本聊天',
    hint: '用于私聊、群聊、看图和整理记忆。',
  },
  { key: 'voice_message', label: '语音消息', hint: '生成角色发来的语音。' },
  { key: 'speech_recognition', label: '语音识别', hint: '将语音消息和通话中的声音转成文字。' },
  { key: 'voice_call', label: '语音通话', hint: '用于角色在通话中回复你。' },
];
const TEXT_SCENARIOS: readonly ModelScenario[] = ['chat', 'voice_call', 'private'];

function discountText(rate: number) {
  const tenth = Math.round(rate * 100) / 10;
  return `限时 ${Number.isInteger(tenth) ? tenth.toFixed(0) : tenth.toFixed(1)} 折`;
}

/**
 * 批 V：「语音通话」选项的通话方式。级联 = 识别 → 文字模型 → 合成三段；实时 / Omni = 一个端到端模型直接听和说。
 * 标签由后台登记（pipeline:call / pipeline:rt），Omni 按模型名区分。
 */
export function callModeLabel(
  model: Partial<Pick<ModelInfo, 'tags' | 'modelKey' | 'displayName'>>,
): '级联' | '实时' | 'Omni' | null {
  const tags = model.tags ?? [];
  if (tags.includes('pipeline:call')) return '级联';
  if (!tags.includes('pipeline:rt')) return null;
  return /omni/i.test(`${model.modelKey ?? ''} ${model.displayName ?? ''}`) ? 'Omni' : '实时';
}

/**
 * 模型行副标题（10-20 统一格式）：「消耗倍率 ×1.1 · 约每条 5.35 积分」；
 * 3.22 限时折扣：「消耗倍率 ~~×1.0~~ ×0.5 · 限时 5 折 · 约每条 …」（约每条已是折后数）。
 * scenario 传了时按该场景「约每次」估算（语音消息约 100 字、语音识别约 15 秒、发照片 1 张）。
 */
export function ModelPriceLine({
  model,
  scenario,
  compact = false,
}: {
  model: Pick<
    ModelInfo,
    | 'pointsPerReply'
    | 'pointsPerMinute'
    | 'displayMultiplier'
    | 'discount'
    | 'pointsPerUse'
    | 'pointsPerReplyBasis'
  > &
    Partial<Pick<ModelInfo, 'scenarios' | 'tags' | 'modelKey' | 'displayName'>>;
  scenario?: ModelScenario;
  compact?: boolean;
}) {
  const callPrice =
    scenario === 'voice_call' ||
    (!scenario && model.scenarios?.includes('voice_call') && !model.scenarios.includes('chat'));
  if (callPrice)
    return (
      <>
        {callModeLabel(model) && `${callModeLabel(model)} · `}
        {model.pointsPerMinute != null
          ? `约每分钟 ${formatPoints(model.pointsPerMinute)} 积分`
          : '分钟价格待估算'}
      </>
    );
  // 没指定场景的非文字模型（语音、图片）：按它的第一个场景显示「约每次」。
  scenario ??=
    model.pointsPerReply == null
      ? (model.scenarios?.find((s) => model.pointsPerUse?.[s as ModelScenario] != null) as
          ModelScenario | undefined)
      : undefined;
  const text = !scenario || TEXT_SCENARIOS.includes(scenario);
  const per = scenario
    ? (model.pointsPerUse?.[scenario] ?? (text ? model.pointsPerReply : null))
    : model.pointsPerReply;
  const parts: ReactNode[] = [];
  const m = multiplierText(model);
  const d = model.discount;
  if (m && d && model.displayMultiplier != null) {
    parts.push(
      <span key="m">
        消耗倍率 <s className="price-was">{m}</s>{' '}
        {multiplierText({ displayMultiplier: model.displayMultiplier * d.rate })}
      </span>,
    );
  } else if (m && (!compact || model.displayMultiplier !== 1 || per == null))
    parts.push(<span key="m">消耗倍率 {m}</span>);
  if (d)
    parts.push(
      <span key="d" className="price-discount">
        {discountText(d.rate)}
      </span>,
    );
  if (per != null)
    parts.push(
      <span key="p">
        {compact
          ? `约 ${formatPoints(per)} 积分/条`
          : `约每${text ? '条' : '次'} ${formatPoints(per)} 积分`}
      </span>,
    );
  if (!parts.length) return compact ? <>价格待估算</> : <>—</>;
  return (
    <>
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && ' · '}
          {p}
        </span>
      ))}
    </>
  );
}

function Tick() {
  return <OldIcon name="wechat/check" size={22} className="ink-brand" />;
}

const nameOf = (models: ModelInfo[] | undefined, key: string | null | undefined) =>
  key ? (models?.find((m) => m.modelKey === key)?.displayName ?? key.split('/').pop()) : null;

function ReadError({ message, retry }: { message: string; retry(): void }) {
  return (
    <div className="notice-bar">
      <span role="alert">{message}</span>
      <button className="notice-bar-action" type="button" onClick={retry}>
        重新加载
      </button>
    </div>
  );
}

function choiceUnavailable(e: unknown) {
  return (
    e instanceof ApiFailure &&
    ['model_unavailable', 'model_not_allowed', 'policy_denied', 'not_found'].includes(e.code)
  );
}

// ---------- 设置 › 模型配置 ----------

/** 设置 › 模型配置（原「我的模型」）：按场景 / 按角色两种视图。 */
export function ModelsPage() {
  const [view, setView] = useState<'scenario' | 'character'>('scenario');
  const free = useFreeChat();
  return (
    <main className="model-directory">
      <NavBar title="模型配置" fallback="/services" />
      <FreeChatChoice remote={free} />
      <TextTabs<'scenario' | 'character'>
        items={[
          { value: 'scenario', label: '按场景' },
          { value: 'character', label: '按角色' },
        ]}
        value={view}
        onChange={setView}
      />
      {view === 'scenario' ? (
        <ScenarioView freeSelected={free.data?.selected === true} />
      ) : (
        <CharacterView />
      )}
    </main>
  );
}

function ScenarioView({ freeSelected }: { freeSelected: boolean }) {
  const config = useRemote(ModelAccessEndpoints.getScenarioConfig, { networkOnly: true });
  const models = useRemote(ModelAccessEndpoints.listModels, { networkOnly: true });
  const [pending, setPending] = useState(false);
  const rows = config.data?.scenarios ?? [];
  const canRecommend = rows.some(
    (r) =>
      SCENARIOS.some((s) => s.key === r.scenario) &&
      r.scenario !== 'private' &&
      !r.selection &&
      r.recommendedModelKey,
  );
  async function recommend() {
    setPending(true);
    try {
      const result = await api.call(ModelAccessEndpoints.applyRecommendedScenarios, { body: {} });
      config.reconcile(() => result);
    } catch (e) {
      showToast(friendlyError(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      {!freeSelected && config.data?.needsSetup && (
        <p className="notice-bar">还没选「文本聊天」模型，选好后才能和角色聊天</p>
      )}
      <MenuGroup>
        {SCENARIOS.map((s) => {
          const row = rows.find((r) => r.scenario === s.key);
          const chosen = nameOf(models.data?.items, row?.selection?.modelKey);
          return (
            <MenuRow
              key={s.key}
              to={`/models/scenario/${s.key}`}
              label={s.label}
              value={
                s.key === 'chat' && freeSelected ? (
                  'V1 Free'
                ) : !config.data ? (
                  config.error ? (
                    '暂时无法读取'
                  ) : (
                    '正在读取…'
                  )
                ) : chosen ? (
                  row?.selection?.available === false ? (
                    <span className="ink-danger">
                      {chosen}（{MODEL_UNAVAILABLE_SHORT}）
                    </span>
                  ) : (
                    chosen
                  )
                ) : (
                  <span className="ink-muted">未配置</span>
                )
              }
            />
          );
        })}
      </MenuGroup>
      {canRecommend && (
        <div className="action-footer">
          <button
            type="button"
            className="primary"
            disabled={pending}
            onClick={() => void recommend()}
          >
            为未选场景推荐模型
          </button>
        </div>
      )}
      {(config.error || models.error) && (
        <ReadError
          message={config.error || models.error}
          retry={() => {
            config.refresh();
            models.refresh();
          }}
        />
      )}
    </>
  );
}

function CharacterView() {
  const { state } = useChat();
  const contacts = state.contacts.filter((c) => c.status === 'active');
  const names = useCharacterNames(contacts.map((c) => c.characterId));
  return (
    <>
      <GroupHeader>选择角色</GroupHeader>
      <MenuGroup>
        {contacts.map((c) => (
          <MenuRow
            key={c.characterId}
            to={`/characters/${c.characterId}/model`}
            leading={<CharacterAvatar id={c.characterId} size={36} />}
            label={c.remark || names[c.characterId] || '角色'}
          />
        ))}
      </MenuGroup>
      {state.initialized && contacts.length === 0 && <p className="empty">还没有添加角色</p>}
    </>
  );
}

// ---------- 某个场景选模型 ----------

/** 模型配置 › 某个场景：只列后台标注可用于该场景的模型。文本聊天保留排行榜 / 热门榜。 */
export function ScenarioModelPage() {
  const { scenario = 'chat' } = useParams() as { scenario?: ModelScenario };
  if (scenario === 'private' || !SCENARIOS.some((entry) => entry.key === scenario))
    return (
      <main>
        <NavBar title="私密模式" fallback="/models" />
        <p className="empty">私密模式使用平台统一配置的模型，不能自行选择。</p>
      </main>
    );
  return <ScenarioModelPicker key={api.ownerKey() + '|' + scenario} scenario={scenario} />;
}

function ScenarioModelPicker({ scenario }: { scenario: ModelScenario }) {
  const free = useFreeChat(undefined, scenario === 'chat');
  const conversion = useFreeChatReplacement(free);
  const meta = SCENARIOS.find((s) => s.key === scenario) ?? SCENARIOS[0]!;
  const models = useRemote(ModelAccessEndpoints.listModels, {
    query: { scenario: meta.key },
    networkOnly: true,
  });
  const config = useRemote(ModelAccessEndpoints.getScenarioConfig, { networkOnly: true });
  const info = useRemote(
    ModelAccessEndpoints.getLeaderboardInfo,
    { networkOnly: true },
    meta.key === 'chat',
  );
  const [tab, setTab] = useState<'rank' | 'popular'>('rank');
  const [failed, setFailed] = useState<{ key: string; message: string; blocked?: boolean } | null>(
    null,
  );
  const [receipt, setReceipt] = useState<{ requested: string; matched: boolean } | null>(null);
  const saving = useRef(false);
  const [pending, setPending] = useState(false);
  const row = config.data?.scenarios.find((r) => r.scenario === meta.key);
  const current = row?.selection?.modelKey ?? '';
  const mismatch = !!receipt && (!receipt.matched || current !== receipt.requested);
  const refresh = () => {
    setReceipt(null);
    setFailed(null);
    config.refresh();
    models.refresh();
    info.refresh();
  };
  const recommended = row?.recommendedModelKey ?? null;
  const visible = models.data?.items.filter((m) => !m.capabilities.includes('adult_content')) ?? [];
  // 按现行展示权限过滤后再次连续编号，不能因隐藏模型留下名次空档。
  const rankIndex = new Map(
    [...visible]
      .filter((m) => m.leaderboardRank != null)
      .sort((a, b) => a.leaderboardRank! - b.leaderboardRank!)
      .map((m, i) => [m.modelKey, i + 1]),
  );
  const previousIndex = new Map(
    [...visible]
      .filter((m) => m.leaderboardRank != null && m.leaderboardChange != null)
      .sort(
        (a, b) =>
          a.leaderboardRank! + a.leaderboardChange! - (b.leaderboardRank! + b.leaderboardChange!),
      )
      .map((m, i) => [m.modelKey, i + 1]),
  );
  const all = visible.map((m) => ({
    ...m,
    leaderboardRank: rankIndex.get(m.modelKey) ?? null,
    leaderboardChange:
      rankIndex.has(m.modelKey) && previousIndex.has(m.modelKey)
        ? previousIndex.get(m.modelKey)! - rankIndex.get(m.modelKey)!
        : null,
  }));
  // 热门榜使用服务端近七天有效聊天顺序；未返回的模型继续显示在后面。
  const hotIndex = new Map(info.data?.hotOrder?.map((key, i) => [key, i]));
  const ranked = [...all].sort((a, b) => {
    if (tab === 'rank' && (a.leaderboardRank == null) !== (b.leaderboardRank == null))
      return a.leaderboardRank == null ? 1 : -1;
    const difference =
      tab === 'rank'
        ? (a.leaderboardRank ?? Infinity) - (b.leaderboardRank ?? Infinity)
        : (hotIndex.get(a.modelKey) ?? Infinity) - (hotIndex.get(b.modelKey) ?? Infinity);
    // 两边都不在 hotOrder 时差值是 NaN（假值），同样落到按名称排。
    return (
      difference ||
      (tab === 'popular' && info.data?.hotOrder
        ? a.modelKey.localeCompare(b.modelKey)
        : a.displayName.localeCompare(b.displayName))
    );
  });
  const positions = new Map(ranked.map((m, i) => [m.modelKey, i + 1]));
  async function choose(key: string | null) {
    if (
      pending ||
      saving.current ||
      models.error ||
      !config.data ||
      (!conversion.active && (key ?? '') === current) ||
      (failed?.blocked && failed.key === key)
    )
      return;
    const owner = api.ownerKey();
    saving.current = true;
    setReceipt(null);
    setFailed(null);
    setPending(true);
    try {
      const result = await api.call(ModelAccessEndpoints.updateScenarioConfig, {
        body: {
          selections: { [meta.key]: key ? { modelKey: key } : null },
          ...(meta.key === 'chat' && conversion.active ? { replaceFreeChat: true } : {}),
        },
      });
      if (api.ownerKey() !== owner) return;
      if (meta.key === 'chat') free.refresh();
      const actual = result.scenarios.find((r) => r.scenario === meta.key);
      setReceipt({
        requested: key ?? '',
        matched: !!actual && (actual.selection?.modelKey ?? '') === (key ?? ''),
      });
      config.reconcile(() => result);
    } catch (e) {
      if (api.ownerKey() !== owner) return;
      const blocked = choiceUnavailable(e);
      setFailed({
        key: key ?? '',
        message: blocked ? '模型已不可用，请重新加载' : friendlyError(e),
        blocked,
      });
      if (e instanceof ApiFailure && e.outcomeUnknown) config.refresh();
    } finally {
      saving.current = false;
      setPending(false);
    }
  }
  const modelRow = (model: ModelInfo, rank?: number, onBoard = false) => {
    const selected = !conversion.active && current === model.modelKey;
    const label = (
      <>
        <span className="model-title" title={model.displayName}>
          {model.displayName}
        </span>
        {model.modelKey === recommended && <span className="tag-recommend">推荐</span>}
        {!model.available && <UnavailableTag />}
      </>
    );
    const disabled =
      pending ||
      !config.data ||
      !!models.error ||
      !model.available ||
      !!(failed?.blocked && failed.key === model.modelKey);
    if (!onBoard)
      return (
        <MenuRow
          key={model.modelKey}
          label={label}
          subtitle={<ModelPriceLine model={model} scenario={meta.key} />}
          chevron={false}
          disabled={disabled}
          right={selected ? <Tick /> : undefined}
          onClick={() => conversion.select(() => void choose(model.modelKey))}
        />
      );
    const change = tab === 'rank' && rank != null ? model.leaderboardChange : null;
    return (
      <button
        type="button"
        className="menu-row rank-row"
        key={model.modelKey}
        disabled={disabled}
        aria-pressed={selected}
        onClick={() => conversion.select(() => void choose(model.modelKey))}
      >
        <span className="rank-position">
          {rank != null && <span className="rank-no">{rank}</span>}
        </span>
        <span className="rank-content">
          <span className="rank-name">{label}</span>
          <span className="rank-summary">
            {model.vendorName && `${model.vendorName} · `}
            <ModelPriceLine model={model} scenario={meta.key} compact />
            {tab === 'rank' && rank == null && ' · 暂无排名'}
            {!!change && ` · ${change > 0 ? '↑' : '↓'}${Math.abs(change)}`}
          </span>
          {failed?.key === model.modelKey && (
            <span className="ink-danger rank-summary" role="alert">
              {failed.message}
            </span>
          )}
        </span>
        {selected && <Tick />}
      </button>
    );
  };
  return (
    <main className={meta.key === 'chat' ? 'model-ranking' : 'model-choices'}>
      <NavBar
        title={meta.label}
        fallback="/models"
        right={
          meta.key === 'chat' && (
            <SelectionHelp title="榜单说明">
              <p>{meta.hint}切换模型后，下次回复生效。</p>
              <p>模型排行榜参考 Arena 的文本聊天排名。热门榜只显示名次，不显示使用量。</p>
              <p>每条积分为估算值，实际消耗随对话长度变化。</p>
            </SelectionHelp>
          )
        }
      />
      {conversion.dialog}
      {meta.key === 'chat' && <FreeChatChoice remote={free} disabled={pending} />}
      {meta.key !== 'chat' && <p className="hint page-note">{meta.hint}</p>}
      {models.loading && (
        <p role="status" className="empty">
          正在读取模型…
        </p>
      )}
      {meta.key === 'chat' && (
        <>
          <TextTabs<'rank' | 'popular'>
            items={[
              { value: 'rank', label: '模型排行榜' },
              { value: 'popular', label: '热门榜' },
            ]}
            value={tab}
            onChange={setTab}
          />
          {tab === 'rank' && info.data?.source && (
            <p className="hint page-note">
              <a href={info.data.source.url} target="_blank" rel="noreferrer">
                来源：Arena 的文本聊天排行榜
              </a>
              {info.data.method === 'paste' && <span> · 管理员手工导入</span>}
              {info.data.lastError && <span> · 同步失败，保留上次有效数据</span>}
            </p>
          )}
          <MenuGroup>
            {ranked.map((m) =>
              modelRow(
                m,
                tab === 'rank'
                  ? (m.leaderboardRank ?? undefined)
                  : hotIndex.has(m.modelKey)
                    ? positions.get(m.modelKey)
                    : undefined,
                true,
              ),
            )}
          </MenuGroup>
          {models.data && !models.error && !info.error && !info.loading && ranked.length === 0 && (
            <p className="empty">{tab === 'rank' ? '暂未配置模型排名' : '暂无可显示的模型'}</p>
          )}
        </>
      )}
      {meta.key !== 'chat' && <MenuGroup>{all.map((m) => modelRow(m))}</MenuGroup>}
      {meta.key !== 'chat' && models.data && !models.error && all.length === 0 && (
        <p className="empty">平台暂未提供可用于「{meta.label}」的模型</p>
      )}
      {current && meta.key !== 'chat' && (
        <MenuGroup>
          <MenuRow
            label="不使用（清除）"
            center
            chevron={false}
            disabled={pending}
            onClick={() => void choose(null)}
          />
        </MenuGroup>
      )}
      {row?.selection && !row.selection.available && (
        <p className="error page-note">已选模型暂时用不了，请稍后再试，或先换一个</p>
      )}
      {receipt?.matched && !mismatch && !config.error && !models.error && (
        <span role="status" className="sr-only">
          已保存
          {current
            ? '，已选中' + (nameOf(models.data?.items, current) ?? '当前模型')
            : '，已清除选择'}
        </span>
      )}
      {mismatch ? (
        <ReadError message="返回的模型与所选不一致，请核对当前配置" retry={refresh} />
      ) : (
        (models.error || config.error || info.error) && (
          <ReadError
            message={
              models.error ||
              (config.error && receipt?.matched ? '模型已保存，暂时无法刷新配置' : config.error) ||
              info.error
            }
            retry={refresh}
          />
        )
      )}
      {failed && (meta.key !== 'chat' || !failed.key) && (
        <ReadError message={failed.message} retry={refresh} />
      )}
      {failed?.blocked && meta.key === 'chat' && failed.key && (
        <button type="button" className="text-button" onClick={refresh}>
          重新加载
        </button>
      )}
    </main>
  );
}

// ---------- 按角色 ----------

/** 聊天信息 › TA 用的模型 = 模型配置 › 按角色 › 某角色：逐场景单独指定，未指定 = 跟随场景设置。 */
export function CharacterModelPage() {
  const { characterId = '' } = useParams();
  const models = useRemote(ModelAccessEndpoints.listModels, { networkOnly: true });
  const config = useRemote(ModelAccessEndpoints.getCharacterScenarios, {
    params: { characterId },
    networkOnly: true,
  });
  const free = useFreeChat(characterId);
  const names = useCharacterNames([characterId]);
  const { state } = useChat();
  const contact = state.contacts.find((c) => c.characterId === characterId);
  const title = contact?.remark || names[characterId] || 'TA';
  return (
    <main className="model-directory">
      <NavBar title="TA 用的模型" fallback="/models" />
      <FreeChatChoice remote={free} />
      <p className="hint page-note">{`「${title}」默认跟随你的场景设置。`}</p>
      <MenuGroup>
        {SCENARIOS.map((s) => {
          const row = config.data?.scenarios.find((r) => r.scenario === s.key);
          const own = nameOf(models.data?.items, row?.selection?.modelKey);
          const effective = nameOf(models.data?.items, row?.effective?.modelKey);
          return (
            <MenuRow
              key={s.key}
              to={`/characters/${characterId}/model/${s.key}`}
              label={s.label}
              value={
                !config.data
                  ? config.error
                    ? '暂时无法读取'
                    : '正在读取…'
                  : s.key === 'chat' && free.data?.selected
                    ? free.data.inherited
                      ? '跟随（V1 Free）'
                      : 'V1 Free'
                    : (own ?? (
                        <span className="ink-muted">{`跟随（${effective ?? '未配置'}）`}</span>
                      ))
              }
            />
          );
        })}
      </MenuGroup>
      {(config.error || models.error) && (
        <ReadError
          message={config.error || models.error}
          retry={() => {
            config.refresh();
            models.refresh();
          }}
        />
      )}
    </main>
  );
}

/** 某角色 › 某场景：跟随场景设置 / 单独指定一个模型。 */
export function CharacterScenarioPickerPage() {
  const { characterId = '', scenario = 'chat' } = useParams() as {
    characterId?: string;
    scenario?: ModelScenario;
  };
  if (scenario === 'private' || !SCENARIOS.some((entry) => entry.key === scenario))
    return (
      <main>
        <NavBar title="TA 用的模型" fallback={`/characters/${characterId}/model`} />
        <p className="empty">私密模式使用平台统一配置的模型，不能自行选择。</p>
      </main>
    );
  return (
    <CharacterScenarioPicker
      key={[api.ownerKey(), characterId, scenario].join('|')}
      characterId={characterId}
      scenario={scenario}
    />
  );
}

function CharacterScenarioPicker({
  characterId,
  scenario,
}: {
  characterId: string;
  scenario: ModelScenario;
}) {
  const meta = SCENARIOS.find((s) => s.key === scenario) ?? SCENARIOS[0]!;
  const models = useRemote(ModelAccessEndpoints.listModels, {
    query: { scenario: meta.key },
    networkOnly: true,
  });
  const config = useRemote(ModelAccessEndpoints.getCharacterScenarios, {
    params: { characterId },
    networkOnly: true,
  });
  const [pending, setPending] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [expected, setExpected] = useState<string>();
  const row = config.data?.scenarios.find((r) => r.scenario === meta.key);
  const current = row?.selection?.modelKey ?? '';
  const free = useFreeChat(characterId, scenario === 'chat');
  const conversion = useFreeChatReplacement(free);
  const followName = free.data?.globalSelected
    ? 'V1 Free'
    : nameOf(models.data?.items, row?.effective && !row.selection ? row.effective.modelKey : null);
  async function choose(key: string) {
    if (
      pending ||
      (!conversion.active && key === current && !(free.data?.inherited === false && !key)) ||
      !config.data ||
      !!models.error ||
      blocked === key
    )
      return;
    const owner = api.ownerKey();
    setExpected(undefined);
    setError('');
    setPending(true);
    try {
      const result = await api.call(ModelAccessEndpoints.updateCharacterScenarios, {
        params: { characterId },
        body: {
          selections: { [meta.key]: key ? { modelKey: key } : null },
          ...(meta.key === 'chat' && free.data ? { replaceFreeChat: true } : {}),
        },
      });
      if (api.ownerKey() !== owner) return;
      if (meta.key === 'chat') free.refresh();
      setExpected(key);
      config.reconcile(() => result);
    } catch (e) {
      if (api.ownerKey() !== owner) return;
      if (choiceUnavailable(e)) setBlocked(key);
      if (e instanceof ApiFailure && e.outcomeUnknown) config.refresh();
      setError(
        e instanceof ApiFailure && e.code === 'model_not_allowed'
          ? '这个模型不能给 TA 用'
          : friendlyError(e),
      );
    } finally {
      setPending(false);
    }
  }
  return (
    <main className="model-choices">
      <NavBar title={`TA 的${meta.label}`} />
      {conversion.dialog}
      {meta.key === 'chat' && <FreeChatChoice remote={free} disabled={pending} />}
      {models.loading && (
        <p className="empty" role="status">
          正在读取模型…
        </p>
      )}
      {config.data && (
        <MenuGroup>
          <MenuRow
            label="跟随场景设置"
            subtitle={
              current
                ? '改回跟随「模型配置 › 按场景」'
                : `现在是 ${followName ?? '未配置'}，在「模型配置 › 按场景」里改`
            }
            chevron={false}
            disabled={pending}
            right={current === '' && free.data?.inherited !== false ? <Tick /> : undefined}
            onClick={() => conversion.select(() => void choose(''), free.data?.globalSelected)}
          />
        </MenuGroup>
      )}
      <MenuGroup>
        {/* 2026-10-30 用户定：私密模型不再展示给用户，按角色选模型时也滤掉成人内容模型，与按场景选模型一致。 */}
        {models.data?.items
          .filter((model) => !model.capabilities.includes('adult_content'))
          .map((model) => (
            <MenuRow
              key={model.modelKey}
              label={
                <>
                  <span className="model-title" title={model.displayName}>
                    {model.displayName}
                  </span>
                  {!model.available && <UnavailableTag />}
                </>
              }
              subtitle={
                <>
                  <ModelPriceLine model={model} scenario={meta.key} />
                </>
              }
              chevron={false}
              disabled={
                pending ||
                !config.data ||
                !!models.error ||
                !model.available ||
                model.modelKey === blocked
              }
              right={!conversion.active && current === model.modelKey ? <Tick /> : undefined}
              onClick={() => conversion.select(() => void choose(model.modelKey))}
            />
          ))}
      </MenuGroup>
      {row?.selection && !row.selection.available && (
        <p className="error page-note">TA 用的模型暂时用不了，回复时会提示你临时改用场景设置</p>
      )}
      {(error ||
        models.error ||
        config.error ||
        (expected !== undefined && current !== expected)) && (
        <ReadError
          message={
            error || models.error || config.error || '返回的模型与所选不一致，请核对当前配置'
          }
          retry={() => {
            setExpected(undefined);
            setBlocked(null);
            setError('');
            models.refresh();
            config.refresh();
          }}
        />
      )}
    </main>
  );
}

// ---------- 首次引导 ----------

export { ModelSetupGuide, useModelSetupGate } from './model-setup-gate.js';
