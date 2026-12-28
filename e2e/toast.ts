// The admin's floating results (docs/adr/0067). A success leaves by itself after five seconds and
// up to three pile up, so a test must not take an older message for the one it waits for:
// `expectToast` waits for the newest and then closes everything that is on the screen.
import { expect, type Locator, type Page } from '@playwright/test';

/** The text of the newest message. */
export const toast = (page: Page): Locator => page.getByTestId('toast-text').first();

/** Waits for a result with this whole text, and closes it. */
export async function expectToast(page: Page, text: string | RegExp): Promise<void> {
  await expect(toast(page)).toHaveText(text);
  await closeToasts(page);
}

/** Waits for a result that contains all of these, and closes it. */
export async function expectToastWith(page: Page, ...parts: (string | RegExp)[]): Promise<void> {
  for (const part of parts) await expect(toast(page)).toContainText(part);
  await closeToasts(page);
}

/** Closes every message, the way a person at the keyboard does. */
export async function closeToasts(page: Page): Promise<void> {
  await expect(async () => {
    if ((await page.getByTestId('toast').count()) > 0) await page.keyboard.press('Escape');
    await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 100 });
  }).toPass({ intervals: [10] });
}
