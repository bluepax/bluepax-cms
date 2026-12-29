// The admin's own "are you sure" (docs/adr/0070): a dialog of the page, not of the browser.
import { expect, type Locator, type Page } from '@playwright/test';

export const confirmDialog = (page: Page): Locator => page.getByTestId('confirm');

/** Waits for the question, answers it, and gives back what it said. */
export async function answerConfirm(page: Page, yes = true): Promise<string> {
  const dialog = confirmDialog(page);
  await expect(dialog).toBeVisible();
  const text = (await dialog.locator('p').textContent()) ?? '';
  // "No" is the first button: it has the focus when the dialog opens.
  await (yes ? page.getByTestId('confirm-yes') : dialog.getByRole('button').first()).click();
  // The words leave the page with the dialog, once it has faded out.
  await expect(page.getByTestId('confirm-yes')).toHaveCount(0);
  return text;
}

/**
 * Goes ahead with every question of this page from now on, and notes what they said. Playwright
 * looks for one before each action and assertion on a locator, so a test that waits for anything
 * else after the click must use `answerConfirm`.
 */
export async function acceptConfirms(page: Page, seen: string[] = []): Promise<void> {
  const text = confirmDialog(page).locator('p');
  await page.addLocatorHandler(text, async () => {
    seen.push((await text.textContent()) ?? '');
    await page.getByTestId('confirm-yes').click();
    await expect(text).toHaveCount(0);
  });
}
