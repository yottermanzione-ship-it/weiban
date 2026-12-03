import './app/compat-polyfills.js';
import './app/secure-context-polyfill.js';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import '../../../docs/design/tokens.css';
import './app/tokens.css';
import './app/styles.css';
import './app/media-call.css';
import './app/l6.css';
import './app/l6b.css';
import './app/plaza.css';
import './app/play.css';
import './app/shell.css';
import './app/old-ui.css';
import './app/chat-old.css';
import './app/pages-old.css';
import './app/ecology.css';
import { App } from './app/app.js';
import { RuntimeErrorBoundary } from './app/runtime-error-boundary.js';
import { applyDisplayPrefs } from './data/display-prefs.js';
import { installImeEnterGuard } from './features/ime.js';
import { takeOverSplash } from './app/boot-splash.js';
import { adoptWaitingWorker } from './app/sw-update.js';
// U8：index.html 的绿色启动层从这里起由 JS 推进度条（app/boot-splash.ts）。
takeOverSplash();
performance.mark('weiban:boot-js');
applyDisplayPrefs();
installImeEnterGuard();
// 刷新时若有已准备好的新版本，先在渲染前接续（app/sw-update.ts）；没有就立即渲染。
void adoptWaitingWorker()
  .catch(() => {})
  .then(() => {
    // Keep the existing route tree. The router owns pending navigations so editors can
    // protect a draft during browser Back, Forward and ordinary in-app navigation.
    const router = createBrowserRouter([
      {
        path: '*',
        element: (
          <RuntimeErrorBoundary>
            <App />
          </RuntimeErrorBoundary>
        ),
      },
    ]);
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <RouterProvider router={router} />
      </StrictMode>,
    );
  });
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  void navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
}
import './app/common-fixes.css';
import './app/edit-pages.css';
import './app/ui-components.css';
import './app/persona-card.css';
