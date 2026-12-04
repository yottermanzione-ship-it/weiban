import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { CaretLeft, CaretRight, PawPrint } from '@phosphor-icons/react';
import type { PetModelAction, PetModelKind } from './pet-model-sculpt.js';
import type { openPetStage } from './pet-model-stage.js';
import rabbitPoster from './pet-model-media/rabbit.webp';
import foxPoster from './pet-model-media/fox.webp';
import './pet-model-preview.css';

const models = {
  rabbit: { name: '奶霜垂耳兔', poster: rabbitPoster },
  fox: { name: '栗子赤狐', poster: foxPoster },
} as const;
const actions = [
  { id: 'feed', label: '喂一口', rabbit: '嚼嚼，鼻尖动了动。', fox: '低头闻了闻，小口吃起来。' },
  {
    id: 'play',
    label: '陪它玩',
    rabbit: '耳朵晃了晃，蹦了两下。',
    fox: '轻轻一扑，尾巴摇了起来。',
  },
  { id: 'pat', label: '摸摸头', rabbit: '眯起眼睛，朝手心靠过来。', fox: '歪了歪头，闭着眼蹭你。' },
] as const;

function ModelStage({ model }: { model: PetModelKind }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useRef<ReturnType<typeof openPetStage> | null>(null);
  const drag = useRef<{ pointerId: number; x: number } | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'fallback'>('loading');
  const [reaction, setReaction] = useState('');
  const details = models[model];

  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    let cancelled = false;
    void import('./pet-model-stage.js')
      .then(({ openPetStage }) => {
        if (cancelled) return;
        stage.current = openPetStage(target, model, () => setStatus('fallback'));
        setStatus('ready');
      })
      .catch(() => {
        if (!cancelled) setStatus('fallback');
      });
    return () => {
      cancelled = true;
      stage.current?.dispose();
      stage.current = null;
    };
  }, [model]);

  function startDrag(event: PointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0 || !event.isPrimary) return;
    drag.current = { pointerId: event.pointerId, x: event.clientX };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveDrag(event: PointerEvent<HTMLCanvasElement>) {
    const previous = drag.current;
    if (previous?.pointerId !== event.pointerId) return;
    stage.current?.rotate((event.clientX - previous.x) * 0.011);
    previous.x = event.clientX;
  }

  function endDrag(event: PointerEvent<HTMLCanvasElement>) {
    if (drag.current?.pointerId === event.pointerId) drag.current = null;
  }

  function perform(action: PetModelAction, message: string) {
    stage.current?.perform(action);
    setReaction(message);
  }

  return (
    <>
      <div className={`pet-model-stage pet-model-stage--${model}`}>
        <img
          className="pet-model-poster"
          src={details.poster}
          alt={details.name}
          hidden={status === 'ready'}
        />
        <canvas
          ref={canvas}
          className="pet-model-canvas"
          data-ready={status === 'ready'}
          aria-label={`${details.name}的 3D 模型`}
          role="img"
          aria-hidden={status !== 'ready'}
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
        />
        {status === 'ready' && (
          <div className="pet-model-turn">
            <button
              type="button"
              aria-label="向左转动物视角"
              onClick={() => stage.current?.rotate(-Math.PI / 5)}
            >
              <CaretLeft size={18} />
            </button>
            <button
              type="button"
              aria-label="向右转动物视角"
              onClick={() => stage.current?.rotate(Math.PI / 5)}
            >
              <CaretRight size={18} />
            </button>
          </div>
        )}
        {status === 'loading' && (
          <p className="pet-model-status" role="status">
            正在打开 3D…
          </p>
        )}
        {status === 'fallback' && (
          <p className="pet-model-status" role="status">
            当前设备无法显示 3D，先看看照片吧。
          </p>
        )}
      </div>
      <div className="pet-model-actions">
        {actions.map((action) => (
          <button key={action.id} type="button" onClick={() => perform(action.id, action[model])}>
            {action.label}
          </button>
        ))}
      </div>
      <p className="pet-model-reaction" aria-live="polite">
        {reaction || (status === 'ready' ? '左右拖动就能换个角度看。' : ' ')}
      </p>
    </>
  );
}

export function PetModelPreview({ initiallyOpen = false }: { initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [model, setModel] = useState<PetModelKind>('rabbit');

  return (
    <section className="pet-model-preview" aria-label="3D 宠物试养">
      <div className="pet-model-heading">
        <h2>
          <PawPrint size={21} aria-hidden />
          3D 宠物试养
        </h2>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? '收起' : '去看看'}
        </button>
      </div>
      {open && (
        <div className="pet-model-content">
          <p>选一只新伙伴，试试喂食、陪玩和摸摸头。</p>
          <ModelStage key={model} model={model} />
          <div className="pet-model-options" role="group" aria-label="选择要试养的宠物">
            {(Object.keys(models) as PetModelKind[]).map((kind) => (
              <button
                key={kind}
                type="button"
                aria-pressed={kind === model}
                onClick={() => setModel(kind)}
              >
                <img src={models[kind].poster} alt="" loading="lazy" />
                <span>{models[kind].name}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
