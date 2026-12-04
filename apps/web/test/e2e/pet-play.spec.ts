import { ContactsEndpoints, PetEndpoints, type PetDetail } from '@weiban/contracts';
import { expect, test } from './fixtures.js';
import { loginUser } from './persona-ui.js';

test('在养宠物可以重复找球，已有互动和回忆页仍保留原来的行为', async ({ page }) => {
  const contactsResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === ContactsEndpoints.list.path && response.ok(),
  );
  await loginUser(page, 'browser_avatar');
  const { items } = ContactsEndpoints.list.response.parse(await (await contactsResponse).json());
  const character = items.find((contact) => contact.status === 'active');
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
      mediaId: 'a0000000-0000-4000-8000-000000000004',
      url: new URL('/assets/old-ui/brand/icon.png', page.url()).href,
    },
    timeline: [],
  };
  const petApi = PetEndpoints.getPet.path.replace(':petId', pet.petId);
  const interactionApi = PetEndpoints.interact.path.replace(':petId', pet.petId);
  let interactions = 0;
  await page.route(`**${PetEndpoints.listPets.path}`, (route) =>
    route.fulfill({ json: { items: [pet] } }),
  );
  await page.route(`**${petApi}`, (route) => route.fulfill({ json: pet }));
  await page.route(`**${interactionApi}`, (route) => {
    const body = PetEndpoints.interact.body!.parse(route.request().postDataJSON());
    expect(body.kind).toBe('feed');
    interactions++;
    return route.fulfill({
      json: { pet: { ...pet, intimacy: 13, todayCountedInteractions: 1 }, intimacyAdded: 1 },
    });
  });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/services/pets');
  await expect(page.getByRole('region', { name: '3D 宠物试养' })).toBeVisible();
  await page.getByRole('link', { name: /团子/ }).click();
  await expect(page.getByRole('heading', { name: '团子', level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: '3D 宠物试养' })).toBeVisible();
  const game = page.getByRole('region', { name: '找找小球' });
  await page.evaluate(() => {
    Math.random = () => 0;
  });
  await game.getByRole('button', { name: '一起找球' }).press('Enter');
  await game.getByRole('button', { name: '花盆', exact: true }).click();
  await expect(game.getByRole('status')).toContainText('跑向了另一头');
  await game.getByRole('button', { name: '玩具箱', exact: true }).click();
  await expect(game.getByRole('status')).toContainText('球就在隔壁');
  await game.getByRole('button', { name: '花垫', exact: true }).click();
  await expect(game.getByRole('status')).toContainText('叼着球跑回来了');
  await expect(page.locator('.pet-portrait')).toHaveCSS('animation-name', 'none');
  await game.getByRole('button', { name: '再藏一次' }).click();
  await game.getByRole('button', { name: '玩具箱', exact: true }).click();
  await expect(game.getByRole('status')).toContainText('玩具箱那里找到球啦');
  await expect(page.locator('.pet-intimacy')).toHaveText('亲密值 12');
  expect(interactions).toBe(0);

  await page.getByRole('button', { name: '喂食', exact: true }).click();
  await expect(page.locator('.pet-intimacy')).toHaveText('亲密值 13');
  expect(interactions).toBe(1);

  pet.status = 'sent_away';
  pet.sentAwayAt = '2026-10-06T12:00:00.000Z';
  await page.reload();
  await expect(page.getByText('回忆', { exact: true })).toBeVisible();
  await expect(game).toHaveCount(0);
  await expect(page.getByRole('region', { name: '3D 宠物试养' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '成长记录' })).toBeVisible();
  await expect(page.getByRole('button', { name: '相册' })).toBeVisible();
});
