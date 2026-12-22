import { expect, test, type Page } from './fixtures.js';
import { loginUser } from './persona-ui.js';

const dots = (page: Page) => page.getByRole('button', { name: '赞和评论' });
const detail = '10000000-0000-4000-8000-000000000123';
const source = '20000000-0000-4000-8000-000000000987';
const post = {
  postId: detail,
  author: { kind: 'character', refId: source },
  text: '天气真好',
  images: [],
  link: null,
  visibility: null,
  likes: [],
  comments: [],
  likedByMe: false,
  createdAt: '2026-12-03T00:00:00Z',
};
test('已有好友和新编号均显示预设封面，重进不变，不用请求外部图片', async ({ page }) => {
  await loginUser(page, 'browser_avatar');
  await page.goto('/contacts');
  const link = page.locator('a[href^="/characters/"]').first();
  const hero = page.locator('.moments-cover.is-default .moments-cover-image img');
  const address = async () => {
    await expect(hero).toBeVisible();
    return hero.evaluate(async (el: HTMLImageElement) => {
      await el.decode();
      if (el.naturalWidth < 780 || new URL(el.src).origin !== location.origin)
        throw Error('not a valid local cover');
      return el.currentSrc;
    });
  };
  await page.goto((await link.getAttribute('href')) + '/moments');
  const first = await address();
  await page.reload();
  expect(await address()).toBe(first);
  await page.route('**/api/v1/moments/characters/*', (r) =>
    r.fulfill({ json: { items: [], nextCursor: null } }),
  );
  const images = new Set<string>();
  for (let i = 1; i <= 4; i++) {
    const id = '70000000-0000-4000-a000-' + String(i).padStart(12, '0');
    await page.goto('/characters/' + id + '/moments');
    images.add(await address());
  }
  expect(images.size).toBeGreaterThan(1);
});
test('真实发布与动态详情使用同一两点菜单，能赞、取消赞，评论丢回执重试仅留一条', async ({
  page,
}) => {
  await loginUser(page);
  await page.goto('/moments/new');
  await expect(page.getByText('所有好友可见')).toBeVisible();
  const content = '今天拍了一张云的照片' + Math.floor(performance.now());
  await page.getByLabel('这一刻的想法').fill(content);
  const created = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/moments/posts'),
  );
  await page.getByRole('button', { name: '发表', exact: true }).click();
  const initial = await created;
  expect(initial.ok()).toBe(true);
  const { postId } = await initial.json();
  const card = page.locator('.moment-card').filter({ hasText: content });
  await expect(card).toBeVisible();
  await card.locator('.moment-dots').click();
  await card.getByRole('menuitem', { name: '赞', exact: true }).click();
  await expect(card.locator('.moment-likes .moment-heart')).toBeVisible();
  await card.locator('.moment-meta a').first().click();
  await expect(page).toHaveURL(new RegExp('/moments/posts/' + postId + '$'));
  await expect(page.locator('.moment-detail-actions')).toHaveCount(0);
  await dots(page).click();
  await page.getByRole('menuitem', { name: '取消', exact: true }).click();
  await expect(card.locator('.moment-likes')).toHaveCount(0);
  const ids: string[] = [];
  await page.route('**/api/v1/moments/posts/' + postId + '/comments', async (r) => {
    ids.push(r.request().postDataJSON().clientRequestId);
    const res = await r.fetch();
    if (ids.length === 1) {
      expect(res.ok()).toBeTruthy();
      return r.abort();
    }
    return r.fulfill({ response: res });
  });
  await dots(page).click();
  await page.getByRole('menuitem', { name: '评论' }).click();
  const input = page.getByRole('textbox', { name: '评论', exact: true });
  await input.fill('留个纪念');
  const send = page.getByRole('button', { name: '发送', exact: true });
  await send.click();
  await expect(page.locator('.moment-comment-bar [role=alert]')).toBeVisible();
  await expect(input).toHaveValue('留个纪念');
  await send.click();
  await expect(input).toHaveCount(0);
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  await page.reload();
  await expect(page.locator('.moment-comment').filter({ hasText: '留个纪念' })).toHaveCount(1);
});
test('编辑评论时刷新保留草稿，删除后在途旧详情不能让帖子回来', async ({ page }) => {
  let reads = 0,
    release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const update = (deleted: boolean) =>
    page.evaluate(
      ({ postId, deleted }) => {
        window.dispatchEvent(
          new CustomEvent('weiban:update', {
            detail: { type: 'moments.post_changed', data: { postId, deleted } },
          }),
        );
      },
      { postId: detail, deleted },
    );
  await page.route('**/api/v1/moments/posts/' + detail, async (r) => {
    reads++;
    if (reads === 3) await gate;
    await r.fulfill({ json: { ...post, text: reads === 1 ? post.text : '更新后的动态' } });
  });
  await loginUser(page);
  await page.goto('/moments/posts/' + detail);
  await dots(page).click();
  await page.getByRole('menuitem', { name: '评论' }).click();
  const input = page.getByRole('textbox', { name: '评论', exact: true });
  await input.fill('这句还没写完');
  await update(false);
  await expect(page.getByText('更新后的动态')).toBeVisible();
  await expect(input).toHaveValue('这句还没写完');
  try {
    await update(false);
    await expect.poll(() => reads).toBe(3);
    await update(true);
    await expect(page.getByText('该动态已删除')).toBeVisible();
  } finally {
    release();
  }
  await expect(page.getByText('更新后的动态')).toHaveCount(0);
  await expect(dots(page)).toHaveCount(0);
});
test('窄屏点击别处收起菜单，键盘可开关并返焦，退出部分可见不会提交', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.route('**/api/v1/moments/posts/' + detail, (r) => r.fulfill({ json: post }));
  await loginUser(page);
  await page.goto('/moments/posts/' + detail);
  await dots(page).press('Enter');
  const like = page.getByRole('menuitem', { name: '赞', exact: true });
  await expect(like).toBeFocused();
  await expect(like).toBeInViewport({ ratio: 0.98 });
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('menuitem', { name: '评论' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dots(page)).toBeFocused();
  await dots(page).click();
  await page.getByText(post.text).click();
  await expect(like).toHaveCount(0);
  await page.goto('/moments/new');
  await page.getByLabel('这一刻的想法').fill('只分享给朋友');
  await page.getByText('部分可见', { exact: true }).click();
  await expect(page.getByText('选中的好友可见')).toBeVisible();
  await expect(page.getByRole('button', { name: '发表', exact: true })).toBeDisabled();
  await expect(page.getByText(/看不到的角色/)).toHaveCount(0);
});
