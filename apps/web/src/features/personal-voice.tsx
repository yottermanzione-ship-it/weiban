import { useEffect, useRef, useState, type RefObject } from 'react';
import { Link } from 'react-router-dom';
import { VoiceEndpoints as V } from '@weiban/contracts';
import { api } from '../data/client.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { AlertDialog, showToast } from './toast.js';
import { CheckSlot } from './shell-kit.js';
import { prepareVoiceSample } from './voice-sample.js';

export function PersonalVoicePanel({
  recording,
  characterId,
  current,
  choose,
  deleted,
  stop,
  locked,
  busy,
}: {
  recording: RefObject<HTMLAudioElement | null>;
  characterId: string;
  current: string | null;
  choose: (id: string) => void;
  deleted: (id: string) => void;
  stop: () => void;
  locked: (v: boolean) => void;
  busy: boolean;
}) {
  const owner = api.ownerKey();
  const data = useRemote(
    V.personalVoice,
    { params: { characterId }, networkOnly: true },
    true,
    'focus',
  );
  const status = data.data;
  const sample = status?.sample;
  const selected = !!sample && current === sample.voiceId;
  const input = useRef<HTMLInputElement>(null);
  const [candidate, setCandidate] = useState<Awaited<ReturnType<typeof prepareVoiceSample>> | null>(
    null,
  );
  const [url, setUrl] = useState('');
  const [consent, setConsent] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [stage, setStage] = useState<'reading' | 'saving' | 'deleting' | null>(null);
  const [error, setError] = useState('');
  const live = useRef(false);
  const epoch = useRef(0);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (!candidate) {
      setUrl('');
      return;
    }
    const src = URL.createObjectURL(candidate.wav);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [candidate]);
  useEffect(() => {
    const active = recording.current;
    return () => {
      active?.pause();
    };
  }, [recording, url]);
  function valid(seq: number) {
    return live.current && api.ownerKey() === owner && seq === epoch.current;
  }
  function clear() {
    epoch.current++;
    setCandidate(null);
    setConsent(false);
    setStage(null);
    setError('');
  }
  async function read(file: File) {
    if (busy || stage || api.ownerKey() !== owner) return;
    stop();
    clear();
    setStage('reading');
    const seq = epoch.current;
    try {
      const chosen = await prepareVoiceSample(file);
      if (valid(seq)) setCandidate(chosen);
    } catch (e) {
      if (valid(seq)) setError(e instanceof Error ? e.message : '读取失败，请换一段录音');
    } finally {
      if (valid(seq)) setStage(null);
    }
  }
  async function save() {
    if (
      !candidate ||
      stage ||
      busy ||
      !consent ||
      sample ||
      !status ||
      status.state === 'unavailable' ||
      api.ownerKey() !== owner
    )
      return;
    const seq = ++epoch.current;
    locked(true);
    setStage('saving');
    setError('');
    try {
      const saved = await api.call(V.uploadPersonalVoice, {
        params: { characterId },
        query: { authorization: 'adult_consent_v1' },
        file: candidate.wav,
        fileName: 'sample.wav',
      });
      if (!valid(seq)) return;
      data.reconcile((old) => ({ ...old, sample: saved }));
      setCandidate(null);
      setConsent(false);
      showToast('录音已保存');
    } catch (e) {
      if (valid(seq)) {
        setError(friendlyError(e));
        data.refresh();
      }
    } finally {
      if (valid(seq)) {
        setStage(null);
        locked(false);
      }
    }
  }
  async function remove() {
    const id = confirm;
    if (!id || busy || stage || api.ownerKey() !== owner) return;
    if (sample?.voiceId !== id) {
      setConfirm(null);
      data.refresh();
      return;
    }
    const seq = ++epoch.current;
    locked(true);
    stop();
    setStage('deleting');
    setError('');
    try {
      await api.call(V.deletePersonalVoice, { params: { characterId, voiceId: id } });
      if (!valid(seq)) return;
      deleted(id);
      data.reconcile((old) => ({ ...old, sample: null }));
      setCandidate(null);
      setConsent(false);
      showToast('已删除专属音色');
    } catch (e) {
      if (valid(seq)) {
        setError(friendlyError(e));
        data.refresh();
      }
    } finally {
      if (valid(seq)) {
        setConfirm(null);
        setStage(null);
        locked(false);
      }
    }
  }
  if (!status)
    return data.error && data.errorCode !== 'not_found' ? (
      <div className="hint">
        专属音色暂时无法读取{' '}
        <button className="text-button" onClick={data.refresh}>
          重试
        </button>
      </div>
    ) : null;
  const localOnly = status.state === 'unavailable';
  const panel = (
    <section className="panel private-voice" aria-label="专属音色">
      <div className="private-voice-line">
        <span className="my-voice-name">
          {localOnly && !sample ? '我的录音' : 'MIMO / 我的录音'}
          {selected && <CheckSlot checked />}
        </span>
        {sample ? (
          <button
            type="button"
            className="text-button danger"
            disabled={busy}
            onClick={() => setConfirm(sample.voiceId)}
          >
            删除
          </button>
        ) : (
          <button
            type="button"
            className="text-button"
            disabled={busy || !!stage}
            onClick={() => input.current?.click()}
          >
            {candidate ? '重选' : localOnly ? '选录音试听' : '选择录音'}
          </button>
        )}
      </div>
      <input
        ref={input}
        hidden
        type="file"
        accept="audio/*"
        aria-label="选择专属音色录音"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void read(file);
        }}
      />
      {sample ? (
        <p>
          <span className="phrase">已保存 {(sample.durationMs / 1000).toFixed(1)} 秒</span>
          {' · '}
          <span className="phrase">{Math.ceil(sample.sizeBytes / 1024)} KB</span>
          <span className="voice-replace-note">更换前请先删除现有音色。</span>
        </p>
      ) : (
        !candidate &&
        !localOnly && (
          <p>
            <span className="phrase">录音需清晰，时长 3 到 20 秒。</span>
            <span className="phrase">每个角色限一条，只有你能用。</span>
          </p>
        )
      )}
      {localOnly && (
        <p role="status">
          <span className="phrase">语音合成暂不可用。</span>
          {!sample && !candidate && <span className="phrase">可在本机试听 3 至 20 秒的录音。</span>}
        </p>
      )}
      {status.state === 'choose_model' && (
        <p>
          要使用自定义音色，请在
          <Link to={`/characters/${characterId}/model/voice_message`}>语音消息模型</Link>中选择
          MIMO。
        </p>
      )}
      {sample && status.state === 'ready' && !selected && (
        <button
          type="button"
          disabled={busy}
          className="text-button"
          onClick={() => choose(sample.voiceId)}
        >
          使用这段录音
        </button>
      )}
      {stage === 'reading' && (
        <p role="status">
          正在读取录音…{' '}
          <button className="text-button" onClick={clear}>
            取消
          </button>
        </p>
      )}
      {!sample && candidate && (
        <div className="private-voice-preview">
          <p className="voice-preview-duration">
            本机试听 ·{' '}
            <span className="phrase">
              {candidate.seconds.toFixed(1)} 秒{!localOnly && '，尚未上传'}
            </span>
          </p>
          {url && (
            <audio
              ref={recording}
              controls
              preload="none"
              src={url}
              onPlay={stop}
              aria-label="试听本机录音"
            />
          )}
          {!localOnly && (
            <label className="voice-consent">
              <input
                type="checkbox"
                className="select-box"
                disabled={busy}
                checked={consent}
                onChange={(e) => setConsent(e.target.checked)}
              />
              <span className="voice-consent-copy">
                <span>
                  <span className="phrase">这是我成年后的录音，</span>
                  <span className="phrase">或录音中的成年人</span>
                  <span className="phrase">已明确授权我使用。</span>
                </span>
                <span>
                  <span className="phrase">我同意加密保存录音。</span>
                  <span className="phrase">选用该音色合成语音时，</span>
                  <span className="phrase">录音会发给小米 MIMO。</span>
                </span>
              </span>
            </label>
          )}
          <div className="private-voice-line voice-save-actions">
            <button className="text-button" type="button" disabled={busy} onClick={clear}>
              取消
            </button>
            {!localOnly && (
              <button
                className="text-button"
                type="button"
                disabled={busy || !consent}
                onClick={() => void save()}
              >
                {stage === 'saving' ? '保存中…' : '保存音色'}
              </button>
            )}
          </div>
        </div>
      )}
      {error && (
        <p className="danger" role="alert">
          {error}
        </p>
      )}
      {confirm && (
        <AlertDialog
          title="删除专属音色？"
          message={
            <div className="dialog-copy">
              <p>录音删除后无法恢复，已发出的语音仍会保留。</p>
              {selected && <p>TA 将恢复默认音色。</p>}
            </div>
          }
          confirmLabel="删除音色"
          pending={stage === 'deleting'}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void remove()}
        />
      )}
    </section>
  );
  if (localOnly) return panel;
  return (
    <>
      {panel}
      <div className="hint voice-usage">
        <p>
          <span className="phrase">试听和保存录音免费。</span>
          <span className="phrase">合成语音按所选模型计费。</span>
        </p>
        <p>
          <span className="phrase">自定义音色只用于语音消息，</span>
          <span className="phrase">通话沿用原音色。</span>
        </p>
      </div>
    </>
  );
}
