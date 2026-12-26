import { expect, test, type Page } from '@playwright/test';
import { AdminLedgerEntry } from '@weiban/contracts';

test('昵称选择保留同名用户编号，完整编号和多用户查询仍准确', async ({ page }) => {
  await login(page);
  const auth = await authorization(page);
  const response = await page.request.get('/api/v1/admin/users', {
    headers: { Authorization: auth },
  });
  expect(response.ok()).toBe(true);
  const data = await response.json();
  const targets = data.items.filter((u: { username: string }) =>
    ['browser_admin', 'browser_other'].includes(u.username),
  ) as Array<{ userId: string }>;
  expect(targets).toHaveLength(2);
  const [first, second] = targets.map((u) => u.userId) as [string, string];
  // Two synthetic accounts share a nickname; the selected UUID must never be inferred from the name.
  await page.route('**/api/v1/admin/users/lookup-labels?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q') === '同名核对用户') {
      await route.fulfill({
        json: {
          items: targets.map((user, i) => ({
            userId: user.userId,
            username: `synthetic_${i}`,
            nickname: '同名核对用户',
          })),
        },
      });
      return;
    }
    const original = await route.fetch();
    const body = await original.json();
    await route.fulfill({
      response: original,
      json: {
        ...body,
        items: body.items.map((u: { userId: string }) =>
          targets.some((t) => t.userId === u.userId) ? { ...u, nickname: '同名核对用户' } : u,
        ),
      },
    });
  });
  await page.goto('/role-requests');
  const picker = page.getByRole('combobox', { name: '用户（昵称、账号或编号）', exact: true });
  await picker.fill('同名核对用户');
  const masked = (id: string) => id.slice(0, 4) + '…' + id.slice(-4);
  for (const id of [first, second])
    await expect(page.locator(`.ant-select-item-option[title="${masked(id)}"]`)).toBeVisible();
  const chosen = page.waitForRequest((r) => new URL(r.url()).searchParams.get('userId') === second);
  await page.locator(`.ant-select-item-option[title="${masked(second)}"]`).click();
  expect(new URL((await chosen).url()).searchParams.get('userId')).toBe(second);
  const missing = 'd757240f-4732-45a1-a291-f67051ed9777';
  await picker.fill(missing);
  const pasted = page.waitForRequest(
    (r) => new URL(r.url()).searchParams.get('userId') === missing,
  );
  await page.locator(`.ant-select-item-option[title="${masked(missing)}"]`).click();
  expect(new URL((await pasted).url()).searchParams.get('userId')).toBe(missing);
  await page.goto('/model?tab=records');
  const multi = page.getByRole('combobox', { name: '用户（可多选昵称、账号或编号）' });
  await multi.click();
  await multi.fill('同名核对用户');
  await page.locator(`.ant-select-item-option[title="${masked(first)}"]`).click();
  await multi.click();
  await multi.fill('同名核对用户');
  const filtered = page.waitForRequest((r) => {
    if (r.method() !== 'POST') return false;
    try {
      return r.postDataJSON()?.filter?.userIds?.length === 2;
    } catch {
      return false;
    }
  });
  await page.locator(`.ant-select-item-option[title="${masked(second)}"]`).click();
  expect((await filtered).postDataJSON().filter.userIds).toEqual([first, second]);
  await page.reload();
  await multi.click();
  const bulk = page.waitForRequest((r) => {
    if (r.method() !== 'POST') return false;
    try {
      return r.postDataJSON()?.filter?.userIds?.length === 2;
    } catch {
      return false;
    }
  });
  await multi.fill(`${second}，${first},${second}`);
  expect((await bulk).postDataJSON().filter.userIds).toEqual([second, first]);
  // Outstanding label lookups still need their response bodies while their handlers finish.
  await page.unrouteAll({ behavior: 'wait' });
});

async function login(page: Page, username = 'browser_admin') {
  await page.goto('/');
  await page.getByLabel('管理员账号').fill(username);
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  if (username === 'browser_admin') await expect(page.locator('.admin-avatar')).toBeVisible();
}
async function records(page: Page) {
  return page.evaluate(
    () =>
      new Promise<IDBValidKey[]>((resolve) => {
        const open = indexedDB.open('weiban-admin', 1);
        open.onsuccess = () => {
          const request = open.result.transaction('records').objectStore('records').getAllKeys();
          request.onsuccess = () => {
            resolve(request.result);
            open.result.close();
          };
        };
      }),
  );
}

test('搜索身份列表翻完六十五项、返回上一页、搜索后回到第一页，加载失败可重试', async ({ page }) => {
  await login(page);
  const auth = await authorization(page);
  for (let i = 0; i < 65; i++) {
    const response = await page.request.post('/api/v1/admin/search/entities', {
      headers: { Authorization: auth },
      data: {
        displayName: `翻页合成 ${i}`,
        identity: null,
        identifiers: [],
        sources: [],
        characterIds: [],
        reason: '仅本地分页合成检查',
      },
    });
    expect(response.status()).toBe(200);
  }
  await page.goto('/search-entities');
  const search = page.getByPlaceholder('按名字、实体键或标识查找');
  await search.fill('翻页合成');
  await search.press('Enter');
  const rows = page.locator('.simple-row').filter({ hasText: '翻页合成' });
  await expect(rows).toHaveCount(50);
  const first = await rows.locator('b').allTextContents();
  await page.route(
    '**/admin/search/entities?*',
    async (route) => {
      if (!new URL(route.request().url()).searchParams.has('cursor')) return route.continue();
      await route.abort('failed');
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(page.getByRole('button', { name: '重试', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(rows).toHaveCount(15);
  const second = await rows.locator('b').allTextContents();
  expect(new Set([...first, ...second]).size).toBe(65);
  await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await expect(rows).toHaveCount(50);
  expect(await rows.locator('b').allTextContents()).toEqual(first);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(rows).toHaveCount(15);
  await search.fill('翻页合成 0');
  await search.press('Enter');
  await expect(rows).toHaveCount(1);
  await expect(page.getByText('第 1 页', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '上一页', exact: true })).toBeDisabled();
});
async function authorization(page: Page) {
  return page.evaluate(
    () =>
      new Promise<string>((resolve) => {
        const open = indexedDB.open('weiban-admin', 1);
        open.onsuccess = () => {
          const request = open.result.transaction('records').objectStore('records').get('session');
          request.onsuccess = () => {
            resolve(`Bearer ${request.result.session.token}`);
            open.result.close();
          };
        };
      }),
  );
}

test('新增情景模式生成有效标识，保存和编辑后刷新仍保留', async ({ page }) => {
  await login(page);
  await page.goto('/settings');
  await page.getByRole('link', { name: '管理情景模式与提示词', exact: true }).click();
  await expect(page).toHaveURL(/\/scenario-modes$/);
  await page.getByRole('button', { name: /新增情景模式$/ }).click();
  await page.getByLabel('名称', { exact: true }).fill('合成收尾情景');
  await page.getByLabel('说明', { exact: true }).fill('仅本地合成数据');
  await page
    .getByLabel('预设提示词', { exact: true })
    .fill('先回应对方提到的具体事情，再温和地提一个问题。');
  const created = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/admin/scenario-modes'),
  );
  await page.getByRole('button', { name: '保存', exact: true }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const sent = response.request().postDataJSON() as { id: string };
  expect(sent.id).toMatch(/^[a-z][a-z0-9_]{0,31}$/);
  await expect(page.getByRole('row').filter({ hasText: '合成收尾情景' })).toHaveCount(1);
  await page.getByRole('row').filter({ hasText: '合成收尾情景' }).click();
  await page.getByLabel('说明', { exact: true }).fill('保存后修改的说明');
  const edited = page.waitForResponse(
    (r) => r.request().method() === 'PATCH' && r.url().endsWith(`/admin/scenario-modes/${sent.id}`),
  );
  await page.getByRole('button', { name: '保存', exact: true }).click();
  expect((await edited).status()).toBe(200);
  await page.reload();
  const row = page.getByRole('row').filter({ hasText: '合成收尾情景' });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('保存后修改的说明');
});
test('内置情景默认提示词可见，保存后重开一致，清空恢复默认', async ({ page }) => {
  await login(page);
  await page.goto('/settings');
  await page.getByRole('link', { name: '管理情景模式与提示词', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: '加油打气' });
  await expect(row).toContainText('语气有劲');
  await row.click();
  const prompt = page.getByLabel('预设提示词', { exact: true });
  const original = await prompt.inputValue();
  expect(original).toContain('语气有劲');
  await prompt.fill('仅本地合成检查：先听完，再问一个具体问题。');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(row).toContainText('仅本地合成检查');
  await page.reload();
  await row.click();
  await expect(prompt).toHaveValue('仅本地合成检查：先听完，再问一个具体问题。');
  await prompt.fill('');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(row).toContainText('语气有劲');
  await row.click();
  await expect(prompt).toHaveValue(original);
});
async function picture(page: Page) {
  return {
    name: 'photo.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 32;
        canvas.height = 32;
        const context = canvas.getContext('2d')!;
        context.fillStyle = '#0aa35a';
        context.fillRect(0, 0, 32, 32);
        return canvas.toDataURL('image/png').split(',')[1]!;
      }),
      'base64',
    ),
  };
}
async function upload(page: Page, button: string) {
  const image = await picture(page);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: new RegExp(button + '$') }).click(),
  ]);
  await chooser.setFiles(image);
}
async function createUpstream(page: Page, name: string, secret: string) {
  await page.goto('/model?tab=upstreams');
  await page.getByRole('button', { name: /添加上游账号$/ }).click();
  await page.getByLabel('名称', { exact: true }).fill(name);
  await page.getByLabel('接口地址', { exact: true }).fill('http://127.0.0.1:3001/v1');
  await page.getByLabel('API 密钥', { exact: true }).fill(secret);
  await page.getByRole('button', { name: '测试并保存', exact: true }).click();
  await expect(page.getByText('连通正常，已保存', { exact: true })).toBeVisible();
}

test('真实管理员会话、邀请码停用和退出；后台不缓存管理数据', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await login(page);
  await expect(page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible();
  const headers = { Authorization: await authorization(page) };
  const invite = await page.request.post('/api/v1/admin/invites', {
    headers,
    data: { expiresInDays: 7 },
  });
  expect(invite.status()).toBe(503);
  const list = await page.request.get('/api/v1/admin/invites', { headers });
  expect(list.status()).toBe(200);
  expect((await list.json()).items).toEqual([]);
  await page.reload();
  await expect(page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible();
  expect(await records(page)).toEqual(['session']);
  await page.locator('.admin-avatar').hover();
  await page.getByRole('menuitem', { name: '退出登录' }).click();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});
test('普通用户不能登录后台', async ({ page }) => {
  await login(page, 'browser_user');
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.locator('.admin-avatar')).toHaveCount(0);
});
test('日常照片真实上传保存，后台同域代理加载签名图片而不放宽CSP', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  await login(page);
  await page.goto('/card-templates');
  await page.getByRole('button', { name: /新增模板$/ }).click();
  await page.getByLabel('名称', { exact: true }).fill('日常照片浏览器自测');
  await page.getByRole('checkbox', { name: '日常配图', exact: true }).check();
  await page.getByRole('switch', { name: '不含人物', exact: true }).check();
  await upload(page, '上传图片');
  await expect(page.getByRole('img', { name: '卡面预览', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  const image = page.getByRole('img', { name: '日常照片浏览器自测', exact: true });
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBeGreaterThan(0);
  const imageUrl = new URL(await image.evaluate((element: HTMLImageElement) => element.src));
  expect(imageUrl.origin).toBe(new URL(page.url()).origin);
  expect(imageUrl.searchParams.has('token')).toBe(true);
  await page.reload();
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBeGreaterThan(0);
  expect(errors).toEqual([]);
});
test('积分提交丢失响应后手动重试，不重复赠送', async ({ page }) => {
  await login(page);
  await page.goto('/accounts');
  await page.getByRole('row').filter({ hasText: 'browser_other' }).click();
  await page.getByRole('tab', { name: '积分', exact: true }).click();
  await page.getByRole('button', { name: '加 / 扣积分', exact: true }).click();
  await page.getByLabel('积分数', { exact: true }).fill('12.3456');
  await page.getByLabel('原因', { exact: true }).fill('浏览器幂等重试');
  let first = true;
  let firstEntryId: string | undefined;
  const keys: string[] = [];
  await page.route('**/admin/billing/accounts/*/adjustments', async (route) => {
    keys.push(route.request().postDataJSON().idempotencyKey);
    if (first) {
      first = false;
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      firstEntryId = AdminLedgerEntry.parse(await response.json()).entryId;
      await route.abort('failed');
    } else await route.continue();
  });
  // The loading icon can remain in the accessible name during its exit animation.
  const submit = page.getByRole('button', { name: /^(loading )?确认加积分$/ });
  await submit.click();
  await expect(page.getByRole('alert')).toHaveText('未收到服务器响应');
  expect(firstEntryId).toBeDefined();
  expect(keys).toHaveLength(1);
  await expect(submit).not.toHaveClass(/\bant-btn-loading\b/);
  await expect(submit).toBeEnabled();
  expect(keys).toHaveLength(1);
  const retry = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/adjustments'),
  );
  await submit.click();
  await expect(page.getByText('已加 12.3456 积分', { exact: true })).toBeVisible();
  const retryResponse = await retry;
  expect(retryResponse.status()).toBe(201);
  expect(AdminLedgerEntry.parse(await retryResponse.json()).entryId).toBe(firstEntryId);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
  await expect(page.getByRole('cell', { name: /浏览器幂等重试/ })).toHaveCount(1);
});
test('上游测试与密钥掩码；原始密钥不会存入后台数据缓存', async ({ page }) => {
  await login(page);
  const secret = 'sk-browser-secret-canary-123456';
  await createUpstream(page, '浏览器本机上游', secret);
  const row = page.getByRole('row').filter({ hasText: '浏览器本机上游' });
  await expect(row).toBeVisible();
  expect(await page.locator('body').innerText()).not.toContain(secret);
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(
    page.getByText('密钥保存后只显示末 4 位，不能再查看原文', { exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('API 密钥', { exact: true })).toHaveCount(0);
  const contents = await page.evaluate(
    () =>
      new Promise<unknown[]>((resolve) => {
        const open = indexedDB.open('weiban-admin', 1);
        open.onsuccess = () => {
          const request = open.result.transaction('records').objectStore('records').getAll();
          request.onsuccess = () => {
            resolve(request.result);
            open.result.close();
          };
        };
      }),
  );
  expect(JSON.stringify(contents)).not.toContain(secret);
});
test('角色结构化编辑、真实草稿保存、发布检测门禁和图片上传', async ({ page }) => {
  await login(page);
  await page.goto('/characters');
  await page.getByRole('button', { name: /新建角色$/ }).click();
  const field = (label: string) =>
    page
      .locator('.field-line')
      .filter({ has: page.locator('.field-label').filter({ hasText: new RegExp('^' + label) }) })
      .getByRole('textbox');
  await field('角色名字').fill('浏览器角色');
  await field('一句话介绍').fill('真实API草稿');
  await field('备用开场白').fill('你好呀');
  await field('人设摘要').fill('温柔的原创成年角色');
  await upload(page, '上传角色图片');
  await expect(page.getByText('已设置角色图片，保存后生效。', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  // 长通讯录夹具令角色库超过一页，按实际搜索定位新草稿，不假设它一定在第一页。
  const search = page.getByRole('searchbox', { name: '搜索名字、别名、作品' });
  await search.fill('浏览器角色');
  const row = page.getByRole('row').filter({ hasText: '浏览器角色' });
  await expect(row.getByText('草稿', { exact: true })).toBeVisible();
  const publish = page.waitForResponse(
    (r) => r.url().endsWith('/publish') && r.request().method() === 'POST',
  );
  await row.getByRole('button', { name: '上架', exact: true }).click();
  expect((await publish).ok()).toBe(false);
  await expect(row.getByText('草稿', { exact: true })).toBeVisible();
  await page.reload();
  await search.fill('浏览器角色');
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(field('人设摘要')).toHaveValue('温柔的原创成年角色');
  await expect(page.getByText('已设置角色图片，保存后生效。', { exact: true })).toBeVisible();
});
test('价目草稿精确微元、模型启用与缺价发布确认', async ({ page }) => {
  await login(page);
  await createUpstream(page, '价目测试上游', 'sk-price-test-key-123456');
  await page.goto('/model?tab=models');
  await page.getByRole('button', { name: /添加模型$/ }).click();
  await page
    .locator('.ant-select')
    .filter({ has: page.getByLabel('上游账号', { exact: true }) })
    .click();
  await page
    .locator('.ant-select-dropdown:visible')
    .getByText('价目测试上游', { exact: true })
    .click();
  await page.getByLabel('上游模型名', { exact: true }).fill('browser-test');
  await page.getByLabel('显示名', { exact: true }).fill('浏览器测试模型');
  await page.getByLabel('出品方（厂商）', { exact: true }).fill('Browser');
  await page.getByRole('checkbox', { name: '识图', exact: true }).check();
  await page.getByLabel('输入（元）', { exact: true }).fill('1.234567');
  await page.getByLabel('输出（元）', { exact: true }).fill('1.234567');
  await page.getByRole('button', { name: '保存并上架', exact: true }).click();
  await expect(
    page.locator('#displayName_help').getByText('模型名称请使用英文', { exact: true }),
  ).toBeVisible();
  await page.getByLabel('显示名', { exact: true }).fill('Browser Test Model');
  const modelSaved = page.waitForResponse(
    (r) => r.request().method() === 'PUT' && /\/admin\/model\/models\//.test(r.url()),
  );
  await page.getByRole('button', { name: '保存并上架', exact: true }).click();
  const response = await modelSaved;
  expect(response.ok()).toBe(true);
  const model = await response.json();
  await expect(page.getByRole('row').filter({ hasText: 'Browser Test Model' })).toBeVisible();
  await page.goto('/prices');
  await page.getByRole('button', { name: /新建价格版本$/ }).click();
  await page.getByLabel('版本名称', { exact: true }).fill('浏览器价格');
  await page.locator('.price-edit-row').getByRole('combobox').first().fill(model.modelKey);
  await page.locator('.price-edit-row').getByRole('spinbutton').nth(0).fill('1.234567');
  await page.locator('.price-edit-row').getByRole('spinbutton').nth(1).fill('0.123456');
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/price-versions') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '保存', exact: true }).click();
  const price = await (await saved).json();
  expect(price.items[0].priceMicros).toBe(1234567);
  expect(price.items[0].costMicros).toBe(123456);
  await page.getByText('价格版本管理', { exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: '浏览器价格' });
  await row.getByRole('button', { name: '立即启用', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '立即启用', exact: true }).click();
  await expect(row.getByText('生效中', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /新建价格版本$/ }).click();
  await page.getByLabel('版本名称', { exact: true }).fill('缺模型测试');
  await page.locator('.price-edit-row').getByRole('combobox').first().fill('browser/other');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  const missing = page.getByRole('row').filter({ hasText: '缺模型测试' });
  await missing.getByRole('button', { name: '立即启用', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Browser Test Model');
  await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
  await expect(missing.getByText('草稿', { exact: true })).toBeVisible();
  await missing.getByRole('button', { name: '立即启用', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '立即启用', exact: true }).click();
  await expect(missing.getByText('生效中', { exact: true })).toBeVisible();
});
test('真实提醒红点、分页、丢失处理响应后幂等重试；管理内容不落本机缓存', async ({ page }) => {
  await login(page);
  await page.goto('/admin/alerts');
  await expect(page.getByText('53 条待处理', { exact: true })).toBeVisible();
  const buttons = page.getByRole('button', { name: '标记已处理', exact: true });
  await expect(buttons).toHaveCount(50);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(buttons).toHaveCount(3);
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await expect(buttons).toHaveCount(50);
  let first = true;
  const ids: string[] = [];
  await page.route('**/admin/alerts/*/acknowledge', async (route) => {
    ids.push(route.request().url());
    if (first) {
      first = false;
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort('failed');
    } else await route.continue();
  });
  await buttons.first().click();
  await expect(page.getByRole('alert')).toBeVisible();
  // The live list may refresh after the server mutation despite the lost response.
  // Retry the exact acknowledged ID, never whatever row happens to be first now.
  expect(ids).toHaveLength(1);
  const repeated = await page.request.post(ids[0]!, {
    headers: { Authorization: await authorization(page) },
  });
  expect(repeated.ok()).toBe(true);
  await page.reload();
  await expect(page.getByText('52 条待处理', { exact: true })).toBeVisible();
  await page.getByRole('combobox', { name: '提醒处理状态' }).press('ArrowDown');
  await page
    .locator('.ant-select-dropdown:visible')
    .getByText('近 90 天全部', { exact: true })
    .click();
  await expect(page.getByText('已处理', { exact: true })).toHaveCount(1);
  await page.reload();
  await expect(page.getByText('52 条待处理', { exact: true })).toBeVisible();
  await page.getByText('信息提示', { exact: true }).click();
  await expect(page.getByText('1 条未读', { exact: true })).toBeVisible();
  await expect(page.getByText('浏览器示例供应商缺少用量回执', { exact: true })).toBeVisible();
  await expect(buttons).toHaveCount(0);
  expect(await records(page)).toEqual(['session']);
});

test('账号改名后旧名称搜索、模型线路和已有提醒使用正确账号', async ({ page }) => {
  await login(page);
  const headers = { Authorization: await authorization(page) };
  const url = '/api/v1/admin/model/upstreams';
  const original = '浏览器受控聊天上游';
  const current = '改名后合成线路';
  const items = (await (await page.request.get(url, { headers })).json()).items as Array<{
    name: string;
    upstreamId: string;
  }>;
  const account = items.find((row) => row.name === original)!;
  const rename = (name: string) =>
    page.request.patch(`${url}/${account.upstreamId}`, { headers, data: { name } });
  try {
    expect((await rename(current)).ok()).toBe(true);
    await page.goto('/model?tab=upstreams');
    const search = page.getByPlaceholder('搜索名称');
    await search.fill(original);
    await expect(page.getByText('没有符合筛选的上游账号', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '添加第一条' })).toHaveCount(0);
    await search.fill(current);
    await expect(page.getByText(current, { exact: true })).toBeVisible();
    await page.goto('/model?tab=models');
    const chatRow = page.getByRole('row').filter({ hasText: 'browser/chat-fixture' });
    await expect(chatRow.getByText(`优先级 1 · ${current}`, { exact: true })).toBeVisible();
    await page.goto('/admin/alerts?view=info');
    await expect(page.getByText(`上游账号 · ${current}`)).toBeVisible();
    await expect(page.getByRole('link', { name: '查看明细' })).toHaveAttribute(
      'href',
      new RegExp(account.upstreamId),
    );
  } finally {
    expect((await rename(original)).ok()).toBe(true);
  }
});

test('任务抽屉显示群记忆的具体诊断，只有暂停的批次提示换模型恢复', async ({ page }) => {
  test.setTimeout(60_000);
  const timestamp = '2026-10-05T13:00:00Z';
  const cases = [
    ['group_memory_json', '完整的 JSON'],
    ['group_memory_shape', '字段、类型或条数'],
    ['group_memory_action', '无法识别的记忆操作'],
    ['group_memory_target', '本批成员范围'],
    ['group_memory_source', '本批用户消息引用'],
    ['group_memory_memory_id', '无法更新的记忆'],
    ['group_memory_restricted', '健康隐私检查'],
    ['group_memory_truncated', '模型输出被截断'],
    ['group_memory_fields', '旧回执未记录具体原因'],
    ['group_memory_needs_review', '已缩到单条'],
    ['group_memory_empty_output', '可用于群记忆的正文'],
    ['group_memory_root_type', '最外层应为 JSON 对象'],
    ['group_memory_root_operations', '记忆操作应归入对应角色'],
    ['group_memory_characters_type', '角色列表缺失或格式有误'],
    ['group_memory_characters_limit', '超过 20 个角色'],
    ['group_memory_episode_type', '共同经历字段的值应为文字'],
    ['group_memory_episode_missing', '缺少共同经历字段'],
    ['group_memory_character_type', '包含角色编号和操作列表的对象'],
    ['group_memory_operations_type', '记忆操作列表缺失或格式有误'],
    ['group_memory_operations_limit', '记忆操作超过 8 条'],
    ['group_memory_operations_raw_limit', '原始操作超过 20 条'],
    ['group_memory_operation_type', '每项应为 JSON 对象'],
    ['group_memory_content_required', '应为非空文字'],
    ['group_memory_content_limit', '超过 1000 个字符'],
    ['group_memory_category', '类别缺失或无法识别'],
    ['group_memory_importance', '1 到 10 的整数'],
    ['group_memory_due_at', '带时区的有效 ISO 日期时间'],
    ['group_memory_sharing_class', '分享等级无法识别'],
  ] as const;
  await page.clock.setSystemTime(new Date(timestamp));
  await login(page);
  await page.route('**/admin/model/usage/tasks', (route) =>
    route.fulfill({
      json: {
        nextCursor: null,
        items: cases.map(([reason], i) => ({
          taskKey: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`,
          userId: '22222222-2222-4222-8222-222222222222',
          userLabel: null,
          conversationKind: 'group',
          promptTemplateVersion: 'group-memory-fixture',
          startedAt: timestamp,
          updatedAt: timestamp,
          purpose: 'memory',
          state: i % 2 ? 'needs_review' : 'retry_pending',
          reason,
          retryAt: i % 2 ? null : '2026-10-05T14:00:00Z',
          attemptCount: 1,
          failedAttempts: 0,
          modelCount: 1,
          firstModel: `fixture/group-${i}`,
          lastModel: `fixture/group-${i}`,
          rescued: false,
          chargedMicros: 0,
          refundedMicros: 0,
          reportedCostMicros: 0,
          estimatedCostMicros: 0,
          pendingCosts: 0,
        })),
      },
    }),
  );
  await page.route('**/admin/model/usage/tasks/attempts', (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } }),
  );
  await page.goto('/usage?view=tasks');
  const drawer = page.getByRole('dialog');
  for (const [i, [, label]] of cases.entries()) {
    const row = page
      .getByRole('row')
      .filter({ has: page.getByText(`fixture/group-${i}`, { exact: true }) });
    await row.getByRole('button', { name: '详情' }).click();
    await expect(drawer).toContainText(label);
    if (i % 2) await expect(drawer).toContainText('群记忆进度已保留');
    else {
      await expect(drawer).toContainText('下次重试');
      await expect(drawer).not.toContainText('群记忆进度已保留');
    }
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
  }
});

test('任务抽屉区分被拦截的报价与已取消的未派发语音段', async ({ page }) => {
  await page.clock.setSystemTime(new Date('2026-10-05T13:00:00Z'));
  await login(page);
  await page.route('**/admin/model/usage/tasks/attempts', async (route) => {
    const response = await route.fetch(),
      data = await response.json();
    data.items = data.items.map((r: Record<string, unknown>, i: number) => ({
      ...r,
      sent: 'not_sent',
      status: 'failed',
      costKnown: true,
      chargedMicros: 0,
      costMicros: 0,
      ...(i === 0
        ? {
            errorCode: 'request_too_large',
            requestPriceLimit: {
              estimatedSellMicros: 20000,
              limitMicros: 10000,
              priceVersionId: '00000000-0000-4000-8000-000000000001',
            },
          }
        : {
            errorCode: 'cancelled',
            holdStatus: 'released',
            cancellationReason: 'unused_realtime_segment',
          }),
    }));
    await route.fulfill({ response, json: data });
  });
  await page.getByRole('link', { name: /备用救回/ }).click();
  await page
    .getByRole('row')
    .filter({ hasText: 'browser/outcome-primary' })
    .getByRole('button', { name: '详情' })
    .click();
  const drawer = page.getByRole('dialog');
  await expect(drawer).toContainText('预计售价 2.0000 积分');
  await expect(drawer).toContainText('单次保护上限 1.0000 积分');
  await expect(drawer).toContainText('预留额度已释放');
  await expect(drawer).toContainText('释放未使用的下一段回应');
});

test('运营可从首页进入已救回任务，查看每条线路与用量、导出筛选结果', async ({ page }) => {
  await page.clock.setSystemTime(new Date('2026-10-05T13:00:00Z'));
  await login(page);
  await page.getByRole('link', { name: /备用救回/ }).click();
  const task = page.getByRole('row').filter({ hasText: 'browser/outcome-primary' });
  await expect(task).toContainText('角色消息已入库');
  await task.getByRole('button', { name: '详情' }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer).toContainText('browser/outcome-standby');
  await expect(drawer).toContainText('业务已采用本次生成的结果');
  await expect(drawer).toContainText('213456');
  await expect(drawer).toContainText('超时');
  await page.keyboard.press('Escape');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出筛选结果' }).click();
  expect((await download).suggestedFilename()).toContain('模型任务结果');
});

test('后台分别显示旧消息入库与备用正文采用证据', async ({ page }) => {
  await page.clock.setSystemTime(new Date('2026-10-05T13:00:00Z'));
  await login(page);
  await page.goto('/usage?view=tasks');
  const row = page.getByRole('row').filter({ hasText: 'browser/legacy-outcome-primary' });
  await expect(row).toContainText('备用成功 · 消息已入库');
  await expect(row).not.toContainText('备用救回');
  await row.getByRole('button', { name: '详情' }).click();
  await expect(page.getByRole('dialog')).toContainText('旧记录未记下最终采用的正文来源');
  await expect(page.getByRole('dialog')).toContainText('已入库消息关联了这笔用量');
});
