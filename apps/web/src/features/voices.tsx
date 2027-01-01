import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Pause, Play } from './old-icons.js';
import { CompanionEndpoints, VoiceEndpoints } from '@weiban/contracts';
import { ApiFailure } from '@weiban/client-core';
import { api } from '../data/client.js';
import { useRemote, friendlyError } from '../data/use-remote.js';
import { showToast } from './toast.js';
import { CheckSlot, MenuRow, NavBar } from './shell-kit.js';
import { isDedicatedVoiceSelected, resolveDedicatedVoice } from './voice-sample.js';

const NO_DEDICATED_HINT = '该角色暂无专属音色。\n可以尝试自定义音色。';
type StaleRef<T> = { value: T } | null;

function releaseAudio(element: HTMLAudioElement | null) {
  if (!element) return;
  element.onended = null;
  element.onerror = null;
  element.pause();
  element.removeAttribute('src');
  if (typeof element.load === 'function') element.load();
}

/**
 * 单聊高级「TA 的声音」一级页：仅展示「专属音色」和「自定义音色」两项。
 * 专属音色严格以 characterVoices.dedicatedVoiceId 为准，无专属时灰显，点按给出两行短提示。
 */
export function VoicePickerPage() {
  const { characterId = '' } = useParams();
  return <VoicePicker key={api.ownerKey() + '|' + characterId} characterId={characterId} />;
}

function VoicePicker({ characterId }: { characterId: string }) {
  const owner = api.ownerKey();
  const [busy, setBusy] = useState(false);
  const voices = useRemote(
    VoiceEndpoints.characterVoices,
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
  const personal = useRemote(
    VoiceEndpoints.personalVoice,
    { params: { characterId }, networkOnly: true },
    true,
    'focus',
  );
  const [playing, setPlaying] = useState(false);
  const [staleVoices, setStaleVoices] = useState<StaleRef<typeof voices.data>>(null);
  const [staleCompanion, setStaleCompanion] = useState<StaleRef<typeof companion.data>>(null);
  const [stalePersonal, setStalePersonal] = useState<StaleRef<typeof personal.data>>(null);

  const audio = useRef<HTMLAudioElement | null>(null);
  const playingUrl = useRef<string | null>(null);
  const playingVoiceId = useRef<string | null>(null);
  const mounted = useRef(false);
  const epoch = useRef(0);

  const voicesInvalid =
    !!voices.error || (staleVoices !== null && voices.data === staleVoices.value);
  const companionInvalid =
    !!companion.error || (staleCompanion !== null && companion.data === staleCompanion.value);
  const personalNotFound = personal.errorCode === 'not_found';
  const personalInvalid =
    !!personal.error || (stalePersonal !== null && personal.data === stalePersonal.value);
  const authoritativeError =
    voices.error || companion.error || (personalNotFound ? personal.error : '');
  const authoritative =
    !!voices.data &&
    !!companion.data &&
    !voicesInvalid &&
    !companionInvalid &&
    !personalNotFound &&
    !authoritativeError;

  const voicesData = authoritative ? voices.data : undefined;
  const current = authoritative ? (companion.data?.voiceId ?? null) : null;
  const dedicated = resolveDedicatedVoice(voicesData);
  const personalSample = authoritative && !personalInvalid ? (personal.data?.sample ?? null) : null;
  const personalVoiceId = personalSample?.voiceId ?? null;
  const customSelected = !!personalVoiceId && current === personalVoiceId;
  const dedicatedSelected = isDedicatedVoiceSelected(current, voicesData, personalVoiceId);

  const authoritativeRef = useRef(false);
  authoritativeRef.current = authoritative;

  const stop = useCallback(() => {
    releaseAudio(audio.current);
    audio.current = null;
    playingUrl.current = null;
    playingVoiceId.current = null;
    setPlaying(false);
  }, []);

  useEffect(() => {
    if (voices.error) {
      setStaleVoices((old) => (old?.value === voices.data ? old : { value: voices.data }));
    } else if (staleVoices !== null && voices.data !== staleVoices.value) {
      setStaleVoices(null);
    }
  }, [voices.error, voices.data, staleVoices]);

  useEffect(() => {
    if (companion.error) {
      setStaleCompanion((old) => (old?.value === companion.data ? old : { value: companion.data }));
    } else if (staleCompanion !== null && companion.data !== staleCompanion.value) {
      setStaleCompanion(null);
    }
  }, [companion.error, companion.data, staleCompanion]);

  useEffect(() => {
    if (personal.error) {
      setStalePersonal((old) => (old?.value === personal.data ? old : { value: personal.data }));
    } else if (stalePersonal !== null && personal.data !== stalePersonal.value) {
      setStalePersonal(null);
    }
  }, [personal.error, personal.data, stalePersonal]);

  useEffect(() => {
    if (
      !authoritative ||
      !dedicated?.sampleUrl ||
      (playingUrl.current && playingUrl.current !== dedicated.sampleUrl) ||
      (playingVoiceId.current && playingVoiceId.current !== dedicated.voiceId)
    ) {
      if (audio.current || playing) stop();
    }
    if (!authoritative) {
      epoch.current++;
      setBusy(false);
    }
  }, [authoritative, dedicated?.sampleUrl, dedicated?.voiceId, playing, stop]);

  useEffect(() => {
    mounted.current = true;
    const onUnauthenticated = () => {
      epoch.current++;
      stop();
      setBusy(false);
    };
    window.addEventListener('weiban:unauthenticated', onUnauthenticated);
    return () => {
      mounted.current = false;
      window.removeEventListener('weiban:unauthenticated', onUnauthenticated);
      releaseAudio(audio.current);
      audio.current = null;
      playingUrl.current = null;
    };
  }, [characterId, stop]);

  function previewDedicated() {
    if (!authoritative || api.ownerKey() !== owner || !dedicated?.sampleUrl) return;
    if (playing) {
      stop();
      return;
    }
    stop();
    const url = dedicated.sampleUrl;
    const element = new Audio(url);
    audio.current = element;
    playingUrl.current = url;
    playingVoiceId.current = dedicated.voiceId;
    element.onended = () => {
      if (audio.current === element) {
        audio.current = null;
        playingUrl.current = null;
        setPlaying(false);
      }
    };
    element.onerror = () => {
      if (audio.current !== element) return;
      audio.current = null;
      playingUrl.current = null;
      setPlaying(false);
      if (mounted.current && api.ownerKey() === owner && authoritativeRef.current)
        showToast('试听加载失败');
    };
    setPlaying(true);
    void element.play().catch(() => {
      if (audio.current === element) {
        audio.current = null;
        playingUrl.current = null;
        setPlaying(false);
        if (mounted.current && api.ownerKey() === owner && authoritativeRef.current)
          showToast('试听加载失败');
      }
    });
  }

  function chooseDedicated() {
    if (!authoritative) return;
    if (!dedicated) {
      stop();
      showToast(NO_DEDICATED_HINT, 2500);
      return;
    }
    if (busy || dedicatedSelected || api.ownerKey() !== owner) return;
    const seq = ++epoch.current;
    setBusy(true);
    stop();
    void api
      .call(CompanionEndpoints.updateForCharacter, {
        params: { characterId },
        body: { voiceId: dedicated.voiceId },
      })
      .then((value) => {
        if (
          mounted.current &&
          api.ownerKey() === owner &&
          seq === epoch.current &&
          authoritativeRef.current
        ) {
          companion.reconcile(() => value);
        }
      })
      .catch((e) => {
        if (!mounted.current || api.ownerKey() !== owner || seq !== epoch.current) return;
        if (e instanceof ApiFailure && (e.code === 'not_found' || e.status === 404)) {
          setStaleVoices({ value: voices.data });
          setStaleCompanion({ value: companion.data });
          setStalePersonal({ value: personal.data });
          voices.refresh();
          personal.refresh();
        }
        companion.refresh();
        showToast(friendlyError(e));
      })
      .finally(() => {
        if (mounted.current && seq === epoch.current) setBusy(false);
      });
  }

  const readFailed = !!authoritativeError;
  const loading = !readFailed && !authoritative;

  return (
    <main className="voice-options">
      <NavBar title="TA 的声音" fallback={`/characters/${characterId}`} />
      {loading && (
        <div className="panel rows" aria-busy="true">
          {[0, 1].map((i) => (
            <div key={i} className="skeleton-row" />
          ))}
        </div>
      )}
      {readFailed && (
        <div className="empty" role="alert">
          <p>{authoritativeError || '暂时无法读取音色'}</p>
          <button
            type="button"
            className="text-button"
            onClick={() => {
              voices.refresh();
              companion.refresh();
              personal.refresh();
            }}
          >
            重试
          </button>
        </div>
      )}
      {authoritative && (
        <div className="panel voice-list">
          <div className={`voice-row${dedicated ? '' : ' is-unavailable'}`}>
            <button
              type="button"
              className="voice-choose"
              aria-pressed={dedicatedSelected}
              data-unavailable={!dedicated ? 'true' : undefined}
              disabled={busy && !!dedicated}
              onClick={chooseDedicated}
            >
              <span className="voice-name">{busy ? '选用中…' : '专属音色'}</span>
            </button>
            {dedicated?.sampleUrl && (
              <button
                type="button"
                className="icon-button voice-preview-btn"
                aria-label={playing ? '停止试听' : '试听专属音色'}
                onClick={previewDedicated}
              >
                {playing ? <Pause size={19} /> : <Play size={19} />}
              </button>
            )}
            {dedicatedSelected && (
              <span className="voice-end-slot">
                <CheckSlot checked />
              </span>
            )}
          </div>
          <MenuRow
            to={`/characters/${characterId}/voice/custom`}
            label="自定义音色"
            value={!customSelected && personalSample ? '已保存' : undefined}
            right={customSelected ? <CheckSlot checked /> : undefined}
          />
        </div>
      )}
    </main>
  );
}

/** 入口不依赖音色库或合成线路。仅按专属或自定义状态展示简短摘要。 */
export function VoiceRow({
  characterId,
  voiceId,
}: {
  characterId: string;
  voiceId: string | null;
}) {
  const voices = useRemote(
    VoiceEndpoints.characterVoices,
    { params: { characterId }, networkOnly: true },
    true,
    'focus',
  );
  const own = useRemote(
    VoiceEndpoints.personalVoice,
    { params: { characterId }, networkOnly: true },
    !!voiceId,
    'focus',
  );
  const voicesData = voices.error ? undefined : voices.data;
  const personalId = own.error ? null : (own.data?.sample?.voiceId ?? null);
  const customSelected = !!voiceId && personalId === voiceId;
  const dedicatedSelected = isDedicatedVoiceSelected(voiceId, voicesData, personalId);
  const value = customSelected ? '自定义音色' : dedicatedSelected ? '专属音色' : undefined;
  return <MenuRow to={`/characters/${characterId}/voice`} label="TA 的声音" value={value} />;
}
