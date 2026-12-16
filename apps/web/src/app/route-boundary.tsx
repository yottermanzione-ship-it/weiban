import { Component, Suspense, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { reloadMissingPage } from './manual-update.js';

/** 只标记 import() 的网络失败。模块求值异常和组件渲染异常仍交给全局错误边界。 */
export class ChunkLoadError extends Error {}

export async function loadChunk<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (
      error instanceof Error &&
      /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|Loading chunk .* failed/i.test(
        error.message,
      )
    ) {
      throw new ChunkLoadError('页面资源未能加载', { cause: error });
    }
    throw error;
  }
}

function MissingPage({ canReturn }: { canReturn: boolean }) {
  const mounted = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('请检查网络后重新加载。');
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function reload() {
    setBusy(true);
    try {
      await reloadMissingPage(() => mounted.current);
    } catch (error) {
      if (!mounted.current) return;
      setMessage(error instanceof Error ? error.message : '请检查网络后重试。');
      setBusy(false);
    }
  }
  return (
    <main className="empty route-missing" role="alert">
      <strong>页面暂时打不开</strong>
      <p>{message}</p>
      <button type="button" className="primary" disabled={busy} onClick={() => void reload()}>
        {busy ? '正在保存消息…' : '重新加载'}
      </button>
      {canReturn && (
        <Link to="/chat" replace>
          返回会话列表
        </Link>
      )}
    </main>
  );
}

type Props = { path: string; canReturn: boolean; children: ReactNode };

/** 只替换路由内容，保留底栏、通话与同步驱动。切换路径即清除局部失败状态。 */
export class RouteBoundary extends Component<Props, { path: string; failed: boolean }> {
  override state = { path: this.props.path, failed: false };

  static getDerivedStateFromProps(props: Props, state: { path: string }) {
    return props.path === state.path ? null : { path: props.path, failed: false };
  }

  static getDerivedStateFromError(error: unknown) {
    if (!(error instanceof ChunkLoadError)) throw error;
    return { failed: true };
  }

  override render() {
    if (this.state.failed) return <MissingPage canReturn={this.props.canReturn} />;
    return (
      <Suspense
        fallback={
          <main className="route-loading" aria-busy="true" role="status">
            加载中…
          </main>
        }
      >
        {this.props.children}
      </Suspense>
    );
  }
}
