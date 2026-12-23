import { ContactsEndpoints, PetEndpoints, type PetDetail } from '@weiban/contracts';
import { setAdminVisibility as setPageVisibility } from './admin-visibility.js';
import { expect, test } from './fixtures.js';
import { loginUser } from './persona-ui.js';

test('窄屏大字下，八字宠物名、成长状态和三位数天数都不遮住入口箭头', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.addInitScript(() => localStorage.setItem('weiban:font-scale', '1.35'));
  await loginUser(page, 'browser_pet');
  await page.route(
    (url) => url.pathname === PetEndpoints.listPets.path,
    async (route) => {
      const response = await route.fetch();
      const { items } = PetEndpoints.listPets.response.parse(await response.json());
      await route.fulfill({
        response,
        json: {
          items: items.map((pet) => ({
            ...pet,
            name: '可爱的毛绒小团子',
            stage: 'adult',
            daysAdopted: 366,
          })),
        },
      });
    },
  );
  await page.goto('/services/pets');
  const info = page.locator('.pet-list-info').first();
  await expect(info).toContainText('可爱的毛绒小团子');
  await expect(info).toContainText('成年');
  await expect(info).toContainText('第 366 天');
  await page.evaluate(() => document.fonts.ready);
  for (const width of [320, 360, 375, 390]) {
    await page.setViewportSize({ width, height: 568 });
    const fits = await info.evaluate((el) => {
      const bounds = el.getBoundingClientRect();
      const arrow = el.nextElementSibling!.getBoundingClientRect();
      const lines = Array.from(el.querySelectorAll('.pet-list-name, .pet-list-owner'));
      return (
        lines.length === 2 &&
        arrow.left >= bounds.right &&
        arrow.right <= window.innerWidth &&
        lines.every(
          (line) =>
            line.getBoundingClientRect().right <= bounds.right + 1 &&
            line.scrollWidth <= line.clientWidth + 1,
        )
      );
    });
    expect(fits, `宽度 ${width}`).toBe(true);
  }
});

test('收到的宠物邀请能反复打开同一只宠物，不会自动照顾或写入卡片选择', async ({ page }) => {
  const contacts = page.waitForResponse(
    (res) => new URL(res.url()).pathname === ContactsEndpoints.list.path && res.ok(),
  );
  await loginUser(page, 'browser_pet');
  const { items } = ContactsEndpoints.list.response.parse(await (await contacts).json());
  const chat = `/chat/${items.find((contact) => contact.status === 'active')!.conversationId}`;
  const writes: string[] = [];
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      /\/(interactions|action)$/.test(new URL(request.url()).pathname)
    ) {
      writes.push(request.url());
    }
  });
  await page.goto(chat);
  const invitation = page.getByRole('link', { name: /要一起去看看团子吗/ });
  await expect(invitation).toBeVisible();
  const destination = await invitation.getAttribute('href');
  expect(destination).toMatch(/^\/pets\/[a-f\d-]{36}$/);
  for (let visit = 0; visit < 2; visit++) {
    await invitation.click();
    await expect(page).toHaveURL(destination!);
    await expect(page.getByRole('heading', { name: '团子', level: 1 })).toBeVisible();
    await page.goBack();
    await expect(invitation).toBeVisible();
  }
  expect(writes).toEqual([]);
});

test('从私聊打开宠物，照顾和找球会播放动画，回忆可以只读查看', async ({ page }) => {
  const contactsResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === ContactsEndpoints.list.path && response.ok(),
  );
  await loginUser(page, 'browser_avatar');
  const { items } = ContactsEndpoints.list.response.parse(await (await contactsResponse).json());
  const character = items.find((contact) => contact.status === 'active' && contact.conversationId);
  expect(character).toBeTruthy();

  const pet: PetDetail = {
    petId: 'a0000000-0000-4000-8000-000000000001',
    speciesId: 'a0000000-0000-4000-8000-000000000002',
    appearanceId: 'a0000000-0000-4000-8000-000000000003',
    characterId: character!.characterId,
    name: '团子',
    stage: 'junior',
    adoptedOn: '2026-09-05',
    daysAdopted: 31,
    intimacy: 12,
    todayCountedInteractions: 0,
    allowMomentsShare: true,
    status: 'active',
    sentAwayAt: null,
    image: {
      mediaId: '5e7a0000-0000-4000-8000-000000000112',
      url: new URL('/assets/old-ui/brand/icon.png', page.url()).href,
    },
    timeline: [],
  };
  const petApi = PetEndpoints.getPet.path.replace(':petId', pet.petId);
  const interactionApi = PetEndpoints.interact.path.replace(':petId', pet.petId);
  const interactions: string[] = [];
  let adopted = false;
  await page.route(
    (url) => url.pathname === PetEndpoints.listPets.path,
    (route) => route.fulfill({ json: { items: adopted ? [pet] : [] } }),
  );
  await page.route(`**${petApi}`, (route) => route.fulfill({ json: pet }));
  await page.route(`**${interactionApi}`, (route) => {
    const body = PetEndpoints.interact.body!.parse(route.request().postDataJSON());
    interactions.push(body.kind);
    return route.fulfill({
      json: {
        pet: {
          ...pet,
          intimacy: pet.intimacy + interactions.length,
          todayCountedInteractions: interactions.length,
        },
        intimacyAdded: 1,
      },
    });
  });

  const chatUrl = `/chat/${character!.conversationId}`;
  const openPetFromChat = async () => {
    await page.goto(chatUrl);
    await expect(page.getByRole('link', { name: '宠物', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '更多功能' }).click();
    const entry = page.getByRole('button', { name: '宠物', exact: true });
    await expect(entry).toBeInViewport();
    await entry.click();
  };

  await page.addInitScript(() => localStorage.setItem('weiban:pet-guide-seen', '1'));
  await openPetFromChat();
  await expect(page).toHaveURL(`/pets/adopt?characterId=${character!.characterId}`);
  await expect(
    page.getByRole('radiogroup', { name: '和谁一起养' }).getByRole('radio', { checked: true }),
  ).toBeVisible();

  adopted = true;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openPetFromChat();
  await expect(page).toHaveURL(`/pets/${pet.petId}`);
  await expect(page.getByRole('heading', { name: '团子', level: 1 })).toBeVisible();

  await page.clock.install();
  await page.goto('/services/pets');
  await expect(page.getByRole('heading', { name: '宠物', level: 1 })).toBeVisible();
  await expect(page.getByText('3D 宠物试养')).toHaveCount(0);
  await page.getByRole('link', { name: /团子/ }).click();
  await expect(page.getByRole('heading', { name: '团子', level: 1 })).toBeVisible();
  const room = page.getByRole('region', { name: '宠物' });
  const stage = room.locator('.pet-stage');
  const portrait = room.getByRole('button', { name: '叫团子' });
  await expect(stage).toHaveAttribute('data-action', 'idle');
  await expect(room.locator('.companion-art')).toHaveAttribute('data-stage', 'junior');
  await portrait.click();
  await expect(stage).toHaveAttribute('data-action', 'hello');
  await portrait.click();
  await expect(stage).toHaveAttribute('data-action', 'listen');
  await room.getByRole('button', { name: /小窝/ }).click();
  await expect(stage).toHaveAttribute('data-action', 'sleep');
  await portrait.click();
  await expect(stage).toHaveAttribute('data-action', 'stretch');

  const game = room.getByRole('region', { name: '找找小球' });
  await page.evaluate(() => {
    Math.random = () => 0;
  });
  await game.getByRole('button', { name: '一起找球' }).press('Enter');
  await expect(stage).toHaveAttribute('data-action', 'peek');
  await game.getByRole('button', { name: '花盆', exact: true }).click();
  await expect(game.getByRole('status')).toContainText('球在另一头');
  await expect(stage).toHaveAttribute('data-action', 'listen');
  await game.getByRole('button', { name: '玩具箱', exact: true }).click();
  await expect(game.getByRole('status')).toContainText('球就在隔壁');
  await game.getByRole('button', { name: '花垫', exact: true }).click();
  await expect(game.getByRole('status')).toContainText('花垫那里找到球啦');
  await expect(stage).toHaveAttribute('data-action', 'catch');
  await page.clock.fastForward(900);
  await expect(stage).toHaveAttribute('data-action', 'celebrate');
  await expect(portrait.locator('.companion-drawing')).toHaveCSS('animation-name', 'none');
  await game.getByRole('button', { name: '再藏一次' }).click();
  await game.getByRole('button', { name: '玩具箱', exact: true }).click();
  await expect(game.getByRole('status')).toContainText('玩具箱那里找到球啦');
  await expect(page.locator('.pet-intimacy')).toHaveText('亲密值 12');
  expect(interactions).toEqual([]);

  for (const [label, action, intimacy] of [
    ['喂食', 'eat', 13],
    ['玩耍', 'play', 14],
    ['摸摸', 'pat', 15],
  ] as const) {
    await room.getByRole('button', { name: label, exact: true }).click();
    await expect(stage).toHaveAttribute('data-action', action);
    await expect(page.locator('.pet-intimacy')).toHaveText(`亲密值 ${intimacy}`);
    await expect(stage.getByRole('status')).toHaveCount(0);
  }

  await page.evaluate(setPageVisibility, 'hidden');
  await page.clock.fastForward(20_000);
  await expect(stage).toHaveAttribute('data-action', 'idle');
  await page.evaluate(setPageVisibility, 'visible');
  await page.clock.fastForward(9_000);
  await expect(stage).toHaveAttribute('data-action', 'stretch');
  await page.clock.fastForward(2_050);
  await expect(stage).toHaveAttribute('data-action', 'idle');
  await page.clock.fastForward(9_000);
  await expect(stage).toHaveAttribute('data-action', 'groom');
  expect(interactions).toEqual(['feed', 'play', 'pat']);

  pet.status = 'sent_away';
  pet.sentAwayAt = '2026-10-06T12:00:00.000Z';
  await page.reload();
  await expect(page.getByText('回忆', { exact: true })).toBeVisible();
  await expect(game).toHaveCount(0);
  await expect(portrait).toHaveCount(0);
  await expect(room.locator('.companion-atlas')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '成长记录' })).toBeVisible();
  await expect(page.getByRole('button', { name: '相册' })).toBeVisible();
});
