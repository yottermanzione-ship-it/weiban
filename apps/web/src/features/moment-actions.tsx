import { useEffect, useId, useRef, useState } from 'react';
import { OldIcon } from './old-icons.js';

export function LikeHeart({
  filled = false,
  size = 16,
  label,
}: {
  filled?: boolean;
  size?: number;
  label?: string;
}) {
  return (
    <svg
      className="moment-heart"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinejoin="round"
      aria-hidden={label ? undefined : true}
      role={label ? 'img' : undefined}
      aria-label={label}
    >
      <path d="M12 20.6C10.5 19.4 2.4 14 2.4 8.7a5.3 5.3 0 0 1 9.6-3 5.3 5.3 0 0 1 9.6 3C21.6 14 13.5 19.4 12 20.6Z" />
    </svg>
  );
}

export function MomentActions({
  liked,
  pending,
  onLike,
  onComment,
}: {
  liked: boolean;
  pending: boolean;
  onLike(): void;
  onComment(): void;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [open, show] = useState(false);
  useEffect(() => {
    if (!open) return;
    function dismiss(event: Event) {
      if (event.target instanceof Node && !host.current?.contains(event.target)) show(false);
    }
    const scroll = () => show(false);
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss, true);
    document.addEventListener('scroll', scroll, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss, true);
      document.removeEventListener('scroll', scroll, true);
    };
  }, [open]);
  return (
    <span
      className="moment-more-host"
      ref={host}
      onKeyDown={(event) => {
        if (!open) return;
        const options = Array.from(
          host.current!.querySelectorAll<HTMLButtonElement>('[role=menuitem]'),
        );
        if (event.key === 'Escape') {
          event.preventDefault();
          show(false);
          button.current?.focus({ preventScroll: true });
        }
        if (['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
          event.preventDefault();
          const index = options.findIndex((el) => el === document.activeElement);
          const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
          options[
            index < 0
              ? forward
                ? 0
                : options.length - 1
              : (index + (forward ? 1 : -1) + options.length) % options.length
          ]?.focus({ preventScroll: true });
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className="moment-dots"
        disabled={pending}
        aria-label="赞和评论"
        aria-haspopup="menu"
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        onClick={(event) => {
          const keyboard = event.detail === 0;
          show(!open);
          if (!open && keyboard)
            requestAnimationFrame(() =>
              host.current
                ?.querySelector<HTMLButtonElement>('[role=menuitem]')
                ?.focus({ preventScroll: true }),
            );
        }}
      >
        <i />
        <i />
      </button>
      {open && (
        <span className="moment-pop" id={id} role="menu" aria-label="动态操作">
          <button
            type="button"
            role="menuitem"
            disabled={pending}
            onClick={() => {
              show(false);
              onLike();
            }}
          >
            <LikeHeart filled={liked} size={18} />
            {liked ? '取消' : '赞'}
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={pending}
            onClick={() => {
              show(false);
              onComment();
            }}
          >
            <OldIcon name="wechat/chat" size={18} />
            评论
          </button>
        </span>
      )}
    </span>
  );
}
