import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { CompanionEndpoints, VoiceEndpoints as V } from '@weiban/contracts';
import { ApiFailure } from '@weiban/client-core';
import { api } from '../data/client.js';
import { friendlyError, useRemote } from '../data/use-remote.js';
import { AlertDialog, showToast } from './toast.js';
import { CheckSlot, NavBar } from './shell-kit.js';
import { decodePersonalPreviewWav, prepareVoiceSample } from './voice-sample.js';

type Stage = 'reading' | 'saving' | 'previewing' | 'choosing' | 'deleting' | null;

/**
 * 自定义音色子页：上传前仅本机试听原录音；授权保存后可调用固定短句合成试听（MIMO），
 * 区分原录音与合成效果，支持选用与删除。模型固定 MIMO，无需用户切换语音消息模型。
 */
export function CustomVoicePage() {
  const { characterId = '' } = useParams();
  return <CustomVoice key={api.ownerKey() + '|' + characterId} characterId={characterId} />;
}

function CustomVoice({ characterId }: { characterId: string }) {
  const owner = api.ownerKey();
  const data = useRemote(
    V.personalVoice,
    { params: { characterId }, networkOnly: true },
    true,
    'focus',
  );
  const companion = useRemote(
    CompanionEndpoints.getForCharacter,
    { params: { characterId }, networkOnly: true },
    true,
    'focus',
  );
  const status = data.data;
  const sample = status?.sample ?? null;
  const unavailable = status?.state === 'unavailable';
  const companionReady = !!companion.data && !companion.error;

  const input = useRef<HTMLInputElement>(null);
  const originalAudio = useRef<HTMLAudioElement>(null);
  const synthAudio = useRef<HTMLAudioElement>(null);
  const live = useRef(false);
  const epoch = useRef(0);
  const previewAbort = useRef<AbortController | null>(null);
  const synthUrlRef = useRef('');

  const [candidate, setCandidate] = useState<Awaited<ReturnType<typeof prepareVoiceSample>> | null>(
    null,
  );
  const [localUrl, setLocalUrl] = useState('');
  const [consent, setConsent] = useState(false);
  const [synth, setSynth] = useState<{ voiceId: string; url: string } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>(null);
  const [error, setError] = useState('');
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);

  const current = chosen !== undefined ? chosen : (companion.data?.voiceId ?? null);
  const selected = !!sample && current === sample.voiceId;
  const activeSynth = sample && synth?.voiceId === sample.voiceId ? synth : null;

  const replaceSynth = useCallback((next: { voiceId: string; url: string } | null) => {
    synthAudio.current?.pause();
    if (synthUrlRef.current && synthUrlRef.current !== next?.url) {
      URL.revokeObjectURL(synthUrlRef.current);
    }
    synthUrlRef.current = next?.url ?? '';
    setSynth(next);
  }, []);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      previewAbort.current?.abort();
      previewAbort.current = null;
      if (synthUrlRef.current) {
        URL.revokeObjectURL(synthUrlRef.current);
        synthUrlRef.current = '';
      }
    };
  }, []);

  useEffect(() => {
    if (!candidate) {
      setLocalUrl('');
      return;
    }
    const src = URL.createObjectURL(candidate.wav);
    setLocalUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [candidate]);

  useEffect(() => {
    const active = originalAudio.current;
    return () => {
      active?.pause();
    };
  }, [localUrl]);

  useEffect(() => {
    if (!sample || unavailable) {
      previewAbort.current?.abort();
      previewAbort.current = null;
      setStage((currentStage) => (currentStage === 'previewing' ? null : currentStage));
    }
    if (synth && (!sample || synth.voiceId !== sample.voiceId)) {
      replaceSynth(null);
    }
  }, [sample, unavailable, synth, replaceSynth]);

  useEffect(() => {
    if (!activeSynth) return;
    const active = synthAudio.current;
    void active?.play().catch(() => {});
    return () => {
      active?.pause();
    };
  }, [activeSynth]);

  function valid(seq: number) {
    return live.current && api.ownerKey() === owner && seq === epoch.current;
  }

  function clearLocal() {
    epoch.current++;
    originalAudio.current?.pause();
    setCandidate(null);
    setConsent(false);
    setStage(null);
    setError('');
  }

  function cancelPreview() {
    epoch.current++;
    previewAbort.current?.abort();
    previewAbort.current = null;
    setStage(null);
    setError('');
  }

  async function read(file: File) {
    if (stage || api.ownerKey() !== owner) return;
    clearLocal();
    setStage('reading');
    const seq = epoch.current;
    try {
      const picked = await prepareVoiceSample(file);
      if (valid(seq)) setCandidate(picked);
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
      !consent ||
      sample ||
      !status ||
      unavailable ||
      api.ownerKey() !== owner
    )
      return;
    const seq = ++epoch.current;
    originalAudio.current?.pause();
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
      if (valid(seq)) setStage(null);
    }
  }

  async function previewSynth() {
    if (!sample || stage || unavailable || api.ownerKey() !== owner) return;
    const voiceId = sample.voiceId;
    const seq = ++epoch.current;
    previewAbort.current?.abort();
    const controller = new AbortController();
    previewAbort.current = controller;
    synthAudio.current?.pause();
    setStage('previewing');
    setError('');
    try {
      const result = await api.call(V.previewPersonalVoice, {
        params: { characterId, voiceId },
        signal: controller.signal,
        timeoutMs: 30_000,
      });
      const blob = decodePersonalPreviewWav(result.audioBase64);
      const nextUrl = URL.createObjectURL(blob);
      if (!valid(seq)) {
        URL.revokeObjectURL(nextUrl);
        return;
      }
      replaceSynth({ voiceId, url: nextUrl });
    } catch (e) {
      if (!valid(seq)) return;
      if (controller.signal.aborted || (e instanceof ApiFailure && e.code === 'request_cancelled'))
        return;
      setError(
        e instanceof ApiFailure
          ? friendlyError(e)
          : e instanceof Error && e.message
            ? e.message
            : '合成试听失败，请稍后重试',
      );
    } finally {
      if (previewAbort.current === controller) previewAbort.current = null;
      if (valid(seq)) setStage(null);
    }
  }

  async function chooseCustom() {
    if (!sample || unavailable || !companionReady || selected || stage || api.ownerKey() !== owner)
      return;
    const seq = ++epoch.current;
    synthAudio.current?.pause();
    setStage('choosing');
    setError('');
    setChosen(sample.voiceId);
    try {
      const updated = await api.call(CompanionEndpoints.updateForCharacter, {
        params: { characterId },
        body: { voiceId: sample.voiceId },
      });
      if (!valid(seq)) return;
      companion.reconcile(() => updated);
      setChosen(undefined);
      showToast('已选用自定义音色', 1500, 'success');
    } catch (e) {
      if (!valid(seq)) return;
      setChosen(undefined);
      companion.refresh();
      data.refresh();
      setError(friendlyError(e));
    } finally {
      if (valid(seq)) setStage(null);
    }
  }

  async function remove() {
    const id = confirm;
    if (!id || stage || api.ownerKey() !== owner) return;
    if (sample?.voiceId !== id) {
      setConfirm(null);
      data.refresh();
      return;
    }
    const seq = ++epoch.current;
    previewAbort.current?.abort();
    previewAbort.current = null;
    originalAudio.current?.pause();
    synthAudio.current?.pause();
    setStage('deleting');
    setError('');
    try {
      await api.call(V.deletePersonalVoice, { params: { characterId, voiceId: id } });
      if (!valid(seq)) return;
      replaceSynth(null);
      setChosen(undefined);
      companion.reconcile((old) => (old.voiceId === id ? { ...old, voiceId: null } : old));
      data.reconcile((old) => ({ ...old, sample: null }));
      setCandidate(null);
      setConsent(false);
      showToast('已删除自定义音色');
    } catch (e) {
      if (valid(seq)) {
        setError(friendlyError(e));
        data.refresh();
      }
    } finally {
      if (valid(seq)) {
        setConfirm(null);
        setStage(null);
      }
    }
  }

  const loading = (data.loading && !data.data) || (companion.loading && !companion.data);
  const readFailed =
    !loading && (!!data.error || !!companion.error) && (!status || !companion.data);

  return (
    <main className="voice-options custom-voice-page">
      <NavBar title="自定义音色" fallback={`/characters/${characterId}/voice`} />
      {loading && (
        <div className="panel rows" aria-busy="true">
          {[0, 1].map((i) => (
            <div key={i} className="skeleton-row" />
          ))}
        </div>
      )}
      {readFailed && (
        <div className="empty">
          <p>暂时无法读取自定义音色</p>
          <button
            type="button"
            className="text-button"
            onClick={() => {
              data.refresh();
              companion.refresh();
            }}
          >
            重试
          </button>
        </div>
      )}
      {status && companion.data && !readFailed && (
        <>
          <section className="panel private-voice" aria-label="自定义音色">
            <div className="private-voice-line">
              <span className="my-voice-name">
                {sample ? '我的自定义音色' : '我的录音'}
                {selected && <CheckSlot checked />}
              </span>
              {sample ? (
                <button
                  type="button"
                  className="text-button danger"
                  disabled={!!stage}
                  onClick={() => setConfirm(sample.voiceId)}
                >
                  删除
                </button>
              ) : (
                <button
                  type="button"
                  className="text-button"
                  disabled={!!stage}
                  onClick={() => input.current?.click()}
                >
                  {candidate ? '重选录音' : unavailable ? '选择原录音' : '选择录音'}
                </button>
              )}
            </div>
            <input
              ref={input}
              hidden
              type="file"
              accept="audio/*"
              aria-label="选择自定义音色录音"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void read(file);
              }}
            />
            {unavailable && (
              <p role="status" className="voice-status-note">
                <span className="phrase">自定义音色合成服务暂不可用。</span>
                {sample ? (
                  <>
                    <span className="phrase">恢复前无法试听合成效果或新选用，</span>
                    <span className="phrase">仍可删除已保存录音。</span>
                  </>
                ) : (
                  !candidate && (
                    <>
                      <span className="phrase">可在本机听 3 至 20 秒原录音，</span>
                      <span className="phrase">暂不支持上传与合成。</span>
                    </>
                  )
                )}
              </p>
            )}
            {!sample && !candidate && !unavailable && (
              <p>
                <span className="phrase">上传 3 至 20 秒清晰人声，</span>
                <span className="phrase">保存后可免费试听合成效果。</span>
                <span className="voice-replace-note">
                  <span className="phrase">单角色限一条，仅你可用。</span>
                </span>
              </p>
            )}
            {stage === 'reading' && (
              <p role="status">
                正在读取录音…{' '}
                <button type="button" className="text-button" onClick={clearLocal}>
                  取消
                </button>
              </p>
            )}
            {!sample && candidate && (
              <div className="private-voice-preview">
                <p className="voice-preview-duration">
                  <span className="phrase">原录音试听 · {candidate.seconds.toFixed(1)} 秒</span>
                  <span className="phrase">
                    {unavailable ? '（仅本机播放）' : '（原声，尚未上传）'}
                  </span>
                </p>
                {localUrl && (
                  <audio
                    ref={originalAudio}
                    controls
                    preload="none"
                    src={localUrl}
                    aria-label="试听原录音"
                  />
                )}
                {!unavailable && (
                  <>
                    <p className="voice-preview-note">
                      <span className="phrase">此处为录音原声，</span>
                      <span className="phrase">保存后可试听小米 MIMO 合成效果。</span>
                    </p>
                    <label className="voice-consent">
                      <input
                        type="checkbox"
                        className="select-box"
                        disabled={!!stage}
                        checked={consent}
                        onChange={(e) => setConsent(e.target.checked)}
                      />
                      <span className="voice-consent-copy">
                        <span>
                          <span className="phrase">这是我成年后的录音，</span>
                          <span className="phrase">或录音中的成年人已明确授权我使用。</span>
                        </span>
                        <span>
                          <span className="phrase">同意加密保存录音，</span>
                          <span className="phrase">合成试听与语音消息将发给小米 MIMO。</span>
                        </span>
                      </span>
                    </label>
                  </>
                )}
                <div className="private-voice-line voice-save-actions">
                  <button
                    className="text-button"
                    type="button"
                    disabled={stage === 'saving'}
                    onClick={clearLocal}
                  >
                    取消
                  </button>
                  {!unavailable && (
                    <button
                      className="text-button"
                      type="button"
                      disabled={!!stage || !consent}
                      onClick={() => void save()}
                    >
                      {stage === 'saving' ? '保存中…' : '保存音色'}
                    </button>
                  )}
                </div>
              </div>
            )}
            {sample && (
              <div className="private-voice-saved">
                <p className="voice-meta">
                  <span className="phrase numeric">
                    已保存 {(sample.durationMs / 1000).toFixed(1)} 秒
                  </span>
                  {' · '}
                  <span className="phrase numeric">{Math.ceil(sample.sizeBytes / 1024)} KB</span>
                  {selected && (
                    <>
                      {' · '}
                      <span className="phrase voice-selected-label">当前已选用</span>
                    </>
                  )}
                </p>
                <p className="voice-replace-note">
                  <span className="phrase">更换录音前请先删除现有音色。</span>
                </p>
                {stage === 'previewing' && (
                  <p role="status" className="voice-synth-status">
                    <span className="phrase">正在合成固定短句…</span>{' '}
                    <button type="button" className="text-button" onClick={cancelPreview}>
                      取消
                    </button>
                  </p>
                )}
                {activeSynth && (
                  <div className="private-voice-preview voice-synth-box">
                    <p className="voice-preview-duration">
                      <span className="phrase">合成效果试听</span>
                      <span className="phrase">（固定短句 · 小米 MIMO）</span>
                    </p>
                    <audio
                      ref={synthAudio}
                      controls
                      preload="auto"
                      src={activeSynth.url}
                      aria-label="试听合成效果"
                    />
                  </div>
                )}
                {!unavailable && (
                  <div className="private-voice-line voice-save-actions voice-saved-actions">
                    <button
                      type="button"
                      className="text-button"
                      disabled={!!stage}
                      onClick={() => void previewSynth()}
                    >
                      {stage === 'previewing' ? '合成中…' : activeSynth ? '重新合成' : '试听合成'}
                    </button>
                    {!selected && (
                      <button
                        type="button"
                        className="text-button"
                        disabled={!!stage || !companionReady}
                        onClick={() => void chooseCustom()}
                      >
                        {stage === 'choosing' ? '选用中…' : '选用音色'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
            {error && (
              <p className="danger" role="alert">
                {error}
              </p>
            )}
            {confirm && (
              <AlertDialog
                title="删除自定义音色？"
                message={
                  <div className="dialog-copy">
                    <p>录音删除后无法恢复，已发出的语音仍会保留。</p>
                    {selected && <p>删除后将停止使用自定义音色。</p>}
                  </div>
                }
                confirmLabel="删除音色"
                pending={stage === 'deleting'}
                onCancel={() => setConfirm(null)}
                onConfirm={() => void remove()}
              />
            )}
          </section>
          {!unavailable && (
            <div className="hint voice-usage">
              <p>
                <span className="phrase">试听与保存免费，</span>
                <span className="phrase">语音消息固定由小米 MIMO 合成，</span>
                <span className="phrase">按量计费。</span>
              </p>
              <p>
                <span className="phrase">不影响已选语音模型，</span>
                <span className="phrase">通话沿用原音色。</span>
              </p>
            </div>
          )}
        </>
      )}
    </main>
  );
}
