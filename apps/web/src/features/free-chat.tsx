import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ModelAccessEndpoints, type FreeChatStatus } from '@weiban/contracts';
import { api } from '../data/client.js';
import { isPreviewSite } from '../data/preview-site.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { MenuGroup, MenuRow, SwitchRow } from './shell-kit.js';
import { SelectionHelp } from './selection-help.js';
import { Dialog, showToast } from './toast.js';

export function freeChatLabel(data: FreeChatStatus) {
  switch (data.state) {
    case 'payment_required':
      return isPreviewSite ? '请先绑定指定的测试手机号' : '累计充值满 5 元解锁';
    case 'closed':
      return '免费池已暂停';
    case 'exhausted':
      return '今日免费额度已用完，北京时间零点恢复';
    case 'unavailable':
      return '线路暂时繁忙，稍后再试';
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
      showToast(result.selected ? '已选 V1 Free，图文聊天不扣积分' : '已恢复原来的聊天模型');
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
                  ) : data.state !== 'ready' || data.selected ? (
                    freeChatLabel(data)
                  ) : (
                    '普通单聊可发文字和图片'
                  )}
                </p>
                {data.selected && data.state !== 'ready' && (
                  <p>免费聊天已暂停，未切换到收费模型。</p>
                )}
                {isPreviewSite ? (
                  <p>
                    测试服用指定手机号注册或绑定即可试用，无需充值。解绑后体验资格失效，正式服资格不受影响。
                  </p>
                ) : (
                  <p>累计充值或购买会员满 5 元就能使用。余额用完、会员到期都不影响资格。</p>
                )}
                <p>仅支持普通单聊，文字和图片都免费，每轮最多 4 张图。</p>
                <p>切换服务商时会保留对话上下文。回复速度、风格和质量可能有波动。</p>
                <p>免费资源用完或服务繁忙时会暂停，不会自动改用收费模型。</p>
              </SelectionHelp>
            </span>
          }
          checked={data.selected}
          disabled={disabled || pending || (!data.selected && data.state !== 'ready')}
          onChange={(v) => setDialog(v ? 'on' : 'off')}
        />
      </MenuGroup>
      {dialog && (
        <Dialog
          title={dialog === 'on' ? '使用 V1 Free' : '恢复原来的聊天模型？'}
          actions={[
            { label: '取消', onClick: () => setDialog(null) },
            {
              label: dialog === 'on' ? '使用免费模型' : '恢复原模型',
              tone: 'primary',
              onClick: () => void toggle(dialog === 'on'),
            },
          ]}
        >
          <p>
            {dialog === 'on'
              ? '普通单聊的文字、图片和相关上下文会交给第三方模型处理。回复速度和质量可能波动，免费资源用完会暂停，不会扣积分。'
              : '后续回复按原模型计费，已发送的免费消息不会补扣积分。'}
          </p>
        </Dialog>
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
      <Dialog
        title="切换聊天模型？"
        actions={[
          { label: '取消', onClick: () => setConfirm(null) },
          {
            label: '确认切换',
            tone: 'primary',
            onClick: () => {
              setConfirm(null);
              if (owner === api.ownerKey()) confirm.choose();
            },
          },
        ]}
      >
        <p>切换后，新的回复按所选模型计费。已经发送的免费消息不补扣积分。</p>
      </Dialog>
    ) : null;
  return { active, dialog, select };
}
