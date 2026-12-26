import { contactInitials } from './generated/contact-initials.js';

/** 姓名和备注按实际展示的第一个文字分组。浏览器拼音排序只负责组内顺序。 */
export function contactInitial(name: string) {
  const normalized = name.trim().normalize('NFKC');
  const letter = normalized.match(/[\p{L}\p{N}]/u)?.[0];
  if (!letter) return '#';
  const latin = letter.normalize('NFD').charAt(0);
  if (/^[A-Za-z]$/.test(latin)) return latin.toUpperCase();
  const code = letter.codePointAt(0)!;
  return (code >= 0x3400 && code <= 0x9fff ? contactInitials[code - 0x3400] : undefined) ?? '#';
}

export function contactLabel(remark: string | null | undefined, name: string | undefined) {
  return remark?.trim() || name?.trim() || '';
}
