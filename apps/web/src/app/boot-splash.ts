/*
 * U8 启动页控制（总经理 10-27：旧版微伴那样的绿色启动页 + 真实加载进度条，进首页前一次准备好）。
 *
 * 启动层本身写在 index.html（#boot-splash，样式 src/boot/boot.css），打开网址的第一帧就是绿的；
 * JS 到了以后这里接管进度条：从 CSS 自己走到的位置接着按真实进度往前走（只进不退），
 * 准备好后补到 100%、淡出、移除，并去掉 html[data-boot] 与 body 的 bgcolor，
 * 页面底色和状态栏颜色（theme-color）切回各页面自己的颜色。
 *
 * 最短停留沿用总经理 10-14 定的 1.3 秒（G1.1），但从打开网址算起（含下载脚本的时间），
 * 已缓存的再次启动不会因为预加载额外变慢。上限见 app/preload.ts。
 */
import { refreshThemeColor } from '../data/display-prefs.js';

/** 最短品牌停留（从打开网址算起）。 */
const MIN_MS = 1300;
/** 进度条补满到 100% 后再停一下才淡出，让最后一段动画走完。 */
const FULL_HOLD_MS = 180;
/** 与 boot.css 的 transition 一致。 */
const FADE_MS = 350;
/** JS 接管后进度条与百分比数字同步平滑追赶目标值的时长。 */
const SYNC_ANIM_MS = 220;
/** JS 接管后最晚这时显示已渲染的页面，或提供重试。 */
const SAFETY_MS = 12_000;

let target = 0;
let displayed = 0;
let finishing = false;
let rafId = 0;
let animFrom = 0;
let animStart = 0;

function splash(): HTMLElement | null {
  return document.getElementById('boot-splash');
}

function reducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function cancelAnim(): void {
  if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
  rafId = 0;
}

function render(value: number): void {
  displayed = Math.min(1, Math.max(displayed, value));
  const root = splash();
  const fill = root?.querySelector<HTMLElement>('.boot-bar-fill');
  const text = root?.querySelector<HTMLElement>('.boot-bar-text');
  const percent = Math.round(displayed * 100);
  if (fill) fill.style.width = `${(displayed * 100).toFixed(1)}%`;
  if (text) text.textContent = `${percent}%`;
}

function animateTo(nextTarget: number, snap = false): void {
  target = Math.min(1, Math.max(target, nextTarget));
  if (snap || reducedMotion() || typeof requestAnimationFrame !== 'function') {
    cancelAnim();
    render(target);
    return;
  }
  animFrom = displayed;
  animStart = performance.now();
  if (rafId) return;
  const step = (now: number) => {
    rafId = 0;
    const elapsed = Math.max(0, now - animStart);
    const t = Math.min(1, elapsed / SYNC_ANIM_MS);
    const eased = 1 - (1 - t) * (1 - t);
    const value = animFrom + (target - animFrom) * eased;
    render(value);
    if (t < 1 && displayed < target - 0.0005) rafId = requestAnimationFrame(step);
    else render(target);
  };
  rafId = requestAnimationFrame(step);
}

/** main.tsx 一开始调用：从 CSS 自己走到的位置接管进度条。 */
export function takeOverSplash(): void {
  const root = splash();
  if (!root) {
    document.documentElement.removeAttribute('data-boot');
    document.body.removeAttribute('bgcolor');
    return;
  }
  const fill = root.querySelector<HTMLElement>('.boot-bar-fill');
  const bar = root.querySelector<HTMLElement>('.boot-bar');
  if (fill && bar) {
    const total = bar.getBoundingClientRect().width;
    const current = total > 0 ? fill.getBoundingClientRect().width / total : 0;
    const initial = Math.min(0.3, Math.max(0, current));
    target = initial;
    displayed = initial;
  }
  root.classList.add('boot-js');
  render(displayed);
  window.setTimeout(() => {
    if (document.getElementById('root')?.firstElementChild) finishBoot(true);
    else root.classList.add('boot-stalled');
  }, SAFETY_MS);
}

/** 真实进度（0~1）；只进不退，结束前最多到 99%。 */
export function setBootProgress(fraction: number): void {
  if (finishing) return;
  const next = Math.min(0.99, Math.max(target, fraction));
  if (next - target < 0.005) return;
  animateTo(next);
}

/** 准备好了（或到了上限）：补满、等够最短停留、淡出并移除启动层。 */
export function finishBoot(immediate = false): void {
  if (finishing) return;
  finishing = true;
  animateTo(1, immediate);
  const hold = immediate ? 0 : (reducedMotion() ? 0 : SYNC_ANIM_MS) + FULL_HOLD_MS;
  const wait = immediate ? 0 : Math.max(hold, MIN_MS - performance.now());
  window.setTimeout(() => {
    cancelAnim();
    render(1);
    const root = splash();
    document.documentElement.removeAttribute('data-boot');
    document.body.removeAttribute('bgcolor');
    refreshThemeColor();
    if (root) dismiss(root);
  }, wait);
}

/**
 * 淡出并移除启动层。淡出一开始（此时已不挡点击）就不再是「状态」区域：读屏不再播报，
 * 也不和页面里的提示（同为 role=status，如「头像已保存」）混在一起；淡出结束一定移除。
 */
function dismiss(root: HTMLElement) {
  root.removeAttribute('role');
  root.removeAttribute('aria-label');
  root.setAttribute('aria-hidden', 'true');
  root.inert = true;
  root.classList.add('boot-out');
  window.setTimeout(() => root.remove(), FADE_MS);
}
