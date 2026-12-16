import { useEffect } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { CallEndpoints, CharacterEndpoints } from '@weiban/contracts';
import { api } from '../data/client.js';
import { useRemote } from '../data/use-remote.js';
import { CaretDown, OldIcon } from './old-icons.js';
import { CharacterAvatar } from './character-avatar.js';
import { hasCallDevice } from './call-device.js';
import { formatDuration } from './media.js';
import { registerPlaybackStop, releaseAudioPlayback } from './audio-playback.js';
import { callSupport, useCall, type CallView } from './call.js';

/** 回铃（4.13）：呼出等待时循环播放 realtime_call_ringback.mp3，来电时同样响铃。 */
function useRingback(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const audio = new Audio('/assets/old-ui/audio/realtime_call_ringback.mp3');
    audio.loop = true;
    const unregister = registerPlaybackStop(() => releaseAudioPlayback(audio));
    void audio.play().catch(() => {});
    return () => {
      unregister();
      releaseAudioPlayback(audio);
    };
  }, [on]);
}

/** 经理最新确认：左麦克风、中取消/挂断、右扬声器；收起位于右上。 */
export default function CallScreen({
  view,
  remark,
  onMinimize,
  onAnswer,
  onDecline,
  onHangUp,
  onMute,
  onReattach,
  onSpeaker,
}: {
  view: CallView;
  remark: string | null;
  onMinimize(): void;
  onAnswer(): void;
  onDecline(): void;
  onHangUp(): void;
  onMute(): void;
  onReattach(): void;
  onSpeaker(): void;
}) {
  const profile = useRemote(CharacterEndpoints.getProfile, {
    params: { characterId: view.call.characterId },
  });
  const name = remark || profile.data?.name || '角色';
  useRingback(!view.remoteMuted && (view.phase === 'outgoing' || view.phase === 'incoming'));
  const nativeOutput = hasCallDevice();
  const knownRoute = !nativeOutput || (view.device && view.device.route !== 'system');
  const speakerOn = nativeOutput ? view.device?.route === 'speaker' : !view.remoteMuted;
  const speakerLabel = knownRoute ? (speakerOn ? '扬声器已开' : '扬声器已关') : '扬声器';
  const status =
    view.phase === 'ended'
      ? view.endText
      : view.reconnecting
        ? '网络不佳，正在重连…'
        : view.phase === 'outgoing'
          ? '等待对方接受邀请'
          : view.phase === 'incoming'
            ? '邀请你语音通话'
            : view.detached
              ? '点击下方按钮继续通话'
              : `通话中 ${formatDuration(view.durationSec)}`;
  return (
    <div
      className={`call-screen wx-call-screen ${view.phase === 'ended' ? 'ending' : ''}`}
      role="dialog"
      aria-label="语音通话"
    >
      {(view.phase === 'active' || view.phase === 'outgoing') && (
        <button className="call-minimize" aria-label="收起通话" onClick={onMinimize}>
          <CaretDown size={24} />
        </button>
      )}
      <div className="wx-call-top">
        <strong className="wx-call-name">{name}</strong>
        <span className="wx-call-status numeric">{status}</span>
        {view.phase !== 'ended' && view.phase !== 'incoming' && (
          <span className="wx-call-note">收起后可继续聊天，请保持微伴在前台</span>
        )}
        <span className="wx-call-speaking">
          {view.phase === 'active' && view.speaking && (
            <span className="voice-wave call-wave" aria-label="对方正在说话">
              <i />
              <i />
              <i />
            </span>
          )}
        </span>
      </div>
      <span className={`wx-call-avatar ${view.phase === 'incoming' ? 'ringing' : ''}`}>
        <CharacterAvatar id={view.call.characterId} size={168} radius={18} />
      </span>
      {view.phase !== 'ended' && (
        <div className={`wx-call-controls ${view.phase === 'incoming' ? 'incoming' : ''}`}>
          {view.phase === 'incoming' ? (
            <>
              <CallButton label="拒绝" kind="decline" onClick={onDecline} icon="drawn/hangup" />
              <CallButton label="接听" kind="accept" onClick={onAnswer} icon="drawn/phone" />
            </>
          ) : view.detached ? (
            <>
              <CallButton label="挂断" kind="decline" onClick={onHangUp} icon="drawn/hangup" />
              <CallButton label="继续" kind="accept" onClick={onReattach} icon="drawn/phone" />
            </>
          ) : (
            <>
              <CallButton
                label={view.muted ? '麦克风已关' : '麦克风已开'}
                kind={view.muted ? 'off' : 'on'}
                onClick={onMute}
                icon={view.muted ? 'drawn/mic_off' : 'drawn/mic'}
                pressed={!view.muted}
              />
              <CallButton
                label={view.phase === 'outgoing' ? '取消' : '挂断'}
                kind="decline"
                onClick={onHangUp}
                icon="drawn/hangup"
              />
              <CallButton
                label={speakerLabel}
                note={knownRoute ? undefined : '系统控制'}
                kind={speakerOn ? 'on' : 'off'}
                onClick={onSpeaker}
                icon="drawn/speaker"
                pressed={knownRoute ? speakerOn : undefined}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}

function CallButton({
  label,
  kind,
  icon,
  onClick,
  pressed,
  note,
}: {
  label: string;
  kind: 'accept' | 'decline' | 'on' | 'off';
  icon: string;
  onClick(): void;
  pressed?: boolean;
  note?: string;
}) {
  return (
    <span className="wx-call-key">
      <button
        className={`wx-call-round ${kind}`}
        aria-label={note ? `${label}，${note}` : label}
        aria-pressed={pressed}
        onClick={onClick}
      >
        <OldIcon name={icon} size={28} />
      </button>
      <small>
        {label}
        {note && <span className="wx-call-key-note">{note}</span>}
      </small>
    </span>
  );
}

/** 来电推送的落地页 /calls/:callId：仍在响铃且浏览器能通话 → 来电页；否则进私聊（看通话记录）。 */
export function CallLinkPage() {
  const { callId = '' } = useParams();
  const navigate = useNavigate();
  const { showIncoming } = useCall();
  useEffect(() => {
    let active = true;
    void api
      .call(CallEndpoints.getCall, { params: { callId }, networkOnly: true })
      .then((call) => {
        if (!active) return;
        if (call.direction === 'incoming' && call.state === 'ringing' && callSupport() === 'ok')
          showIncoming(call);
        navigate(`/chat/${call.conversationId}`, { replace: true });
      })
      .catch(() => active && navigate('/chat', { replace: true }));
    return () => {
      active = false;
    };
  }, [callId, navigate, showIncoming]);
  return (
    <main className="empty" role="status">
      正在打开…
    </main>
  );
}
