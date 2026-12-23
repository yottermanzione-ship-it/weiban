import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  assertCanRefresh,
  checkForWaitingWebUpdate,
  consumeWebRefreshResult,
  readDeployedWebBuild,
  refreshToLatestWeb,
} from '../app/manual-update.js';
import {
  checkAndroidUpdate,
  downloadAndroidUpdate,
  installedAndroidBuild,
  type AndroidPackageUpdate,
} from '../data/android-update.js';
import { MenuGroup, MenuRow } from './shell-kit.js';
import { Link } from 'react-router-dom';
import { ReleaseEndpoints, type ReleaseNote } from '@weiban/contracts';
import { shellVersion } from '../data/device-info.js';
import { useRemote } from '../data/use-remote.js';
import { CaretLeft, CaretRight } from './old-icons.js';
import './version-sheet.css';

interface CheckedUpdates {
  webMessage: string;
  webAvailable: boolean;
  webVersionCode?: number;
  androidMessage?: string;
  currentAndroid?: boolean;
  androidNote?: ReleaseNote;
  androidAvailable?: AndroidPackageUpdate;
  canRecheck: boolean;
}

type Phase = 'closed' | 'checking' | 'results' | 'confirm' | 'refreshing' | 'downloading';

async function checkWebUpdate() {
  const build = await readDeployedWebBuild();
  const available = build.versionCode !== __WEB_BUILD__ || (await checkForWaitingWebUpdate());
  return { build, available };
}

export function WebUpdatePanel() {
  const [phase, setPhase] = useState<Phase>('closed');
  const [status, setStatus] = useState('');
  const [downloadPercent, setDownloadPercent] = useState<number | null>(null);
  const [checked, setChecked] = useState<CheckedUpdates>();
  const panel = useRef<HTMLDivElement>(null);
  const message = useRef<HTMLHeadingElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const wasOpen = useRef(false);
  const androidBuild = installedAndroidBuild();
  const busy = phase === 'checking' || phase === 'refreshing' || phase === 'downloading';

  useLayoutEffect(() => {
    if (phase === 'closed') {
      if (wasOpen.current) panel.current?.querySelector('button')?.focus();
      wasOpen.current = false;
    } else {
      wasOpen.current = true;
      const element = dialog.current;
      if (element && !element.open) element.showModal();
      message.current?.focus({ preventScroll: true });
      element?.scrollTo(0, 0);
    }
  }, [phase]);

  useEffect(() => {
    try {
      const result = consumeWebRefreshResult(__WEB_BUILD__);
      if (result) {
        setStatus(result);
        setPhase('results');
      }
    } catch {
      /* Storage may be unavailable; update checking still works. */
    }
  }, []);

  async function check() {
    setChecked(undefined);
    setPhase('checking');
    setStatus('正在检查更新…');
    const [web, android] = await Promise.allSettled([
      checkWebUpdate(),
      androidBuild ? checkAndroidUpdate(androidBuild) : Promise.resolve(null),
    ]);
    const webAvailable = web.status === 'fulfilled' && web.value.available;
    const webMessage =
      web.status === 'rejected'
        ? web.reason instanceof Error
          ? web.reason.message
          : '检查更新失败，请重试'
        : !webAvailable
          ? '当前网页已是最新版本'
          : web.value.build.versionCode === __WEB_BUILD__
            ? '网页新版已准备好'
            : `发现可用网页版本 ${web.value.build.version}（${web.value.build.versionCode}），可刷新使用`;
    setChecked({
      webMessage,
      webAvailable,
      webVersionCode: web.status === 'fulfilled' ? web.value.build.versionCode : undefined,
      currentAndroid: android.status === 'fulfilled' && !!android.value?.current,
      androidNote: android.status === 'fulfilled' ? android.value?.note : undefined,
      androidMessage:
        android.status === 'fulfilled' ? android.value?.message : '安卓版本检查失败，请稍后重试',
      androidAvailable: android.status === 'fulfilled' ? android.value?.available : undefined,
      canRecheck: web.status === 'rejected' || android.status === 'rejected',
    });
    setStatus('');
    setPhase('results');
  }

  async function download(update: AndroidPackageUpdate) {
    setPhase('downloading');
    setStatus('正在准备下载安卓安装包…');
    try {
      assertCanRefresh();
      const bridge = window.weibanAppUpdate;
      if (!bridge) {
        window.location.assign(update.browserUrl);
        setStatus('');
        return;
      }
      await downloadAndroidUpdate(bridge, update, (message, progress) => {
        setStatus(message);
        if (progress !== undefined) setDownloadPercent(progress);
      });
      setChecked((previous) =>
        previous
          ? { ...previous, androidMessage: undefined, androidAvailable: undefined }
          : previous,
      );
      setStatus('安卓安装包已下载，请在系统界面确认安装');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '安卓安装包下载失败，请重试');
    } finally {
      setDownloadPercent(null);
      setPhase('results');
    }
  }

  async function refresh() {
    setPhase('refreshing');
    setStatus('正在下载新版并保存本机消息…');
    try {
      await refreshToLatestWeb();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '更新失败，请稍后重试');
      setPhase('results');
    }
  }

  const close = () => {
    if (busy) return;
    if (phase === 'confirm') setPhase('results');
    else setPhase('closed');
  };
  const androidUpdate = checked?.androidAvailable;
  const webCurrent = checked?.webVersionCode !== undefined && !checked.webAvailable;
  const allCurrent = webCurrent && checked?.currentAndroid && !status;
  const downloading = phase === 'downloading';
  const confirming = phase === 'confirm';
  return (
    <div ref={panel}>
      <MenuGroup>
        <MenuRow label="版本更新" disabled={busy} onClick={() => void check()} />
      </MenuGroup>
      {phase !== 'closed' && (
        <dialog
          ref={dialog}
          className="version-sheet"
          aria-labelledby="version-sheet-heading"
          onCancel={(e) => {
            e.preventDefault();
            close();
          }}
        >
          <div className="version-content">
            <header className="version-head">
              <button
                aria-label={confirming ? '返回' : '知道了'}
                title="返回"
                type="button"
                disabled={busy}
                onClick={close}
              >
                <CaretLeft size={24} aria-hidden />
              </button>
              <h1 ref={message} tabIndex={-1} id="version-sheet-heading">
                版本更新
              </h1>
            </header>
            <div className="version-hero">
              <img src="/Icon-192.png" width="76" height="76" alt="" />
              <h2>微伴</h2>
              <p>{androidBuild ? '当前版本 ' + shellVersion() : '网页版本 ' + __WEB_VERSION__}</p>
              {allCurrent && (
                <span className="version-ok">
                  <CheckMark />
                  已是最新版本
                </span>
              )}
            </div>
            {confirming ? (
              <section className="version-confirm">
                <h2>更新网页</h2>
                <p>
                  将重新打开当前页面，保留登录和已保存的聊天记录。请先完成正在编辑的内容，通话或录音中请稍后再刷新。
                </p>
                <div>
                  <button type="button" onClick={close}>
                    取消
                  </button>
                  <button type="button" className="primary" onClick={() => void refresh()}>
                    立即更新
                  </button>
                </div>
              </section>
            ) : (
              <>
                <div role="status" className="version-status">
                  {status && !downloading && <p className="version-status-note">{status}</p>}
                  {checked && (phase === 'results' || downloading) && !allCurrent && (
                    <>
                      {downloading ? (
                        <div className="version-item">
                          <VersionIcon phone />
                          <div className="download-meter">
                            <strong>{status}</strong>
                            {downloadPercent !== null && (
                              <progress
                                value={downloadPercent}
                                max={100}
                                aria-label="安卓安装包下载进度"
                              />
                            )}
                          </div>
                        </div>
                      ) : checked.androidMessage ? (
                        <div className="version-item">
                          <VersionIcon phone />
                          <div>
                            <strong>安卓应用</strong>
                            <p>{checked.androidMessage}</p>
                            {androidUpdate && !window.weibanAppUpdate && (
                              <p>将用手机浏览器直接下载安装包。</p>
                            )}
                          </div>
                          {androidUpdate ? (
                            <button
                              className="primary"
                              type="button"
                              aria-label="下载安卓新版"
                              onClick={() => void download(androidUpdate)}
                            >
                              下载新版
                            </button>
                          ) : checked.currentAndroid ? (
                            <CheckMark />
                          ) : null}
                        </div>
                      ) : null}
                      <div className="version-item">
                        <VersionIcon />
                        <div>
                          <strong>网页版</strong>
                          <p>{checked.webMessage}</p>
                        </div>
                        {checked.webAvailable && !downloading ? (
                          <button
                            className={androidUpdate ? 'web-also' : 'primary'}
                            type="button"
                            onClick={() => setPhase('confirm')}
                          >
                            更新网页
                          </button>
                        ) : webCurrent ? (
                          <CheckMark />
                        ) : null}
                      </div>
                    </>
                  )}
                </div>
                {phase === 'results' && (status || checked?.canRecheck) && (
                  <button className="version-retry" type="button" onClick={() => void check()}>
                    重新检查
                  </button>
                )}
                {checked && (phase === 'results' || downloading) && !allCurrent && (
                  <UpdateNotes
                    note={checked.androidNote}
                    webCode={checked.webAvailable ? checked.webVersionCode : undefined}
                  />
                )}
                {!busy && (
                  <Link
                    className="version-history"
                    to="/settings/release-notes"
                    onClick={() => setPhase('closed')}
                  >
                    查看更新记录
                    <CaretRight size={14} aria-hidden />
                  </Link>
                )}
              </>
            )}
          </div>
        </dialog>
      )}
    </div>
  );
}

function CheckMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="version-check">
      <path d="m4 12 5 5L20 6" />
    </svg>
  );
}

function VersionIcon({ phone = false }: { phone?: boolean }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="version-platform">
      {phone ? (
        <>
          <rect x="5" y="2" width="14" height="20" rx="3" />
          <path d="M11 19h2" />
        </>
      ) : (
        <>
          <circle cx="12" cy="12" r="9" />
          <ellipse cx="12" cy="12" rx="4" ry="9" />
          <path d="M3 12h18" />
        </>
      )}
    </svg>
  );
}

// 仅显示后台已发布、与目标平台和构建号匹配的内容，不在检查时标为已读。
function UpdateNotes({ note, webCode }: { note?: ReleaseNote; webCode?: number }) {
  const notes = useRemote(
    ReleaseEndpoints.listReleaseNotes,
    { query: { platform: 'web', versionCode: webCode ?? __WEB_BUILD__ } },
    !note && webCode !== undefined,
  );
  const current =
    note ?? notes.data?.items.find((n) => n.platform === 'web' && n.versionCode === webCode);
  if (!current) return null;
  return (
    <section className="version-notes">
      <h2>{current.title || '本次更新'}</h2>
      <ul>
        {current.body
          .split(/\r?\n/)
          .filter((s) => s.trim())
          .map((line, i) => (
            <li key={i}>{line.replace(/^[·•-]\s+/, '')}</li>
          ))}
      </ul>
    </section>
  );
}
