import { useEffect, useRef, useState, type ReactNode } from 'react';
import { OldIcon } from './old-icons.js';
import { Sheet } from './shell-kit.js';

/** 将说明放在用户主动打开的面板里，关闭后回到刚才的按钮。 */
export function SelectionHelp({
  title,
  children,
  inline = false,
  question = false,
}: {
  title: string;
  children: ReactNode;
  inline?: boolean;
  question?: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const dialog = content.current?.closest<HTMLElement>('[role="dialog"]');
    const close = dialog?.querySelector<HTMLButtonElement>('.sheet-head button');
    if (!dialog || !close) return;
    content.current?.focus({ preventScroll: true });
    // 说明内有绑定或充值入口时，键盘也可以访问，焦点不落到面板背后的开关。
    const keepFocus = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const targets = Array.from(dialog.querySelectorAll<HTMLElement>('button:enabled,a[href]'));
      if (!targets.length) return;
      event.preventDefault();
      const current = targets.findIndex((item) => item === document.activeElement);
      const index =
        current === -1
          ? event.shiftKey
            ? targets.length - 1
            : 0
          : (current + (event.shiftKey ? -1 : 1) + targets.length) % targets.length;
      targets[index]?.focus({ preventScroll: true });
    };
    dialog.addEventListener('keydown', keepFocus);
    return () => dialog.removeEventListener('keydown', keepFocus);
  }, [open]);
  return (
    <>
      <button
        type="button"
        className={question ? 'free-chat-help' : inline ? 'selection-detail' : 'nav-bar-icon'}
        aria-label={title}
        aria-haspopup="dialog"
        ref={trigger}
        onClick={() => setOpen(true)}
      >
        {question ? (
          <span aria-hidden="true">?</span>
        ) : inline ? (
          <>
            {title}
            <OldIcon name="wechat/chevron_right" size={15} />
          </>
        ) : (
          <svg
            width="21"
            height="21"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9.3" />
            <path d="M12 11.2v5.1" strokeLinecap="round" />
            <circle cx="12" cy="7.7" r="1.1" fill="currentColor" stroke="none" />
          </svg>
        )}
      </button>
      {open && (
        <Sheet
          title={title}
          onClose={() => {
            setOpen(false);
            trigger.current?.focus({ preventScroll: true });
          }}
        >
          <div className="selection-help" tabIndex={-1} ref={content}>
            {children}
          </div>
        </Sheet>
      )}
    </>
  );
}
