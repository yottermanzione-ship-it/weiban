import { expect, test } from './fixtures.js';
import {
  clientLogCodeId,
  clientLogDiagnosticLabel,
  type ClientRuntimeEvent,
} from '@weiban/contracts';

test.use({ serviceWorkers: 'block' });

test('真实图片加载失败、脚本坐标和浏览器布局通知分组，保留技术信息', async ({ page }) => {
  const events: ClientRuntimeEvent[] = [];
  const receivedSession = page.waitForResponse((response) =>
    response.url().endsWith('/client-logs'),
  );
  await page.route('**/client-logs', (route) => {
    events.push(...(route.request().postDataJSON() as { events: ClientRuntimeEvent[] }).events);
    return route.fulfill({ json: { accepted: true } });
  });
  await page.route('**/missing-runtime-fixture*', (route) =>
    route.fulfill({ status: 404, body: '' }),
  );
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', {
      value:
        'Mozilla/5.0 (Linux; Android 12; wv) Version/4.0 Chrome/115.0.0.0 Mobile Safari/537.36',
    });
  });
  await page.goto('/');
  await receivedSession;
  await page.evaluate(async () => {
    const img = document.createElement('img');
    const failed = new Promise<void>((resolve) =>
      img.addEventListener('error', () => resolve(), { once: true }),
    );
    document.body.append(img);
    img.src = '/missing-runtime-fixture?CANARY_PRIVATE_MEDIA=1';
    await failed;
    img.remove();
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'CANARY_PRIVATE_ERROR',
        filename: location.origin + '/assets/app-test.js?CANARY_PRIVATE_QUERY',
        lineno: 17,
        colno: 20,
        error: null,
      }),
    );
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'ResizeObserver loop completed with undelivered notifications.',
      }),
    );
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  });
  await expect.poll(() => events.some((e) => e.frames.some((f) => f.line === 17))).toBe(true);
  const resources = events.filter((e) => clientLogDiagnosticLabel(e) === '图片加载失败');
  expect(resources).toHaveLength(1);
  expect(resources[0]).toMatchObject({
    kind: 'chunk_load_error',
    environment: { os: 'android', browser: 'webview', major: 115 },
  });
  expect(events.find((e) => e.frames.some((f) => f.line === 17))?.frames).toEqual([
    { file: 'app.js', asset: clientLogCodeId('/assets/app-test.js'), line: 17, column: 20 },
  ]);
  expect(events.some((e) => clientLogDiagnosticLabel(e) === '页面布局观察器循环')).toBe(true);
  expect(JSON.stringify(events)).not.toContain('CANARY');
});

test('持续断网只记一次，恢复后再次断网仍会记录', async ({ page }) => {
  // The server counts cumulative reports by event ID. A transport retry can resend the same
  // receipt, especially when the simulated clock advances past an in-flight request's timeout.
  const totals = new Map<string, number>();
  const counts = () => [...totals.values()];
  const session = page.waitForResponse((response) => response.url().endsWith('/client-logs'));
  await page.route('**/client-logs', (route) => {
    const batch = route.request().postDataJSON() as { events: ClientRuntimeEvent[] };
    for (const event of batch.events) {
      if (event.kind === 'realtime_issue')
        totals.set(
          event.clientEventId,
          Math.max(totals.get(event.clientEventId) ?? 0, event.count),
        );
    }
    return route.fulfill({ json: { accepted: true } });
  });
  await page.clock.install();
  await page.goto('/');
  await session;
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await page.clock.fastForward(90_000);
  await expect.poll(counts).toEqual([1]);
  await page.clock.fastForward(120_000);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.clock.fastForward(90_000);
  expect(counts()).toEqual([1]);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await page.clock.fastForward(90_000);
  await expect.poll(counts).toEqual([2]);
});
