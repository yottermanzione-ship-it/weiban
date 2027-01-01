import { test, expect } from '@playwright/test';
const id = '0199f0a0-0000-7000-8000-000000009012';
const dm = '0199f0a0-0000-7000-8000-000000009112';
const route = (url: string, extra = '') =>
  '/test/browser-fixtures/ui-direct-1229.html?route=' + encodeURIComponent(url) + extra;
for (const narrow of [false, true]) {
  test.describe(narrow ? '窄屏大字' : '手机标准字', () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width: narrow ? 320 : 390, height: 780 });
    });
    const open = (url: string) => route(url, narrow ? '&scheme=dark&scale=1.35' : '');
    test('三个生态开关缺一个可以看见原因，切换日常、旁白，重置预览明确保留范围', async ({
      page,
    }) => {
      await page.goto(open('/chat/' + dm + '/settings'));
      const actions = page.getByRole('switch', { name: '动作旁白' });
      await actions.click();
      await expect(actions).toHaveAttribute('aria-checked', 'true');
      const life = page.getByRole('switch', { name: 'TA 的日常' });
      await expect(life).toHaveAttribute('aria-checked', 'true');
      await life.click();
      await expect(page.getByText('TA 的日常已关闭')).toBeVisible();
      await life.click();
      await expect(page.getByText('已开启，按角色节奏发布')).toBeVisible();
      await page.getByRole('button', { name: '重置角色', exact: true }).click();
      const first = page.getByRole('dialog', { name: '重置角色？' });
      await first.getByRole('checkbox').check();
      await expect(first).toContainText('自定义音色');
      await first.getByRole('button', { name: '继续' }).click();
      const last = page.getByRole('dialog', { name: '再次确认重置' });
      await expect(last).toContainText('保留自定义人设');
      await last.getByRole('button', { name: '取消' }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    });
    test('短屏重置可读完整后果，勾选框与说明并排，按钮和警告不用滚动', async ({ page }) => {
      await page.setViewportSize({ width: narrow ? 320 : 390, height: narrow ? 480 : 568 });
      await page.goto(open('/chat/' + dm + '/settings'));
      await page.getByRole('button', { name: '重置角色', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '重置角色？' });
      const next = dialog.getByRole('button', { name: '继续' });
      const warning = dialog.getByText('清除的内容无法恢复');
      await expect(next).toBeInViewport({ ratio: 1 });
      await expect(warning).toBeInViewport({ ratio: 1 });
      await expect(dialog).toContainText('宠物相册和养成数据');
      const contents = dialog.locator('.dialog-body');
      await contents.evaluate((x) => (x.scrollTop = x.scrollHeight));
      await expect(dialog.getByText('角色生态需重新开启。')).toBeInViewport();
      await expect(next).toBeInViewport({ ratio: 1 });
      await dialog.getByText('保留自定义人设').click();
      const check = dialog.getByRole('checkbox');
      await expect(check).toBeChecked();
      const boxes = await check.evaluate((box) => {
        const a = box.getBoundingClientRect(),
          b = box.nextElementSibling!.getBoundingClientRect();
        const tick = getComputedStyle(box, '::after');
        return {
          dy: Math.abs(a.top + a.height / 2 - b.top - b.height / 2),
          horizontal: a.right <= b.left,
          contained: parseFloat(tick.width) < a.width && parseFloat(tick.height) < a.height,
          fits:
            box.closest('.dialog-body')!.scrollWidth <= box.closest('.dialog-body')!.clientWidth,
        };
      });
      expect(boxes.dy).toBeLessThan(1);
      expect([boxes.horizontal, boxes.contained, boxes.fits]).toEqual([true, true, true]);
      await expect(dialog).not.toContainText('宠物相册和养成数据');
      await expect(next).toBeInViewport({ ratio: 1 });
    });
    test('生效作品与活动区分预告，问 TA 只预填问题', async ({ page }) => {
      await page.goto(open('/characters/' + id + '/timeline'));
      const section = page.getByRole('region', { name: '作品与公开活动' });
      await expect(section.locator('article')).toHaveCount(3);
      await expect(section).toContainText('公开活动 · 预告');
      await expect(section).toContainText('作品 · 已发布');
      await section.getByRole('button', { name: /查看全部/ }).click();
      await expect(section.locator('article')).toHaveCount(4);
      await expect(page.getByText(/穿过冬日的风/)).toHaveCount(1);
      await expect(section.getByRole('link').first()).toHaveAttribute('rel', 'noreferrer noopener');
      await section.getByRole('button', { name: '问问 TA' }).first().click();
      await expect(page.getByLabel('消息', { exact: true })).toHaveValue(/想听你聊聊这次公开活动/);
    });
    test('改期及撤回后回到动态页，不重复展示旧活动或串改其他作品', async ({ page }) => {
      await page.goto(open('/characters/' + id + '/timeline') + '&demoUpdate=moved');
      const list = page.getByRole('region', { name: '作品与公开活动' });
      await expect(list).toContainText('2027.01.09');
      await expect(page.getByText(/雨中的信/)).toHaveCount(1);
      await expect(list).not.toContainText('2027.01.02');
      await page.goto(open('/characters/' + id + '/timeline') + '&demoUpdate=withdrawn');
      await expect(list).toContainText('穿过冬日的风');
      await expect(page.getByText(/雨中的信/)).toHaveCount(0);
    });
    test('我们的记忆和瞬间呈现本人名字，旧话引用和私人动态可浏览', async ({ page }) => {
      await page.goto(open('/characters/' + id + '/memories'));
      await expect(page.locator('.memory-entry-content').first()).toContainText('小满喜欢');
      await page.locator('.memory-entry').first().click();
      await expect(page.getByLabel('记忆内容')).toHaveValue(/小满喜欢/);
      await page.goto(open('/characters/' + id + '/cards?view=moments'));
      await expect(page.locator('.moments-line')).toContainText('和小满约好');
      await expect(page.locator('.moments-line')).not.toContainText('用户');
      await page.goto(open('/chat/' + dm));
      await page.getByRole('button', { name: /定位引用消息/ }).click();
      await expect(page.locator('.wx-quote-inline')).toContainText('小满');
      await page.goto(open('/moments'));
      await expect(page.getByText(/仅你可见/)).toBeVisible();
      await expect(page.getByText(/那碗面得加个煎蛋/)).toBeVisible();
    });
    test('好感列表可看到实际六档分数和单次进度', async ({ page }) => {
      await page.goto(open('/services/familiarity'));
      await page.locator('.overview-guide summary').click();
      await expect(page.locator('.level-list li')).toHaveCount(6);
      await expect(page.locator('.level-list li').last()).toContainText('2800 点');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    });
  });
}
