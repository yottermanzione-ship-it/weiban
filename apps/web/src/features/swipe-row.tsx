import { useRef, type ReactNode } from 'react';
import { useRowGesture } from './row-gesture.js';

export const SWIPE_BUTTON_WIDTH = 68;

export interface SwipeRowAction {
  label: string;
  ariaLabel?: string;
  kind: 'read' | 'hide' | 'delete';
  onClick(): void;
}

/**
 * 复用会话列表行手势（row-gesture.ts）：右向左滑露出按钮（贴右撑满行高、每个 68 宽，前景完整盖住按钮；
 * 跟手、松手吸附 180ms easeOut、甩动直接展开 / 收起；同时只展开一行）。
 * 点按 / 长按 / 横滑 / 竖滚由 useRowGesture 状态机区分，互不串台。
 */
export function SwipeRow({
  open,
  othersOpen,
  onOpenChange,
  onCloseOthers,
  onLongPress,
  actions,
  children,
}: {
  open: boolean;
  /** 别的行正展开着：这一行的轻点只负责把它收起，不触发前景点击。 */
  othersOpen: boolean;
  onOpenChange(open: boolean): void;
  onCloseOthers(): void;
  onLongPress?(at: { x: number; y: number }): void;
  actions: SwipeRowAction[];
  children: ReactNode;
}) {
  const track = useRef<HTMLDivElement>(null);
  const width = actions.length * SWIPE_BUTTON_WIDTH;
  // 手势只归前景行；右侧操作按钮必须收到自己的点击，不能被收起行的捕获监听吞掉。
  useRowGesture(track, track, {
    swipeWidth: width,
    open,
    othersOpen,
    onOpenChange,
    onCloseOthers,
    onLongPress: onLongPress ?? (() => {}),
  });
  return (
    <div className="swipe-host">
      <div className="swipe-actions" aria-hidden={!open} style={{ width }}>
        {actions.map((action) => (
          <button
            key={action.label}
            type="button"
            className={action.kind}
            aria-label={action.ariaLabel}
            tabIndex={open ? 0 : -1}
            onClick={() => {
              onOpenChange(false);
              action.onClick();
            }}
          >
            {action.label}
          </button>
        ))}
      </div>
      <div ref={track} className="swipe-track">
        {children}
      </div>
    </div>
  );
}
