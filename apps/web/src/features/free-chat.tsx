import { useEffect, useState } from 'react';
import { ModelAccessEndpoints, type FreeChatStatus } from '@weiban/contracts';
import { api } from '../data/client.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { GroupHeader, MenuGroup, SwitchRow } from './shell-kit.js';
import { showToast } from './toast.js';

export function freeChatLabel(data: FreeChatStatus) {
  switch (data.state) {
    case 'payment_required':
      return '充值过积分或购买过会员后可用';
    case 'closed':
      return '免费池已暂停';
    case 'exhausted':
      return '今日免费额度已用完，北京时间零点恢复';
    case 'unavailable':
      return '免费线路暂时不可用，请稍后再试';
    case 'ready':
      return '全站今日还可请求 ' + data.remaining.toLocaleString('zh-CN') + ' 次';
  }
}

export function useFreeChat() {
  const remote = useRemote(ModelAccessEndpoints.getFreeChat, { networkOnly: true });
  const { refresh } = remote;
  const selected = remote.data?.selected === true;
  useEffect(() => {
    const refreshVisible = () => {
      if (!document.hidden) refresh();
    };
    const timer = selected ? window.setInterval(refreshVisible, 30000) : undefined;
    window.addEventListener('focus', refreshVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshVisible);
    };
  }, [refresh, selected]);
  return remote;
}

export function FreeChatChoice({ remote }: { remote: ReturnType<typeof useFreeChat> }) {
  const [pending, setPending] = useState(false);
  const data = remote.data;
  if (!data || (data.state === 'closed' && !data.selected)) return null;
  async function toggle(selected: boolean) {
    if (pending) return;
    setPending(true);
    try {
      const result = await api.call(ModelAccessEndpoints.setFreeChat, { body: { selected } });
      remote.reconcile(() => result);
      showToast(
        result.selected ? '已开启免费畅聊，不扣积分' : '已恢复原模型，后续调用按原设置计费',
      );
    } catch (e) {
      showToast(friendlyError(e));
      remote.refresh();
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <MenuGroup>
        <SwitchRow
          label="只用免费畅聊"
          checked={data.selected}
          disabled={pending || (!data.selected && data.state !== 'ready')}
          onChange={(v) => void toggle(v)}
          subtitle={
            data.state === 'payment_required'
              ? '充值过积分或购买过会员后可用。余额用完、会员到期仍可用。'
              : data.selected
                ? '普通单聊可以发文字和图片，不扣积分。'
                : freeChatLabel(data) + '。支持单聊和发图，可能切换免费服务商。'
          }
        />
      </MenuGroup>
      {data.selected && data.state === 'payment_required' && (
        <p className="notice-bar" role="status">
          免费畅聊已暂停。关闭后才会恢复原来的计费方式。
        </p>
      )}
      {data.selected && data.state !== 'payment_required' && (
        <>
          <GroupHeader right="北京时间零点重置">共享额度</GroupHeader>
          <MenuGroup className="free-chat-details">
            <strong role="status">{freeChatLabel(data)}</strong>
            <p>
              个人不限次数，同时只能处理一个请求。线路繁忙时可能切换免费服务商，一轮聊天可能用掉多次请求。
            </p>
            <p>额度用完就暂停，不会自动转收费。</p>
          </MenuGroup>
        </>
      )}
    </>
  );
}
