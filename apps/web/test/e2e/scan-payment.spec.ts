import { generateKeyPairSync, sign, randomBytes, randomUUID, createHash } from 'node:crypto';
import { expect, test } from './fixtures.js';
import { BillingEndpoints, ScanOrder, pointsToMicros } from '@weiban/contracts';
import { loginUser } from './persona-ui.js';
import { setAdminVisibility } from './admin-visibility.js';

test('扫码收款：后台配置、手机签名到账、积分和会员页面显示真实结果', async ({ page, request }) => {
  test.setTimeout(105_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    localStorage.setItem('weiban.os.theme', 'light');
    localStorage.setItem('weiban.os.density', 'small');
  });
  const device = {
    platform: 'web',
    name: 'Synthetic checkout browser',
    appVersion: '7.6',
    timeZone: 'Asia/Shanghai',
  };
  const login = await request.post('http://127.0.0.1:3000/api/v1/auth/login', {
    data: { username: 'browser_admin', password: 'correct horse battery', device, kind: 'admin' },
  });
  expect(login.ok()).toBe(true);
  const headers = { Authorization: `Bearer ${(await login.json()).session.token}` };
  const admin = 'http://127.0.0.1:3000/api/v1/admin/scan-payments';
  const monitor = 'http://127.0.0.1:3000/api/v1/billing/scan/monitor';
  const pair = await (
    await request.post(admin + '/devices', { headers, data: { name: '合成付款监控' } })
  ).json();
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pub = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const proof = (s: string) => sign('sha256', Buffer.from(s), keys.privateKey).toString('base64');
  expect(
    (
      await request.post(monitor + '/pair', {
        data: {
          deviceId: pair.deviceId,
          pairCode: pair.pairCode,
          publicKey: pub,
          signature: proof(`wb-pay-pair-v1|${pair.deviceId}|${pair.pairCode}|${pub}`),
        },
      })
    ).ok(),
  ).toBe(true);
  expect(
    (await (await request.get(admin + '/devices', { headers })).json()).find(
      (d: { id: string }) => d.id === pair.deviceId,
    ),
  ).toMatchObject({ active: true });
  const now = (
    await (await request.get('http://127.0.0.1:3000/api/v1/me/membership', { headers })).json()
  ).checkedAt as string;
  expect(now).toMatch(/^2026-/);
  // The browser fixture server uses a fixed TestClock. Compare payment expiry against
  // that clock, not the workstation's calendar. Timers continue polling as usual.
  await page.clock.setFixedTime(new Date(now));
  const heartbeat = {
    deviceId: pair.deviceId,
    requestTime: now,
    event: { type: 'heartbeat', listenerConnected: true, queued: 0 },
    signature: proof(`wb-pay-v1|${pair.deviceId}|${now}|heartbeat|1|0`),
  };
  expect((await request.post(monitor + '/report', { data: heartbeat })).ok()).toBe(true);
  // Configure using the actual admin screen. The image is synthetic and cannot collect money.
  await page.goto('http://127.0.0.1:5174/');
  await page.getByLabel('管理员账号').fill('browser_admin');
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('.admin-avatar')).toBeVisible();
  await page.goto('http://127.0.0.1:5174/scan-payments');
  await page.getByRole('button', { name: '收款设置', exact: true }).click();
  const buffer = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lV8AAAAASUVORK5CYII=',
    'base64',
  );
  for (const label of ['微信收款码', '支付宝收款码'])
    await page
      .getByLabel(label, { exact: true })
      .setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer });
  await page.getByRole('checkbox').check();
  await page.getByRole('switch').check();
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '收款设置' })).toHaveCount(0);
  await expect(page.getByText('已开放', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: 'apps/web/test-results/scan-admin.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('http://127.0.0.1:5173/');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill('browser_other');
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  const accountLogin = await request.post('http://127.0.0.1:3000/api/v1/auth/login', {
    data: { username: 'browser_other', password: 'correct horse battery', device, kind: 'app' },
  });
  expect(accountLogin.ok()).toBe(true);
  const accountHeaders = { Authorization: `Bearer ${(await accountLogin.json()).session.token}` };
  const balance = async () => {
    const wallet = await request.get('http://127.0.0.1:3000' + BillingEndpoints.getWallet.path, {
      headers: accountHeaders,
    });
    expect(wallet.ok()).toBe(true);
    return BillingEndpoints.getWallet.response.parse(await wallet.json()).balanceMicros;
  };
  const beforeRecharge = await balance();
  const adminTab = await page.context().newPage();
  await adminTab.addInitScript(setAdminVisibility, 'hidden');
  await adminTab.goto('http://127.0.0.1:5174/scan-payments');
  await expect(adminTab.getByRole('button', { name: '收款设置', exact: true })).toBeVisible();
  await page.bringToFront();
  // The phone signs and reports directly to the server throughout the cashier's absence.
  expect(await adminTab.evaluate(() => document.visibilityState)).toBe('hidden');
  expect((await request.post(monitor + '/report', { data: heartbeat })).ok()).toBe(true);
  const paidOrders: ScanOrder[] = [];
  for (const purchase of ['recharge', 'membership'] as const) {
    await page.goto(purchase === 'recharge' ? '/wallet/recharge' : '/membership');
    if (purchase === 'recharge')
      await page.getByRole('button', { name: '扫码充值', exact: true }).click();
    else await page.getByRole('button').filter({ hasText: '月卡' }).click();
    const created = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/billing/scan/orders'),
    );
    await page
      .getByRole('button', { name: purchase === 'recharge' ? '微信扫码付款' : '支付宝扫码付款' })
      .click();
    const o = ScanOrder.parse(await (await created).json());
    expect(o.amountFen).toBe(o.baseFen);
    await expect(
      page.getByText(`¥${(o.amountFen / 100).toFixed(2)}`, { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByAltText(purchase === 'recharge' ? '微信收款码' : '支付宝收款码'),
    ).toBeVisible();
    await page.screenshot({ path: `apps/web/test-results/scan-${purchase}.png` });
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: '保存收款码', exact: true }).click();
    expect((await download).suggestedFilename()).toContain('weiban-payment-');
    if (purchase === 'recharge') {
      // A pending WeChat recharge must not hijack an Alipay membership checkout.
      await page.getByRole('button', { name: '关闭', exact: true }).click();
      await page.goto('/membership');
      await page.getByRole('button').filter({ hasText: '月卡' }).click();
      await expect(page.getByRole('dialog', { name: '选择扫码付款方式' })).toBeVisible();
      await expect(page.getByRole('button', { name: '微信已有待付款订单' })).toBeDisabled();
      await expect(page.getByRole('button', { name: '支付宝扫码付款' })).toBeEnabled();
      const otherCreated = page.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().endsWith('/billing/scan/orders'),
      );
      await page.getByRole('button', { name: '支付宝扫码付款' }).click();
      const other = ScanOrder.parse(await (await otherCreated).json());
      expect(other).toMatchObject({ kind: 'membership', channel: 'alipay' });
      expect(other.id).not.toBe(o.id);
      expect(other.amountFen).toBe(other.baseFen);
      await expect(page.getByAltText('支付宝收款码')).toBeVisible();
      await page.getByRole('button', { name: '尚未付款，取消订单' }).click();
      await page
        .getByRole('dialog', { name: '确认取消订单？', exact: true })
        .getByRole('button', { name: '确认取消', exact: true })
        .click();
      await expect(page.getByText('已取消', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: '关闭', exact: true }).click();
      await page.goto('/wallet/recharge');
      await page.getByRole('button', { name: '扫码充值', exact: true }).click();
      await page.getByRole('button').filter({ hasText: '积分充值 ¥' }).click();
      await expect(page.getByAltText('微信收款码')).toBeVisible();
      await expect(page.getByText('订单编号：' + o.id, { exact: true })).toBeVisible();
    }
    const eventId = createHash('sha256').update(randomBytes(16)).digest('hex');
    const event = {
      type: 'receipt',
      eventId,
      channel: o.channel,
      amountFen: o.amountFen,
      observedAt: now,
      postedAt: now,
    };
    const data = {
      deviceId: pair.deviceId,
      requestTime: now,
      event,
      signature: proof(
        `wb-pay-v1|${pair.deviceId}|${now}|receipt|${eventId}|${o.channel}|${o.amountFen}|${now}|${now}`,
      ),
    };
    const reported = await request.post(monitor + '/report', { data });
    expect(await reported.json()).toMatchObject({
      ok: true,
      status: 'matched',
      purchaseKind: purchase,
    });
    // Also replay the notification after the initial response; the screen still reports one paid order.
    expect((await request.post(monitor + '/report', { data })).ok()).toBe(true);
    if (purchase === 'recharge') {
      expect(await adminTab.evaluate(() => document.visibilityState)).toBe('hidden');
      const paid = await request.get('http://127.0.0.1:3000/api/v1/billing/scan/orders/' + o.id, {
        headers: accountHeaders,
      });
      expect(ScanOrder.parse(await paid.json()).status).toBe('paid');
      expect(await balance()).toBe(beforeRecharge + pointsToMicros(o.points));
    }
    await page.getByRole('button', { name: '查询到账' }).click();
    await expect(page.getByText('已到账', { exact: true })).toBeVisible();
    paidOrders.push(o);
    await page.getByRole('button', { name: '关闭', exact: true }).click();
  }
  const refreshed = adminTab.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/v1/admin/scan-payments/receipts',
  );
  await adminTab.evaluate(setAdminVisibility, 'visible');
  const receiptList = (await (await refreshed).json()) as {
    items: { orderId: string | null; status: string }[];
  };
  expect(
    receiptList.items.filter((item) => item.status === 'matched').map((item) => item.orderId),
  ).toEqual(expect.arrayContaining(paidOrders.map((order) => order.id)));
  await adminTab.close();
  await page.reload();
  await expect(page.getByText(/有效期至/)).toBeVisible();
  // A missed phone notification can be settled only through the explicit administrator bill check.
  await page.goto('/wallet/recharge');
  await page.getByRole('button', { name: '扫码充值', exact: true }).click();
  const manualCreated = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/billing/scan/orders'),
  );
  await page.getByRole('button', { name: '微信扫码付款', exact: true }).click();
  const manualOrder = ScanOrder.parse(await (await manualCreated).json());
  const reviewCreated = await request.post('http://127.0.0.1:3000/api/v1/billing/scan/orders', {
    headers: accountHeaders,
    data: {
      clientOrderId: randomUUID(),
      channel: 'alipay',
      purchase: { kind: 'recharge', amountFen: 845 },
    },
  });
  const reviewOrder = ScanOrder.parse(await reviewCreated.json());
  // Every receipt query is slower than the polling interval. Polling must not
  // invalidate every in-flight result and leave the table permanently empty.
  let delayedReceiptQueries = 0;
  await page.route('**/admin/scan-payments/receipts?*', async (route) => {
    delayedReceiptQueries++;
    await new Promise((resolve) => setTimeout(resolve, 6000));
    await route.continue();
  });
  await page.goto('http://127.0.0.1:5174/scan-payments');
  await page.setViewportSize({ width: 1440, height: 1000 });
  const receiptsTab = page.getByRole('tab', { name: '扫码到账记录', exact: true });
  const ordersTab = page.getByRole('tab', { name: 'APP 订单', exact: true });
  const filters = page.locator('.scan-record-tabs .ant-segmented');
  const receiptsPanel = page.getByRole('region', { name: '扫码到账记录', exact: true });
  const ordersPanel = page.getByRole('region', { name: 'APP 订单', exact: true });
  await expect(receiptsTab).toHaveAttribute('aria-selected', 'true');
  await ordersTab.click();
  const payerRow = ordersPanel.locator(`tr[data-row-key="${manualOrder.id}"]`);
  await expect(
    ordersPanel.getByRole('columnheader', { name: '付款人', exact: true }),
  ).toBeVisible();
  const payerId = manualOrder.userId!;
  const payerCode = payerId.slice(0, 4) + '…' + payerId.slice(-4);
  await expect(payerRow.locator('.cell-title')).toHaveText('其他用户');
  await expect(payerRow).not.toContainText(payerId);
  await expect(payerRow).not.toContainText(manualOrder.id);
  await expect(payerRow.locator('[title="' + payerId + '"]')).toHaveCount(0);
  await page.setViewportSize({ width: 1920, height: 1000 });
  await expect(ordersPanel.getByRole('columnheader', { name: '渠道', exact: true })).toBeVisible();
  const canvasPadding = await page.locator('.workspace-canvas').evaluate((canvas) => {
    const s = getComputedStyle(canvas);
    return Number.parseFloat(s.paddingLeft) + Number.parseFloat(s.paddingRight);
  });
  const workspaceWidth = (await page.locator('.workspace-main').boundingBox())!.width;
  const availableWidth = workspaceWidth - canvasPadding;
  const orderWidths = await ordersPanel.locator('.ant-table-body').evaluate((body) => ({
    available: body.clientWidth,
    table: body.querySelector('table')!.getBoundingClientRect().width,
    purchase: body.querySelector('tr[data-row-key]')!.children[3]!.getBoundingClientRect().width,
  }));
  expect(Math.abs(orderWidths.table - orderWidths.available)).toBeLessThan(2);
  expect(Math.abs(orderWidths.table - availableWidth)).toBeLessThan(4);
  expect(orderWidths.purchase / orderWidths.table).toBeLessThan(0.23);
  await page.screenshot({ path: 'apps/web/test-results/scan-order-table.png' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await payerRow.getByRole('button', { name: payerCode, exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(payerCode);
  const orderNumber = (id: string) => `预览订单编号 …${id.slice(-8)}`;
  await payerRow.getByRole('button', { name: orderNumber(manualOrder.id), exact: true }).hover();
  await expect(page.getByText(manualOrder.id, { exact: true })).toBeVisible();
  await page.getByText(manualOrder.id, { exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'APP 订单详情' })).toHaveCount(0);
  await page.getByRole('button', { name: '复制订单编号', exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(manualOrder.id);
  await receiptsTab.click();
  // A summary can show the pending amount. One notification must enter review first.
  const uncertainId = createHash('sha256').update(randomBytes(16)).digest('hex');
  const uncertain = {
    deviceId: pair.deviceId,
    requestTime: now,
    event: {
      type: 'receipt',
      eventId: uncertainId,
      channel: reviewOrder.channel,
      amountFen: reviewOrder.amountFen,
      observedAt: now,
      postedAt: now,
      reviewReason: 'notice_summary',
    },
    signature: proof(
      `wb-pay-v2|${pair.deviceId}|${now}|receipt|${uncertainId}|${reviewOrder.channel}|${reviewOrder.amountFen}|${now}|${now}|notice_summary`,
    ),
  };
  expect(await (await request.post(monitor + '/report', { data: uncertain })).json()).toMatchObject(
    {
      ok: true,
      status: 'review',
      purchaseKind: null,
      requestNotice: true,
    },
  );
  const noticeText = '支付宝商家服务\n收款8.45元\n累计收款16.90元';
  const noticeDigest = createHash('sha256').update(noticeText).digest('hex');
  const detailReport = await request.post(monitor + '/report', {
    data: {
      deviceId: pair.deviceId,
      requestTime: now,
      event: { type: 'notice', eventId: uncertainId, noticeText },
      signature: proof(`wb-pay-v3|${pair.deviceId}|${now}|notice|${uncertainId}|${noticeDigest}`),
    },
  });
  expect(detailReport.ok()).toBe(true);
  const uncertainRow = receiptsPanel.getByRole('row').filter({ hasText: '汇总通知，不自动入账' });
  await expect(uncertainRow).toBeVisible({ timeout: 12_000 });
  expect(delayedReceiptQueries).toBeGreaterThan(0);
  await expect(uncertainRow.getByRole('cell', { name: '支付宝', exact: true })).toBeVisible();
  await expect(uncertainRow).toContainText('¥8.45');
  await expect(uncertainRow.getByRole('cell', { name: '—', exact: true })).toBeVisible();
  await page.unroute('**/admin/scan-payments/receipts?*');
  await filters.getByText('待核对', { exact: true }).click();
  await expect(uncertainRow).toBeVisible();
  await expect(receiptsPanel.locator('tr[data-row-key]')).toHaveCount(1);
  const receiptChoice = uncertainRow.getByRole('radio');
  const confirmMatch = page.getByRole('button', { name: '确认关联并入账', exact: true });
  await receiptChoice.check();
  await expect(confirmMatch).toBeDisabled();
  await ordersTab.click();
  const candidateRow = ordersPanel.locator(`tr[data-row-key="${reviewOrder.id}"]`);
  await expect(candidateRow).toContainText('待付款');
  await candidateRow.getByRole('radio').check();
  await expect(confirmMatch).toBeEnabled();
  await receiptsTab.click();
  await expect(receiptChoice).toBeChecked();
  await page.getByRole('button', { name: '清空选择', exact: true }).click();
  await uncertainRow.getByRole('button', { name: '核对入账', exact: true }).click();
  const reviewDialog = page.getByRole('dialog', { name: '核对到账' });
  await expect(reviewDialog.getByText('汇总通知，不自动入账', { exact: true })).toBeVisible();
  await expect(reviewDialog.locator('pre')).toHaveText(noticeText);
  const candidate = reviewDialog.getByRole('radio', { name: new RegExp(reviewOrder.id.slice(-8)) });
  await candidate.check();
  await expect(reviewDialog.getByRole('textbox')).toHaveCount(0);
  const confirmReview = reviewDialog.getByRole('button', { name: '确认关联并入账', exact: true });
  await expect(confirmReview).toBeEnabled();
  await page.screenshot({
    path: 'apps/web/test-results/scan-receipt-review.png',
    animations: 'disabled',
  });
  await confirmReview.click();
  await expect(reviewDialog).toHaveCount(0);
  await ordersTab.click();
  await expect(candidateRow.getByText('已到账', { exact: true })).toBeVisible();
  await payerRow.getByRole('button', { name: '登记漏报', exact: true }).click();
  const manualDialog = page.getByRole('dialog', { name: '核实漏报到账' });
  const settle = page.getByRole('button', { name: '已核实实际收款，登记入账' });
  await expect(manualDialog.getByRole('button', { name: payerCode, exact: true })).toBeVisible();
  await expect(settle).toBeDisabled();
  await page
    .getByLabel('账单实收金额', { exact: true })
    .fill((manualOrder.amountFen / 100).toFixed(2));
  await page.getByLabel('支付机构交易编号', { exact: true }).fill('SYNTHETIC_BROWSER_RECEIPT');
  await expect(manualDialog.getByRole('textbox')).toHaveCount(2);
  await expect(settle).toBeEnabled();
  await settle.click();
  await expect(manualDialog).toHaveCount(0);
  await expect(payerRow.getByText('已到账', { exact: true })).toBeVisible();
  await expect(
    ordersPanel.getByRole('columnheader', { name: '入账时间', exact: true }),
  ).toBeVisible();
  await receiptsTab.click();
  await filters.getByText('全部', { exact: true }).click();
  await expect(
    receiptsPanel.getByRole('columnheader', { name: '通知时间', exact: true }),
  ).toBeVisible();
  for (const order of paidOrders) {
    const linked = receiptsPanel.getByRole('row').filter({
      has: page.getByRole('button', { name: orderNumber(order.id), exact: true }),
    });
    await expect(linked).toContainText(order.title);
    await expect(linked).toContainText('已入账');
  }
  await page.getByRole('button', { name: '监控手机', exact: true }).click();
  const monitorDialog = page.getByRole('dialog', { name: '到账监控手机' });
  await expect(monitorDialog.getByRole('button', { name: '暂停监控', exact: true })).toBeVisible();
  await expect(monitorDialog.getByText('待配对', { exact: true })).toHaveCount(0);
  await monitorDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.goto('http://127.0.0.1:5174/accounts');
  await expect(page.getByRole('columnheader', { name: '最近活跃', exact: false })).toBeVisible();
  const userRow = page.locator('.user-list-table tbody tr[data-row-key]').first();
  await expect(userRow).toBeVisible();
  const userTableWidth = await userRow.evaluate(
    (row) => row.closest('table')!.getBoundingClientRect().width,
  );
  const accountContentWidth =
    (await page.locator('.workspace-main').evaluate((main) => main.clientWidth)) - canvasPadding;
  expect(Math.abs(userTableWidth - accountContentWidth)).toBeLessThan(4);
  await page.screenshot({ path: 'apps/web/test-results/scan-user-table.png' });
  const settings = await (await request.get(admin + '/settings', { headers })).json();
  await request.put(admin + '/settings', { headers, data: { ...settings, enabled: false } });
  await page.goto('/wallet');
  await page.getByRole('button', { name: '扫码付款记录' }).click();
  await expect(page.getByText('最近付款记录', { exact: true })).toBeVisible();
  await expect(page.getByRole('button').filter({ hasText: '积分充值 ¥' }).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('5 元扫码档先说明区间，再展示本笔准确金额和保底积分，付款前可退出', async ({ page }, info) => {
  await page.setViewportSize({ width: 320, height: 680 });
  await loginUser(page, 'browser_other');
  await page.route('**/api/v1/billing/scan/options', (route) =>
    route.fulfill({ json: { enabled: true, monitorOnline: true, channels: ['wechat', 'alipay'] } }),
  );
  let cents = 490;
  const sent: number[] = [];
  await page.route('**/api/v1/billing/scan/orders*', async (route) => {
    if (route.request().method() !== 'POST')
      return route.fulfill({ json: { items: [], nextCursor: null } });
    sent.push(route.request().postDataJSON().purchase.amountFen);
    const order: ScanOrder = {
      id: randomUUID(),
      userId: null,
      kind: 'recharge',
      baseFen: 500,
      amountFen: cents,
      points: Math.max(500, cents),
      title: '积分充值',
      channel: 'alipay',
      status: 'pending',
      qr: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEUAAACnej3aAAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 900000).toISOString(),
      paidAt: null,
    };
    return route.fulfill({ status: 201, json: order });
  });
  for (const amount of [490, 498, 510]) {
    cents = amount;
    await page.goto('/wallet/recharge');
    await page.getByRole('button', { name: '自定义金额' }).click();
    await page.getByPlaceholder('最低5元').fill('5');
    await page.getByRole('button', { name: '扫码充值', exact: true }).click();
    await expect(page.getByText(/4.90～5.10 元/)).toBeVisible();
    await page.getByRole('button', { name: '支付宝扫码付款' }).click();
    await expect(page.getByText('¥' + (amount / 100).toFixed(2), { exact: true })).toBeVisible();
    await expect(
      page.getByText('到账 ' + Math.max(500, amount) + ' 积分', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(amount > 500 ? /多付 0.10 元，多得 10 积分/ : /仍到账 500 积分/),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: '尚未付款，取消订单' })).toBeVisible();
    await expect(page.getByRole('button', { name: '复制金额' })).toBeVisible();
    expect(
      await page.locator('.scan-checkout').evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    await page.screenshot({ path: info.outputPath('rush-' + amount + '.png') });
  }
  expect(sent).toEqual([500, 500, 500]);
  await page.clock.setFixedTime(new Date(Date.now() + 901000));
  await expect(page.getByText(/付款时间已到/)).toBeVisible();
  await expect(page.getByAltText('支付宝收款码')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '复制金额' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存收款码' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '查询到账' })).toBeVisible();
});
