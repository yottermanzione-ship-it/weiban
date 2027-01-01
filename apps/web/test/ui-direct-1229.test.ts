import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { formatPoints, pointsText, splitFormattedPoints } from '../src/features/points.js';
import { PointsValue } from '../src/features/points-display.js';

const WEB_SRC = resolve(fileURLToPath(new URL('../src', import.meta.url)));

describe('积分余额小数点拆分与文本保真', () => {
  it('按原格式拆分整数与小数位，不改变任何数值含义', () => {
    expect(splitFormattedPoints(5000)).toEqual({ whole: '5,000', decimal: null });
    expect(splitFormattedPoints(0)).toEqual({ whole: '0', decimal: null });
    expect(splitFormattedPoints(1234.56)).toEqual({ whole: '1,234', decimal: '56' });
    expect(splitFormattedPoints(98.5)).toEqual({ whole: '98', decimal: '5' });
    expect(splitFormattedPoints(-12.34)).toEqual({ whole: '−12', decimal: '34' });
    expect(splitFormattedPoints(0.004)).toEqual({ whole: '< 0', decimal: '01' });
    expect(splitFormattedPoints(-0.004)).toEqual({ whole: '−< 0', decimal: '01' });
    expect(splitFormattedPoints(null)).toEqual({ whole: '—', decimal: null });
    expect(splitFormattedPoints(undefined)).toEqual({ whole: '—', decimal: null });
  });

  it('PointsValue 渲染的纯文本与 formatPoints / pointsText 逐字一致', () => {
    const samples = [0, 100, 5000, 12.05, 98.5, 1234.56, -1, -12.34, 0.004, null];
    for (const value of samples) {
      const bareHtml = renderToStaticMarkup(createElement(PointsValue, { value }));
      const bareText = bareHtml.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<');
      expect(bareText).toBe(formatPoints(value));

      const unitHtml = renderToStaticMarkup(createElement(PointsValue, { value, unit: true }));
      const unitText = unitHtml.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<');
      expect(unitText).toBe(pointsText(value));

      if (formatPoints(value).includes('.')) {
        expect(bareHtml).toContain('class="points-dot"');
        expect(bareHtml).toContain('class="points-frac"');
      } else {
        expect(bareHtml).not.toContain('class="points-dot"');
      }
    }
  });
});

describe('角色广场双页签样式限定范围', () => {
  it('取消角色广场两颗页签的非对称纵向缩放，同时保留其他页签规则', () => {
    const css = readFileSync(resolve(WEB_SRC, 'app/reading.css'), 'utf8');
    expect(css).not.toContain('#role-plaza-tab-official .tab-label');
    expect(css).not.toContain('#role-plaza-tab-custom .tab-label');
    // 检查限定范围内真正起作用的声明，不依赖换行、缩进或选择器是否合并。
    const tabRule = (selector: string) => {
      const prefix = '.role-plaza-hub .role-plaza-tabs > button' + selector + ' .tab-label';
      const body = css.slice(css.indexOf(prefix) + prefix.length).split('}')[0];
      expect(css).toContain(prefix);
      return body;
    };
    const both = tabRule("[role='tab']");
    const selected = tabRule("[aria-selected='true']");
    expect(both).toMatch(/transform:\s*none\s*;/);
    expect(both).toMatch(/font-weight:\s*var\(--wb-font-weight-medium\)/);
    expect(selected).toMatch(/text-shadow:\s*[.\d]+em\s+0\s+currentColor/);
    expect(selected).not.toMatch(/transform:|font-size:|font-weight:/);
    expect(css).toContain('.role-plaza-tabs .plaza-wordmark');
    // 其他页签的原有补偿未受破坏
    expect(css).toContain(".sticker-store-tabs [data-tab='more']");
    expect(css).toContain(".sticker-store-tabs [data-tab='featured']");
    expect(css).toContain("[role='tab'][aria-selected='true'] .tab-label");
  });
});
