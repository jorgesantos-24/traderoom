import type { Page } from '@playwright/test';

/**
 * The deposit bonus popup opens every time the platform loads. Specs that are not about it close
 * it ("Agora não") whenever it stands in front of what they click, like a client would.
 */
export async function dismissBonusPopup(page: Page): Promise<void> {
  const popup = page.getByRole('dialog', { name: 'Bônus de depósito' });
  await page.addLocatorHandler(popup, async () => {
    await popup.getByRole('button', { name: 'Agora não' }).click();
  });
}
