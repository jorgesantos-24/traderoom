import { existsSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { resetAuthRateLimits } from './rate-limits';

const ENV_FILE = new URL('../../../.env', import.meta.url);
if (!process.env.DATABASE_URL && existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const PASSWORD = 'e2e-senha-forte-123';
const email = `e2e-promos-${Date.now()}@traderoom.test`;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });

async function userId(): Promise<string> {
  const { rows } = await pool.query<{ id: string }>('select id from users where email = $1', [email]);
  if (!rows[0]) throw new Error(`no user ${email}`);
  return rows[0].id;
}

async function cleanup(): Promise<void> {
  const { rows } = await pool.query<{ id: string }>('select id from users where email = $1', [email]);
  const id = rows[0]?.id;
  if (!id) return;
  await pool.query('delete from ledger where user_id = $1', [id]);
  await pool.query('delete from orders where user_id = $1', [id]);
  await pool.query('delete from user_boosters where user_id = $1', [id]);
  await pool.query('delete from users where id = $1', [id]);
}

async function signUpAndIn(page: Page): Promise<void> {
  await page.goto('/register');
  await page.getByLabel('Nome').fill('Promo E2E');
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Senha', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Confirmar senha').fill(PASSWORD);
  await page.getByRole('button', { name: 'Criar conta' }).click();
  await expect(page).toHaveURL(/\/login\?registered=1$/);
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Senha', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(/\/traderoom/);
}

test.beforeAll(resetAuthRateLimits);

test.afterAll(async () => {
  await cleanup();
  await pool.end();
});

test('bonus popup → coupon deposit, booster → boosted payout, wallet page', async ({ page }) => {
  test.setTimeout(180_000);
  await signUpAndIn(page);

  // The deposit bonus popup opens on entering, with the four offers up to 500%.
  const popup = page.getByRole('dialog', { name: 'Bônus de depósito' });
  await expect(popup).toBeVisible();
  await expect(popup.getByText('500%').first()).toBeVisible();
  for (const pct of ['+100%', '+200%', '+300%', '+500%']) await expect(popup.getByText(pct, { exact: true })).toBeVisible();
  await expect(popup.getByText('120x o bônus')).toBeVisible();
  await expect(popup.getByText('60x o bônus')).toBeVisible();

  // Picking one opens the Pix deposit (off in development: it says so).
  await popup.getByRole('button', { name: 'Quero esse' }).first().click();
  const deposit = page.getByRole('dialog', { name: 'Depositar via Pix' });
  await expect(deposit).toBeVisible();
  await deposit.getByRole('button', { name: /Fechar|Cancelar/ }).first().click();
  await expect(deposit).toBeHidden();

  // It comes back every time the platform is opened.
  await page.reload();
  await expect(page.getByRole('dialog', { name: 'Bônus de depósito' })).toBeVisible();
  await page.getByRole('button', { name: 'Agora não' }).click();

  // Booster: the free welcome one raises the payout to 90% on the real account.
  await page.getByRole('button', { name: 'Booster' }).click();
  const panel = page.getByRole('complementary', { name: 'Booster' });
  await expect(panel.getByText('O que são Boosters?')).toBeVisible();
  await panel.getByRole('button', { name: 'Ativar grátis' }).click();
  // New clients start on demo, where the payout stays the asset's: boosters count on the real account.
  await expect(panel.getByText('Booster ativo! 90%')).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Já utilizado' })).toBeDisabled();
  await expect(panel.getByRole('button', { name: 'Aguarde o booster ativo expirar' }).first()).toBeDisabled();
  await expect(page.getByTitle('Booster Boas-vindas ativo')).toHaveCount(0);
  await page.getByTestId('account-switcher').click();
  await page.getByTestId('account-real').click();
  await expect(page.getByTestId('account-kind')).toHaveText('Real');
  await expect(page.getByTitle('Booster Boas-vindas ativo')).toContainText('90');
  const { rows } = await pool.query<{ n: string }>(`select count(*) as n from user_boosters where user_id = $1 and ends_at > now()`, [
    await userId(),
  ]);
  expect(rows[0]?.n).toBe('1');

  // A paid booster is refused while one runs (server side too).
  const refused = await page.evaluate(async () => {
    const csrf = await fetch('/api/auth/csrf').then((r) => r.json() as Promise<{ csrfToken: string }>);
    const list = await fetch('/api/boosters').then((r) => r.json() as Promise<{ boosters: { id: number; name: string }[] }>);
    const bronze = list.boosters.find((b) => b.name === 'Bronze');
    const r = await fetch(`/api/boosters/${bronze?.id}/buy`, {
      method: 'POST',
      headers: { 'x-csrf-token': csrf.csrfToken },
    });
    return r.status;
  });
  expect(refused).toBe(409);

  // Wallet page: total, real and bonus, and the bonus section.
  await page.getByRole('link', { name: 'Carteira' }).first().click();
  await expect(page).toHaveURL(/\/wallet$/);
  await expect(page.getByRole('heading', { name: 'Carteira' })).toBeVisible();
  await expect(page.getByText('Saldo total')).toBeVisible();
  await expect(page.getByText('Carteira bônus', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Bônus' })).toBeVisible();
  await expect(page.getByText('Você não possui bônus ativo')).toBeVisible();
});
