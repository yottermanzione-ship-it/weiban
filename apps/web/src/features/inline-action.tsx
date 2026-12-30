import type { ButtonHTMLAttributes } from 'react';
import './inline-action.css';

/** 列表和输入框旁的短操作。底色只包住文字，透明外层仍是完整的原生按钮。 */
export function InlineAction({
  tone = 'brand',
  type = 'button',
  children,
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className'> & {
  tone?: 'brand' | 'neutral' | 'soft';
}) {
  return (
    <button {...props} type={type} className="inline-action" data-tone={tone}>
      <span>{children}</span>
    </button>
  );
}
