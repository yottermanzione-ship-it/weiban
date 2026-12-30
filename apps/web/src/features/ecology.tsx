/*
 * 角色生态设置（v5 批 C，docs/refactor/17-ecology-settings.md）。
 * 我 › 偏好 › 角色生态：总开关、活跃程度（四档）、动作开关、角色开关。PRO+ 专属，按动作消耗积分。
 * 不做免打扰、不做花费上限（17 号 §3、§6）。
 */
import { useState } from 'react';
import {
  EcologyEndpoints,
  type EcologyActionGroup,
  type EcologyActionKey,
  type UpdateEcologySettings,
  type EcologyActivityLevel,
  type EcologySettings,
} from '@weiban/contracts';
import { useChat } from '../app/chat.js';
import { api } from '../data/client.js';
import { useCharacterNames } from '../data/character-names.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { CharacterAvatar } from './character-avatar.js';
import { GroupHeader, MenuGroup, MenuRow, NavBar, SegmentedTabs, SwitchRow } from './shell-kit.js';
import { Dialog, showToast } from './toast.js';
import { SelectionHelp } from './selection-help.js';
import { OldIcon } from './old-icons.js';

const GROUP_NAMES: Record<EcologyActionGroup, string> = {
  chat: '和你聊天',
  moments: '朋友圈',
  life: 'TA 自己的生活',
  care: '关心你',
  play: '小程序与玩法',
  group: '群聊',
};
const GROUP_ORDER: EcologyActionGroup[] = ['chat', 'moments', 'life', 'care', 'play', 'group'];

/** 总经理 10-26：角色多了会把动作开关挤到看不见 → 「按角色 / 按动作」分段 Tab 各占一页。 */
type EcologyTab = 'characters' | 'actions';
const TAB_KEY = 'weiban:ecology-tab';
function readTab(): EcologyTab {
  try {
    return sessionStorage.getItem(TAB_KEY) === 'actions' ? 'actions' : 'characters';
  } catch {
    return 'characters';
  }
}

function points(n: number | null | undefined): string {
  if (n === null || n === undefined) return '暂无法估算';
  return `约 ${n < 10 ? n.toFixed(1).replace(/\.0$/, '') : Math.round(n)} 积分`;
}

export function EcologyPage() {
  const remote = useRemote(EcologyEndpoints.get, { networkOnly: true });
  const [local, setLocal] = useState<EcologySettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [intro, setIntro] = useState(false);
  const [tab, setTabState] = useState<EcologyTab>(readTab);
  const setTab = (next: EcologyTab) => {
    setTabState(next);
    try {
      sessionStorage.setItem(TAB_KEY, next);
    } catch {
      // 隐私模式等读写不了存储时，只是不记住上次的 Tab
    }
  };
  const data = local ?? remote.data ?? null;
  const { state } = useChat();
  const characterIds = data?.characters.map((c) => c.characterId) ?? [];
  const names = useCharacterNames(characterIds);

  async function patch(body: UpdateEcologySettings) {
    setBusy(true);
    try {
      setLocal(await api.call(EcologyEndpoints.update, { body }));
      window.dispatchEvent(new Event('weiban:ecology-updated'));
    } catch (e) {
      showToast(friendlyError(e), 2500, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function setCharacter(characterId: string, enabled: boolean) {
    if (!data) return;
    setLocal({
      ...data,
      characters: data.characters.map((c) =>
        c.characterId === characterId ? { ...c, enabled } : c,
      ),
    });
    try {
      await api.call(EcologyEndpoints.setCharacter, { params: { characterId }, body: { enabled } });
      window.dispatchEvent(new Event('weiban:ecology-updated'));
      setLocal(await api.call(EcologyEndpoints.get, { networkOnly: true }));
    } catch (e) {
      showToast(friendlyError(e), 2500, 'error');
      setLocal(null);
      remote.refresh();
    }
  }

  function toggleMaster(enabled: boolean) {
    if (!data) return;
    if (enabled && !data.introSeen) {
      setIntro(true);
      return;
    }
    void patch({ enabled });
  }

  const nameOf = (id: string) =>
    state.contacts.find((c) => c.characterId === id)?.remark || names[id] || '角色';

  return (
    <main className="ecology-page">
      <NavBar
        title="角色生态"
        fallback="/me"
        right={
          <SelectionHelp title="生态如何运作">
            <p>角色会参考聊天间隔、未回复的消息和时段，决定是否找你、发私人朋友圈或更新状态。</p>
            <p>活跃程度决定每天唤醒角色的次数，不代表一定收到同样多的消息。</p>
            <p>
              打开主动互动，在<span className="phrase">「按角色」</span>里选择好友，再到
              <span className="phrase">「按动作」</span>里开启私人朋友圈。 聊天信息里的
              <span className="phrase">「TA 的日常」</span>也要打开。
            </p>
            <p>每个角色每天最多发一条私人动态，也可能隔几天才发。</p>
            <p>
              刚成为恋人，TA 可能会留一条仅你可见的动态。暂停亲密表达后，就不会再发这种纪念动态。
            </p>
            <p>判断和碎碎念也可能扣积分。到角色资料页的「TA 的碎碎念」可以查看本次行动和花费。</p>
            <p>你在聊天里让角色做的事，例如发朋友圈，不受这里的开关限制。</p>
          </SelectionHelp>
        }
      />
      {remote.error && !data && (
        <div className="notice-bar" role="alert">
          <p>{remote.error}</p>
          <button className="text-button" onClick={remote.refresh}>
            重试
          </button>
        </div>
      )}
      {!data && !remote.error && (
        <MenuGroup>
          <div className="skeleton-row" />
        </MenuGroup>
      )}
      {data && (
        <>
          <MenuGroup className="ecology-master">
            <SwitchRow
              label="允许角色主动互动"
              guideId="ecology-master"
              subtitle={
                !data.eligible
                  ? 'PRO+ 会员专属'
                  : !data.runnable
                    ? '平台暂未开放，开启后会在开放时自动生效'
                    : '使用当前聊天模型，按用量扣积分'
              }
              checked={data.enabled}
              disabled={busy || (!data.eligible && !data.enabled)}
              onChange={toggleMaster}
            />
          </MenuGroup>
          {data.enabled && data.pausedReason === 'insufficient_balance' && (
            <p className="ecology-note warn">积分不足，角色们暂时安静了。充值后会自动恢复。</p>
          )}
          {data.enabled && (
            <>
              <GroupHeader>活跃程度</GroupHeader>
              <MenuGroup className="ecology-levels">
                {data.levels.map((l) => {
                  const active = data.activityLevel === l.level;
                  const range =
                    l.minPerDay === l.maxPerDay ? l.minPerDay : `${l.minPerDay}–${l.maxPerDay}`;
                  return (
                    <button
                      type="button"
                      key={l.level}
                      className="menu-row ecology-level"
                      aria-pressed={active}
                      disabled={busy}
                      onClick={() => {
                        if (!active) void patch({ activityLevel: l.level as EcologyActivityLevel });
                      }}
                    >
                      <span>{l.label}</span>
                      <span className="ecology-frequency">每天约 {range} 次</span>
                      <span className="ecology-check">
                        {active && <OldIcon name="wechat/check" size={23} className="ink-brand" />}
                      </span>
                    </button>
                  );
                })}
              </MenuGroup>
              <MenuGroup className="ecology-total">
                <div className="ecology-estimate" aria-live="polite">
                  <span>预计每日消耗</span>
                  <strong>{points(data.estimatedPointsPerDay)}</strong>
                </div>
                <div className="ecology-cost-note">
                  <span>未行动也可能扣积分</span>
                  <SelectionHelp title="计费说明" inline>
                    <p>参考近 7 天唤醒费用，未行动也可能扣积分。</p>
                    <p>每个角色每天预计消耗</p>
                    <dl className="ecology-costs">
                      {data.levels.map((level) => (
                        <div key={level.level}>
                          <dt>{level.label}</dt>
                          <dd className="ecology-unit">
                            {points(level.pointsPerCharacterPerDay)}
                            {level.pointsPerCharacterPerDay != null && '/角色'}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </SelectionHelp>
                </div>
              </MenuGroup>

              <SegmentedTabs
                label="开关分类"
                value={tab}
                onChange={setTab}
                items={[
                  {
                    value: 'characters',
                    label: '按角色',
                  },
                  { value: 'actions', label: '按动作' },
                ]}
              />
              {tab === 'characters' && (
                <section role="tabpanel" aria-label="按角色">
                  <span className="sr-only">
                    已开启 {data.characters.filter((c) => c.enabled).length}/
                    {data.characters.length} 个角色
                  </span>
                  <MenuGroup className="ecology-characters">
                    {data.characters.length === 0 && (
                      <MenuRow label="还没有好友角色" chevron={false} disabled />
                    )}
                    {data.characters.map((c) => (
                      <div key={c.characterId} className="ecology-character">
                        <CharacterAvatar id={c.characterId} size={38} radius={6} />
                        <SwitchRow
                          label={nameOf(c.characterId)}
                          checked={c.enabled}
                          onChange={(v) => void setCharacter(c.characterId, v)}
                        />
                      </div>
                    ))}
                  </MenuGroup>
                </section>
              )}

              {/* 对照表 v3：只渲染服务端返回的开关（现为 6 个）；基础层动作不展示，空分组自动隐藏。 */}
              {tab === 'actions' && (
                <section role="tabpanel" aria-label="按动作">
                  {GROUP_ORDER.map((group) => {
                    const actions = data.actions.filter((a) => a.group === group);
                    if (!actions.length) return null;
                    return (
                      <section key={group}>
                        <GroupHeader>{GROUP_NAMES[group]}</GroupHeader>
                        <MenuGroup>
                          {actions.map((a) => (
                            <SwitchRow
                              key={a.key}
                              ariaLabel={a.label}
                              label={a.label}
                              subtitle={
                                a.available ? undefined : (a.unavailableReason ?? '即将上线')
                              }
                              checked={a.available && a.enabled}
                              disabled={busy || !a.available}
                              onChange={(enabled) =>
                                void patch({
                                  actions: [{ key: a.key as EcologyActionKey, enabled }],
                                })
                              }
                            />
                          ))}
                        </MenuGroup>
                      </section>
                    );
                  })}
                </section>
              )}
            </>
          )}
        </>
      )}
      {intro && data && (
        <Dialog
          title="打开角色生态"
          actions={[
            { label: '取消', onClick: () => setIntro(false) },
            {
              label: '打开角色生态',
              tone: 'primary',
              onClick: () => {
                setIntro(false);
                void patch({ enabled: true, introSeen: true });
              },
            },
          ]}
        >
          <div className="dialog-copy">
            <p>
              角色生态是 <span className="phrase">PRO+ 会员专属。</span>
            </p>
            <p>后台判断、发消息、发私人朋友圈和更新状态都会消耗积分。</p>
            <p>你可以调整活跃程度或关闭个别角色。积分不足时自动暂停。</p>
          </div>
        </Dialog>
      )}
    </main>
  );
}
