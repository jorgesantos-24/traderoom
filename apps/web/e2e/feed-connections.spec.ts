import { existsSync } from 'node:fs';
import { WS_MAX_CONNECTIONS_PER_USER } from '@traderoom/shared';
import { chromium, expect, test } from '@playwright/test';
import pg from 'pg';
import { resetAuthRateLimits } from './rate-limits';

const ENV_FILE = new URL('../../../.env', import.meta.url);
if (!process.env.DATABASE_URL && existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const PASSWORD = 'e2e-senha-forte-123';
const email = `e2e-feed-${Date.now()}@traderoom.test`;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });

test.beforeAll(resetAuthRateLimits);

test.afterAll(async () => {
  await pool.query('delete from ledger where user_id in (select id from users where email = $1)', [email]);
  await pool.query('delete from users where email = $1', [email]);
  await pool.end();
});

test('pages kept in the back/forward cache do not hold price connections', async ({ baseURL }) => {
  // Playwright turns this cache off by default, but real browsers use it.
  const browser = await chromium.launch({ channel: 'chrome', ignoreDefaultArgs: ['--disable-back-forward-cache'] });
  try {
    const page = await (await browser.newContext({ baseURL, locale: 'pt-BR' })).newPage();
    await page.goto('/register');
    await page.getByLabel('Nome').fill('Teste E2E');
    await page.getByLabel('E-mail').fill(email);
    await page.getByLabel('Senha', { exact: true }).fill(PASSWORD);
    await page.getByLabel('Confirmar senha').fill(PASSWORD);
    await page.getByRole('button', { name: 'Criar conta' }).click();
    await expect(page).toHaveURL(/\/login\?registered=1$/);
    await page.getByLabel('E-mail').fill(email);
    await page.getByLabel('Senha', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: 'Entrar' }).click();
    await expect(page).toHaveURL(/\/traderoom$/);

    const price = page.getByTestId('panel-price');
    await expect(price).toHaveText(/\d/, { timeout: 30_000 });

    // Each full page load puts the page before it in the cache, with its socket already open.
    for (let i = 0; i <= WS_MAX_CONNECTIONS_PER_USER; i++) {
      await page.goto(i % 2 === 0 ? '/wallet' : '/analises');
      // Time for its socket to open: no page shows the connection itself.
      await page.waitForTimeout(1500);
    }
    await page.goto('/traderoom');
    await expect(price).toHaveText(/\d/, { timeout: 8000 });

    // Going back to a kept page loads it again, with prices.
    await page.evaluate(() => Object.assign(window, { keptPage: true }));
    await page.goto('/wallet');
    await expect(page.getByRole('heading', { name: 'Carteira' })).toBeVisible();
    await page.goBack({ waitUntil: 'commit' });
    await expect.poll(() => page.evaluate(() => 'keptPage' in window).catch(() => true)).toBe(false);
    await expect(price).toHaveText(/\d/, { timeout: 8000 });
  } finally {
    await browser.close();
  }
});
