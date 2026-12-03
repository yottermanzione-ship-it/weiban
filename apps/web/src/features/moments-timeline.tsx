import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { usePageBackdrop } from '../data/display-prefs.js';
import { NavBar } from './shell-kit.js';

// A browser-owned status area can take one color. Cache a small strip once so its
// tint follows the part of the moving cover at the screen edge without reading pixels on scroll.
const STRIP_ROWS = 48;
const HeaderContext = createContext<ReactNode>(null);

/** Render inside the actual scrollport so a swipe starting on the title or controls can pan the feed. */
export function MomentsHeader() {
  return useContext(HeaderContext);
}
type CoverStrip = { height: number; colors: { tint: string; darkInk: boolean }[] };
const CoverStripContext = createContext<((strip: CoverStrip) => void) | null>(null);

function rgb(hex: string) {
  const value = Number.parseInt(hex.slice(1), 16);
  return [value >> 16, (value >> 8) & 255, value & 255] as const;
}

function coverEdge(channels: readonly number[], t: number, dim: boolean) {
  const luma = 0.213 * channels[0]! + 0.715 * channels[1]! + 0.072 * channels[2]!;
  const shade = 0.95 - 0.4 * t;
  const srgb = channels.map((c) => Math.round(shade * (dim ? 0.55 * (0.7 * c + 0.3 * luma) : c)));
  const linear = srgb.map((value) => {
    const s = value / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
  return { tint: 'rgb(' + srgb.join(', ') + ')', darkInk: luminance > 0.19 };
}

function coverStrip(cover: HTMLElement, top: string, bottom: string): CoverStrip {
  const { width, height } = cover.getBoundingClientRect();
  const first = rgb(top);
  const last = rgb(bottom);
  const image = cover.querySelector('img');
  let pixels: Uint8ClampedArray | undefined;
  if (image?.naturalWidth && image.naturalHeight && width && height) {
    const scale = Math.max(width / image.naturalWidth, height / image.naturalHeight);
    const sw = width / scale;
    const sh = height / scale;
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = STRIP_ROWS;
    try {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(
          image,
          (image.naturalWidth - sw) / 2,
          (image.naturalHeight - sh) / 2,
          sw,
          sh,
          0,
          0,
          1,
          STRIP_ROWS,
        );
        pixels = ctx.getImageData(0, 0, 1, STRIP_ROWS).data;
      }
    } catch {
      // A cross-origin image can still be displayed. Use its preset gradient for the browser tint.
    }
  }
  const dim = cover.classList.contains('is-default') && !!cover.closest('[data-scheme="dark"]');
  const colors = Array.from({ length: STRIP_ROWS }, (_, index) => {
    const t = index / (STRIP_ROWS - 1);
    const channels = first.map((value, channel) =>
      pixels && pixels[index * 4 + 3] === 255
        ? pixels[index * 4 + channel]!
        : value + (last[channel]! - value) * t,
    );
    return coverEdge(channels, t, dim);
  });
  return { height, colors };
}

export function useCoverStrip(top: string, bottom: string, coverId: string | null) {
  const ref = useRef<HTMLDivElement>(null);
  const publish = useContext(CoverStripContext);
  const update = useCallback(() => {
    if (publish && ref.current) publish(coverStrip(ref.current, top, bottom));
  }, [publish, top, bottom]);
  useLayoutEffect(() => {
    const cover = ref.current;
    if (!cover) return;
    update();
    const observer = new ResizeObserver(update);
    observer.observe(cover);
    const scheme = new MutationObserver(update);
    scheme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-scheme'],
    });
    return () => {
      observer.disconnect();
      scheme.disconnect();
    };
  }, [update, coverId]);
  return { ref, onLoadCapture: update };
}

export function MomentsTimeline({
  title,
  fallback,
  coverTop,
  coverId,
  right,
  children,
}: {
  title: string;
  fallback: string;
  coverTop: string;
  coverId?: string | null;
  right?: ReactNode;
  children: ReactNode;
}) {
  const main = useRef<HTMLElement>(null);
  const viewport = useRef<HTMLElement | null>(null);
  const buttonCenter = useRef(0);
  const strip = useRef<CoverStrip | null>(null);
  const [top, setTop] = useState<{
    collapsed: boolean;
    controls: 'body' | 'light' | 'dark';
    edge?: CoverStrip['colors'][number];
  }>(() => {
    // The Home Screen host can sample the first theme written during navigation.
    // Start with the visible gradient while the image and scroll position are measured.
    const dim = !coverId && document.documentElement.dataset.scheme === 'dark';
    const edge = coverEdge(rgb(coverTop), 0, dim);
    return { collapsed: false, controls: edge.darkInk ? 'dark' : 'light', edge };
  });
  const update = useCallback(() => {
    const list = viewport.current;
    if (!list || !strip.current?.height) return;
    const { height, colors } = strip.current;
    const y = Math.max(0, list.scrollTop);
    // The cover scrolls all the way past the top edge, including behind the buttons.
    // If the buttons cross onto the light feed first, only their ink changes.
    const collapsed = y >= height;
    const at = (offset: number) => colors[Math.floor((offset / height) * colors.length)];
    const belowIcons = at(y + buttonCenter.current);
    const controls = !belowIcons ? 'body' : belowIcons.darkInk ? 'dark' : 'light';
    const edge = collapsed ? undefined : at(y);
    setTop((old) =>
      old.collapsed === collapsed && old.controls === controls && old.edge === edge
        ? old
        : { collapsed, controls, edge },
    );
  }, []);
  const publish = useCallback(
    (value: CoverStrip) => {
      strip.current = value;
      update();
    },
    [update],
  );
  useLayoutEffect(() => {
    const list = main.current?.querySelector<HTMLElement>(':scope > .virtual-list');
    const header = list?.querySelector<HTMLElement>(':scope > .nav-bar');
    if (!list || !header) return;
    viewport.current = list;
    const measure = () => {
      const back = header.querySelector('.nav-bar-back')?.getBoundingClientRect();
      if (back)
        buttonCenter.current = back.top - list.getBoundingClientRect().top + back.height / 2;
      update();
    };
    measure();
    list.addEventListener('scroll', update, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => {
      list.removeEventListener('scroll', update);
      viewport.current = null;
      observer.disconnect();
    };
  }, [update]);
  usePageBackdrop('moments', top.edge?.tint, !top.collapsed, top.edge?.darkInk);
  return (
    <main
      ref={main}
      className="moments-page moments-feed"
      aria-label={title}
      data-header={top.collapsed ? 'solid' : 'cover'}
      data-controls={top.controls}
    >
      <HeaderContext.Provider
        value={
          <NavBar
            title={top.collapsed ? title : undefined}
            transparent={!top.collapsed}
            fallback={fallback}
            right={right}
          />
        }
      >
        <CoverStripContext.Provider value={publish}>{children}</CoverStripContext.Provider>
      </HeaderContext.Provider>
    </main>
  );
}
