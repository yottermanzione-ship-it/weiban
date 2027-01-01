import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ModelAccessEndpoints, type FreeChatStatus } from '@weiban/contracts';
import { api } from '../data/client.js';
import { isPreviewSite } from '../data/preview-site.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { MenuGroup, MenuRow, SwitchRow } from './shell-kit.js';
import { SelectionHelp } from './selection-help.js';
import { ShortConfirm, showToast } from './toast.js';

export function freeChatLabel(data: FreeChatStatus) {
  switch (data.state) {
    case 'payment_required':
      return isPreviewSite ? '请先绑定指定的测试手机号' : '累计满 5 元解锁';
    case 'closed':
      return '免费聊天已暂停';
    case 'exhausted':
      return '今日免费额度已用完';
    case 'unavailable':
      return '免费线路暂时繁忙';
    case 'ready':
      return data.unlimited
        ? '图文单聊不扣积分'
        : '全站今日还可请求 ' + data.remaining.toLocaleString('zh-CN') + ' 次';
  }
}

export function useFreeChat(characterId?: string, enabled = true) {
  const remote = useRemote(
    ModelAccessEndpoints.getFreeChat,
    {
      ...(characterId ? { query: { characterId } } : {}),
      networkOnly: true,
    },
    enabled,
    'weiban:free-model-changed',
  );
  const { refresh } = remote;
  const selected = remote.data?.selected === true;
  useEffect(() => {
    if (!enabled) return;
    const refreshVisible = () => {
      if (!document.hidden) refresh();
    };
    const timer = selected ? window.setInterval(refreshVisible, 30000) : undefined;
    window.addEventListener('focus', refreshVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshVisible);
    };
  }, [refresh, selected, enabled]);
  return remote;
}

type Choice = ReturnType<typeof useFreeChat>;
export function FreeChatChoice({
  remote,
  disabled = false,
}: {
  remote: Choice;
  disabled?: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [dialog, setDialog] = useState<'on' | 'off' | null>(null);
  const owner = api.ownerKey();
  const busy = useRef(false);
  const data = remote.data;
  if (!data && remote.error && isPreviewSite)
    return (
      <MenuGroup className="free-chat-choice">
        <MenuRow label="V1 Free" value="重新加载" onClick={() => remote.refresh()} />
      </MenuGroup>
    );
  if (!data || (!isPreviewSite && data.state === 'closed' && !data.selected)) return null;
  const locked = data.state === 'payment_required';
  async function toggle(selected: boolean) {
    if (busy.current || owner !== api.ownerKey() || !data || disabled) return;
    setDialog(null);
    busy.current = true;
    setPending(true);
    try {
      const result = await api.call(ModelAccessEndpoints.setFreeChat, {
        body: {
          selected,
          ...(data.characterId ? { characterId: data.characterId } : {}),
        },
      });
      if (api.ownerKey() !== owner) return;
      remote.reconcile(() => result);
      window.dispatchEvent(new Event('weiban:free-model-changed'));
    } catch (e) {
      if (api.ownerKey() !== owner) return;
      showToast(friendlyError(e));
      remote.refresh();
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return (
    <>
      <MenuGroup className="free-chat-choice">
        <SwitchRow
          ariaLabel="V1 Free"
          label={
            <span className="free-chat-name">
              V1 Free <span className="tag-recommend">免费</span>
              <SelectionHelp title="免费聊天说明" question>
                <p className="free-chat-state">
                  {isPreviewSite && data.state === 'closed' ? (
                    data.previewVerified ? (
                      '已获体验资格，等待线路开启'
                    ) : (
                      <>
                        线路暂未开启，可先<Link to="/settings/phone">绑定测试手机号</Link>
                      </>
                    )
                  ) : locked && isPreviewSite ? (
                    <>
                      无需充值，<Link to="/settings/phone">绑定测试手机号</Link>
                    </>
                  ) : locked ? (
                    <>
                      {freeChatLabel(data)} <Link to="/wallet/recharge">去充值</Link>
                    </>
                  ) : (
                    freeChatLabel(data)
                  )}
                </p>
                {data.state === 'exhausted' && <p>北京时间零点恢复。</p>}
                {isPreviewSite ? (
                  !locked && <p>测试服无需充值，解绑后失效。</p>
                ) : (
                  <p>
                    <span className="phrase">充值与会费合计满 5 元可用。</span>
                    <span className="phrase">余额用完或会员到期仍有效。</span>
                  </p>
                )}
                <p>
                  <span className="phrase">普通单聊每轮最多发 4 张图，</span>
                  <span className="phrase">TA 只回文字。</span>
                </p>
                <p>
                  <span className="phrase">角色生态、语音和搜索</span>
                  <span className="phrase">等服务按使用量计费。</span>
                </p>
                <p>回复速度和风格因线路而异。</p>
                <p>额度用完即停，不自动转付费。</p>
              </SelectionHelp>
            </span>
          }
          checked={data.selected}
          disabled={disabled || pending || (!data.selected && data.state !== 'ready')}
          onChange={(v) => setDialog(v ? 'on' : 'off')}
        />
      </MenuGroup>
      {dialog && (
        <ShortConfirm
          title={dialog === 'on' ? '开启 V1 Free？' : '恢复原模型？'}
          message={dialog === 'on' ? '图文单聊不扣积分。' : '新回复按原模型计费。'}
          confirmLabel={dialog === 'on' ? '开启' : '恢复'}
          onCancel={() => setDialog(null)}
          onConfirm={() => void toggle(dialog === 'on')}
        />
      )}
    </>
  );
}

export function useFreeChatReplacement(remote: Choice) {
  const [confirm, setConfirm] = useState<{ owner: string; choose: () => void } | null>(null);
  const owner = api.ownerKey();
  const active = remote.data?.selected === true;
  function select(choose: () => void, followFree = false) {
    if (active && !followFree) setConfirm({ owner, choose });
    else choose();
  }
  const dialog =
    confirm && confirm.owner === owner ? (
      <ShortConfirm
        title="切换聊天模型？"
        message="新回复按所选模型计费。"
        confirmLabel="切换"
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          setConfirm(null);
          if (owner === api.ownerKey()) confirm.choose();
        }}
      />
    ) : null;
  return { active, dialog, select };
}
