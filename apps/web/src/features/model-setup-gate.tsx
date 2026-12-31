import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ModelAccessEndpoints,
  type ModelInfo,
  type ModelScenario,
  type ScenarioConfig,
} from '@weiban/contracts';
import { api } from '../data/client.js';
import { isPreviewSite } from '../data/preview-site.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { Dialog, showToast } from './toast.js';

const SCENARIO_LABELS: Partial<Record<ModelScenario, string>> = {
  chat: '文本聊天',
  voice_message: '语音消息',
  speech_recognition: '语音识别',
  voice_call: '语音通话',
};

const nameOf = (models: ModelInfo[] | undefined, key: string | null | undefined) =>
  key ? (models?.find((m) => m.modelKey === key)?.displayName ?? key.split('/').pop()) : null;

/**
 * 3.22 首次引导：文本聊天还没配置时，进入聊天（或任何需要模型的功能）弹出引导，
 * 含「一键选推荐」；配置好之前不能发消息（block() 返回 true 时调用方停止发送并已弹出引导）。
 */
export function useModelSetupGate(onConfigured?: () => void) {
  const config = useRemote(ModelAccessEndpoints.getScenarioConfig, { networkOnly: true });
  const [open, setOpen] = useState(false);
  const needsSetup = config.data?.needsSetup === true;
  useEffect(() => {
    if (needsSetup) setOpen(true);
  }, [needsSetup]);
  return {
    needsSetup,
    block(): boolean {
      if (!needsSetup) return false;
      setOpen(true);
      return true;
    },
    element:
      open && config.data ? (
        <ModelSetupGuide
          config={config.data}
          onClose={() => setOpen(false)}
          onDone={() => {
            setOpen(false);
            config.refresh();
            onConfigured?.();
          }}
        />
      ) : null,
  };
}

export function ModelSetupGuide({
  config,
  onClose,
  onDone,
}: {
  config: ScenarioConfig;
  onClose(): void;
  onDone(): void;
}) {
  const navigate = useNavigate();
  const models = useRemote(ModelAccessEndpoints.listModels);
  const [pending, setPending] = useState(false);
  const picks = config.scenarios.filter(
    (r) => r.scenario !== 'private' && !r.selection && r.recommendedModelKey,
  );
  if (isPreviewSite && !picks.length)
    return (
      <Dialog
        title="选择聊天模型"
        actions={[
          { label: '稍后', onClick: onClose },
          { label: '去选择', tone: 'primary', onClick: () => navigate('/models') },
        ]}
      >
        <p className="setup-guide-text">在「模型配置」中可找到 V1 Free，点问号查看使用条件。</p>
      </Dialog>
    );
  async function recommend() {
    if (pending) return;
    setPending(true);
    try {
      const next = await api.call(ModelAccessEndpoints.applyRecommendedScenarios, { body: {} });
      if (next.needsSetup) {
        showToast('暂时没有推荐模型，你也可以自己选择');
        navigate('/models/scenario/chat');
        return;
      }
      showToast('选好啦，可以开始聊天了', 2000, 'success');
      onDone();
    } catch (e) {
      showToast(friendlyError(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <Dialog
      title="选择聊天模型"
      actions={[
        { label: '稍后', onClick: onClose },
        { label: '自己选', onClick: () => navigate('/models') },
        {
          label: pending ? '选择中…' : '一键选推荐',
          tone: 'primary',
          onClick: () => void recommend(),
        },
      ]}
    >
      <p className="setup-guide-text">
        先选一个聊天模型，就能开始和 TA 聊天。点「一键选推荐」，会帮你选择下列模型：
      </p>
      <ul className="setup-guide-list">
        {picks.map((r) => (
          <li key={r.scenario}>
            <span>{SCENARIO_LABELS[r.scenario as ModelScenario] ?? r.scenario}</span>
            <b>{nameOf(models.data?.items, r.recommendedModelKey)}</b>
          </li>
        ))}
        {picks.length === 0 && <li>暂时没有推荐模型，可以点「自己选」看看</li>}
      </ul>
    </Dialog>
  );
}
