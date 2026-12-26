import { useLayoutEffect, useRef, type RefObject } from 'react';

/** 按光标插入或删除一个完整 emoji；不拆开肤色、变体或组合字符。 */
export function editEmoji(text: string, start: number, end: number, insert?: string) {
  let from = Math.max(0, Math.min(start, text.length));
  const to = Math.max(from, Math.min(end, text.length));
  if (insert === undefined && from === to && from > 0) {
    const before = text.slice(0, from);
    if (typeof Intl.Segmenter === 'function') {
      from =
        Array.from(new Intl.Segmenter('zh-CN', { granularity: 'grapheme' }).segment(before)).at(-1)
          ?.index ?? 0;
    } else {
      from -= Array.from(before).at(-1)?.length ?? 0;
    }
  }
  const value = text.slice(0, from) + (insert ?? '') + text.slice(to);
  return { value, cursor: from + (insert?.length ?? 0) };
}

/** 在这次受控输入提交时恢复光标，避免下一帧覆盖后续输入或用户手动移动的光标。 */
export function useEmojiCursor(input: RefObject<HTMLTextAreaElement | null>, text: string) {
  const pending = useRef<ReturnType<typeof editEmoji> | null>(null);
  useLayoutEffect(() => {
    const edit = pending.current;
    pending.current = null;
    if (edit && text === edit.value && input.current?.value === text)
      input.current.setSelectionRange(edit.cursor, edit.cursor);
  }, [input, text]);
  return (edit: ReturnType<typeof editEmoji>) => {
    // 选中一个表情后用同一个表情替换，文本不变，React 不会再次提交。
    if (edit.value === text) {
      pending.current = null;
      input.current?.setSelectionRange(edit.cursor, edit.cursor);
    } else pending.current = edit;
  };
}
