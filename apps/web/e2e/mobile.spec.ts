import { existsSync } from 'node:fs';
import { devices, expect, test } from '@playwright/test';
import pg from 'pg';
import { dismissBonusPopup } from './popup';
import { resetAuthRateLimits } from './rate-limits';

const ENV_FILE = new URL('../../../.env', import.meta.url);
if (!process.env.DATABASE_URL && existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const PASSWORD = 'e2e-senha-forte-123';
const email = `e2e-mobile-${Date.now()}@traderoom.test`;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const { defaultBrowserType: _b, ...iphoneSE } = devices['iPhone SE'];

test.use(iphoneSE);
test.beforeAll(resetAuthRateLimits);
test.afterAll(async () => {
  const { rows } = await pool.query<{ id: string }>('select id from users where email = $1', [email]);
  const id = rows[0]?.id;
  if (id) {
    await pool.query('delete from ledger where user_id = $1', [id]);
    await pool.query('delete from user_boosters where user_id = $1', [id]);
    await pool.query('delete from users where id = $1', [id]);
  }
  await pool.end();
});

test('phone: bottom bar reaches booster, invite, VIP and every page without sideways scrolling', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/register');
  await page.getByLabel('Nome').fill('Mobile E2E');
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Senha', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Confirmar senha').fill(PASSWORD);
  await page.getByRole('button', { name: 'Criar conta' }).click();
  await expect(page).toHaveURL(/\/login\?registered=1$/);
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Senha', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(/\/traderoom/);
  await expect(page.getByRole('dialog', { name: 'Bônus de depósito' })).toBeVisible();
  await dismissBonusPopup(page);

  const bar = page.getByRole('navigation', { name: 'Principal (celular)' });
  const noSideways = async () =>
    expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await noSideways();

  // The balance menu stays inside the screen.
  await page.getByTestId('account-switcher').click();
  const menu = page.getByRole('menu', { name: 'Contas' });
  const box = await menu.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 375).toBe(true);
  await page.getByTestId('account-real').click();

  // Booster drawer: the free one turns the tab into "Ativo".
  await bar.getByRole('button', { name: 'Booster' }).click();
  const boosters = page.getByRole('dialog', { name: 'Booster' });
  await boosters.getByRole('button', { name: 'Ativar grátis' }).click();
  await expect(boosters.getByText('Booster ativo! 90%')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bar.getByRole('button', { name: 'Ativo' })).toBeVisible();
  await expect(page.getByTitle('Booster Boas-vindas ativo')).toContainText('90');

  // "Mais": invite and VIP open their windows; the pages open and fit.
  await bar.getByRole('button', { name: 'Mais' }).click();
  await page.getByRole('button', { name: /Indique e ganhe/ }).click();
  await expect(page.getByRole('dialog', { name: 'Indique e Ganhe' })).toBeVisible();
  await page.keyboard.press('Escape');
  await bar.getByRole('button', { name: 'Mais' }).click();
  await page.getByRole('button', { name: /Nível VIP/ }).click();
  await expect(page.getByRole('dialog', { name: 'Nível VIP' })).toBeVisible();
  await page.keyboard.press('Escape');
  for (const [item, url] of [
    [/Meu desempenho/, /\/analises$/],
    [/Verificação de conta/, /\/verification$/],
  ] as const) {
    await bar.getByRole('button', { name: 'Mais' }).click();
    await page.getByRole('button', { name: item }).click();
    await expect(page).toHaveURL(url);
    await noSideways();
  }
  await bar.getByRole('link', { name: 'Carteira' }).click();
  await expect(page).toHaveURL(/\/wallet$/);
  await expect(page.getByText('Saldo total')).toBeVisible();
  await noSideways();
});
