import { ChatEndpoints } from '@weiban/contracts';
import sharp from 'sharp';
import { expect, test, type Page } from './fixtures.js';
async function openChat(page: Page, username = 'browser_user') {
  await page.goto('/');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: '同意并登录', exact: true }).click();
  const onboarding = page.getByRole('heading', { name: 'TA 该怎么称呼你？', exact: true });
  await expect(page.getByRole('navigation', { name: '主导航' }).or(onboarding)).toBeVisible();
  if (await onboarding.isVisible()) {
    await page.getByLabel('昵称', { exact: true }).fill('浏览器用户');
    await page.getByRole('button', { name: '下一步', exact: true }).click();
    await expect(page.getByText('先加一个你喜欢的 TA 吧')).toBeVisible();
    await page.getByRole('button', { name: /测试陪伴角色/ }).click();
    await expect(page).toHaveURL(/\/chat\//);
  }
  await page.goto('/chat');
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await page.getByRole('link', { name: /测试陪伴角色/ }).click();
  await expect(page.getByRole('heading', { name: '测试陪伴角色' })).toBeVisible();
  await expect(page.getByLabel('消息', { exact: true })).toBeVisible();
}
test('全局免费且只给一位角色选付费时，单聊仍可发送，复查失败保留草稿', async ({ page }) => {
  let fail = false;
  let finishCheck!: () => void;
  const checking = new Promise<void>((resolve) => {
    finishCheck = resolve;
  });
  let posts = 0;
  await openChat(page);
  await page.route('**/api/v1/model/scenarios', async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({
      response,
      json: {
        ...data,
        needsSetup: true,
        scenarios: data.scenarios.map((s: { scenario: string }) =>
          s.scenario === 'chat' ? { ...s, selection: null } : s,
        ),
      },
    });
  });
  await page.route('**/api/v1/model/free-chat?characterId=*', async (route) => {
    const characterId = new URL(route.request().url()).searchParams.get('characterId');
    if (fail) {
      await checking;
      return route.fulfill({ status: 503, json: {} });
    }
    return route.fulfill({
      json: {
        selected: false,
        inherited: false,
        globalSelected: true,
        characterId,
        state: 'ready',
        unlimited: true,
        remaining: 0,
        resetAt: '2030-01-01T00:00:00Z',
      },
    });
  });
  await page.route('**/api/v1/model/status?characterId=*', (route) =>
    route.fulfill({
      json: {
        characterId: new URL(route.request().url()).searchParams.get('characterId'),
        available: true,
        reason: null,
        visionAvailable: true,
        canFallbackToDefault: false,
      },
    }),
  );
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/(message-batches|messages)$/.test(r.url())) posts++;
  });
  const guide = page.getByRole('dialog').filter({ hasText: '选择聊天模型' });
  const ready = page.waitForResponse((r) => r.url().includes('/model/free-chat?characterId='));
  await page.reload();
  await ready;
  await expect(page.locator('#boot-splash')).toHaveCount(0);
  await expect(guide).toHaveCount(0);
  await expect(page.getByText(/还没选文本聊天模型/)).toHaveCount(0);
  const text = page.getByLabel('消息', { exact: true });
  await text.fill('单个角色沿用自己的模型');
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/message-batches') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const result = await saved;
  expect(result.ok()).toBe(true);
  expect(result.request().postDataJSON().items[0].freeChatOnly).not.toBe(true);
  await text.fill('未发草稿保留');
  fail = true;
  const pending = page.waitForRequest((r) => r.url().includes('/model/free-chat?characterId='));
  const sticker = page.getByRole('button', { name: '表情', exact: true });
  const voice = page.getByRole('button', { name: '切换到按住说话' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  try {
    await pending;
    await expect(text).toHaveValue('未发草稿保留');
    await expect(sticker).toHaveCount(0);
    await expect(voice).toHaveCount(0);
  } finally {
    finishCheck();
  }
  await expect(page.locator('#boot-splash')).toHaveCount(0);
  await expect(guide).toHaveCount(0);
  const retry = page.getByRole('button', { name: '重新核对模型' });
  await expect(retry).toBeVisible();
  await page.getByRole('button', { name: '双击拍拍自己' }).last().dblclick();
  await expect(page.getByText(/^你拍了拍/)).toHaveCount(0);
  expect(posts).toBe(1);
  fail = false;
  await retry.click();
  await expect(text).toHaveValue('未发草稿保留');
  await expect(sticker).toBeVisible();
  await expect(voice).toBeVisible();
  await expect(guide).toHaveCount(0);
  expect(posts).toBe(1);
});

test('共享免费池从后台开启，用户切换后只能发图文，暂停不会自动退出', async ({
  page,
  browser,
}, info) => {
  test.setTimeout(135000);
  const admin = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  const pool = '/api/v1/admin/model/free-chat';
  async function drawer() {
    await admin.getByRole('button', { name: '免费畅聊池', exact: true }).click();
    await expect(admin.getByLabel('全站每日上游请求上限')).toBeVisible();
  }
  async function save() {
    const [result] = await Promise.all([
      admin.waitForResponse((r) => r.url().endsWith(pool) && r.request().method() === 'PUT', {
        timeout: 10000,
      }),
      admin.getByRole('button', { name: /^保\s*存$/ }).click({ timeout: 10000 }),
    ]);
    expect(result.ok()).toBe(true);
    await expect(admin.getByLabel('全站每日上游请求上限')).toBeHidden();
  }
  await admin.goto('http://127.0.0.1:5174/model?tab=upstreams');
  await admin.getByLabel('管理员账号').fill('browser_admin');
  await admin.getByLabel('密码', { exact: true }).fill('correct horse battery');
  await admin.getByRole('button', { name: '登录', exact: true }).click();
  await expect(admin.getByRole('button', { name: '免费畅聊池', exact: true })).toBeVisible({
    timeout: 15000,
  });
  await drawer();
  await admin.getByLabel('开放免费畅聊').click();
  await admin.getByLabel('全站每日上游请求上限').fill('0');
  await admin.getByLabel('免费专用模型').click();
  await admin
    .getByText('Browser Fixture Chat · browser/chat-fixture', { exact: true })
    .last()
    .click();
  await admin.getByLabel('全站每日上游请求上限').click();
  await expect(admin.locator('.ant-select-dropdown:visible')).toHaveCount(0);
  await admin.screenshot({ path: info.outputPath('pool-admin.png') });
  await save();
  try {
    const unpaid = await browser.newPage({
      baseURL: 'http://127.0.0.1:5173',
      viewport: { width: 320, height: 680 },
      storageState: await page.context().storageState(),
    });
    try {
      await openChat(unpaid, 'browser_chat_free_unpaid');
      await unpaid.goto('/models');
      const locked = unpaid.getByRole('switch', { name: 'V1 Free' });
      await expect(locked).toBeDisabled();
      await expect(locked).not.toBeChecked();
      await expect(unpaid.locator('.free-chat-choice small')).toHaveCount(0);
      await expect(unpaid.getByText(/累计满 5 元解锁/)).not.toBeVisible();
      await expect(unpaid.getByText(/全站今日还可请求/)).toHaveCount(0);
      await expect(unpaid.locator('#boot-splash')).toHaveCount(0);
      await unpaid.getByRole('button', { name: '免费聊天说明' }).click();
      await expect(unpaid.getByText(/累计满 5 元解锁/)).toBeVisible();
      await expect(unpaid.getByRole('link', { name: '去充值' })).toHaveAttribute(
        'href',
        '/wallet/recharge',
      );
      await expect(unpaid.getByText(/回复速度和风格/)).toBeVisible();
      await unpaid.getByRole('button', { name: '关闭', exact: true }).click();
      await unpaid.screenshot({ path: info.outputPath('pool-unpaid.png') });
    } finally {
      await unpaid.close();
    }
    // 单独给角色设置免费模型，全局未配模型时也要能提交；不让隐藏的首次引导吞掉消息。
    const single = await browser.newPage({
      baseURL: 'http://127.0.0.1:5173',
      viewport: { width: 390, height: 820 },
      serviceWorkers: 'block',
      storageState: {
        cookies: [],
        origins: [
          {
            origin: 'http://127.0.0.1:5173',
            localStorage: [{ name: 'permissions-onboarded', value: '1' }],
          },
        ],
      },
    });
    try {
      await single.addInitScript(() => {
        const original = Storage.prototype.getItem;
        Storage.prototype.getItem = function (k) {
          const result = original.call(this, k);
          return result === null && k.startsWith('weiban:guided-tour:v1:')
            ? JSON.stringify({
                completed: [],
                paused: null,
                shown: ['scenario', 'miniapps', 'ecology'],
                tier: null,
              })
            : result;
        };
      });
      await openChat(single, 'browser_chat_free_role');
      const roleUrl = single.url();
      const guide = single.getByRole('dialog').filter({ hasText: '选择聊天模型' });
      await expect(guide).toBeVisible();
      await guide.getByRole('button', { name: '稍后' }).click();
      await single.getByRole('link', { name: '聊天信息', exact: true }).click();
      await single.getByRole('link', { name: /聊天模型/ }).click();
      await expect(single.getByRole('switch', { name: 'V1 Free' })).toBeVisible();
      await single.getByRole('link', { name: /文本聊天/ }).click();
      const roleSwitch = single.getByRole('switch', { name: 'V1 Free' });
      await roleSwitch.click();
      await expect(
        single.getByRole('dialog', { name: '开启 V1 Free？' }),
      ).toHaveAccessibleDescription('图文单聊不扣积分。');
      await single.getByRole('button', { name: '开启', exact: true }).click();
      await expect(roleSwitch).toBeChecked();
      await single.goto('/models');
      await expect(roleSwitch).not.toBeChecked();
      await single.goto(roleUrl);
      await expectFreeChatReady(single);
      await expect(guide).not.toBeVisible();
      await expect(single.locator('#boot-splash')).toHaveCount(0);
      const receipt = single.waitForResponse(
        (r) => r.url().endsWith('/message-batches') && r.request().method() === 'POST',
        { timeout: 16000 },
      );
      await single.getByLabel('消息', { exact: true }).fill('单独给这个角色试用');
      await single.getByRole('button', { name: '发送', exact: true }).click();
      const sent = await receipt;
      expect(sent.ok()).toBe(true);
      expect(sent.request().postDataJSON().items).toEqual([
        expect.objectContaining({ freeChatOnly: true }),
      ]);
      // 失败气泡跨过暂停、上传中停用和恢复。只允许最后一次手动重发入队。
      await checkFreeImageRetry(single);
      // 私密情景仍应可从加号切回普通单聊。草稿不能盖住阻断原因，也不能误发。
      await single.route('**/api/v1/characters/*/companion-settings', async (route) => {
        const response = await route.fetch();
        return route.fulfill({
          response,
          json: { ...(await response.json()), scenarioMode: 'adult' },
        });
      });
      await single.getByLabel('消息', { exact: true }).fill('未发出的草稿');
      await single.reload();
      await expect(single.getByText('请切回普通聊天', { exact: true })).toBeVisible();
      await expect(single.getByLabel('消息', { exact: true })).toHaveCount(0);
      await expect(single.getByRole('button', { name: '发送', exact: true })).toHaveCount(0);
      await single.getByRole('button', { name: '更多功能' }).click();
      await single.getByRole('button', { name: '情景预设' }).click();
      await expect(single.getByRole('dialog', { name: '情景预设' })).toBeVisible();
      await single.unroute('**/api/v1/characters/*/companion-settings');
      await single.reload();
      await expectFreeChatReady(single);
      await expect(single.getByLabel('消息', { exact: true })).toHaveValue('未发出的草稿');
    } finally {
      await single.close();
    }
    await openChat(page, 'browser_chat_free');
    const chatUrl = page.url();
    await page.goto('/models');
    const toggle = page.getByRole('switch', { name: 'V1 Free' });
    await toggle.click();
    const confirm = page.getByRole('dialog', { name: '开启 V1 Free？' });
    await expect(confirm).toHaveAccessibleDescription('图文单聊不扣积分。');
    await expect(confirm).not.toContainText(/第三方|服务商|速度|质量|资源/);
    await confirm.getByRole('button', { name: '取消' }).click();
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await confirm.getByRole('button', { name: '开启', exact: true }).click();
    await expect(toggle).toBeChecked();
    await expect(page.locator('.free-chat-choice small')).toHaveCount(0);
    await expect(page.getByText(/图文单聊不扣积分/)).not.toBeVisible();
    await page.getByRole('button', { name: '免费聊天说明' }).click();
    const freeHelp = page.getByRole('dialog', { name: '免费聊天说明' });
    await expect(freeHelp.getByText(/图文单聊不扣积分/)).toBeVisible();
    await expect(freeHelp).toContainText('TA 只回文字');
    await expect(freeHelp).toContainText('角色生态、语音和搜索等服务按使用量计费');
    await expect(freeHelp).toContainText('额度用完即停，不自动转付费');
    await page.screenshot({ path: info.outputPath('pool-help.png'), animations: 'disabled' });
    await page.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByText(/已选 V1 Free/)).toHaveCount(0);
    await expect(page.locator('#boot-splash')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('pool-choice.png') });
    await page.goto('/models/scenario/chat');
    await expect(toggle).toBeChecked();
    await page.goto(chatUrl);
    await page.getByRole('link', { name: '聊天信息', exact: true }).click();
    await page.getByRole('link', { name: /聊天模型/ }).click();
    await page.getByRole('link', { name: /文本聊天/ }).click();
    await expect(toggle).toBeChecked();
    await page.screenshot({ path: info.outputPath('pool-role.png') });
    await page.goto(chatUrl);
    await expectFreeChatReady(page);
    await expect(page.getByRole('button', { name: '切换到按住说话' })).toHaveCount(0);
    const sent = page.waitForResponse(
      (r) => r.url().endsWith('/message-batches') && r.request().method() === 'POST',
      { timeout: 16000 },
    );
    await page.getByLabel('消息', { exact: true }).fill('免费图文测试');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await page.getByRole('button', { name: '更多功能' }).click();
    await expect(page.getByRole('button', { name: '语音通话' })).toHaveCount(0);
    await expect(page.locator('#boot-splash')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('pool-chat.png') });
    const [album] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: '相册', exact: true }).click(),
    ]);
    const buffer = await sharp({
      create: { width: 42, height: 48, channels: 3, background: '#255449' },
    })
      .png()
      .toBuffer();
    await album.setFiles({ name: 'test.png', mimeType: 'image/png', buffer });
    const batch = await sent;
    expect(batch.ok()).toBe(true);
    expect(batch.request().postDataJSON().items).toEqual([
      expect.objectContaining({
        freeChatOnly: true,
        content: expect.objectContaining({ type: 'text' }),
      }),
      expect.objectContaining({
        freeChatOnly: true,
        content: expect.objectContaining({ type: 'image' }),
      }),
    ]);
    await drawer();
    await admin.getByLabel('开放免费畅聊').click();
    await save();
    await page.reload();
    await expect(page.getByText('免费聊天已暂停', { exact: true })).toBeVisible();
    await expect(page.locator('.wx-input-bar[role="status"]')).toHaveCount(1);
    await expect(
      page.locator('.wx-chat > .notice-bar').filter({ hasText: /V1 Free|免费|模型设置/ }),
    ).toHaveCount(0);
    await expect(page.getByRole('link', { name: '模型设置', exact: true })).toHaveAttribute(
      'href',
      /model\/chat$/,
    );
    await expect(page.getByLabel('消息', { exact: true })).toHaveCount(0);
    await expect(page.locator('#boot-splash')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('pool-paused.png') });
    await page.goto('/models');
    await expect(toggle).toBeChecked();
    await toggle.click();
    const restore = page.getByRole('dialog', { name: '恢复原模型？' });
    await expect(restore).toHaveAccessibleDescription('新回复按原模型计费。');
    await restore.getByRole('button', { name: '恢复', exact: true }).click();
    await expect(toggle).not.toBeAttached();
    await expect(page.getByText('按场景', { exact: true })).toBeVisible();
  } finally {
    await drawer();
    const toggle = admin.getByLabel('开放免费畅聊');
    if (await toggle.isChecked()) await toggle.click();
    await admin.getByLabel('全站每日上游请求上限').fill('0');
    await admin.getByLabel('免费专用模型').focus();
    await admin.keyboard.press('Backspace');
    await admin.getByLabel('全站每日上游请求上限').click();
    await save();
    await admin.close();
  }
});

async function expectFreeChatReady(page: Page) {
  const input = page.getByLabel('消息', { exact: true });
  await expect(input).toBeVisible();
  await expect(input).toBeEnabled();
  await expect(page.locator('.wx-chat .wx-input-icon[aria-label="表情"]')).toHaveAttribute(
    'hidden',
    '',
  );
  await expect(
    page.locator('.wx-chat > .notice-bar').filter({ hasText: /V1 Free|免费|模型设置/ }),
  ).toHaveCount(0);
  await expect(page.getByText('免费聊天已暂停', { exact: true })).toHaveCount(0);
}

async function checkFreeImageRetry(page: Page) {
  const failed = page.getByRole('button', { name: '发送失败', exact: true });
  const pause = page.getByText('免费聊天已暂停', { exact: true });
  const retry = async () => {
    await failed.click();
    await page.getByRole('menuitem', { name: '重发', exact: true }).click();
  };
  let closed = false;
  let uploads = 0;
  let sends = 0;
  page.on('request', (r) => {
    if (r.url().endsWith('/message-batches') && r.method() === 'POST') sends++;
  });
  await page.route('**/model/free-chat?characterId=*', async (route) => {
    if (!closed) return route.continue();
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), state: 'closed' } });
  });
  await page.route('**/media?purpose=chat_image', async (route) => {
    uploads++;
    if (uploads === 1) return route.fulfill({ status: 503, body: 'unavailable' });
    // 上传时停用，页面还没轮询到下一次状态。
    if (uploads === 2) closed = true;
    await route.continue();
  });
  await page.getByRole('button', { name: '更多功能' }).click();
  const [album] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: '相册', exact: true }).click(),
  ]);
  const buffer = await sharp({
    create: { width: 44, height: 48, channels: 3, background: '#236655' },
  })
    .png()
    .toBuffer();
  await album.setFiles({ name: 'retry.png', mimeType: 'image/png', buffer });
  await expect(failed).toBeVisible();
  const refresh = async (paused: boolean) => {
    closed = paused;
    await page.evaluate(() => window.dispatchEvent(new Event('weiban:free-model-changed')));
    if (paused) await expect(pause).toBeVisible();
    else await expectFreeChatReady(page);
  };
  await refresh(true);
  await retry();
  await expect(page.getByText('当前聊天暂时无法发送，请恢复后重发')).toBeVisible();
  await expect(failed).toBeVisible();
  expect(uploads).toBe(1);
  expect(sends).toBe(0);
  await refresh(false);
  await retry();
  await expect(pause).toBeVisible();
  await expect(failed).toBeVisible();
  expect(uploads).toBe(2);
  expect(sends).toBe(0);
  await refresh(false);
  const [batch] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/message-batches') && r.ok(), { timeout: 16000 }),
    retry(),
  ]);
  expect(batch.request().postDataJSON().items).toEqual([
    expect.objectContaining({
      freeChatOnly: true,
      content: expect.objectContaining({ type: 'image' }),
    }),
  ]);
  expect(uploads).toBe(3);
  expect(sends).toBe(1);
  await expect(failed).toBeHidden();
}

test('相册多选按图片内容发送，收到回执后刷新仍能看到原图', async ({ page }) => {
  await openChat(page, 'browser_chat_album');
  const original = sharp({ create: { width: 48, height: 36, channels: 3, background: '#48a071' } });
  const png = await original.clone().png().toBuffer();
  const jpeg = await original.clone().jpeg().toBuffer();
  const images = [
    { name: 'album-1', mimeType: 'application/octet-stream', buffer: jpeg },
    { name: 'album-2.jpg', mimeType: 'image/jpeg', buffer: png },
    { name: 'album-3.gif', mimeType: 'image/gif', buffer: await original.clone().gif().toBuffer() },
    {
      name: 'album-4.webp',
      mimeType: 'image/webp',
      buffer: await original.clone().webp().toBuffer(),
    },
  ];
  const uploaded: string[] = [];
  const acknowledgements = new Map<string, string>();
  page.on('response', async (response) => {
    if (response.request().method() !== 'POST') return;
    if (response.url().includes('/media?purpose=chat_image') && response.status() === 201)
      uploaded.push((await response.json()).mediaId);
    if (response.url().endsWith('/message-batches') && response.ok()) {
      const batch = ChatEndpoints.sendBatch.response.parse(await response.json());
      for (const { message } of batch.items) {
        if (message.content?.type === 'image')
          acknowledgements.set(message.content.mediaId, message.messageId);
      }
    }
  });
  await page.getByRole('button', { name: '更多功能' }).click();
  const [album] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: '相册', exact: true }).click(),
  ]);
  expect(album.isMultiple()).toBe(true);
  await album.setFiles([
    ...images.slice(0, 2),
    { name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('unreadable fixture') },
    ...images.slice(2),
  ]);
  await expect(page.getByText('无法识别图片格式', { exact: false })).toBeVisible();
  await expect.poll(() => uploaded.length, { timeout: 12000 }).toBe(images.length);
  await expect
    .poll(() => uploaded.every((id) => acknowledgements.has(id)), { timeout: 15000 })
    .toBe(true);
  await page.reload();
  for (const id of uploaded) {
    const image = page.locator(`[data-row-key="${acknowledgements.get(id)}"] .image-bubble img`);
    await expect(image).toBeVisible();
    await expect
      .poll(() => image.evaluate((img) => (img as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(0);
  }
});
test.describe('照片上传重试', () => {
  test.use({ serviceWorkers: 'block' });
  test('拍摄入口在缺少位图接口时压缩照片，上传暂时不可用时可以重试', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'createImageBitmap', { configurable: true, value: undefined });
    });
    await openChat(page, 'browser_chat_camera');
    const albumButton = page.getByRole('button', { name: '更多功能' });
    await albumButton.click();
    const [camera] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: '拍摄', exact: true }).click(),
    ]);
    expect(camera.isMultiple()).toBe(false);
    await expect(page.locator('input[capture="environment"]')).toBeAttached();
    const buffer = await sharp({
      create: { width: 4096, height: 1024, channels: 3, background: '#7389b4' },
    })
      .jpeg()
      .toBuffer();
    await page.route(
      '**/media?purpose=chat_image',
      (route) => route.fulfill({ status: 503, body: 'unavailable' }),
      { times: 1 },
    );
    await camera.setFiles({ name: 'camera.jpg', mimeType: 'image/jpg', buffer });
    const failed = page.getByRole('button', { name: '发送失败', exact: true });
    await expect(failed).toBeVisible();
    await failed.click();
    const [upload] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes('/media?purpose=chat_image') && r.status() === 201,
      ),
      page.getByRole('menuitem', { name: '重发', exact: true }).click(),
    ]);
    const media = await upload.json();
    expect(media).toMatchObject({ width: 2048, height: 512 });
    const batch = await page.waitForResponse((r) => r.url().endsWith('/message-batches') && r.ok());
    const acknowledgements = ChatEndpoints.sendBatch.response.parse(await batch.json());
    const own = acknowledgements.items.filter(
      ({ message }) =>
        message.content?.type === 'image' && message.content.mediaId === media.mediaId,
    );
    expect(own).toHaveLength(1);
  });
});
/** 等到这次发送真正获得批次回执，再检查具有同一服务端 ID 的气泡。 */
async function deliveredBubble(page: Page, text: string, action: () => Promise<void>) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.request().method() === 'POST' &&
        r.url().endsWith('/message-batches') &&
        r
          .request()
          .postDataJSON()
          .items.some((item: { content: { text?: string } }) => item.content.text === text),
    ),
    action(),
  ]);
  expect(response.status()).toBe(200);
  const batch = ChatEndpoints.sendBatch.response.parse(await response.json());
  const ack = batch.items.find(
    ({ message }) => message.content?.type === 'text' && message.content.text === text,
  );
  if (!ack) throw new Error('批次回执缺少本次发送的文字消息');
  const bubble = page.locator(`[data-row-key="${ack.message.messageId}"] .wx-msg-row.mine`);
  await expect(bubble.getByText('已送达', { exact: true })).toBeVisible();
  return bubble;
}
test('窄屏上的角色表情可以收藏到表情和引用并发送原话', async ({ page }) => {
  const viewport = { width: 320, height: 568 };
  await page.setViewportSize(viewport);
  await openChat(page, 'browser_quote_sticker');

  const sticker = page.locator('.wx-msg-bubble').filter({
    has: page.getByRole('img', { name: '浏览器引用用角色表情', exact: true }),
  });
  await expect(sticker).toBeVisible();
  await sticker.click({ delay: 650 });
  const menu = page.getByRole('menu');
  const quote = menu.getByRole('menuitem', { name: '引用', exact: true });
  const saveSticker = menu.getByRole('menuitem', { name: '收藏到表情', exact: true });
  await expect(quote).toBeVisible();
  await expect(saveSticker).toBeVisible();
  await expect(menu.locator('.bubble-menu-row')).toHaveCount(3);
  const bounds = (await menu.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height);

  const [saved] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/me/stickers'),
    ),
    saveSticker.click(),
  ]);
  expect(saved.ok()).toBe(true);
  const source = saved.request().postDataJSON();
  expect(source).toMatchObject({ from: 'message', messageId: expect.any(String) });

  await sticker.click({ delay: 650 });
  await quote.click();
  await expect(page.getByRole('button', { name: '取消引用' })).toBeVisible();
  await page.getByLabel('消息', { exact: true }).fill('以后少发点');
  const [sent] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/message-batches'),
    ),
    page.getByRole('button', { name: '发送', exact: true }).click(),
  ]);
  expect(sent.status()).toBe(200);
  const batch = ChatEndpoints.sendBatch.response.parse(await sent.json());
  expect(batch.items[0]?.message).toMatchObject({
    content: { type: 'text', text: '以后少发点' },
    quote: { messageId: source.messageId },
  });
  await page.getByRole('link', { name: '聊天信息', exact: true }).click();
  await expect(page.getByRole('button', { name: /角色表情包频率/ })).toContainText('少发');
});
test('角色的聊天记忆可以在手机宽度切换并在刷新后保留', async ({ page }) => {
  await openChat(page);
  await page.getByRole('link', { name: '聊天信息', exact: true }).click();
  const setting = page.getByRole('button', { name: /聊天记忆/ });
  for (const choice of ['近期聊天和摘要', '长期记忆（按模型容量）']) {
    await setting.click();
    await page.getByRole('radio', { name: choice, exact: true }).click();
    await expect(setting).toContainText(choice);
    await page.reload();
    await expect(setting).toContainText(choice);
  }
});
test('连发先显示两个气泡，编辑草稿重置五秒且只提交一次', async ({ page }) => {
  test.slow();
  await openChat(page, 'browser_chat_batch');
  const composer = page.getByLabel('消息', { exact: true });
  const batches: { at: number; texts: string[] }[] = [];
  const signals: string[] = [];
  page.on('request', (r) => {
    if (r.method() !== 'POST') return;
    if (r.url().endsWith('/edit-activity')) signals.push(JSON.stringify(r.postDataJSON()));
    if (r.url().endsWith('/message-batches'))
      batches.push({
        at: Date.now(),
        texts: r
          .postDataJSON()
          .items.map((item: { content: { text: string } }) => item.content.text),
      });
  });
  const first = '本地合批甲',
    second = '本地合批乙',
    draft = '尚未发送的第三句';
  await composer.fill(first);
  expect(signals).toHaveLength(0);
  const confirmed = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/message-batches'),
  );
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.wx-msg-row.mine').filter({ hasText: first })).toBeVisible();
  await composer.fill(second);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.wx-msg-row.mine').filter({ hasText: second })).toBeVisible();
  await page.waitForTimeout(4100);
  const edited = Date.now();
  await composer.fill(draft);
  await composer.press('ArrowLeft');
  await page.waitForTimeout(1000);
  expect(batches).toHaveLength(0);
  await expect.poll(() => batches.length, { timeout: 10_000 }).toBe(1);
  expect(batches[0]!.at - edited).toBeGreaterThanOrEqual(5000);
  expect(batches[0]!.texts).toEqual([first, second]);
  const response = await confirmed;
  expect(response.status()).toBe(200);
  const batch = ChatEndpoints.sendBatch.response.parse(await response.json());
  expect(
    batch.items.map(({ message }) =>
      message.content?.type === 'text' ? message.content.text : null,
    ),
  ).toEqual([first, second]);
  for (const { message } of batch.items) {
    await expect(
      page.locator(`[data-row-key="${message.messageId}"] .wx-msg-row.mine`),
    ).toBeVisible();
  }
  const lastMessage = page.locator(`[data-row-key="${batch.items[1]!.message.messageId}"]`);
  await expect(lastMessage.getByText(/^(已送达|已读)$/)).toBeVisible();
  expect(signals.join('')).not.toContain(draft);
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue(draft);
});
test('原消息上的回复状态展示、重试和积分入口', async ({ page }) => {
  let target: string | null = null;
  let state: 'failed' | 'retrying' | 'blocked' | 'done' = 'failed';
  const attempts: number[] = [];
  const receipt = () => ({
    messageId: target,
    epoch: state === 'failed' ? 2 : 3,
    state,
    reason: state === 'blocked' ? 'insufficient_balance' : 'provider_unavailable',
    canRetry: state === 'failed',
  });
  await page.route('**/reply-statuses', async (route) => {
    const ids: string[] = route.request().postDataJSON().messageIds;
    await route.fulfill({
      json: { items: target && ids.includes(target) && state !== 'done' ? [receipt()] : [] },
    });
  });
  await page.route('**/messages/*/retry-reply', async (route) => {
    expect(route.request().url()).toContain('/messages/' + target + '/retry-reply');
    attempts.push(route.request().postDataJSON().epoch);
    state = 'retrying';
    await route.fulfill({ json: { issue: receipt() } });
  });
  const refresh = () =>
    page.evaluate((itemId) => {
      window.dispatchEvent(
        new CustomEvent('weiban:update', {
          detail: { type: 'data.changed', data: { section: 'reply_delivery', itemId } },
        }),
      );
    }, target);
  await openChat(page);
  const text = '检查原消息上的角色回复';
  await page.getByLabel('消息', { exact: true }).fill(text);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const original = page.locator('.wx-msg-row.mine').filter({ hasText: text });
  await expect(original.getByText('已送达', { exact: true })).toBeVisible({ timeout: 15000 });
  target = await original.evaluate(
    (row) => row.closest('[data-row-key]')?.getAttribute('data-row-key') ?? null,
  );
  expect(target).toBeTruthy();
  await refresh();
  await original.getByRole('button', { name: '重试角色回复' }).click();
  await expect(original.getByText('正在重新获取角色回复…')).toBeVisible();
  expect(attempts).toEqual([2]);
  state = 'blocked';
  await refresh();
  await expect(original.getByRole('link', { name: '查看积分' })).toHaveAttribute('href', '/wallet');
  await expect(original.getByRole('button', { name: '重试角色回复' })).toHaveCount(0);
  state = 'done';
  await refresh();
  await expect(original.getByRole('status')).toHaveCount(0);
  await expect(original).toHaveCount(1);
});
test('旧网页组件缺少新版取消和行高接口时，仍能登录、收发并重新打开聊天', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
    Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true });
    Reflect.deleteProperty(ResizeObserverEntry.prototype, 'borderBoxSize');
  });
  await page.routeWebSocket('**/*', (socket) => socket.close());
  await openChat(page);
  const text = '较旧网页组件聊天兼容测试';
  await page.getByLabel('消息', { exact: true }).fill(text);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const sent = page.locator('.wx-msg-row.mine').filter({ hasText: text });
  await expect(sent.getByText('已送达', { exact: true })).toBeVisible({ timeout: 15000 });
  await page.reload();
  await expect(page.getByLabel('消息', { exact: true })).toBeVisible();
  await expect(sent).toHaveCount(1);
  await expect(page.getByText('网络异常', { exact: false })).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

for (const sameText of [false, true]) {
  test(`本机发送保存尚未完成时，新输入的${sameText ? '同文' : '不同'}草稿保留`, async ({
    page,
  }) => {
    await openChat(page);
    const sent = sameText ? '相同文字也属于下一条草稿' : '保存尚未完成的上一条消息';
    const draft = sameText ? sent : '发送期间输入的新草稿';
    await page.getByLabel('消息', { exact: true }).fill(sent);
    // 用真实读写事务暂时占住本机存储，稳定重现发送保存晚于下一次输入的顺序。
    await page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open('weiban-app', 1);
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction('records', 'readwrite');
            let holding = true;
            (window as Window & { releaseDraftWrite?: () => void }).releaseDraftWrite = () => {
              holding = false;
            };
            const keep = () => {
              tx.objectStore('records').get('draft-test-lock').onsuccess = () => {
                resolve();
                if (holding) keep();
              };
            };
            tx.oncomplete = tx.onabort = () => db.close();
            keep();
          };
        }),
    );
    const release = () =>
      page.evaluate(() => {
        const control = window as Window & { releaseDraftWrite?: () => void };
        control.releaseDraftWrite?.();
        delete control.releaseDraftWrite;
      });
    try {
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
      // 同文也先清空再重新输入，不能只用字符串相等来判断是不是原草稿。
      await page.getByLabel('消息', { exact: true }).fill('');
      await page.getByLabel('消息', { exact: true }).fill(draft);
      await deliveredBubble(page, sent, async () => {
        await release();
        await expect(page.locator('.wx-msg-row.mine').filter({ hasText: sent })).toBeVisible();
        await expect(page.getByLabel('消息', { exact: true })).toHaveValue(draft);
        await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
      });
      await expect(page.getByLabel('消息', { exact: true })).toHaveValue(draft);
    } finally {
      await release();
    }
  });
}

test('六阶段相处弹层：第六级成长进度和六个徽记在亮暗色中可见', async ({ page }, testInfo) => {
  await page.clock.setSystemTime(new Date('2026-10-05T12:00:00.000Z'));
  // 仅将本地合成账号的响应设为第六级；不修改真实用户的等级或绕过业务加分规则。
  await page.route('**/growth/*/familiarity', async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    const data = await response.json();
    await route.fulfill({
      response,
      json: { ...data, level: 6, stageName: '伴侣', pointsToNextLevel: null, capReason: null },
    });
  });
  await openChat(page);
  await page.getByRole('link', { name: '聊天信息', exact: true }).click();
  await page
    .locator('.direct-settings .member-panel')
    .getByRole('link', { name: /测试陪伴角色$/ })
    .click();
  await page.getByRole('button', { name: /第.*天.*伴侣/ }).click();
  const sheet = page.getByRole('dialog', { name: '和 TA 的相处', exact: true });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText('已经是最高阶段')).toBeVisible();
  await expect(sheet.locator('.level-list li')).toHaveCount(6);
  await expect(sheet.locator('.level-list li[aria-current="step"]')).toContainText('伴侣');
  await expect(sheet.locator('.level-list li[aria-current]')).toHaveCount(1);
  await expect(sheet.locator('.level-list li .tabular')).toHaveCount(6);
  const colors: string[] = [];
  for (const scheme of ['light', 'dark']) {
    await page.evaluate((value) => {
      document.documentElement.dataset.scheme = value;
    }, scheme);
    const color = await sheet
      .locator('.meter > span')
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(color).not.toBe('rgba(0, 0, 0, 0)');
    colors.push(color);
    await testInfo.attach(`familiarity-l6-${scheme}`, {
      body: await sheet.screenshot(),
      contentType: 'image/png',
    });
  }
  expect(colors[0]).not.toBe(colors[1]);
});

test('真实HTTP/WS聊天：同步历史虚拟列表、原子落库、发送和撤回', async ({ page }) => {
  // The server fixture uses TestClock; recall visibility must use the same calendar.
  await page.clock.setSystemTime(new Date('2026-10-05T12:00:00.000Z'));
  const errors: string[] = [];
  const sent: string[] = [];
  const received: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('websocket', (socket) => {
    expect(socket.url()).not.toContain('?');
    socket.on('framesent', (event) => {
      const frame = JSON.parse(String(event.payload)) as { type: string };
      sent.push(frame.type);
    });
    socket.on('framereceived', (event) => {
      const frame = JSON.parse(String(event.payload)) as { type: string };
      received.push(frame.type);
    });
  });
  await openChat(page);
  await expect(page.getByRole('list', { name: '聊天消息' }).getByRole('listitem')).not.toHaveCount(
    50,
  );
  await page.getByLabel('消息', { exact: true }).fill('浏览器实际发送');
  const bubble = await deliveredBubble(page, '浏览器实际发送', async () => {
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.wx-bubble').filter({ hasText: '浏览器实际发送' })).toHaveCount(1);
  });
  await bubble.locator('.wx-msg-bubble').click({ delay: 650 });
  await page.getByRole('menuitem', { name: '引用', exact: true }).click();
  await expect(page.locator('.wx-quote-bar').filter({ hasText: '浏览器实际发送' })).toHaveCount(1);
  await bubble.locator('.wx-msg-bubble').click({ delay: 650 });
  await page.getByRole('menuitem', { name: '撤回', exact: true }).click();
  await expect(page.getByText('你撤回了一条消息', { exact: true })).toBeVisible();
  await expect(page.locator('.wx-bubble').filter({ hasText: '浏览器实际发送' })).toHaveCount(0);
  await expect(page.locator('.wx-quote-bar').filter({ hasText: '浏览器实际发送' })).toHaveCount(0);
  expect(sent[0]).toBe('auth');
  expect(sent).toContain('presence.focus');
  await expect.poll(() => received.includes('update')).toBe(true);
  await page.getByRole('list', { name: '聊天消息' }).evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.getByRole('button', { name: '加载更多消息', exact: true }).click();
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          new Promise<number>((resolve) => {
            const open = indexedDB.open('weiban-app', 1);
            open.onsuccess = () => {
              const request = open.result.transaction('records').objectStore('records').getAll();
              request.onsuccess = () =>
                resolve(
                  request.result
                    .filter(
                      (value: unknown) =>
                        typeof value === 'object' && value !== null && 'messages' in value,
                    )
                    .map((value) =>
                      Array.isArray(value.messages) ? value.messages.length : 0,
                    )[0] ?? 0,
                );
            };
          }),
      ),
    )
    .toBeGreaterThan(70);
  await page.screenshot({ path: 'apps/web/test-results/chat.png', fullPage: true });
  expect(errors).toEqual([]);
});
test('关闭WS后HTTP等价路径；响应丢失用同一clientMsgId恢复，不重复消息', async ({ page }) => {
  await page.routeWebSocket('**/api/v1/ws', (socket) =>
    socket.close({ code: 1000, reason: 'browser HTTP fallback fixture' }),
  );
  await openChat(page);
  let first = true;
  const ids: string[] = [];
  await page.route('**/conversations/*/message-batches', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    ids.push(
      ...route
        .request()
        .postDataJSON()
        .items.map((item: { clientMsgId: string }) => item.clientMsgId),
    );
    if (first) {
      first = false;
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort('failed');
    } else await route.continue();
  });
  await page.getByLabel('消息', { exact: true }).fill('确认丢失仍只显示一次');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.wx-bubble').filter({ hasText: '确认丢失仍只显示一次' })).toHaveCount(
    1,
    { timeout: 15_000 },
  );
  await expect.poll(() => ids.length, { timeout: 15000 }).toBeGreaterThanOrEqual(1);
  expect(new Set(ids).size).toBe(1);
  await page.reload();
  await expect(page.locator('.wx-bubble').filter({ hasText: '确认丢失仍只显示一次' })).toHaveCount(
    1,
  );
});
test('断网待发消息刷新后仍在；重新联网送达；退出后旧聊天缓存清空', async ({ page, context }) => {
  await openChat(page);
  await context.setOffline(true);
  await page.getByLabel('消息', { exact: true }).fill('离线待发私密消息');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(
    page.locator('.wx-msg-row.mine').filter({ hasText: '离线待发私密消息' }),
  ).toContainText('离线待发私密消息');
  await page.reload();
  await expect(
    page.locator('.wx-msg-row.mine').filter({ hasText: '离线待发私密消息' }),
  ).toContainText('离线待发私密消息');
  await expect(
    page
      .locator('.wx-msg-row.mine')
      .filter({ hasText: '离线待发私密消息' })
      .getByRole('img', { name: '我的头像' }),
  ).toBeVisible();
  await context.setOffline(false);
  await expect(page.locator('.wx-bubble').filter({ hasText: '离线待发私密消息' })).toHaveCount(1, {
    timeout: 15_000,
  });
  await expect(
    page
      .locator('.wx-msg-row.mine')
      .filter({ hasText: '离线待发私密消息' })
      .getByText('已送达', { exact: true }),
  ).toBeVisible();
  await page.goto('/settings');
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await page
    .getByRole('dialog', { name: '退出登录？', exact: true })
    .getByRole('button', { name: '退出登录', exact: true })
    .click();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  const keys = await page.evaluate(
    () =>
      new Promise<IDBValidKey[]>((resolve) => {
        const open = indexedDB.open('weiban-app', 1);
        open.onsuccess = () => {
          const request = open.result.transaction('records').objectStore('records').getAllKeys();
          request.onsuccess = () => resolve(request.result);
        };
      }),
  );
  expect(keys).toEqual([]);
});
test('HTTP确认清空先持久保存范围，更新日志暂不可达也不会重现旧正文', async ({ page }) => {
  await page.routeWebSocket('**/api/v1/ws', (socket) => socket.close({ code: 1000 }));
  await openChat(page);
  const secret = '清空后不可恢复的浏览器正文';
  await page.getByLabel('消息', { exact: true }).fill(secret);
  await deliveredBubble(page, secret, async () => {
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.wx-bubble').filter({ hasText: secret })).toHaveCount(1);
  });
  let blockedUpdates = 0;
  await page.route('**/sync/updates?**', (route) => {
    blockedUpdates++;
    return route.abort('failed');
  });
  await page.getByRole('link', { name: '聊天信息', exact: true }).click();
  await page.getByRole('button', { name: '清空聊天记录', exact: true }).click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '清空聊天记录', exact: true }).click();
  const response = page.waitForResponse(
    (value) => value.request().method() === 'POST' && value.url().endsWith('/clear'),
  );
  await page
    .getByRole('dialog', { name: '清空聊天记录？', exact: true })
    .getByRole('button', { name: '清空聊天记录', exact: true })
    .click();
  expect((await response).ok()).toBe(true);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise<boolean>((resolve, reject) => {
            const open = indexedDB.open('weiban-app', 1);
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              const database = open.result;
              const request = database.transaction('records').objectStore('records').getAll();
              request.onsuccess = () => {
                const state = request.result.find(
                  (value) => value && typeof value === 'object' && 'messages' in value,
                );
                resolve(
                  Boolean(
                    state &&
                    state.messages.length === 0 &&
                    state.excluded.some(
                      (entry: { range: { reason: string; fromSeq: number } }) =>
                        entry.range.reason === 'cleared' && entry.range.fromSeq === 1,
                    ),
                  ),
                );
                database.close();
              };
              request.onerror = () => {
                reject(request.error);
                database.close();
              };
            };
          }),
      ),
    )
    .toBe(true);
  await expect.poll(() => blockedUpdates).toBeGreaterThan(0);
  await page.unroute('**/sync/updates?**');
  await page.getByRole('button', { name: '返回', exact: true }).click();
  await expect(page.locator('.wx-bubble').filter({ hasText: secret })).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel('消息', { exact: true })).toBeVisible();
  await expect(page.locator('.wx-bubble').filter({ hasText: secret })).toHaveCount(0);
  await page.getByRole('link', { name: '聊天信息', exact: true }).click();
  const removals: string[] = [];
  await page.route('**/contacts/*?mode=reset', (route) => {
    removals.push(route.request().url());
    return route.abort('failed');
  });
  await page.getByRole('button', { name: '重置角色', exact: true }).click();
  await page
    .getByRole('dialog', { name: '重置角色？', exact: true })
    .getByRole('button', { name: '继续', exact: true })
    .click();
  await expect(page.getByRole('dialog', { name: '再次确认重置', exact: true })).toBeVisible();
  expect(removals).toEqual([]);
  await page
    .getByRole('dialog', { name: '再次确认重置', exact: true })
    .getByRole('button', { name: '重置角色', exact: true })
    .click();
  await expect.poll(() => removals.length).toBe(1);
  expect(removals[0]).toContain('mode=reset');
  await expect(page.getByRole('alert')).toBeVisible();
});
test('只清私聊和好感度时，断开同步仍清除本机旧记录，保留人设与动作设置', async ({ page }) => {
  await page.routeWebSocket('**/api/v1/ws', (socket) => socket.close({ code: 1000 }));
  await openChat(page, 'browser_chat_restart');
  const label = '这条在保留人设重置后应清空';
  await page.getByLabel('消息', { exact: true }).fill(label);
  await deliveredBubble(page, label, () =>
    page.getByRole('button', { name: '发送', exact: true }).click(),
  );
  await page.getByRole('link', { name: '聊天信息', exact: true }).click();
  const toggle = page.getByRole('switch', { name: /动作旁白/ });
  await expect(toggle).toBeVisible();
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/companion-settings') && r.request().method() === 'PATCH',
  );
  await toggle.click();
  expect((await saved).ok()).toBe(true);
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await page.route('**/sync/updates?**', (r) => r.abort('failed'));
  const resets: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('mode=reset')) resets.push(r.url());
  });
  await page.getByRole('button', { name: '重置角色', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '重置角色？', exact: true });
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: '继续' }).click();
  const confirm = page.getByRole('dialog', { name: '再次确认重置' });
  await expect(confirm).toContainText('保留自定义人设');
  const receipt = page.waitForResponse(
    (r) => r.url().endsWith('/restart-chat') && r.request().method() === 'POST',
  );
  await confirm.getByRole('button', { name: '重置角色' }).click();
  expect((await receipt).status()).toBe(204);
  await expect(page.getByLabel('消息', { exact: true })).toBeVisible();
  await expect(page.getByText(label)).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel('消息', { exact: true })).toBeVisible();
  await expect(page.getByText(label)).toHaveCount(0);
  expect(resets).toHaveLength(0);
  await page.unroute('**/sync/updates?**');
  await page.getByRole('link', { name: '聊天信息', exact: true }).click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
});
test('真实HTTP记忆管理：新增、手改、删除确认与人设设置', async ({ page }) => {
  await openChat(page);
  await page.getByRole('link', { name: '聊天信息', exact: true }).click();
  await expect(
    page
      .getByRole('heading', { name: '和 TA 的相处', exact: true })
      .or(page.locator('.group-label').filter({ hasText: '和 TA 的相处' })),
  ).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole('button', { name: /^人设贴合度/ })).toBeVisible();
  await page.getByRole('link', { name: /测试陪伴角色/ }).click();
  await page.getByRole('link', { name: '我们的记忆', exact: true }).click();
  await expect(page.getByRole('heading', { name: '我们的记忆', exact: true })).toBeVisible();
  const text = '浏览器记忆金丝雀：我的猫叫团子';
  await page.getByRole('button', { name: '添加记忆', exact: true }).click();
  await page
    .getByRole('dialog', { name: '添加记忆', exact: true })
    .getByLabel('记忆内容')
    .fill(text);
  await page.getByRole('button', { name: '分类：关于我', exact: true }).click();
  await page.getByRole('radio', { name: '偏好', exact: true }).click();
  await expect(page.locator('.action-sheet')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '分类：偏好', exact: true })).toBeVisible();
  await page
    .getByRole('dialog', { name: '添加记忆', exact: true })
    .getByRole('button', { name: '完成', exact: true })
    .click();
  await page.getByRole('button', { name: new RegExp(text) }).click();
  const editor = page.getByRole('dialog', { name: '编辑记忆', exact: true });
  await expect(editor.getByLabel('记忆内容')).toHaveValue(text);
  const done = editor.getByRole('button', { name: '完成', exact: true });
  const currentStatus = editor.getByRole('button', { name: '状态：现在', exact: true });
  await expect(done).toBeDisabled();
  await currentStatus.click();
  await page.getByRole('radio', { name: '现在', exact: true }).click();
  await expect(page.locator('.action-sheet')).toHaveCount(0);
  await expect(done).toBeDisabled();
  await currentStatus.click();
  await page.locator('.action-sheet').getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.locator('.action-sheet')).toHaveCount(0);
  await expect(currentStatus).toBeVisible();
  await currentStatus.click();
  // 直接点蒙层：label 的默认激活曾在关闭后又点击状态按钮，令弹层原地重开。
  await page.locator('.action-scrim').click({ position: { x: 16, y: 100 } });
  await expect(page.locator('.action-sheet')).toHaveCount(0);
  await expect(editor.getByLabel('记忆内容')).toHaveValue(text);
  await expect(done).toBeDisabled();
  await currentStatus.click();
  await page.getByRole('radio', { name: '过去', exact: true }).click();
  await expect(page.locator('.action-sheet')).toHaveCount(0);
  await expect(done).toBeEnabled();
  await done.click();
  await expect(editor).toHaveCount(0);
  await page.getByRole('button', { name: new RegExp(text) }).click();
  await editor.getByRole('button', { name: '状态：过去', exact: true }).click();
  await page.getByRole('radio', { name: '现在', exact: true }).click();
  await expect(page.locator('.action-sheet')).toHaveCount(0);
  await editor.getByLabel('记忆内容').fill('浏览器记忆金丝雀：猫改叫芝麻');
  await editor.getByRole('button', { name: '完成', exact: true }).click();
  await page.getByRole('button', { name: /浏览器记忆金丝雀：猫改叫芝麻/ }).click();
  await expect(editor.getByLabel('记忆内容')).toHaveValue('浏览器记忆金丝雀：猫改叫芝麻');
  await expect(currentStatus).toBeVisible();
  const cached = await page.evaluate(
    () =>
      new Promise<string>((resolve) => {
        const open = indexedDB.open('weiban-app', 1);
        open.onsuccess = () => {
          const db = open.result;
          const request = db.transaction('records').objectStore('records').getAll();
          request.onsuccess = () => {
            resolve(JSON.stringify(request.result));
            db.close();
          };
        };
      }),
  );
  expect(cached).not.toContain('浏览器记忆金丝雀');
  await editor.getByRole('button', { name: '删除这条记忆', exact: true }).click();
  await page
    .getByRole('dialog', { name: '删除这条记忆？', exact: true })
    .getByRole('button', { name: '删除记忆', exact: true })
    .click();
  await expect(page.getByRole('button', { name: /浏览器记忆金丝雀/ })).toHaveCount(0);
});
test('角色动态跟随生态开关，切换后返回即生效，历史仍可见', async ({ page }) => {
  let roleOn = false;
  let legacyDaily = true;
  let finishSave!: () => void;
  const saving = new Promise<void>((resolve) => {
    finishSave = resolve;
  });
  let accountOn = true;
  let paused = false;
  let eligible = true;
  let unavailable = false;
  await page.route('**/companion-settings', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), dailyLife: legacyDaily } });
  });
  await page.route('**/me/ecology', async (route) => {
    if (unavailable) return route.fulfill({ status: 503 });
    const response = await route.fetch();
    const settings = await response.json();
    await route.fulfill({
      response,
      json: {
        ...settings,
        enabled: accountOn,
        eligible,
        pausedReason: paused ? 'insufficient_balance' : null,
        characters: settings.characters.map((c: { characterId: string }) => ({
          ...c,
          enabled: roleOn,
        })),
      },
    });
  });
  await page.route('**/me/ecology/characters/*', async (route) => {
    expect(route.request().method()).toBe('PUT');
    await saving;
    roleOn = route.request().postDataJSON().enabled;
    await route.fulfill({
      json: {
        characterId: new URL(route.request().url()).pathname.split('/').pop(),
        enabled: roleOn,
      },
    });
  });
  await page.route('**/timeline?*', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            entryId: '00000000-0000-4000-8000-000000000011',
            occurredAt: '2026-10-05T08:00:00Z',
            source: 'daily_event',
            kind: 'rest',
            moodAfter: null,
            summary: '合成历史日常',
            withCharacterIds: [],
            ref: null,
          },
        ],
        nextCursor: null,
      },
    }),
  );
  await openChat(page);
  await page.getByRole('link', { name: '聊天信息', exact: true }).click();
  const timeline = page
    .getByRole('main')
    .filter({ has: page.getByRole('heading', { name: 'TA 的动态', exact: true }) });
  const history = timeline.getByRole('listitem').getByText('合成历史日常', { exact: true });
  const openTimeline = async () => {
    await page.getByRole('link', { name: /测试陪伴角色/ }).click();
    const status = page.waitForResponse((r) => r.url().endsWith('/me/ecology'));
    await page.getByRole('link', { name: /TA 的动态/ }).click();
    await status;
    await expect(history).toBeVisible();
  };
  await openTimeline();
  const notice = timeline.locator('.inline-tip');
  await expect(notice).toContainText('TA 未参与角色生态');
  await page.getByRole('link', { name: '查看生态设置' }).click();
  const toggle = page.getByRole('switch', { name: 'TA 参与角色生态' });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  legacyDaily = false;
  // 用户在保存回包前就离开设置页。回包后当前动态页应自动更新。
  await openTimeline();
  await expect(notice).toContainText('TA 未参与角色生态');
  finishSave();
  await expect(notice).toHaveCount(0);

  // 来自账号的限制优先展示具体原因；读取失败时避免继续显示上次的关闭提示。
  const revisit = async () => {
    await timeline.getByRole('button', { name: '返回' }).click();
    const response = page.waitForResponse((r) => r.url().endsWith('/me/ecology'));
    await page.getByRole('link', { name: /TA 的动态/ }).click();
    await response;
    await expect(history).toBeVisible();
  };
  roleOn = false;
  accountOn = false;
  await revisit();
  await expect(notice).toContainText('角色生态尚未开启');
  await expect(notice.getByRole('link')).toHaveAttribute('href', '/services/ecology');
  accountOn = true;
  paused = true;
  await revisit();
  await expect(notice).toContainText('积分不足');
  eligible = false;
  await revisit();
  await expect(timeline.getByRole('region', { name: 'TA 的日常' })).toContainText('自动生成日常');
  await expect(notice).toContainText('PRO+');
  unavailable = true;
  await revisit();
  await expect(notice).toHaveCount(0);
});

test('回前台后，迟到的旧时间线与离线缓存不能复活已改期或撤回的活动，仍能看日常', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const first = {
    updateId: '00000000-0000-4000-8000-000000000101',
    content: '话剧《海风》交流会定档。',
    startDate: '2026-10-15',
    endDate: null,
    kind: 'event',
    phase: 'upcoming',
    sourceUrl: 'https://events.example.org/play',
  };
  const moved = {
    ...first,
    updateId: '00000000-0000-4000-8000-000000000102',
    startDate: '2026-10-21',
    content: '话剧《海风》交流会改期。',
  };
  const daily = {
    entryId: '00000000-0000-4000-8000-000000000103',
    source: 'daily_event',
    kind: 'rest',
    summary: '今天在窗边听雨。',
    occurredAt: '2026-10-04T02:00:00Z',
    withCharacterIds: [],
    moodAfter: null,
    ref: null,
  };
  let news: (typeof first)[] = [first];
  let calls = 0;
  let offline = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/public-highlights', (route) =>
    offline
      ? route.abort('internetdisconnected')
      : route.fulfill({ json: { asOfDate: '2026-10-05', items: news } }),
  );
  await page.route('**/timeline?*', async (route) => {
    if (offline) return route.abort('internetdisconnected');
    const stale = ++calls === 1,
      item = stale ? first : moved;
    if (stale) await gate;
    await route.fulfill({
      json: {
        items: [
          {
            ...daily,
            entryId: item.updateId,
            source: 'public_update',
            kind: null,
            summary: item.content,
            occurredAt: item.startDate + 'T00:00:00Z',
          },
          daily,
        ],
        nextCursor: null,
      },
    });
  });
  try {
    await openChat(page);
    await page.getByRole('link', { name: '聊天信息', exact: true }).click();
    await page.getByRole('link', { name: /测试陪伴角色/ }).click();
    await page.getByRole('link', { name: /TA 的动态/ }).click();
    const recent = page.getByRole('region', { name: '作品与公开活动' });
    await expect(recent).toContainText('2026.10.15');
    await expect.poll(() => calls).toBe(1);
    news = [moved];
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(recent).toContainText('2026.10.21');
    release();
    await expect(page.getByText(daily.summary, { exact: true })).toBeVisible();
    await expect(page.getByText(first.content, { exact: true })).toHaveCount(0);
    await expect(page.getByText(moved.content, { exact: true })).toHaveCount(1);
    expect(calls).toBe(2);
    news = [];
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(recent).toHaveCount(0);
    await expect(page.getByText(/话剧《海风》/)).toHaveCount(0);
    offline = true;
    await page.reload();
    await expect(page.getByText(daily.summary, { exact: true })).toBeVisible();
    await expect(page.getByText(/话剧《海风》/)).toHaveCount(0);
  } finally {
    release();
  }
});
test('无专属音色且语音合成不可用时，免费单聊一级仅两项、点灰显出两行提示，子页仅本机听原录音', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await openChat(page, 'browser_chat_voices');
  await page.route('**/api/v1/model/free-chat?characterId=*', (route) =>
    route.fulfill({
      json: {
        characterId: new URL(route.request().url()).searchParams.get('characterId'),
        selected: true,
        inherited: true,
        globalSelected: true,
        state: 'ready',
        unlimited: true,
        remaining: 0,
        resetAt: '2030-01-01T00:00:00Z',
      },
    }),
  );
  await page.route('**/api/v1/characters/*/voices', (route) =>
    route.fulfill({ json: { items: [], dedicatedVoiceId: null } }),
  );
  const writes: string[] = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET' && /\/(personal-voice|companion-settings|media)(\/|$)/.test(path))
      writes.push(path);
  });
  await page.route('**/api/v1/characters/*/personal-voice', (route) =>
    route.fulfill({ json: { state: 'unavailable', sample: null } }),
  );
  await page.getByRole('link', { name: '聊天信息', exact: true }).click();
  await expect(page.getByText('V1 Free · 免费', { exact: true })).toBeVisible();
  const entry = page.getByRole('link', { name: /TA 的声音/ });
  await expect(entry).toBeVisible();
  await entry.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('voice-settings.png') });
  await entry.click();
  const dedicated = page.locator('.voice-choose');
  await expect(dedicated).toHaveText('专属音色');
  await expect(dedicated).toHaveAttribute('data-unavailable', 'true');
  await expect(page.locator('.voice-row.is-unavailable')).toHaveCount(1);
  await expect(page.getByText('默认音色')).toHaveCount(0);
  await dedicated.click();
  await expect(page.locator('.toast .toast-line')).toHaveText([
    '该角色暂无专属音色。',
    '可以尝试自定义音色。',
  ]);
  await page.screenshot({ path: info.outputPath('voice-empty-dedicated.png') });
  await page.getByRole('link', { name: /自定义音色/ }).click();
  const panel = page.getByRole('region', { name: '自定义音色' });
  await expect(panel).toContainText('自定义音色合成服务暂不可用');
  const pick = panel.getByRole('button', { name: '选择原录音' });
  await expect(pick).toBeVisible();
  await page.screenshot({ path: info.outputPath('voice-local.png') });
  const chooser = page.waitForEvent('filechooser');
  await pick.click();
  const file = await chooser;
  const wav = Buffer.alloc(44 + 16000 * 2 * 4);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 44; i < wav.length; i += 2)
    wav.writeInt16LE(Math.round(2000 * Math.sin(i * 0.03)), i);
  await file.setFiles({ name: 'local.wav', mimeType: 'audio/wav', buffer: wav });
  const audio = panel.getByLabel('试听原录音');
  await expect(audio).toHaveAttribute('src', /^blob:/);
  await audio.evaluate(async (node: HTMLAudioElement) => {
    node.muted = true;
    await node.play();
    node.pause();
    node.muted = false;
  });
  await expect(panel.getByRole('checkbox')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '保存音色' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '试听合成' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '选用音色' })).toHaveCount(0);
  await expect(panel).toContainText('原录音试听 · 4.0 秒');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('voice-preview.png') });
  await panel.getByRole('button', { name: '取消' }).click();
  await expect(audio).toHaveCount(0);
  expect(writes).toEqual([]);
});
test('好友声音通用项不冒充专属，有专属可试听，自定义子页走合成试听、选用与删除', async ({
  page,
}) => {
  const requests: string[] = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (req.method() === 'GET' && path.endsWith('/voices')) requests.push(path);
  });
  await openChat(page, 'browser_chat_voices');
  await page.getByRole('link', { name: '聊天信息', exact: true }).click();
  const entry = page.getByRole('link', { name: /TA 的声音/ });
  await expect(entry).not.toContainText('默认');
  await entry.click();

  // 真实测试服务返回通用音色且无 dedicatedVoiceId：不得将通用音色当作专属
  const dedicated = page.locator('.voice-choose');
  await expect(dedicated).toHaveAttribute('data-unavailable', 'true');
  await expect(page.locator('.voice-row.is-unavailable')).toHaveCount(1);
  await expect(page.getByText('浏览器测试音色')).toHaveCount(0);
  await expect(page.getByText('默认音色')).toHaveCount(0);
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every((path) => /^\/api\/v1\/characters\/[^/]+\/voices$/.test(path))).toBe(true);

  // 为真实角色音色响应标记 dedicatedVoiceId，验证专属试听与自定义合成试听完整路径
  let savedSample: {
    voiceId: string;
    durationMs: number;
    sizeBytes: number;
    createdAt: string;
  } | null = null;
  let currentVoiceId: string | null = null;
  let dedicatedId = '';
  const previewCalls: string[] = [];
  const synthWav = Buffer.alloc(44 + 8000 * 2);
  synthWav.write('RIFF');
  synthWav.writeUInt32LE(synthWav.length - 8, 4);
  synthWav.write('WAVEfmt ', 8);
  synthWav.writeUInt32LE(16, 16);
  synthWav.writeUInt16LE(1, 20);
  synthWav.writeUInt16LE(1, 22);
  synthWav.writeUInt32LE(8000, 24);
  synthWav.writeUInt32LE(16000, 28);
  synthWav.writeUInt16LE(2, 32);
  synthWav.writeUInt16LE(16, 34);
  synthWav.write('data', 36);
  synthWav.writeUInt32LE(synthWav.length - 44, 40);
  for (let i = 44; i < synthWav.length; i += 2)
    synthWav.writeInt16LE(Math.round(2200 * Math.sin(i * 0.05)), i);

  let voiceResponse: { items: Array<{ voiceId: string }> } | undefined;
  await page.route('**/api/v1/characters/*/voices', async (route) => {
    if (!voiceResponse) {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      voiceResponse = (await response.json()) as { items: Array<{ voiceId: string }> };
      dedicatedId = voiceResponse.items[0]?.voiceId ?? '';
      expect(dedicatedId).not.toBe('');
    }
    await route.fulfill({ json: { ...voiceResponse, dedicatedVoiceId: dedicatedId } });
  });
  let baseSettings: Record<string, unknown> | undefined;
  let releaseChoice!: () => void;
  const choicePending = new Promise<void>((resolve) => {
    releaseChoice = resolve;
  });
  await page.route('**/api/v1/characters/*/companion-settings', async (route) => {
    // 录音来自本地夹具，不把虚拟编号写入真实测试库，也不覆盖服务端的错误状态。
    if (route.request().method() === 'GET') {
      // 首次取回真实设置，之后只回放这个测试角色的选择，避免退出时还有外部读取。
      if (!baseSettings) {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        baseSettings = (await response.json()) as Record<string, unknown>;
      }
      await route.fulfill({ json: { ...baseSettings, voiceId: currentVoiceId } });
      return;
    }
    expect(route.request().method()).toBe('PATCH');
    expect(baseSettings).toBeDefined();
    const patch = route.request().postDataJSON() as { voiceId?: string | null };
    expect([savedSample?.voiceId, dedicatedId]).toContain(patch.voiceId);
    if (patch.voiceId === savedSample?.voiceId) await choicePending;
    currentVoiceId = patch.voiceId ?? null;
    await route.fulfill({ json: { ...baseSettings, voiceId: currentVoiceId } });
  });
  await page.route(/\/api\/v1\/characters\/[^/]+\/personal-voice(?:\?.*)?$/, async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: { state: 'ready', sample: savedSample } });
      return;
    }
    if (route.request().method() === 'POST') {
      expect(new URL(route.request().url()).searchParams.get('authorization')).toBe(
        'adult_consent_v1',
      );
      expect(route.request().headers()['content-type']).toContain('multipart/form-data');
      expect(route.request().postDataBuffer()?.length).toBeGreaterThan(192000);
      savedSample = {
        voiceId: '0199f0a0-0000-7000-8000-000000005099',
        durationMs: 4000,
        sizeBytes: 24000,
        createdAt: '2026-10-05T12:00:00.000Z',
      };
      await route.fulfill({ status: 201, json: savedSample });
      return;
    }
    await route.continue();
  });
  await page.route('**/api/v1/characters/*/personal-voice/*/preview', async (route) => {
    previewCalls.push(new URL(route.request().url()).pathname);
    await route.fulfill({ json: { audioBase64: synthWav.toString('base64') } });
  });
  await page.route('**/api/v1/characters/*/personal-voice/*', async (route) => {
    if (route.request().method() === 'DELETE') {
      if (currentVoiceId === savedSample?.voiceId) currentVoiceId = null;
      savedSample = null;
      await route.fulfill({ status: 204 });
      return;
    }
    await route.continue();
  });

  await page.reload();
  await expect(dedicated).toHaveAttribute('aria-pressed', 'true');
  const playback = page.waitForResponse(
    (r) => r.request().resourceType() === 'media' && r.url().includes('/media/'),
  );
  await page.getByRole('button', { name: '试听专属音色', exact: true }).click();
  expect((await playback).ok()).toBe(true);
  await expect(page.getByRole('button', { name: '停止试听' })).toBeVisible();

  await page.getByRole('link', { name: /自定义音色/ }).click();
  const panel = page.getByRole('region', { name: '自定义音色' });
  const uploadWav = Buffer.alloc(44 + 16000 * 2 * 4);
  uploadWav.write('RIFF');
  uploadWav.writeUInt32LE(uploadWav.length - 8, 4);
  uploadWav.write('WAVEfmt ', 8);
  uploadWav.writeUInt32LE(16, 16);
  uploadWav.writeUInt16LE(1, 20);
  uploadWav.writeUInt16LE(1, 22);
  uploadWav.writeUInt32LE(16000, 24);
  uploadWav.writeUInt32LE(32000, 28);
  uploadWav.writeUInt16LE(2, 32);
  uploadWav.writeUInt16LE(16, 34);
  uploadWav.write('data', 36);
  uploadWav.writeUInt32LE(uploadWav.length - 44, 40);
  for (let i = 44; i < uploadWav.length; i += 2)
    uploadWav.writeInt16LE(Math.round(2000 * Math.sin(i * 0.03)), i);
  await panel
    .locator('input[type=file]')
    .setInputFiles({ name: 'sample.wav', mimeType: 'audio/wav', buffer: uploadWav });
  await expect(panel.getByLabel('试听原录音')).toHaveAttribute('src', /^blob:/);
  await panel.getByRole('checkbox').check();
  await panel.getByRole('button', { name: '保存音色', exact: true }).click();
  await expect(panel).toContainText('已保存 4.0 秒');

  await panel.getByRole('button', { name: '试听合成', exact: true }).click();
  const synthAudio = panel.getByLabel('试听合成效果');
  await expect(synthAudio).toHaveAttribute('src', /^blob:/);
  await synthAudio.evaluate(async (node: HTMLAudioElement) => {
    node.muted = true;
    await node.play();
    node.pause();
    node.muted = false;
  });
  expect(previewCalls).toHaveLength(1);
  expect(previewCalls[0]).toMatch(
    /\/personal-voice\/0199f0a0-0000-7000-8000-000000005099\/preview$/,
  );
  expect(currentVoiceId).toBeNull();

  await panel.getByRole('button', { name: '选用音色', exact: true }).click();
  try {
    await expect(panel.getByRole('button', { name: '选用中…' })).toBeDisabled();
    await expect(panel).not.toContainText('当前已选用');
  } finally {
    releaseChoice();
  }
  await expect(panel).toContainText('当前已选用');
  expect(currentVoiceId).toBe('0199f0a0-0000-7000-8000-000000005099');

  await page.getByRole('button', { name: '返回', exact: true }).click();
  await expect(dedicated).toHaveAttribute('aria-pressed', 'false');
  await dedicated.click();
  await expect(dedicated).toHaveAttribute('aria-pressed', 'true');
  expect(currentVoiceId).toBe(dedicatedId);

  await page.getByRole('link', { name: /自定义音色/ }).click();
  await panel.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('button', { name: '删除音色', exact: true }).click();
  await expect(panel.getByRole('button', { name: '选择录音', exact: true })).toBeVisible();
  await page.unrouteAll({ behavior: 'wait' });
});
