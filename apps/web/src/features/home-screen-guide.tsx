import {
  ArrowRight,
  CalendarBlank,
  Camera,
  CaretLeft,
  ChatsCircle,
  DotsThree,
  Export as SafariShare,
  Images,
  PlusSquare,
  X,
} from '@phosphor-icons/react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useInitialPrompt } from './initial-prompts.js';
import { MenuGroup, MenuRow } from './shell-kit.js';
import './home-screen-guide.css';

const seenKey = 'weiban:home-screen-guide-seen';
/** iPhone 主屏幕 / 系统版本判断（首次进入权限流程复用同一判断）。 */
export function iosDeviceInfo() {
  const ua = navigator.userAgent;
  const version = /OS (\d+)_(\d+)/.exec(ua);
  const supported = !!version && (+version[1]! > 16 || (+version[1]! === 16 && +version[2]! >= 4));
  const installed =
    window.matchMedia('(display-mode: standalone)').matches ||
    ('standalone' in navigator && navigator.standalone === true);
  const iphone = /iPhone/.test(ua);
  const safari =
    /Version\/[\d.]+.*Safari\//.test(ua) &&
    !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo|MicroMessenger|QQBrowser|\bQQ\/|Weibo|AlipayClient/i.test(
      ua,
    );
  return { phone: iphone && (installed || safari), iphone, supported, installed };
}

/** Installation education is device-wide and contains no account/session data. */
export function HomeScreenGuide({
  received = false,
  manual = false,
  fallbackFocus,
}: {
  received?: boolean;
  manual?: boolean;
  fallbackFocus?: RefObject<HTMLElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const { available, claim, ownsSlot, release } = useInitialPrompt();
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const autoOpened = useRef(false);
  const titleId = useId();
  const { phone, iphone, supported, installed } = iosDeviceInfo();
  const oldIos = phone && !supported;
  useEffect(() => {
    if (!open) release();
  }, [open, release]);
  useEffect(() => {
    if (open) {
      if (available) claim();
      return;
    }
    if (manual || !phone || installed || !received || !available || autoOpened.current) return;
    try {
      if (localStorage.getItem(seenKey) === '1' || !claim()) return;
      setOpen(true);
    } catch {
      // Keep the manual settings entry when the once-only marker cannot be read.
    }
  }, [available, claim, installed, manual, open, phone, received]);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open || !ownsSlot || !element) return;
    const previousFocus = document.activeElement;
    const fallback = fallbackFocus?.current;
    if (typeof element.showModal === 'function') element.showModal();
    else element.setAttribute('open', '');
    if (!manual && !autoOpened.current) {
      autoOpened.current = true;
      try {
        localStorage.setItem(seenKey, '1');
      } catch {
        // The tutorial is already visible and can still be closed.
      }
    }
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      if (typeof element.close === 'function') element.close();
      else element.removeAttribute('open');
      if (
        previousFocus instanceof HTMLElement &&
        previousFocus !== document.body &&
        previousFocus.isConnected
      ) {
        previousFocus.focus({ preventScroll: true });
      } else {
        fallback?.focus({ preventScroll: true });
      }
    };
  }, [open, fallbackFocus, manual, ownsSlot]);
  if (!phone && !manual) return null;
  return (
    <>
      {manual && (
        <MenuGroup>
          <MenuRow
            guideId="home-screen-guide-entry"
            label="添加到主屏幕"
            onClick={() => {
              if (claim()) setOpen(true);
            }}
          />
        </MenuGroup>
      )}
      <dialog
        ref={dialog}
        className="home-screen-guide"
        role="dialog"
        aria-modal={
          typeof HTMLDialogElement !== 'undefined' &&
          typeof HTMLDialogElement.prototype.showModal === 'function'
            ? true
            : undefined
        }
        aria-labelledby={titleId}
        onCancel={(event) => {
          event.preventDefault();
          setOpen(false);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && typeof event.currentTarget.showModal !== 'function') {
            setOpen(false);
          }
        }}
      >
        <div className="home-screen-heading">
          <h2 id={titleId}>
            {oldIos ? '消息提醒说明' : installed ? '主屏幕与消息提醒' : '把微伴添加到主屏幕'}
          </h2>
          <button
            ref={closeButton}
            type="button"
            className="home-screen-close"
            aria-label="关闭教程"
            onClick={() => setOpen(false)}
          >
            <X size={20} aria-hidden="true" />
          </button>
        </div>
        <div className="home-screen-content">
          {oldIos ? (
            <p>当前系统版本收不到推送，消息会在打开微伴时显示</p>
          ) : installed ? (
            <p>你已从主屏幕打开微伴，可在新消息通知中开启提醒。</p>
          ) : (
            <>
              <HomeScreenPreview />
              {iphone && !phone ? (
                <p className="home-screen-tip">
                  请用 iPhone 的 Safari 打开微伴。在微信、QQ 等 App
                  里，可以从菜单选「在浏览器打开」，或复制微伴网页链接到 Safari。
                </p>
              ) : !iphone ? (
                <p className="home-screen-tip">
                  这是 iPhone 教程。请在 iPhone 的 Safari 打开微伴，再按下面操作。
                </p>
              ) : null}
              <ol className="home-screen-steps" role="list">
                <li>
                  <span className="home-screen-step-number" aria-hidden="true">
                    1
                  </span>
                  <h3>在 Safari 打开共享菜单</h3>
                  <p>工具栏上有共享按钮时，直接点它。</p>
                  <div className="home-screen-demo" aria-hidden="true">
                    <div className="home-screen-demo-app">
                      <img src="/Icon-192.png" width="24" height="24" alt="" />
                      <span>微伴</span>
                    </div>
                    <div className="home-screen-toolbar">
                      <CaretLeft /> <span className="home-screen-address">微伴</span>
                      <span className="home-screen-target">
                        <SafariShare />
                      </span>
                    </div>
                  </div>
                  <details>
                    <summary>工具栏没有共享按钮？</summary>
                    <p>点地址栏旁边的「···」页面菜单（更多），再点「共享」。</p>
                    <div className="home-screen-demo home-screen-menu-flow" aria-hidden="true">
                      <span className="home-screen-target">
                        <DotsThree weight="bold" />
                      </span>
                      <ArrowRight />
                      <span className="home-screen-target">
                        <SafariShare /> 共享
                      </span>
                    </div>
                  </details>
                </li>
                <li>
                  <span className="home-screen-step-number" aria-hidden="true">
                    2
                  </span>
                  <h3>选择「添加到主屏幕」</h3>
                  <p>在共享菜单里向下滑，找到并点选这一项。</p>
                  <div className="home-screen-demo home-screen-share-sheet" aria-hidden="true">
                    <div className="home-screen-share-grip" />
                    <span className="home-screen-target">
                      <PlusSquare /> 添加到主屏幕
                    </span>
                  </div>
                  <details>
                    <summary>没看到「添加到主屏幕」？</summary>
                    <p>
                      如果有「查看更多」或「查看全部」，先展开。仍找不到时，滑到底点「编辑操作」，把「添加到主屏幕」加进列表。
                    </p>
                  </details>
                </li>
                <li>
                  <span className="home-screen-step-number" aria-hidden="true">
                    3
                  </span>
                  <h3>确认添加</h3>
                  <p>如果有「作为网页 App 打开」开关，打开它，再点右上角的「添加」。</p>
                  <div className="home-screen-demo home-screen-confirm" aria-hidden="true">
                    <div>
                      <strong>添加到主屏幕</strong>
                      <span className="home-screen-target">添加</span>
                    </div>
                    <div>
                      <span>作为网页 App 打开</span>
                      <span className="home-screen-toggle" />
                    </div>
                  </div>
                </li>
              </ol>
              <p className="home-screen-tip">
                从主屏幕打开微伴后，到「设置 → 新消息通知」为此设备开启提醒。
              </p>
            </>
          )}
          <button type="button" className="primary full" onClick={() => setOpen(false)}>
            知道了
          </button>
        </div>
      </dialog>
    </>
  );
}

function HomeScreenPreview() {
  return (
    <figure className="home-screen-preview">
      <div className="home-screen-phone" aria-hidden="true">
        <div className="home-screen-phone-camera" />
        <div className="home-screen-apps">
          <span>
            <CalendarBlank />
          </span>
          <span>
            <Camera />
          </span>
          <span>
            <Images />
          </span>
          <span>
            <ChatsCircle />
          </span>
          <span className="home-screen-app-weiban">
            <img src="/Icon-192.png" width="44" height="44" alt="" />
          </span>
          <span className="home-screen-app-name">微伴</span>
        </div>
      </div>
      <figcaption>添加后，从主屏幕点「微伴」就能打开。</figcaption>
    </figure>
  );
}
