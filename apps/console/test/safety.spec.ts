import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

// 仅连接仓库本机合成服务。回执变体均由浏览器局部替换，不操作共享测试库。
test.beforeEach(async ({ context, page }) => {
  if (process.env.WB_CONSOLE_QA !== 'isolated') throw Error('仅可连接专用回环测试实例。');
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === 'http://127.0.0.1:5196'
      ? route.continue()
      : route.abort(),
  );
  await page.goto('/#getGatewayLimits');
  await expect(page.locator('.login-submit')).toBeVisible();
});
const btn = (p: Page, s: string) => p.getByRole('button', { name: s, exact: true }).first();
const box = (p: Page) => p.locator('dialog[open]').last();
const hit = async (p: Page, s: string) =>
  box(p).getByRole('button', { name: s, exact: true }).click();
async function login(p: Page) {
  await p.locator('[name=username]').fill('browser_admin');
  await p.locator('[name=password]').fill('correct horse battery');
  await p.locator('.login-submit').click();
  await expect(p.locator('.limits')).toBeVisible();
}
function gate() {
  let go!: () => void;
  const wait = new Promise<void>((done) => {
    go = done;
  });
  return { go, wait };
}
async function open(p: Page, id: string) {
  await p.evaluate((next) => (location.hash = next), id);
}
async function wallet(page: Page, order = false) {
  await open(page, 'userPage');
  const row = page.locator('tbody tr').filter({ hasText: 'browser_other' }).first();
  if (order) {
    await row.locator('.record-link').click();
    await hit(page, '开通或续费');
  } else await row.locator('.tlink').click();
}
test('同账号换会话时，后返回的旧退出回执不会清除新登录', async ({ page, context }) => {
  const second = await context.newPage();
  const held = gate(),
    release = gate();
  try {
    await second.goto('/#getGatewayLimits');
    await expect(second.locator('.login-submit')).toBeVisible();
    await login(page);
    await page.route('**/api/v1/auth/logout', async (route) => {
      const answer = await route.fetch();
      expect(answer.ok()).toBe(true);
      held.go();
      await release.wait;
      await route.fulfill({ response: answer });
    });
    await btn(page, '管理账户').click();
    await hit(page, '退出登录');
    await held.wait;
    await login(second);
    const done = page.waitForResponse((r) => r.url().endsWith('/logout'));
    release.go();
    await done;
    await expect(page.locator('.login-submit')).toBeVisible();
    await second.reload();
    await expect(second.locator('.limits')).toBeVisible();
  } finally {
    release.go();
    await second.close();
  }
});
test('没有跨标签消息通知时，旧页迟到的 401 也不会清除新登录', async ({ page, context }) => {
  const second = await context.newPage();
  const held = gate(),
    release = gate();
  try {
    await page.addInitScript(() =>
      Object.defineProperty(window, 'BroadcastChannel', { value: undefined }),
    );
    await page.reload();
    await second.goto('/#getGatewayLimits');
    await expect(second.locator('.login-submit')).toBeVisible();
    await login(page);
    await page.route('**/admin/model/limits', async (route) => {
      held.go();
      await release.wait;
      await route.fulfill({ status: 401, body: 'expired' });
    });
    await btn(page, '刷新数据').click();
    await held.wait;
    await login(second);
    release.go();
    await expect(page.locator('.login-submit')).toBeVisible();
    await second.reload();
    await expect(second.locator('.limits')).toBeVisible();
  } finally {
    release.go();
    await second.close();
  }
});
test('配置被另一位管理员修改后，保留本次改动对照，阻止陈旧的整表写回', async ({ page }) => {
  await login(page);
  await btn(page, '编辑配置').click();
  const input = box(page).locator('[data-field="body.perUserConcurrency"] input');
  await input.fill((await input.inputValue()) === '6' ? '7' : '6');
  await hit(page, '下一步，核对');
  let reads = 0,
    writes = 0;
  await page.route('**/admin/model/limits', async (route) => {
    if (route.request().method() !== 'GET') {
      writes++;
      return route.abort();
    }
    const r = await route.fetch(),
      d = await r.json();
    reads++;
    await route.fulfill({
      response: r,
      json: { ...d, cooldownSeconds: d.cooldownSeconds === 77 ? 61 : 77 },
    });
  });
  await hit(page, '确认修改限额');
  await expect(box(page).getByRole('alert')).toContainText('本次尚未提交');
  await expect(box(page)).toContainText('每用户并发');
  expect([reads, writes]).toEqual([1, 0]);
});
test('账号详情归属不一致时不能确认积分，也不会回显错人的资料', async ({ page }) => {
  await login(page);
  let posts = 0;
  await page.route('**/admin/billing/accounts/*/adjustments', (route) => {
    posts++;
    return route.abort();
  });
  await page.route('**/admin/billing/users/*', async (route) => {
    const r = await route.fetch(),
      json = await r.json();
    const other = randomUUID();
    json.userId = other;
    json.user.userId = other;
    json.user.username = 'mock_wrong';
    if (json.account) json.account.userId = other;
    await route.fulfill({ response: r, json });
  });
  await wallet(page);
  await expect(box(page)).toContainText('返回的用户资料与所选账号不一致');
  await expect(box(page)).not.toContainText('mock_wrong');
  await box(page).locator('[data-field="body.points"] input').fill('1');
  await box(page).locator('[data-field="body.reason"] textarea').fill('仅测试输入校验');
  await hit(page, '下一步，核对');
  await expect(box(page).getByRole('alert')).toContainText('核实用户');
  await expect(box(page).locator('.review')).toHaveCount(0);
  expect(posts).toBe(0);
});
test('320 像素宽度下，核对首屏包含扣减方向、精确积分和目标账号，返回检查不会写入', async ({
  page,
}) => {
  await login(page);
  let writes = 0;
  await page.route('**/admin/billing/accounts/*/adjustments', (route) => {
    writes++;
    return route.abort();
  });
  await wallet(page);
  await page.setViewportSize({ width: 320, height: 680 });
  await box(page).locator('[data-field="body.direction"] select').selectOption('deduct');
  await box(page).locator('[data-field="body.points"] input').fill('1.2345');
  await box(page).locator('[data-field="body.reason"] textarea').fill('窄屏核对演练');
  await hit(page, '下一步，核对');
  const panel = box(page).locator('.review');
  await expect(panel.locator('.bill-head')).toContainText('扣减积分');
  await expect(panel.locator('.bill-head')).toContainText('−1.2345 积分');
  await expect(panel.getByText('@browser_other', { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(panel.locator('.bill-head')).toBeInViewport({ ratio: 1 });
  await expect(panel).toContainText('窄屏核对演练');
  expect(
    await box(page).evaluate((node) =>
      [node, ...node.querySelectorAll('.review, .review *')].every(
        (e) => !e.clientWidth || e.scrollWidth <= e.clientWidth + 1,
      ),
    ),
  ).toBe(true);
  await hit(page, '返回检查');
  await expect(box(page).locator('[data-field="body.points"] input')).toHaveValue('1.2345');
  expect(writes).toBe(0);
});
test('会员开通回执错人或金额有误时，显示核账提示并禁用重提', async ({ page }) => {
  await login(page);
  let writes = 0;
  let reference = '';
  await page.route('**/admin/membership/orders', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    writes++;
    const r = await route.fetch();
    expect(r.ok()).toBe(true);
    const json = await r.json();
    reference = json.order.orderId;
    json.order.userId = randomUUID();
    json.order.priceFen += 17;
    await route.fulfill({ response: r, json });
  });
  await wallet(page, true);
  await hit(page, '下一步，核对');
  await hit(page, '确认开通或续费');
  await expect(box(page).getByRole('alert')).toContainText('请先核账');
  expect(reference).toBeTruthy();
  await expect(box(page).locator('.facts').first()).toContainText(reference);
  await expect(box(page)).not.toContainText('clientOrderId');
  await expect(box(page).locator('.receipt-result')).toHaveCount(0);
  await expect(box(page).getByRole('button', { name: '用原流水重试' })).toHaveCount(0);
  expect(writes).toBe(1);
});
test('会员订单已落库后回执丢失，复用原订单号，得到同一订单与到期时间', async ({ page }) => {
  await login(page);
  let quoteChecks = 0;
  const writes: { request: string; order: string; endsAt: string }[] = [];
  await page.route('**/admin/membership/orders', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const r = await route.fetch({ maxRedirects: 0 });
    expect(r.ok()).toBe(true);
    const { order } = await r.json();
    writes.push({
      request: route.request().postDataJSON().clientOrderId,
      order: order.orderId,
      endsAt: order.endsAt,
    });
    if (writes.length === 1) return route.abort('failed');
    await route.fulfill({ response: r });
  });
  await wallet(page, true);
  await hit(page, '下一步，核对');
  const recipient = await box(page).locator('.bill-review dd strong').first().innerText();
  expect(recipient.trim()).toBeTruthy();
  await hit(page, '确认开通或续费');
  await expect(box(page).getByRole('alert')).toContainText('没有自动重发');
  expect(writes).toHaveLength(1);
  await page.route('**/admin/membership/users/*/offer', (route) => {
    quoteChecks++;
    return route.continue();
  });
  await hit(page, '用原流水重试');
  await expect(box(page).locator('.receipt-result')).toContainText('会员订单');
  await expect(box(page).locator('.receipt-result .subject-line')).toContainText(recipient);
  expect(quoteChecks).toBe(1);
  expect(writes).toHaveLength(2);
  expect(writes[0]?.order).toBeTruthy();
  expect(writes[0]?.request).toBeTruthy();
  expect(writes[0]?.endsAt).toBeTruthy();
  expect(writes[0]).toEqual(writes[1]);
});
async function selectAlerts(page: Page) {
  await open(page, 'listAdminAlerts');
  for (let i = 0; i < 3; i++)
    await page.locator('tbody tr').nth(i).locator('input[type="checkbox"]').check();
  await btn(page, '标为已处理').click();
  await hit(page, '下一步，核对');
}
test('批量第二项无明确回执后停止，分开显示已提交、待核对和未执行', async ({ page }) => {
  await login(page);
  await selectAlerts(page);
  let calls = 0;
  await page.route('**/admin/alerts/*/acknowledge', (route) => {
    calls++;
    if (calls === 2) return route.fulfill({ status: 503, body: 'unavailable' });
    return route.continue();
  });
  await hit(page, '确认标为已处理 3 条');
  const status = box(page).locator('.batch-status');
  for (const text of ['已提交 1', '需核对 1', '未执行 1']) await expect(status).toContainText(text);
  await expect(box(page).locator('.batch-list article')).toHaveCount(3);
  await hit(page, '只看需核对和未执行');
  await expect(box(page).locator('.batch-list article')).toHaveCount(2);
  await expect(box(page).locator('.batch-list article').nth(0)).toContainText('需核对');
  await expect(box(page).locator('.batch-list article').nth(1)).toContainText('未执行');
  await hit(page, '完成');
  expect(calls).toBe(2);
});
test('批量处理时点停止，只完成已发出的那一项', async ({ page }) => {
  await login(page);
  await selectAlerts(page);
  const held = gate(),
    release = gate();
  let writes = 0;
  await page.route('**/admin/alerts/*/acknowledge', async (route) => {
    writes++;
    const r = await route.fetch();
    held.go();
    await release.wait;
    await route.fulfill({ response: r });
  });
  try {
    await hit(page, '确认标为已处理 3 条');
    await held.wait;
    await hit(page, '当前项后停止');
  } finally {
    release.go();
  }
  const status = box(page).locator('.batch-status');
  await expect(status).toContainText('已停止');
  await expect(status).toContainText('已提交 1');
  await expect(status).toContainText('未执行 2');
  expect(writes).toBe(1);
});
test('价格在核对后改变，不能按新价格直接下单', async ({ page }) => {
  await login(page);
  await wallet(page, true);
  await hit(page, '下一步，核对');
  let writes = 0;
  await page.route('**/admin/membership/orders', (route) => {
    writes++;
    return route.abort();
  });
  await page.route('**/admin/membership/users/*/offer', async (route) => {
    const r = await route.fetch(),
      offer = await r.json();
    for (const plan of offer.plans) plan.priceFen++;
    await route.fulfill({ response: r, json: offer });
  });
  await hit(page, '确认开通或续费');
  await expect(box(page).getByRole('alert')).toContainText('本次尚未下单');
  await expect(box(page).locator('.receipt-result')).toHaveCount(0);
  expect(writes).toBe(0);
});
test('触发保存前重查失败时允许再次核对，不重复提交', async ({ page }) => {
  await login(page);
  await btn(page, '编辑配置').click();
  const input = box(page).locator('[data-field="body.failureThreshold"] input');
  const next = (await input.inputValue()) === '9' ? '8' : '9';
  await input.fill(next);
  await hit(page, '下一步，核对');
  let reads = 0,
    writes = 0;
  await page.route('**/admin/model/limits', (route) => {
    if (route.request().method() === 'PUT') writes++;
    else if (!reads++) return route.fulfill({ status: 503, body: 'busy' });
    return route.continue();
  });
  await hit(page, '确认修改限额');
  await expect(box(page).getByRole('alert')).toContainText('本次未写入');
  await expect(input).toHaveValue(next);
  expect(writes).toBe(0);
  await hit(page, '下一步，核对');
  await hit(page, '确认修改限额');
  await hit(page, '完成');
  expect(writes).toBe(1);
});
for (const change of ['订单归属变化', '到账回执错单', '正常入账']) {
  test('扫码到账 · ' + change, async ({ page }) => {
    await login(page);
    const now = new Date().toISOString();
    const receipt = {
      id: randomUUID(),
      deviceId: null,
      eventId: 'sample-001',
      channel: 'wechat',
      amountFen: 513,
      observedAt: now,
      receivedAt: now,
      status: 'review',
      reason: '待核对',
      orderId: null,
    };
    const order = {
      id: randomUUID(),
      userId: randomUUID(),
      channel: receipt.channel,
      title: '合成测试订单',
      kind: 'recharge',
      amountFen: receipt.amountFen,
      baseFen: 500,
      points: 500,
      status: 'pending',
      createdAt: now,
      expiresAt: now,
      paidAt: null,
    };
    let writes = 0,
      rechecked = false,
      confirming = false;
    await page.route('**/admin/scan-payments/receipts**', (route) => {
      const req = route.request(),
        path = new URL(req.url()).pathname;
      if (req.method() === 'POST') {
        writes++;
        expect(path).toBe('/api/v1/admin/scan-payments/receipts/' + receipt.id + '/resolve');
        expect(req.postDataJSON().orderId).toBe(order.id);
        return route.fulfill({
          json: {
            ...receipt,
            status: 'matched',
            orderId: change === '到账回执错单' ? randomUUID() : order.id,
          },
        });
      }
      if (path.endsWith('/receipts'))
        return route.fulfill({ json: { items: [receipt], nextCursor: null } });
      expect(path).toBe('/api/v1/admin/scan-payments/receipts/' + receipt.id);
      if (confirming) rechecked = true;
      const item =
        confirming && change === '订单归属变化' ? { ...order, userId: randomUUID() } : order;
      return route.fulfill({
        json: {
          receipt,
          noticeText: null,
          linkedOrder: null,
          candidates: { items: [item], nextCursor: null },
        },
      });
    });
    await open(page, 'receipts');
    await page.locator('tbody .tlink').first().click();
    await hit(page, '核对到账');
    await page.setViewportSize({ width: 320, height: 680 });
    await box(page).locator('.receipt-option').filter({ hasText: order.id }).click();
    await hit(page, '下一步，核对');
    const summary = box(page).locator('.review');
    await expect(summary.locator('.bill-head')).toBeInViewport({ ratio: 1 });
    await expect(summary).toContainText(receipt.id);
    await expect(summary).toContainText('微信');
    await expect(summary).toContainText('5.13');
    await expect(summary).toContainText(order.userId);
    await expect(summary).toContainText(order.id);
    confirming = true;
    await hit(page, '确认核对到账');
    if (change === '正常入账')
      await expect(box(page).locator('.receipt-result')).toContainText('已收到服务端回执');
    else {
      await expect(box(page).getByRole('alert')).toContainText(
        change === '订单归属变化' ? '归属已变化' : '请先核账',
      );
      await expect(box(page).locator('.receipt-result')).toHaveCount(0);
      await expect(box(page).getByRole('button', { name: '用原流水重试' })).toHaveCount(0);
    }
    expect(rechecked).toBe(true);
    expect(writes).toBe(change === '订单归属变化' ? 0 : 1);
  });
}
test('另一名管理员在确认前修改了草稿，不能启用未看过的版本', async ({ page }) => {
  const price = {
    priceVersionId: randomUUID(),
    versionLabel: '回环价格草稿',
    status: 'draft',
    items: [],
    note: '第一版',
    createdAt: new Date().toISOString(),
    effectiveFrom: null,
  };
  await login(page);
  let writes = 0;
  await page.route('**/admin/billing/price-versions**', (route) => {
    if (route.request().method() !== 'GET') {
      writes++;
      return route.abort();
    }
    return route.fulfill({ json: { items: [price] } });
  });
  await open(page, 'listPriceVersions');
  await btn(page, '更多操作 · 回环价格草稿').click();
  await hit(page, '启用价目表');
  const check = box(page).locator('.missing input[type=checkbox]');
  await expect(box(page).getByRole('button', { name: '下一步，核对' })).toBeVisible();
  if (await check.count()) await check.check();
  await hit(page, '下一步，核对');
  await expect(box(page).locator('.review')).toContainText('立即生效');
  price.note = '另一版本';
  await hit(page, '确认启用价目表');
  await expect(box(page).getByRole('alert')).toContainText('价格草稿或缺少定价的模型已变化');
  expect(writes).toBe(0);
});
for (const cause of ['价格改变', '赠送改变', '时长改变', '首购已使用', '报价暂不可用']) {
  test(
    '首次下单断连后再试 · ' + cause + '时不重发，保留原报价并可跳到对应用户订单',
    async ({ page }) => {
      await login(page);
      await wallet(page, true);
      const first = cause === '首购已使用';
      if (first) await box(page).getByRole('switch', { name: '采用首购价' }).click();
      await hit(page, '下一步，核对');
      const price = await box(page).locator('.bill-head b').innerText();
      let posts = 0,
        reads = 0,
        firstPlaced = false;
      let userId = '',
        planId = '';
      await page.route('**/admin/membership/orders', async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        posts++;
        const body = route.request().postDataJSON();
        userId = body.userId;
        planId = body.planId;
        // 其余场景模拟未送达。首购场景真实下单后再丢回执。
        if (first && posts === 1) {
          const response = await route.fetch({ maxRedirects: 0 });
          expect(response.ok()).toBe(true);
          firstPlaced = (await response.json()).order.firstPurchase;
        }
        return route.abort('failed');
      });
      await hit(page, '确认开通或续费');
      await expect(box(page).getByRole('alert')).toContainText('没有自动重发');
      expect(posts).toBe(1);
      expect(firstPlaced).toBe(first);
      await page.route('**/admin/membership/users/*/offer', async (route) => {
        reads++;
        if (cause === '报价暂不可用') return route.fulfill({ status: 503, body: 'unavailable' });
        const response = await route.fetch({ maxRedirects: 0 }),
          current = await response.json();
        for (const plan of current.plans) {
          if (plan.planId !== planId) continue;
          if (cause === '价格改变') plan.priceFen += 100;
          if (cause === '赠送改变') plan.bonusPoints++;
          if (cause === '时长改变') plan.months++;
        }
        return route.fulfill({ response, json: current });
      });
      await hit(page, '用原流水重试');
      const alert = box(page).getByRole('alert');
      await expect(alert).toContainText('原订单结果尚未确认');
      await expect(alert).not.toContainText(/未下单|未提交|未写入/);
      await expect(box(page).locator('.infoline')).toContainText(price);
      await expect(box(page).locator('.receipt-result')).toHaveCount(0);
      await expect(box(page).getByRole('button', { name: '用原流水重试' })).toHaveCount(0);
      await expect(box(page).getByRole('button', { name: '下一步，核对' })).toHaveCount(0);
      expect([posts, reads]).toEqual([1, 1]);
      expect(userId).toBeTruthy();
      expect(planId).toBeTruthy();
      const opened = page.waitForRequest(
        (req) =>
          req.method() === 'GET' &&
          new URL(req.url()).pathname === '/api/v1/admin/membership/orders',
      );
      await hit(page, '查看该用户订单');
      const filters = new URL((await opened).url()).searchParams;
      expect(filters.get('userId')).toBe(userId);
      expect(filters.get('planId')).toBe(planId);
      await expect(page.locator('dialog[open]')).toHaveCount(0);
      await expect(page.locator('.workspace .spin')).toHaveCount(0);
      expect(posts).toBe(1);
    },
  );
}
test('另一窗口实际调价后，未送达的会员订单重试只重新查价，不按新价下单', async ({
  page,
  context,
}) => {
  await login(page);
  let attempts = 0,
    quoted = 0;
  const quotes: number[] = [];
  await page.route('**/admin/membership/users/*/offer', async (route) => {
    const response = await route.fetch({ maxRedirects: 0 }),
      offer = await response.json();
    quotes.push(offer.plans[0].priceFen);
    await route.fulfill({ response, json: offer });
  });
  await page.route('**/admin/membership/orders', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    attempts++;
    return route.abort('failed');
  });
  await wallet(page, true);
  await hit(page, '下一步，核对');
  const agreed = quotes[0]!;
  await hit(page, '确认开通或续费');
  await expect(box(page).getByRole('alert')).toContainText('没有自动重发');
  expect(quotes).toEqual([agreed, agreed]);
  const other = await context.newPage();
  const edit = async (fen: number) => {
    await btn(other, '编辑配置').click();
    const input = box(other).locator('[data-field="body.plans.0.priceFen"] input').first();
    quoted = Math.round(Number(await input.inputValue()) * 100);
    await input.fill(String(fen / 100));
    await hit(other, '下一步，核对');
    await hit(other, '确认编辑会员方案');
    await hit(other, '完成');
    await expect(box(other)).toHaveCount(0);
  };
  try {
    await other.goto('/#plans');
    await edit(agreed + 100);
    try {
      expect(quoted).toBe(agreed);
      await hit(page, '用原流水重试');
      await expect(box(page).getByRole('alert')).toContainText('请先核账');
      await expect(box(page).locator('.infoline')).toContainText('¥ ' + (agreed / 100).toFixed(2));
      expect(quotes).toEqual([agreed, agreed, agreed + 100]);
      expect(attempts).toBe(1);
      await expect(box(page).getByRole('button', { name: '用原流水重试' })).toHaveCount(0);
    } finally {
      await edit(agreed);
      expect(quoted).toBe(agreed + 100);
      await other.reload();
      await btn(other, '编辑配置').click();
      const value = await box(other)
        .locator('[data-field="body.plans.0.priceFen"] input')
        .first()
        .inputValue();
      expect(Math.round(Number(value) * 100)).toBe(agreed);
    }
  } finally {
    await other.close();
  }
});
test('首次结果不明且同价重试被拒绝，不能继续编辑或重复提交', async ({ page }) => {
  await login(page);
  const ids: string[] = [];
  await wallet(page, true);
  await page.route('**/admin/membership/orders', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    ids.push(route.request().postDataJSON().clientOrderId);
    return ids.length === 1
      ? route.abort('failed')
      : route.fulfill({ status: 422, body: 'declined' });
  });
  await hit(page, '下一步，核对');
  await hit(page, '确认开通或续费');
  await hit(page, '用原流水重试');
  await expect(box(page).getByRole('alert')).toContainText('原订单结果尚未确认');
  await expect(box(page).getByRole('button', { name: '查看该用户订单' })).toBeVisible();
  await expect(box(page).getByRole('button', { name: '下一步，核对' })).toHaveCount(0);
  await expect(box(page).getByRole('button', { name: '用原流水重试' })).toHaveCount(0);
  expect(ids[0]).toBeTruthy();
  expect(ids).toEqual([ids[0], ids[0]]);
});
