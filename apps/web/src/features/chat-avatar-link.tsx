import {
  useEffect,
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { Link, useNavigate } from 'react-router-dom';

/** 两次点击间隔不超过这么久算双击（拍一拍）。 */
const DOUBLE_TAP_MS = 320;
const LONG_PRESS_MS = 500;
const PRESS_SLOP = 10;
const SWALLOW_MS = 1000;

/**
 * U5 动效分性格：拍一拍属于「弹性」一类——被拍的头像轻轻抖一下（--ui-motion-pop + 弹性曲线），
 * 和点赞的弹一下同一种性格。去掉再加类名，连拍也能重播。
 */
function playNudge(element: Element | null) {
  if (!element) return;
  element.classList.remove('nudging');
  void (element as HTMLElement).offsetWidth;
  element.classList.add('nudging');
  element.addEventListener('animationend', () => element.classList.remove('nudging'), {
    once: true,
  });
}

/**
 * 聊天里对方头像：
 * - 单击进资料（延迟一下等第二次点击）；
 * - 双击拍一拍；
 * - 长按：若传入 onLongPress（如群聊允许 @ 时直接 @TA）则执行它，否则退回 onMenu；
 * - 鼠标右键 / 键盘菜单键（ContextMenu / Shift+F10）：始终保留打开 onMenu（拍一拍 / @TA / 查看资料）；
 * - 按住移动超过 10px 或页面滚动立即取消长按计时，不误触。
 */
export function ChatAvatarLink({
  to,
  onNudge,
  onMenu,
  onLongPress,
  ariaLabel = '查看资料（双击拍一拍）',
  children,
}: {
  to: string;
  onNudge(): void;
  /** 3.27（H1）：头像操作菜单（拍一拍 / 查看资料 / @TA）。 */
  onMenu?(): void;
  /** 群聊可 @ 时：长按头像直接 @TA；未传时退回 onMenu。 */
  onLongPress?(): void;
  ariaLabel?: string;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const link = useRef<HTMLAnchorElement>(null);
  const tapTimer = useRef(0);
  const lastTap = useRef(0);
  const pressTimer = useRef(0);
  const pressStart = useRef<{ x: number; y: number } | null>(null);
  const viaTouch = useRef(false);
  const moved = useRef(false);
  const firedAt = useRef(0);
  const actions = useRef({ onMenu, onLongPress });
  useLayoutEffect(() => {
    actions.current = { onMenu, onLongPress };
  });

  const cancelPress = () => {
    window.clearTimeout(pressTimer.current);
    pressStart.current = null;
  };
  const clearTap = () => {
    window.clearTimeout(tapTimer.current);
    lastTap.current = 0;
  };
  const recentlyFired = () => firedAt.current > 0 && Date.now() - firedAt.current < SWALLOW_MS;

  useEffect(() => {
    const onScroll = () => {
      if (pressStart.current) {
        window.clearTimeout(pressTimer.current);
        pressStart.current = null;
        moved.current = true;
      }
    };
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll, { capture: true });
      window.clearTimeout(tapTimer.current);
      window.clearTimeout(pressTimer.current);
    };
  }, []);

  const triggerLongPress = () => {
    const handler = actions.current.onLongPress ?? actions.current.onMenu;
    if (!handler) return;
    clearTap();
    firedAt.current = Date.now();
    handler();
  };

  const triggerMenu = () => {
    const handler = actions.current.onMenu ?? actions.current.onLongPress;
    if (!handler) return;
    clearTap();
    firedAt.current = Date.now();
    handler();
  };

  const beginPress = (x: number, y: number) => {
    window.clearTimeout(pressTimer.current);
    firedAt.current = 0;
    moved.current = false;
    if (!actions.current.onLongPress && !actions.current.onMenu) {
      pressStart.current = null;
      return;
    }
    pressStart.current = { x, y };
    pressTimer.current = window.setTimeout(() => {
      if (!pressStart.current) return;
      pressStart.current = null;
      triggerLongPress();
    }, LONG_PRESS_MS);
  };

  const movePress = (x: number, y: number) => {
    if (
      pressStart.current &&
      Math.hypot(x - pressStart.current.x, y - pressStart.current.y) > PRESS_SLOP
    ) {
      moved.current = true;
      cancelPress();
    }
  };

  const hasHoldAction = Boolean(onLongPress || onMenu);

  return (
    <Link
      ref={link}
      className="wx-avatar-link"
      to={to}
      draggable={false}
      aria-label={ariaLabel}
      onDragStart={(event) => event.preventDefault()}
      onTouchStart={(event: ReactTouchEvent) => {
        viaTouch.current = true;
        const touch = event.touches[0];
        if (!touch || event.touches.length > 1) return cancelPress();
        beginPress(touch.clientX, touch.clientY);
      }}
      onTouchMove={(event: ReactTouchEvent) => {
        const touch = event.touches[0];
        if (touch) movePress(touch.clientX, touch.clientY);
      }}
      onTouchEnd={(event: ReactTouchEvent) => {
        if (recentlyFired() && event.cancelable) event.preventDefault();
        cancelPress();
      }}
      onTouchCancel={cancelPress}
      onPointerDown={(event: ReactPointerEvent) => {
        if (event.pointerType !== 'mouse') return;
        viaTouch.current = false;
        if (event.button !== 0) return;
        beginPress(event.clientX, event.clientY);
      }}
      onPointerMove={(event: ReactPointerEvent) => {
        if (event.pointerType === 'mouse') movePress(event.clientX, event.clientY);
      }}
      onPointerUp={(event: ReactPointerEvent) => {
        if (event.pointerType === 'mouse') cancelPress();
      }}
      onPointerLeave={(event: ReactPointerEvent) => {
        if (event.pointerType === 'mouse') cancelPress();
      }}
      onPointerCancel={cancelPress}
      onContextMenu={(event: ReactMouseEvent) => {
        if (!hasHoldAction) return;
        event.preventDefault();
        if (recentlyFired()) return;
        cancelPress();
        // 触屏长按时部分浏览器会发 contextmenu：走长按主动作（群聊直 @）；鼠标右键始终开菜单。
        if (viaTouch.current) triggerLongPress();
        else triggerMenu();
      }}
      onKeyDown={(event: ReactKeyboardEvent) => {
        if (!onMenu) return;
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault();
          triggerMenu();
        }
      }}
      onClickCapture={(event: ReactMouseEvent) => {
        if (recentlyFired()) {
          event.preventDefault();
          event.stopPropagation();
          firedAt.current = 0;
          moved.current = false;
          return;
        }
        if (moved.current && event.detail !== 0) {
          event.preventDefault();
          event.stopPropagation();
          moved.current = false;
          return;
        }
        moved.current = false;
        cancelPress();
        firedAt.current = 0;
      }}
      onDoubleClick={(event) => event.preventDefault()}
      onClick={(event) => {
        if (
          event.defaultPrevented ||
          event.detail === 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey ||
          event.button !== 0
        )
          return;
        event.preventDefault();
        const now = Date.now();
        window.clearTimeout(tapTimer.current);
        if (lastTap.current && now - lastTap.current < DOUBLE_TAP_MS) {
          lastTap.current = 0;
          playNudge(link.current);
          onNudge();
        } else {
          lastTap.current = now;
          tapTimer.current = window.setTimeout(() => {
            lastTap.current = 0;
            navigate(to);
          }, DOUBLE_TAP_MS);
        }
      }}
    >
      {children}
    </Link>
  );
}

/** 3.27（H1）：自己的头像双击 = 拍了拍自己（微信同款）；单击和长按没有 @ 动作。 */
export function SelfNudgeAvatar({ onNudge, children }: { onNudge(): void; children: ReactNode }) {
  const last = useRef(0);
  const self = useRef<HTMLSpanElement>(null);
  return (
    <span
      ref={self}
      className="wx-avatar-link"
      role="button"
      tabIndex={-1}
      aria-label="双击拍拍自己"
      onDoubleClick={(event) => event.preventDefault()}
      onClick={() => {
        const now = Date.now();
        if (last.current && now - last.current < DOUBLE_TAP_MS) {
          last.current = 0;
          playNudge(self.current);
          onNudge();
        } else last.current = now;
      }}
    >
      {children}
    </span>
  );
}
