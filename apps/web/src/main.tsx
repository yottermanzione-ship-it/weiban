import './app/compat-polyfills.js';
import './app/secure-context-polyfill.js';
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
import { adoptWaitingWorker } from './app/sw-update.js';
import './app/common-fixes.css';
import './app/edit-pages.css';
import './app/ui-components.css';
import './app/persona-card.css';
import './app/selection-pages.css';
import './app/reading.css';
import './app/companions.css';
import './app/collections.css';
import './app/reading-flows.css';
import './app/creator.css';
import './app/action-footer.css';
// 先执行兼容补丁，再求值依赖现代 API 的共享分块，避免旧 WebView 白屏。
// 刷新时先让离线版本交接，避免下载分块的请求重新唤醒旧 worker。
void adoptWaitingWorker()
  .catch(() => {})
  .then(() => import('./bootstrap.js'));
