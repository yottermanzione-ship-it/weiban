import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function parseHex(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) throw new Error(`Expected 6-digit hex, got: ${hex}`);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

it('W-P1-4 & W-P1-5: 浅色默认用户头像轮廓与对比度、深浅色语音播放态对比度均满足 WCAG AA', () => {
  const tokens = JSON.parse(readFileSync(resolve(ROOT, 'docs/design/tokens.json'), 'utf8')) as {
    primitive: { color: { wx: Record<string, { $value: string }> } };
    theme: {
      green: {
        light: {
          color: {
            bg: Record<string, { $value: string }>;
            text: Record<string, { $value: string }>;
          };
        };
        dark: {
          color: {
            bg: Record<string, { $value: string }>;
            text: Record<string, { $value: string }>;
          };
        };
      };
    };
    semantic: {
      light: { color: { ui: Record<string, { $value: string }> } };
      dark: { color: { ui: Record<string, { $value: string }> } };
    };
  };

  const wx = tokens.primitive.color.wx;
  const lightAvatarBg = tokens.theme.green.light.color.bg.userAvatar!.$value;
  const lightAvatarText = tokens.theme.green.light.color.text.userAvatar!.$value;
  const pageDay = wx.pageDay!.$value;

  // W-P1-4：浅色用户默认头像底色不能与聊天画布同色，且文字对比度 ≥ 5.1:1
  expect(lightAvatarBg.toUpperCase()).not.toBe(pageDay.toUpperCase());
  expect(contrastRatio(lightAvatarText, lightAvatarBg)).toBeGreaterThanOrEqual(5.1);

  // 深色用户默认头像同样保持 ≥ 4.5:1
  const darkAvatarBg = tokens.theme.green.dark.color.bg.userAvatar!.$value;
  const darkAvatarText = tokens.theme.green.dark.color.text.userAvatar!.$value;
  expect(contrastRatio(darkAvatarText, darkAvatarBg)).toBeGreaterThanOrEqual(4.5);

  // W-P1-5：收到的语音气泡播放态（浅色白底、深色深灰底）≥ 4.5:1
  const lightVoicePlaying = tokens.semantic.light.color.ui.voicePlaying!.$value;
  const darkVoicePlaying = tokens.semantic.dark.color.ui.voicePlaying!.$value;
  expect(contrastRatio(lightVoicePlaying, wx.cardDay!.$value)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(darkVoicePlaying, wx.cardNight!.$value)).toBeGreaterThanOrEqual(4.5);

  // 自己发的绿气泡播放态采用 --wb-color-bubble-self-text（#111111），浅色/深色对比度均 ≥ 7:1
  const selfInk = wx.ink!.$value;
  expect(contrastRatio(selfInk, wx.bubbleMine!.$value)).toBeGreaterThanOrEqual(7);
  expect(contrastRatio(selfInk, wx.bubbleMineNight!.$value)).toBeGreaterThanOrEqual(7);

  const chatCss = readFileSync(resolve(ROOT, 'apps/web/src/app/chat-old.css'), 'utf8');
  expect(chatCss).toMatch(/\.wx-voice\.mine\.playing\s*\{[^}]*var\(--wb-color-bubble-self-text\)/);
});

it('W-P1-8 / W-P1-14 / W-P0-4 / W-P2-4: 扫码金额样式优先级、桌面细滚动条、iPhone 看图放行与引导页变量均已生效', () => {
  const scanCss = readFileSync(resolve(ROOT, 'apps/web/src/features/scan-checkout.css'), 'utf8');
  expect(scanCss).toContain('.dialog.titled .dialog-body .scan-checkout .scan-amount');
  expect(scanCss).toContain('var(--wb-color-text-primary)');
  expect(scanCss).not.toContain('var(--text-primary');
  expect(scanCss).toMatch(/font-size:\s*28px/);

  const fixesCss = readFileSync(resolve(ROOT, 'apps/web/src/app/common-fixes.css'), 'utf8');
  expect(fixesCss).toMatch(/@media\s*\(pointer:\s*fine\)\s*\{[\s\S]*scrollbar-width:\s*thin/);
  expect(fixesCss).toMatch(
    /\.lightbox\.ios-callout\s+\.viewer-stage\s+img\s*\{[^}]*-webkit-touch-callout:\s*default/,
  );

  const guideTsx = readFileSync(
    resolve(ROOT, 'apps/web/src/features/home-screen-guide.tsx'),
    'utf8',
  );
  expect(guideTsx).toMatch(/^import ['"]\.\/home-screen-guide\.css['"];/m);
  expect(guideTsx).toContain('className="home-screen-guide"');
  expect(guideTsx).toContain('className="home-screen-share-grip"');
  const guideCss = readFileSync(
    resolve(ROOT, 'apps/web/src/features/home-screen-guide.css'),
    'utf8',
  ).replace(/\/\*[\s\S]*?\*\//g, '');
  const dialogRule = guideCss.match(/^\.home-screen-guide\s*\{([^}]+)\}/m)?.[1];
  expect(dialogRule).toMatch(/^\s*background:\s*var\(--wb-color-bg-page\);/m);
  expect(dialogRule).toMatch(/^\s*color:\s*var\(--wb-color-text-primary\);/m);
  const gripRule = guideCss.match(/^\.home-screen-share-grip\s*\{([^}]+)\}/m)?.[1];
  expect(gripRule).toMatch(/^\s*background:\s*var\(--wb-color-border-strong\);/m);
  expect(guideCss + guideTsx).not.toMatch(/var\(\s*--(?:bg-page|line|ink)/);
});
