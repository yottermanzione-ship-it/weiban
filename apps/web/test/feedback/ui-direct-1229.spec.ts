import { expect, test, type Locator, type Page } from '@playwright/test';

const CONV_GROUP = '0199f0a0-0000-7000-8000-000000009100';
const CHAR_4 = '0199f0a0-0000-7000-8000-000000009014';

const fixture = (route: string, extra = '') =>
  `/test/browser-fixtures/ui-direct-1229.html?route=${encodeURIComponent(route)}${extra ? `&${extra}` : ''}`;

type RecordedCall = {
  path: string;
  method?: string;
  params?: Record<string, string>;
  body?: Record<string, unknown>;
};
const fixtureCalls = (page: Page): Promise<RecordedCall[]> =>
  page.evaluate(() => (window as unknown as { fixtureCalls: RecordedCall[] }).fixtureCalls);

async function centerOf(locator: Locator) {
  const rect = await locator.boundingBox();
  expect(rect).not.toBeNull();
  return { x: rect!.x + rect!.width / 2, y: rect!.y + rect!.height / 2, rect: rect! };
}

// 行盒对齐仍可能一边看着矮。直接在浏览器截图中比较文字相对背景的可见笔画。
async function tabInk(page: Page, width: number) {
  const data = await page.screenshot({
    clip: { x: 0, y: 0, width, height: 56 },
    scale: 'css',
    animations: 'disabled',
  });
  return page.evaluate(async (encoded) => {
    const image = await createImageBitmap(
      new Blob([Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))], { type: 'image/png' }),
    );
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0);
    image.close();
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const bg = pixels[4 * (5 * canvas.width + 5) + 1]!;
    return Array.from(document.querySelectorAll('.role-plaza-tabs .tab-label'), (label) => {
      const box = label.getBoundingClientRect();
      let total = 0,
        moment = 0,
        square = 0;
      for (let y = 0; y < canvas.height; y++) {
        for (let x = Math.round(box.left); x < Math.round(box.right); x++) {
          const ink = Math.abs(pixels[4 * (y * canvas.width + x) + 1]! - bg);
          if (ink < 16) continue;
          total += ink;
          moment += ink * (y + 0.5);
          square += ink * (y + 0.5) ** 2;
        }
      }
      const center = moment / total;
      return { center, spread: Math.sqrt(square / total - center ** 2) };
    });
  }, data.toString('base64'));
}

test.describe('需求 1：角色广场双页签光学字号与对齐（不破坏其他页签）', () => {
  for (const scenario of [
    { label: '浅色标准 390px', width: 390, height: 760, scheme: 'light', scale: '1' },
    { label: '深色标准 390px', width: 390, height: 760, scheme: 'dark', scale: '1' },
    { label: '窄屏 320px', width: 320, height: 700, scheme: 'light', scale: '1' },
    { label: '窄屏大字 320px 1.35x', width: 320, height: 700, scheme: 'light', scale: '1.35' },
    { label: '深色大字 390px 1.35x', width: 390, height: 760, scheme: 'dark', scale: '1.35' },
  ] as const) {
    test(`${scenario.label}：两种选中状态实际 MiSans 无非对称压扁且对齐`, async ({ page }) => {
      await page.setViewportSize({ width: scenario.width, height: scenario.height });
      await page.goto(
        fixture('/plaza?tab=official', `scheme=${scenario.scheme}&scale=${scenario.scale}`),
      );
      await page.evaluate(() => document.fonts.ready);
      const official = page.locator('#role-plaza-tab-official');
      const custom = page.locator('#role-plaza-tab-custom');
      await expect(official).toHaveAttribute('aria-selected', 'true');

      // 确认真实 MiSans 字体已加载
      const loadedMiSans = await page.evaluate(() =>
        [...document.fonts].some((f) => f.family.includes('MiSans') && f.status === 'loaded'),
      );
      expect(loadedMiSans).toBe(true);

      for (const tab of [official, custom]) {
        await tab.click();
        await expect(tab).toHaveAttribute('aria-selected', 'true');
        await page.evaluate(() => document.fonts.ready);
        const metrics = await page.evaluate(() => {
          const off = document.querySelector('#role-plaza-tab-official .tab-label') as HTMLElement;
          const cus = document.querySelector('#role-plaza-tab-custom .tab-label') as HTMLElement;
          const offBtn = document.querySelector('#role-plaza-tab-official') as HTMLElement;
          const cusBtn = document.querySelector('#role-plaza-tab-custom') as HTMLElement;
          const offRect = off.getBoundingClientRect();
          const cusRect = cus.getBoundingClientRect();
          const tail = (label: HTMLElement) => {
            const text = label.lastChild!;
            const range = document.createRange();
            range.setStart(text, text.textContent!.length - 2);
            range.setEnd(text, text.textContent!.length);
            const box = range.getBoundingClientRect();
            return [
              range.toString(),
              box.top,
              box.bottom,
              getComputedStyle(label).fontWeight,
              getComputedStyle(label).fontSize,
              getComputedStyle(label).fontFamily,
            ];
          };
          return {
            officialTail: tail(off),
            customTail: tail(cus),
            shadow: [off, cus].map((x) => getComputedStyle(x).textShadow !== 'none'),
            offTransform: getComputedStyle(off).transform,
            cusTransform: getComputedStyle(cus).transform,
            offSize: parseFloat(getComputedStyle(offBtn).fontSize),
            cusSize: parseFloat(getComputedStyle(cusBtn).fontSize),
            dTop: Math.abs(offRect.top - cusRect.top),
            dBottom: Math.abs(offRect.bottom - cusRect.bottom),
            dHeight: Math.abs(offRect.height - cusRect.height),
            overflow:
              offBtn.scrollWidth > offBtn.clientWidth || cusBtn.scrollWidth > cusBtn.clientWidth,
          };
        });
        expect(metrics.offTransform).toBe('none');
        expect(metrics.officialTail[0]).toBe('角色');
        expect(metrics.officialTail).toEqual(metrics.customTail);
        expect(metrics.shadow).toEqual([tab === official, tab === custom]);
        expect(metrics.cusTransform).toBe('none');
        expect(metrics.offSize).toBeCloseTo(metrics.cusSize, 2);
        expect(metrics.dTop).toBeLessThan(0.2);
        expect(metrics.dBottom).toBeLessThan(0.2);
        expect(metrics.dHeight).toBeLessThan(0.2);
        expect(metrics.overflow).toBe(false);
        const ink = await tabInk(page, scenario.width);
        expect(ink).toHaveLength(2);
        expect(Math.abs(ink[0]!.center - ink[1]!.center)).toBeLessThan(0.5);
        const ratio = ink[0]!.spread / ink[1]!.spread;
        expect(ratio).toBeGreaterThan(0.94);
        expect(ratio).toBeLessThan(1.06);
      }
    });
  }

  test('不破坏其他页签（表情商店仍保持原有视觉补偿）', async ({ page }) => {
    await page.goto(fixture('/sticker-store', 'scheme=light&scale=1'));
    await page.evaluate(() => document.fonts.ready);
    const scales = await page.evaluate(() => {
      const featured = document.querySelector(
        ".sticker-store-tabs [data-tab='featured']",
      ) as HTMLElement;
      const more = document.querySelector(".sticker-store-tabs [data-tab='more']") as HTMLElement;
      return {
        featured: new DOMMatrix(getComputedStyle(featured).transform).d,
        more: new DOMMatrix(getComputedStyle(more).transform).d,
      };
    });
    expect(scales.featured).toBeCloseTo(1.01 - 0.015, 4);
    expect(scales.more).toBeCloseTo(0.987, 4);
  });
});

test.describe('需求 2：群聊长按头像 @、自主聊天扣费弹窗、积分小数点辨识度', () => {
  test('群聊长按头像直接 @，保留单击/双击/右键和无障碍菜单，移动不误触，不对自己和无权限插入', async ({
    page,
  }) => {
    await page.goto(fixture(`/chat/${CONV_GROUP}`));
    const input = page.getByLabel('消息', { exact: true });
    const amanRow = page.locator('.wx-msg-row').filter({ hasText: '今晚谁带点心？' });
    const amanAvatar = amanRow.locator('.wx-avatar-link');
    await expect(amanAvatar).toBeVisible();

    // 1. 按住并移动超过 10px：不误触 @，不跳转资料页
    const pt = await centerOf(amanAvatar);
    await page.mouse.move(pt.x, pt.y);
    await page.mouse.down();
    await page.mouse.move(pt.x + 18, pt.y + 18, { steps: 6 });
    await page.waitForTimeout(550);
    await page.mouse.up();
    await expect(input).toHaveValue('');
    await expect(page.getByTestId('character-profile-stub')).toHaveCount(0);

    // 1b. 按住后触发列表滚动：立刻取消长按，不误触 @
    await page.mouse.move(pt.x, pt.y);
    await page.mouse.down();
    await page.evaluate(() => {
      document.querySelector('.virtual-list')?.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(550);
    await page.mouse.up();
    await expect(input).toHaveValue('');

    // 2. 长按对方头像 500ms：直接插入 @阿满 并聚焦输入框，不弹头像菜单
    await page.mouse.move(pt.x, pt.y);
    await page.mouse.down();
    await expect(input).toHaveValue('@阿满 ');
    await page.mouse.up();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(input).toBeFocused();

    // 3. 长按自己的头像：不插入 @
    const myRow = page.locator('.wx-msg-row.mine').filter({ hasText: '好呀，一会儿见' });
    const myPt = await centerOf(myRow.locator('.wx-avatar-link'));
    await page.mouse.move(myPt.x, myPt.y);
    await page.mouse.down();
    await page.waitForTimeout(560);
    await page.mouse.up();
    await expect(input).toHaveValue('@阿满 ');

    // 4. 长按已退群成员头像：不插入 @
    const formerRow = page.locator('.wx-msg-row').filter({ hasText: '我先退出群啦' });
    const formerPt = await centerOf(formerRow.locator('.wx-avatar-link'));
    await page.mouse.move(formerPt.x, formerPt.y);
    await page.mouse.down();
    await page.waitForTimeout(560);
    await page.mouse.up();
    await expect(input).toHaveValue('@阿满 ');
    // 关闭退群成员打开的资料菜单
    const cancelBtn = page.getByRole('button', { name: '取消', exact: true });
    if (await cancelBtn.isVisible()) await cancelBtn.click();

    // 5a. 保留鼠标右键菜单入口（拍一拍 / @阿满 / 查看资料）
    await page.mouse.click(pt.x, pt.y, { button: 'right' });
    await expect(page.getByRole('menuitem', { name: '拍一拍' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: '@阿满' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: '查看资料' })).toBeVisible();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: '拍一拍' })).toHaveCount(0);

    // 5b. 保留无障碍按钮菜单入口（键盘聚焦 + Enter）
    const a11yMenuBtn = amanRow.getByRole('button', { name: '阿满的头像菜单' });
    await a11yMenuBtn.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: '拍一拍' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: '@阿满' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: '查看资料' })).toBeVisible();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: '拍一拍' })).toHaveCount(0);

    // 5c. 保留头像键盘 Shift+F10 菜单入口
    await amanAvatar.focus();
    await page.keyboard.press('Shift+F10');
    await expect(page.getByRole('menuitem', { name: '拍一拍' })).toBeVisible();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: '拍一拍' })).toHaveCount(0);

    // 6. 保留双击头像拍一拍
    await page.mouse.click(pt.x, pt.y);
    await page.waitForTimeout(80);
    await page.mouse.click(pt.x, pt.y);
    await expect(page.locator('.wx-system').filter({ hasText: '你拍了拍阿满' })).toBeVisible();

    // 7. 保留单击头像进入资料页
    await page.waitForTimeout(400);
    const ptAfterNudge = await centerOf(amanAvatar);
    await page.mouse.click(ptAfterNudge.x, ptAfterNudge.y);
    await expect(page.getByTestId('character-profile-stub')).toContainText('阿满');
  });

  test('无权限（非 PRO+ 锁定群聊）长按头像不插入 @ 且菜单不提供 @', async ({ page }) => {
    await page.goto(fixture(`/chat/${CONV_GROUP}`, 'locked=1'));
    await expect(page.locator('.wx-group-locked')).toBeVisible();
    const amanRow = page.locator('.wx-msg-row').filter({ hasText: '今晚谁带点心？' });
    const pt = await centerOf(amanRow.locator('.wx-avatar-link'));
    await page.mouse.move(pt.x, pt.y);
    await page.mouse.down();
    await page.waitForTimeout(560);
    await page.mouse.up();
    // 菜单只有查看资料，没有 @阿满 和拍一拍
    await expect(page.getByRole('menuitem', { name: '查看资料' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: '@阿满' })).toHaveCount(0);
    await expect(page.getByRole('menuitem', { name: '拍一拍' })).toHaveCount(0);
  });

  test('群聊开启「角色自主聊天」先弹扣费说明，可取消，确认后才提交', async ({ page }) => {
    await page.goto(fixture(`/chat/${CONV_GROUP}/group`, 'selfChat=0'));
    const sw = page.getByRole('switch', { name: '角色自主聊天' });
    await expect(sw).toHaveAttribute('aria-checked', 'false');

    // 点开 -> 弹窗提示耗费积分，不发请求
    await sw.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('消耗你的积分');
    await expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(
      (await fixtureCalls(page)).filter(
        (c) => c.path.includes('companion-settings') && c.method === 'PATCH',
      ),
    ).toHaveLength(0);

    // 取消 -> 保持关闭，无请求
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(sw).toHaveAttribute('aria-checked', 'false');

    // 再点开 -> 确认开启 -> 发送 PATCH
    await sw.click();
    await page.getByRole('button', { name: '确认开启', exact: true }).click();
    await expect(sw).toHaveAttribute('aria-checked', 'true');
    const patches = (await fixtureCalls(page)).filter(
      (c) => c.path.includes('companion-settings') && c.method === 'PATCH',
    );
    expect(patches).toHaveLength(1);
    expect(patches[0]?.body).toEqual({ selfChatEnabled: true });

    // 关闭时不重复打扰
    await sw.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(sw).toHaveAttribute('aria-checked', 'false');
  });

  test('积分余额小数点清晰区分，不改金额含义', async ({ page }) => {
    await page.goto(fixture('/wallet', 'balance=1234.56'));
    const num = page.locator('.wallet-number');
    await expect(num).toHaveText('1,234.56');
    await expect(num.locator('.points-dot')).toHaveText('.');
    await expect(num.locator('.points-frac')).toHaveText('56');
    const styles = await num.evaluate((el) => {
      const intEl = el.querySelector('.points-int')!;
      const fracEl = el.querySelector('.points-frac')!;
      const dotEl = el.querySelector('.points-dot')!;
      return {
        intSize: parseFloat(getComputedStyle(intEl).fontSize),
        fracSize: parseFloat(getComputedStyle(fracEl).fontSize),
        dotPad: parseFloat(getComputedStyle(dotEl).paddingLeft),
      };
    });
    expect(styles.fracSize).toBeLessThan(styles.intSize);
    expect(styles.dotPad).toBeGreaterThan(0);

    // 整数保持精确原貌，不补 .00
    await page.goto(fixture('/wallet', 'balance=5000'));
    await expect(page.locator('.wallet-number')).toHaveText('5,000');
    await expect(page.locator('.wallet-number .points-dot')).toHaveCount(0);

    // 「我」和「服务」页余额同样清晰且含义不变
    await page.goto(fixture('/me', 'balance=98.5'));
    await expect(page.locator('.points-chip')).toHaveText('98.5 积分');
    await expect(page.locator('.points-chip .points-dot')).toHaveText('.');
  });
});

test.describe('需求 3：新的朋友记录左滑露出删除、无障碍路径、失败恢复、不删好友关系', () => {
  test('添加使用行内小按钮，点绿色区域上方的透明留白仍能进入对应资料页', async ({ page }) => {
    await page.goto(fixture('/contacts/new-friends'));
    const row = page.locator('.friend-row').filter({ hasText: '苏晴' });
    const add = row.getByRole('button', { name: '添加', exact: true });
    await expect(add).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const face = await centerOf(add.locator('span'));
    const target = await centerOf(add);
    expect(face.rect.width).toBeLessThanOrEqual(54);
    expect(face.rect.height).toBe(28);
    expect(face.y).toBeCloseTo((await centerOf(row)).y, 1);
    expect(target.rect.height).toBeGreaterThanOrEqual(44);
    expect(target.rect.y + 2).toBeLessThan(face.rect.y);
    await page.mouse.click(target.x, target.rect.y + 2);
    await expect(page.getByTestId('character-profile-stub')).toContainText('苏晴');
  });

  test('右向左滑露出删除按钮并仅删记录，不删好友；无障碍路径同样可用', async ({ page }) => {
    await page.goto(fixture('/contacts/new-friends'));
    const firstRow = page.locator('.new-friends-rows .swipe-host').first();
    await expect(firstRow).toContainText('阿满');
    const track = firstRow.locator('.swipe-track');
    const pt = await centerOf(track);

    // 鼠标右向左拖动露出删除按钮
    await page.mouse.move(pt.x + 80, pt.y);
    await page.mouse.down();
    await page.mouse.move(pt.x - 40, pt.y, { steps: 10 });
    await page.mouse.up();
    await expect(firstRow).toHaveClass(/swiped/);
    const delBtn = firstRow.locator('.swipe-actions button.delete');
    await expect(delBtn).toBeVisible();
    await delBtn.click();

    await expect(
      page.locator('.new-friends-rows .friend-row').filter({ hasText: '阿满' }),
    ).toHaveCount(0);
    const calls = await fixtureCalls(page);
    expect(calls.some((c) => c.path === '/api/v1/contacts/new-friends/:itemId')).toBe(true);
    // 绝不调用删除好友接口
    expect(calls.some((c) => c.path === '/api/v1/contacts/:characterId')).toBe(false);

    // 无障碍路径（不需滑动，直接聚焦激活）
    const a11yBtn = page.getByRole('button', { name: '删除 苏晴 的新朋友记录' });
    await a11yBtn.focus();
    await page.keyboard.press('Enter');
    await expect(
      page.locator('.new-friends-rows .friend-row').filter({ hasText: '苏晴' }),
    ).toHaveCount(0);
  });

  test('删除记录失败时完整恢复该行并提示错误', async ({ page }) => {
    await page.goto(fixture('/contacts/new-friends', 'failRemove=1'));
    const firstRow = page.locator('.new-friends-rows .swipe-host').first();
    await expect(firstRow).toContainText('阿满');
    const a11yBtn = page.getByRole('button', { name: '删除 阿满 的新朋友记录' });
    await a11yBtn.focus();
    await page.keyboard.press('Enter');

    await expect(page.getByRole('alert')).toContainText('暂时无法删除');
    await expect(
      page.locator('.new-friends-rows .friend-row').filter({ hasText: '阿满' }),
    ).toHaveCount(1);
    await expect(firstRow).not.toHaveClass(/swiped/);
  });
});

test.describe('需求 4：满 3 只宠物后直接去选送养腾位置，保留不可逆二次确认与回忆历史', () => {
  test('宠物总览满额展示入口，选送养经不可逆二次确认后腾出名额并保留回忆', async ({ page }) => {
    await page.goto(fixture('/services/pets'));
    await expect(page.getByText('已养满 3 只宠物')).toBeVisible();
    await page.getByRole('button', { name: '选择要送养的宠物' }).click();

    const picker = page.getByRole('dialog', { name: '选择宠物' });
    await expect(picker).toBeVisible();
    await picker.getByRole('button', { name: /团子/ }).click();

    // 不可逆二次确认
    const confirm = page.getByRole('dialog');
    await expect(confirm).toContainText('送养 团子？');
    await expect(confirm).toContainText('腾出 1 个在养名额');
    await expect(confirm).toContainText('不能再接回来');

    // 先取消 -> 不发送送养请求，回到选宠物面板
    await confirm.getByRole('button', { name: '取消', exact: true }).click();
    expect((await fixtureCalls(page)).some((c) => c.path.includes('send-away'))).toBe(false);
    await expect(page.getByRole('dialog', { name: '选择宠物' })).toBeVisible();

    // 确认送养 -> 释放名额，移入回忆，领养入口恢复
    await page
      .getByRole('dialog', { name: '选择宠物' })
      .getByRole('button', { name: /团子/ })
      .click();
    await page.getByRole('button', { name: '确认送养', exact: true }).click();
    await expect(page.getByText('在养 2 只（最多 3 只）')).toBeVisible();
    await expect(page.getByRole('link', { name: /和 TA 一起领养/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: '回忆' })).toBeVisible();
    await expect(page.locator('.pet-list a.muted').filter({ hasText: '团子' })).toBeVisible();
  });

  test('领养页满额可直接去选送养，送养后留在领养页并保留目标好友选择', async ({ page }) => {
    await page.goto(fixture(`/pets/adopt?characterId=${CHAR_4}`));
    await expect(page.getByText('已养满 3 只宠物')).toBeVisible();
    await page.getByRole('button', { name: '选择要送养的宠物' }).click();
    await page
      .getByRole('dialog', { name: '选择宠物' })
      .getByRole('button', { name: /年糕/ })
      .click();
    await page.getByRole('button', { name: '确认送养', exact: true }).click();

    await expect(
      page.getByRole('radiogroup', { name: '和谁一起养' }).getByRole('radio', { name: '苏晴' }),
    ).toHaveAttribute('aria-checked', 'true');
  });
});
