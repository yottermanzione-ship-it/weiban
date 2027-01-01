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
type StaleRef<T> = { value: T } | null;

function stopAudioElement(node: HTMLAudioElement | null) {
  if (!node) return;
  node.pause();
  node.removeAttribute('src');
  if (typeof node.load === 'function') node.load();
}

function isNotFoundFailure(error: unknown) {
  return error instanceof ApiFailure && (error.code === 'not_found' || error.status === 404);
}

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

  const input = useRef<HTMLInputElement>(null);
  const originalAudio = useRef<HTMLAudioElement>(null);
  const synthAudio = useRef<HTMLAudioElement>(null);
  const live = useRef(false);
  const epoch = useRef(0);
  const previewAbort = useRef<AbortController | null>(null);
  const activeRequestVoiceId = useRef<string | null>(null);
  const synthUrlRef = useRef('');
  const localUrlRef = useRef('');

  const [candidate, setCandidate] = useState<Awaited<ReturnType<typeof prepareVoiceSample>> | null>(
    null,
  );
  const [localUrl, setLocalUrl] = useState('');
  const [consent, setConsent] = useState(false);
  const [synth, setSynth] = useState<{ voiceId: string; url: string } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>(null);
  const [error, setError] = useState('');
  const [playbackHint, setPlaybackHint] = useState('');
  const [stalePersonal, setStalePersonal] = useState<StaleRef<typeof data.data>>(null);
  const [staleCompanion, setStaleCompanion] = useState<StaleRef<typeof companion.data>>(null);

  const personalInvalid =
    !!data.error || (stalePersonal !== null && data.data === stalePersonal.value);
  const companionInvalid =
    !!companion.error || (staleCompanion !== null && companion.data === staleCompanion.value);
  const authoritativeError = data.error || companion.error;
  const authoritative =
    !!data.data && !!companion.data && !personalInvalid && !companionInvalid && !authoritativeError;
  const status = authoritative ? data.data : undefined;
  const sample = status?.sample ?? null;
  const unavailable = !status || status.state === 'unavailable';
  const companionReady = authoritative;
  const current = authoritative ? (companion.data?.voiceId ?? null) : null;
  const selected = !!sample && current === sample.voiceId;
  const synthAllowed = authoritative && !!sample && !unavailable;
  const activeSynth = synthAllowed && synth?.voiceId === sample.voiceId ? synth : null;

  const synthVoiceRef = useRef<string | null>(null);
  const authoritativeRef = useRef(false);
  synthVoiceRef.current = synthAllowed && sample ? sample.voiceId : null;
  authoritativeRef.current = authoritative;

  const replaceSynth = useCallback((next: { voiceId: string; url: string } | null) => {
    stopAudioElement(synthAudio.current);
    if (synthUrlRef.current && synthUrlRef.current !== next?.url) {
      URL.revokeObjectURL(synthUrlRef.current);
    }
    synthUrlRef.current = next?.url ?? '';
    setPlaybackHint('');
    setSynth(next);
  }, []);

  const revokeLocal = useCallback(() => {
    stopAudioElement(originalAudio.current);
    if (localUrlRef.current) {
      URL.revokeObjectURL(localUrlRef.current);
      localUrlRef.current = '';
    }
    setLocalUrl('');
    setCandidate(null);
    setConsent(false);
  }, []);

  const abortPreview = useCallback(() => {
    previewAbort.current?.abort();
    previewAbort.current = null;
  }, []);

  useEffect(() => {
    if (data.error) {
      setStalePersonal((old) => (old?.value === data.data ? old : { value: data.data }));
    } else if (stalePersonal !== null && data.data !== stalePersonal.value) {
      setStalePersonal(null);
    }
  }, [data.error, data.data, stalePersonal]);

  useEffect(() => {
    if (companion.error) {
      setStaleCompanion((old) => (old?.value === companion.data ? old : { value: companion.data }));
    } else if (staleCompanion !== null && companion.data !== staleCompanion.value) {
      setStaleCompanion(null);
    }
  }, [companion.error, companion.data, staleCompanion]);

  useEffect(() => {
    live.current = true;
    const onUnauthenticated = () => {
      epoch.current++;
      abortPreview();
      replaceSynth(null);
      revokeLocal();
      setConfirm(null);
      setStage(null);
      setError('');
    };
    window.addEventListener('weiban:unauthenticated', onUnauthenticated);
    return () => {
      live.current = false;
      window.removeEventListener('weiban:unauthenticated', onUnauthenticated);
      abortPreview();
      if (synthUrlRef.current) {
        URL.revokeObjectURL(synthUrlRef.current);
        synthUrlRef.current = '';
      }
      if (localUrlRef.current) {
        URL.revokeObjectURL(localUrlRef.current);
        localUrlRef.current = '';
      }
    };
  }, [abortPreview, replaceSynth, revokeLocal]);

  useEffect(() => {
    if (!candidate) {
      if (localUrlRef.current) {
        URL.revokeObjectURL(localUrlRef.current);
        localUrlRef.current = '';
      }
      setLocalUrl('');
      return;
    }
    const src = URL.createObjectURL(candidate.wav);
    localUrlRef.current = src;
    setLocalUrl(src);
    return () => {
      if (localUrlRef.current === src) {
        localUrlRef.current = '';
        URL.revokeObjectURL(src);
      }
    };
  }, [candidate]);

  useEffect(() => {
    const active = originalAudio.current;
    return () => stopAudioElement(active);
  }, [localUrl]);

  // 权威状态失效（如 focus 后 404/错误或切账号）时立即停播、撤销全部 blob、中止旧请求并清空未上传草稿。
  useEffect(() => {
    if (!authoritativeError && !personalInvalid && !companionInvalid) return;
    epoch.current++;
    abortPreview();
    activeRequestVoiceId.current = null;
    if (synthUrlRef.current || synth) replaceSynth(null);
    if (candidate || localUrlRef.current) revokeLocal();
    setConfirm(null);
    setStage(null);
  }, [
    authoritativeError,
    personalInvalid,
    companionInvalid,
    abortPreview,
    replaceSynth,
    revokeLocal,
    synth,
    candidate,
  ]);

  // 录音删除、换录音或同编号切为 unavailable 时，立即撤销旧合成音频、blob、失效授权与在途请求。
  useEffect(() => {
    if (!authoritative) return;
    const sampleId = sample?.voiceId ?? null;
    if (!synthAllowed) {
      if (previewAbort.current || stage === 'previewing' || stage === 'choosing') {
        epoch.current++;
        abortPreview();
        activeRequestVoiceId.current = null;
        setStage((currentStage) =>
          currentStage === 'previewing' || currentStage === 'choosing' ? null : currentStage,
        );
      }
      if (synthUrlRef.current || synth) replaceSynth(null);
    } else {
      if (activeRequestVoiceId.current && activeRequestVoiceId.current !== sampleId) {
        epoch.current++;
        abortPreview();
        activeRequestVoiceId.current = null;
        setStage((currentStage) =>
          currentStage === 'previewing' || currentStage === 'choosing' ? null : currentStage,
        );
      }
      if (synth && sample && synth.voiceId !== sample.voiceId) {
        replaceSynth(null);
      }
    }
    if (unavailable && consent) {
      setConsent(false);
    }
    if (sample && (candidate || localUrlRef.current)) {
      revokeLocal();
    }
    if (confirm && confirm !== sampleId) {
      setConfirm(null);
    }
  }, [
    authoritative,
    synthAllowed,
    unavailable,
    consent,
    sample,
    synth,
    candidate,
    confirm,
    stage,
    abortPreview,
    replaceSynth,
    revokeLocal,
  ]);

  useEffect(() => {
    if (!activeSynth) return;
    const active = synthAudio.current;
    const expectedUrl = activeSynth.url;
    if (active) {
      void active.play().catch((err: unknown) => {
        if (!live.current || synthUrlRef.current !== expectedUrl) return;
        const name = err instanceof DOMException ? err.name : err instanceof Error ? err.name : '';
        if (name === 'AbortError') return;
        if (name === 'NotAllowedError') {
          setPlaybackHint('合成已完成，请点播放试听。');
          return;
        }
        setPlaybackHint('');
        setError('音频无法播放，请重新合成试听。');
      });
    }
    return () => stopAudioElement(active);
  }, [activeSynth]);

  function valid(seq: number) {
    return live.current && api.ownerKey() === owner && seq === epoch.current;
  }

  function clearLocal() {
    epoch.current++;
    revokeLocal();
    setStage(null);
    setError('');
  }

  function cancelPreview() {
    epoch.current++;
    abortPreview();
    setStage(null);
    setError('');
  }

  async function read(file: File) {
    if (!authoritative || stage || api.ownerKey() !== owner) return;
    clearLocal();
    setStage('reading');
    const seq = epoch.current;
    try {
      const picked = await prepareVoiceSample(file);
      if (valid(seq) && authoritativeRef.current) setCandidate(picked);
    } catch (e) {
      if (valid(seq) && authoritativeRef.current)
        setError(e instanceof Error ? e.message : '读取失败，请换一段录音');
    } finally {
      if (valid(seq)) setStage(null);
    }
  }

  async function save() {
    if (
      !authoritative ||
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
    stopAudioElement(originalAudio.current);
    setStage('saving');
    setError('');
    try {
      const saved = await api.call(V.uploadPersonalVoice, {
        params: { characterId },
        query: { authorization: 'adult_consent_v1' },
        file: candidate.wav,
        fileName: 'sample.wav',
      });
      if (!valid(seq) || !authoritativeRef.current) return;
      data.reconcile((old) => ({ ...old, sample: saved }));
      revokeLocal();
      showToast('录音已保存');
    } catch (e) {
      if (!valid(seq)) return;
      setError(friendlyError(e));
      if (isNotFoundFailure(e)) {
        revokeLocal();
        setStalePersonal({ value: data.data });
        setStaleCompanion({ value: companion.data });
        companion.refresh();
      }
      data.refresh();
    } finally {
      if (valid(seq)) setStage(null);
    }
  }

  async function previewSynth() {
    if (!synthAllowed || !sample || stage || api.ownerKey() !== owner) return;
    const voiceId = sample.voiceId;
    const seq = ++epoch.current;
    abortPreview();
    const controller = new AbortController();
    previewAbort.current = controller;
    activeRequestVoiceId.current = voiceId;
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
      if (!valid(seq) || !authoritativeRef.current || synthVoiceRef.current !== voiceId) {
        URL.revokeObjectURL(nextUrl);
        return;
      }
      replaceSynth({ voiceId, url: nextUrl });
    } catch (e) {
      if (!valid(seq)) return;
      if (controller.signal.aborted || (e instanceof ApiFailure && e.code === 'request_cancelled'))
        return;
      const notFound = isNotFoundFailure(e);
      if (
        notFound ||
        (e instanceof ApiFailure &&
          (e.code === 'conflict' ||
            e.code === 'service_unavailable' ||
            e.status === 409 ||
            e.status === 503))
      ) {
        replaceSynth(null);
      }
      setError(
        e instanceof ApiFailure
          ? friendlyError(e)
          : e instanceof Error && e.message
            ? e.message
            : '合成试听失败，请稍后重试',
      );
      if (notFound) {
        setStalePersonal({ value: data.data });
        setStaleCompanion({ value: companion.data });
        data.refresh();
        companion.refresh();
      } else if (e instanceof ApiFailure && (e.code === 'conflict' || e.status === 409)) {
        data.refresh();
        companion.refresh();
      }
    } finally {
      if (previewAbort.current === controller) previewAbort.current = null;
      if (activeRequestVoiceId.current === voiceId && valid(seq))
        activeRequestVoiceId.current = null;
      if (valid(seq)) setStage(null);
    }
  }

  async function chooseCustom() {
    if (
      !synthAllowed ||
      !sample ||
      !companionReady ||
      selected ||
      stage ||
      api.ownerKey() !== owner
    )
      return;
    const voiceId = sample.voiceId;
    const seq = ++epoch.current;
    activeRequestVoiceId.current = voiceId;
    synthAudio.current?.pause();
    setStage('choosing');
    setError('');
    try {
      const updated = await api.call(CompanionEndpoints.updateForCharacter, {
        params: { characterId },
        body: { voiceId },
      });
      if (!valid(seq) || !authoritativeRef.current || synthVoiceRef.current !== voiceId) return;
      companion.reconcile(() => updated);
      showToast('已选用自定义音色', 1500, 'success');
    } catch (e) {
      if (!valid(seq)) return;
      if (isNotFoundFailure(e)) {
        replaceSynth(null);
        setStalePersonal({ value: data.data });
        setStaleCompanion({ value: companion.data });
      }
      companion.refresh();
      data.refresh();
      setError(friendlyError(e));
    } finally {
      if (activeRequestVoiceId.current === voiceId && valid(seq))
        activeRequestVoiceId.current = null;
      if (valid(seq)) setStage(null);
    }
  }

  async function remove() {
    const id = confirm;
    if (!authoritative || !id || stage || api.ownerKey() !== owner) return;
    if (sample?.voiceId !== id) {
      setConfirm(null);
      data.refresh();
      return;
    }
    const seq = ++epoch.current;
    abortPreview();
    stopAudioElement(originalAudio.current);
    stopAudioElement(synthAudio.current);
    setStage('deleting');
    setError('');
    try {
      await api.call(V.deletePersonalVoice, { params: { characterId, voiceId: id } });
      if (!valid(seq)) return;
      replaceSynth(null);
      companion.reconcile((old) => (old.voiceId === id ? { ...old, voiceId: null } : old));
      data.reconcile((old) => ({ ...old, sample: null }));
      revokeLocal();
      showToast('已删除自定义音色');
    } catch (e) {
      if (valid(seq)) {
        if (isNotFoundFailure(e)) {
          replaceSynth(null);
          setStalePersonal({ value: data.data });
          setStaleCompanion({ value: companion.data });
          companion.refresh();
        }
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

  const readFailed = !!authoritativeError;
  const loading = !readFailed && !authoritative;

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
        <div className="empty" role="alert">
          <p>{authoritativeError || '暂时无法读取自定义音色'}</p>
          <button
            type="button"
            className="text-button"
            onClick={() => {
              setError('');
              data.refresh();
              companion.refresh();
            }}
          >
            重试
          </button>
        </div>
      )}
      {authoritative && status && (
        <>
          <section className="panel private-voice" aria-label="自定义音色">
            <div className="private-voice-line">
              <span className="my-voice-name">
                我的录音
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
                <span className="phrase">选择 3 至 20 秒清晰人声。</span>
                <span className="voice-replace-note">
                  <span className="phrase">每个角色限一条，仅你可用。</span>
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
                  {unavailable && <span className="phrase">（仅本机播放）</span>}
                </p>
                {localUrl && (
                  <audio
                    key={localUrl}
                    ref={originalAudio}
                    controls
                    preload="none"
                    src={localUrl}
                    aria-label="试听原录音"
                    onPlay={() => setError('')}
                    onError={(e) => {
                      if (e.currentTarget.getAttribute('src') !== localUrlRef.current) return;
                      setError('原录音无法播放，请重选录音。');
                    }}
                  />
                )}
                {!unavailable && (
                  <>
                    <p className="voice-preview-note">
                      <span className="phrase">尚未上传。</span>
                      <span className="phrase">保存后可试听合成效果。</span>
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
                          <span className="phrase">或已获成年说话人授权。</span>
                        </span>
                        <span>
                          <span className="phrase">同意加密保存录音，</span>
                          <span className="phrase">并交给小米 MIMO 合成。</span>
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
                  {selected && (
                    <>
                      {' · '}
                      <span className="phrase voice-selected-label">当前已选用</span>
                    </>
                  )}
                </p>
                <p className="voice-replace-note">
                  <span className="phrase">更换前请先删除原录音。</span>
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
                    <p className="voice-preview-duration">合成效果试听</p>
                    <audio
                      key={activeSynth.url}
                      ref={synthAudio}
                      controls
                      preload="auto"
                      src={activeSynth.url}
                      aria-label="试听合成效果"
                      onPlay={() => {
                        setPlaybackHint('');
                        setError('');
                      }}
                      onError={(e) => {
                        if (e.currentTarget.getAttribute('src') !== synthUrlRef.current) return;
                        setPlaybackHint('');
                        setError('音频无法播放，请重新合成试听。');
                      }}
                    />
                    {playbackHint && (
                      <p role="status" className="voice-preview-note">
                        {playbackHint}
                      </p>
                    )}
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
                <span className="phrase">试听和语音消息均由小米 MIMO 合成。</span>
              </p>
              <p>
                <span className="phrase">保存和试听免费，</span>
                <span className="phrase">语音消息按量计费。</span>
                <span className="phrase">通话沿用原音色。</span>
              </p>
            </div>
          )}
        </>
      )}
    </main>
  );
}
