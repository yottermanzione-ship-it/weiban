import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

// 体验版只打包合成数据和组件，独立文件在 file:// 下可用，无需本地服务器。
const root = new URL('../sample-dist/', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const html = read('sample.html');
const asset = (ext) => {
  const file = html.match(new RegExp('(?:src|href)="(\\./assets/[^"]+\\.' + ext + ')"'))?.[1];
  if (!file) throw new Error('找不到体验版资源 ' + ext);
  return read(file);
};
const js = asset('js').replaceAll(/<\/script/gi, '<\\/script');
const css = asset('css');
if (/\bimport\s*\(/.test(js) || /<\/style/i.test(css) || /url\(\s*["']?(?!data:)[./]/i.test(css))
  throw new Error('体验版仍依赖其他文件');
const hash = createHash('sha256').update(js).digest('base64');
const policy =
  "default-src 'none'; script-src 'sha256-" +
  hash +
  "'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";
const output = html
  .replace(/<script\b[^>]*><\/script>/g, '')
  .replace(/<link\b[^>]*>/g, '')
  .replace(
    '<head>',
    () => '<head><meta http-equiv="Content-Security-Policy" content="' + policy + '">',
  )
  .replace('</head>', () => '<style>' + css + '</style></head>')
  .replace('</body>', () => '<script type="module">' + js + '</script></body>');
writeFileSync(new URL('weiban-console.html', root), output);
