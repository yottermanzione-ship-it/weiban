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
import { Dialog, type DialogAction } from './toast.js';

interface CheckedUpdates {
  webMessage: string;
  webAvailable: boolean;
  androidMessage?: string;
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
  const message = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);
  const androidBuild = installedAndroidBuild();
  const busy = phase === 'checking' || phase === 'refreshing' || phase === 'downloading';

  useLayoutEffect(() => {
    if (phase === 'closed') {
      if (wasOpen.current) panel.current?.querySelector('button')?.focus();
      wasOpen.current = false;
    } else {
      wasOpen.current = true;
      message.current?.focus();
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

  const close = () => setPhase('closed');
  const backToResults = () => setPhase('results');
  const actions: DialogAction[] = [];
  const androidUpdate = checked?.androidAvailable;
  if (phase === 'confirm') {
    actions.push(
      { label: '取消', onClick: backToResults },
      { label: '立即更新', tone: 'primary', onClick: () => void refresh() },
    );
  } else if (phase === 'results') {
    actions.push({ label: '知道了', onClick: close });
    if (checked?.webAvailable)
      actions.push({ label: '更新网页', tone: 'primary', onClick: () => setPhase('confirm') });
    if (androidUpdate)
      actions.push({
        label: '下载安卓新版',
        tone: 'primary',
        onClick: () => void download(androidUpdate),
      });
  }
  return (
    <div ref={panel}>
      <MenuGroup>
        <MenuRow label="版本更新" disabled={busy} onClick={() => void check()} />
      </MenuGroup>
      {phase !== 'closed' && (
        <div
          className="version-update"
          onKeyDown={(event) => {
            if (event.key !== 'Tab') return;
            const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button');
            const first = buttons[0];
            const last = buttons[buttons.length - 1];
            if (!first || !last) {
              event.preventDefault();
            } else if (
              event.shiftKey &&
              (event.target === first || event.target === message.current)
            ) {
              event.preventDefault();
              last.focus();
            } else if (!event.shiftKey && event.target === last) {
              event.preventDefault();
              first.focus();
            }
          }}
        >
          <Dialog
            title="版本更新"
            actions={actions}
            onDismiss={busy ? undefined : phase === 'confirm' ? backToResults : close}
          >
            <div ref={message} tabIndex={-1}>
              {phase === 'confirm' ? (
                <p>
                  将重新打开当前页面，保留登录和已保存的聊天记录。请先完成正在编辑的内容；通话或录音中请稍后再刷新。
                </p>
              ) : (
                <div role="status">
                  {status && <p>{status}</p>}
                  {phase === 'results' && checked && (
                    <>
                      <p>{checked.webMessage}</p>
                      {checked.androidMessage && <p>{checked.androidMessage}</p>}
                      {androidUpdate && !window.weibanAppUpdate && (
                        <p>将用手机浏览器直接下载安装包。</p>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
            {phase !== 'confirm' && (
              <>
                {phase === 'results' && (status || checked?.canRecheck) && (
                  <button type="button" className="text-button" onClick={() => void check()}>
                    重新检查
                  </button>
                )}
                {phase === 'downloading' && downloadPercent !== null && (
                  <progress
                    className="update-progress"
                    max={100}
                    value={downloadPercent}
                    aria-label="安卓安装包下载进度"
                  />
                )}
              </>
            )}
          </Dialog>
        </div>
      )}
    </div>
  );
}
