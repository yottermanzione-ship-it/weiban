import { useState } from 'react';
import { Alert } from 'antd';
import { contractMismatchNotice } from './contract-version.js';
import { useVisibleRefresh } from './use-visible-refresh.js';

const CHECK_EVERY_MS = 5 * 60_000;

/** 页面顶部的「请刷新」提示：打开时与每 5 分钟各查一次 /health 的契约版本（失败不提示）。 */
export function VersionBanner() {
  const [notice, setNotice] = useState<string | null>(null);
  useVisibleRefresh(CHECK_EVERY_MS, async (signal) => {
    const response = await fetch('/health', { cache: 'no-store', credentials: 'omit', signal });
    const body: unknown = response.ok ? await response.json() : null;
    if (!signal.aborted) setNotice(contractMismatchNotice(body));
  });
  if (!notice) return null;
  return <Alert type="warning" showIcon banner style={{ marginBottom: 12 }} message={notice} />;
}
