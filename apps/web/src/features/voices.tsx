import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Pause, Play } from './old-icons.js';
import { CompanionEndpoints, VoiceEndpoints } from '@weiban/contracts';
import { api } from '../data/client.js';
import { useRemote, friendlyError } from '../data/use-remote.js';
import { showToast } from './toast.js';
import { CheckSlot, MenuRow, NavBar } from './shell-kit.js';
import { isDedicatedVoiceSelected, resolveDedicatedVoice } from './voice-sample.js';

const NO_DEDICATED_HINT = '该角色暂无专属音色。\n可以尝试自定义音色。';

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
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);
  const [playing, setPlaying] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  const mounted = useRef(false);
  const ready = !!companion.data && !companion.error;
  const current = chosen !== undefined ? chosen : (companion.data?.voiceId ?? null);
  const dedicated = resolveDedicatedVoice(voices.data);
  const personalVoiceId = personal.data?.sample?.voiceId ?? null;
  const customSelected = !!personalVoiceId && current === personalVoiceId;
  const dedicatedSelected = isDedicatedVoiceSelected(current, voices.data, personalVoiceId);

  useEffect(() => {
    if (playing && (voices.error || !dedicated?.sampleUrl)) {
      if (audio.current) {
        audio.current.onended = null;
        audio.current.onerror = null;
        audio.current.pause();
        audio.current = null;
      }
      setPlaying(false);
    }
  }, [voices.error, dedicated?.sampleUrl, playing]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (audio.current) {
        audio.current.onended = null;
        audio.current.onerror = null;
        audio.current.pause();
        audio.current = null;
      }
    };
  }, [characterId]);

  function stop() {
    if (audio.current) {
      audio.current.onended = null;
      audio.current.onerror = null;
      audio.current.pause();
      audio.current = null;
    }
    setPlaying(false);
  }

  function previewDedicated() {
    if (api.ownerKey() !== owner || !dedicated?.sampleUrl) return;
    if (playing) {
      stop();
      return;
    }
    stop();
    const element = new Audio(dedicated.sampleUrl);
    audio.current = element;
    element.onended = () => {
      if (audio.current === element) {
        audio.current = null;
        setPlaying(false);
      }
    };
    element.onerror = () => {
      if (audio.current !== element) return;
      audio.current = null;
      setPlaying(false);
      if (mounted.current && api.ownerKey() === owner) showToast('试听加载失败');
    };
    setPlaying(true);
    void element.play().catch(() => {
      if (audio.current === element) {
        audio.current = null;
        setPlaying(false);
        if (mounted.current && api.ownerKey() === owner) showToast('试听加载失败');
      }
    });
  }

  function chooseDedicated() {
    if (!dedicated) {
      stop();
      showToast(NO_DEDICATED_HINT, 2500);
      return;
    }
    if (!ready || busy || dedicatedSelected || api.ownerKey() !== owner) return;
    setBusy(true);
    stop();
    setChosen(dedicated.voiceId);
    void api
      .call(CompanionEndpoints.updateForCharacter, {
        params: { characterId },
        body: { voiceId: dedicated.voiceId },
      })
      .then((value) => {
        if (mounted.current && api.ownerKey() === owner) {
          companion.reconcile(() => value);
          setChosen(undefined);
        }
      })
      .catch((e) => {
        if (!mounted.current || api.ownerKey() !== owner) return;
        setChosen(undefined);
        companion.refresh();
        showToast(friendlyError(e));
      })
      .finally(() => {
        if (mounted.current) setBusy(false);
      });
  }

  return (
    <main className="voice-options">
      <NavBar title="TA 的声音" fallback={`/characters/${characterId}`} />
      {((voices.loading && !voices.data) || (companion.loading && !companion.data)) && (
        <div className="panel rows" aria-busy="true">
          {[0, 1].map((i) => (
            <div key={i} className="skeleton-row" />
          ))}
        </div>
      )}
      {(voices.error || companion.error) && (
        <div className="empty">
          <p>暂时无法读取音色</p>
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
      {voices.data && !voices.error && ready && (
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
              <span className="voice-name">专属音色</span>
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
            value={!customSelected && personal.data?.sample ? '已保存' : undefined}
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
  const personalId = own.data?.sample?.voiceId ?? null;
  const customSelected = !!voiceId && personalId === voiceId;
  const dedicatedSelected = isDedicatedVoiceSelected(voiceId, voices.data, personalId);
  const value = customSelected ? '自定义音色' : dedicatedSelected ? '专属音色' : undefined;
  return <MenuRow to={`/characters/${characterId}/voice`} label="TA 的声音" value={value} />;
}
