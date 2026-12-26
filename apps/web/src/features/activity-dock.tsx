import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useCall } from './call.js';
import { formatDuration } from './media.js';
import { useFocusCountdown } from './play-bubbles.js';
import { Phone, Timer } from './old-icons.js';
import './activity-dock.css';

export function ActivityDock() {
  const { view, resume } = useCall();
  const call = view?.minimized && view.phase !== 'ended' ? formatDuration(view.durationSec) : null;
  const countdown = useFocusCountdown();
  if (!call && !countdown) return null;
  return (
    <FloatingActivities>
      {call && (
        <button
          type="button"
          className="call-capsule"
          onClick={resume}
          aria-label={'通话中 ' + call + '，返回通话'}
        >
          <Phone size={25} aria-hidden="true" />
          <span>{call}</span>
        </button>
      )}
      {countdown && (
        <Link
          to="/play/focus"
          draggable={false}
          className="play-capsule"
          aria-label={'正在专注，剩余 ' + countdown}
        >
          <Timer size={24} aria-hidden="true" />
          <span>{countdown}</span>
        </Link>
      )}
    </FloatingActivities>
  );
}
const clamp = (fraction: number) => Math.max(0, Math.min(1, fraction));
type Point = { x: number; y: number };
type Drag = { id: number; origin: Point; start: Point; width: number; height: number };

// 一个拖动区域可同时容纳两种活动。用剩余空间的比例记位置，缩放、翻转和键盘升降后仍在视区内。
function FloatingActivities({ children }: { children: ReactNode }) {
  const area = useRef<HTMLDivElement>(null);
  const [pos, place] = useState({ x: 1, y: 0.2 });
  const drag = useRef<Drag | null>(null);
  const moved = useRef(false);
  const [moving, setMoving] = useState(false);
  useEffect(() => {
    const viewport = window.visualViewport;
    const box = area.current!;
    let timer: number | undefined;
    function dim() {
      box.dataset.dim = 'true';
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        delete box.dataset.dim;
      }, 550);
    }
    function resize() {
      box.style.setProperty('--visible-top', (viewport?.offsetTop ?? 0) + 'px');
      box.style.setProperty('--visible-height', (viewport?.height ?? window.innerHeight) + 'px');
      box.style.setProperty('--visible-left', (viewport?.offsetLeft ?? 0) + 'px');
      box.style.setProperty('--visible-width', (viewport?.width ?? window.innerWidth) + 'px');
    }
    resize();
    document.addEventListener('scroll', dim, { capture: true, passive: true });
    window.addEventListener('resize', resize);
    viewport?.addEventListener('resize', resize);
    viewport?.addEventListener('scroll', resize);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('resize', resize);
      document.removeEventListener('scroll', dim, true);
      viewport?.removeEventListener('resize', resize);
      viewport?.removeEventListener('scroll', resize);
    };
  }, []);
  function start(e: PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary || e.button !== 0 || !area.current) return;
    const item = (e.target as Element).closest('a,button');
    if (!item) return;
    item.setPointerCapture(e.pointerId);
    moved.current = false;
    const b = area.current.getBoundingClientRect(),
      r = e.currentTarget.getBoundingClientRect();
    drag.current = {
      id: e.pointerId,
      start: { x: e.clientX, y: e.clientY },
      origin: pos,
      width: Math.max(1, b.width - r.width),
      height: Math.max(1, b.height - r.height),
    };
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (d?.id !== e.pointerId) return;
    const dx = e.clientX - d.start.x,
      dy = e.clientY - d.start.y;
    if (!moved.current && Math.hypot(dx, dy) < 6) return;
    moved.current = true;
    setMoving(true);
    place({ x: clamp(d.origin.x + dx / d.width), y: clamp(d.origin.y + dy / d.height) });
  }
  function end(e: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    setMoving(false);
    if (moved.current) place((p) => ({ ...p, x: p.x < 0.5 ? 0 : 1 }));
  }
  return (
    <div ref={area} className="activity-bounds">
      <div
        className="activity-dock"
        role="group"
        aria-label="进行中"
        data-moving={moving || undefined}
        style={{
          left: pos.x * 100 + '%',
          top: pos.y * 100 + '%',
          transform: `translate(${-pos.x * 100}%,${-pos.y * 100}%)`,
        }}
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={end}
        onLostPointerCapture={end}
        onPointerCancel={end}
        onClickCapture={(event) => {
          if (moved.current && event.detail !== 0) {
            event.preventDefault();
            event.stopPropagation();
          }
          moved.current = false;
        }}
        onKeyDown={(e) => {
          if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
            place({ ...pos, x: e.key === 'ArrowLeft' ? 0 : 1 });
          else if (e.key === 'ArrowUp' || e.key === 'ArrowDown')
            place({ ...pos, y: clamp(pos.y + (e.key === 'ArrowUp' ? -0.12 : 0.12)) });
          else return;
          e.preventDefault();
        }}
      >
        {children}
      </div>
    </div>
  );
}
