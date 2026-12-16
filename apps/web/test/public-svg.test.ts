import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const PUBLIC_DIR = resolve(fileURLToPath(new URL('../public', import.meta.url)));
// XML 1.0 禁止的控制字符：除 TAB(0x09)、LF(0x0A)、CR(0x0D) 外的所有 C0 控制字符及 DEL(0x7F)。
// eslint-disable-next-line no-control-regex
const ILLEGAL_XML_CONTROL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

function collectSvgs(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectSvgs(full));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.svg')) results.push(full);
  }
  return results.sort();
}

function validateXmlStructure(source: string): string | null {
  if (ILLEGAL_XML_CONTROL.test(source)) return 'contains illegal XML 1.0 control character';
  if (source.includes('\uFFFD')) return 'contains UTF-8 replacement character U+FFFD';
  const comments = source.matchAll(/<!--([\s\S]*?)-->/g);
  for (const match of comments) {
    if (match[1]?.includes('--')) return 'comment body contains illegal "--" sequence';
  }
  const withoutComments = source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .trim();
  if (!/^<svg\b[^>]*>[\s\S]*<\/svg>$/i.test(withoutComments)) {
    return 'root element is not a well-formed <svg>...</svg>';
  }
  // 校验标签开闭平衡（跳过自闭合标签）
  const stack: string[] = [];
  const tagPattern = /<\/?([a-zA-Z_][\w:.-]*)(?:\s[^<>]*?)?\/?>/g;
  for (const match of withoutComments.matchAll(tagPattern)) {
    const raw = match[0];
    const name = match[1]!;
    if (raw.endsWith('/>')) continue;
    if (raw.startsWith('</')) {
      const top = stack.pop();
      if (top !== name) return `mismatched closing tag </${name}> (expected </${top ?? 'none'}>)`;
    } else {
      stack.push(name);
    }
  }
  if (stack.length > 0) return `unclosed tags: ${stack.join(', ')}`;
  return null;
}

it('apps/web/public 下全部 .svg 文件均为合法 UTF-8 且无非法 XML 控制字节（含 bell_mute.svg）', () => {
  const files = collectSvgs(PUBLIC_DIR);
  expect(files.length).toBeGreaterThan(50);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const failures: string[] = [];
  let sawBellMute = false;

  for (const file of files) {
    const rel = relative(PUBLIC_DIR, file).replace(/\\/g, '/');
    if (rel.endsWith('wechat/bell_mute.svg')) sawBellMute = true;
    const bytes = readFileSync(file);
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      failures.push(`${rel}: invalid UTF-8 bytes`);
      continue;
    }
    const issue = validateXmlStructure(text);
    if (issue) failures.push(`${rel}: ${issue}`);
  }

  expect(sawBellMute).toBe(true);
  expect(failures).toEqual([]);
});
