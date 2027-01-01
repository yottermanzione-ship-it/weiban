import { isPreviewSite } from './data/preview-site.js';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import { App } from './app/app.js';
import { RuntimeErrorBoundary } from './app/runtime-error-boundary.js';
import { applyDisplayPrefs } from './data/display-prefs.js';
import { installImeEnterGuard } from './features/ime.js';
import { takeOverSplash } from './app/boot-splash.js';
// U8：index.html 的绿色启动层从这里起由 JS 推进度条（app/boot-splash.ts）。
takeOverSplash();
performance.mark('weiban:boot-js');
applyDisplayPrefs();
installImeEnterGuard();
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
if (isPreviewSite) document.title = '微伴 · 测试服';
if (!isPreviewSite && 'serviceWorker' in navigator && import.meta.env.PROD) {
  void navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
}
