// Signing in for the end-to-end tests. The login form allows 20 attempts per address in
// 10 minutes, so each account's session cookie is kept and reused by every spec file (they run
// in one worker).
import { expect, type Cookie, type Page } from '@playwright/test';
import { E2E } from './config.ts';

const sessions = new Map<string, Cookie[]>();

/** Signs in, with the account's earlier session while the server still accepts it. */
export async function logIn(
  page: Page,
  account: { email: string; password: string },
): Promise<void> {
  const saved = sessions.get(account.email);
  if (saved) {
    await page.context().addCookies(saved);
    await page.goto('/');
    if (page.url() === `${E2E.cms}/`) return;
    await page.context().clearCookies();
  }
  await page.goto('/login');
  await page.locator('input[name=email]').fill(account.email);
  await page.locator('input[name=password]').fill(account.password);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page).toHaveURL(`${E2E.cms}/`);
  const cookies = await page.context().cookies(E2E.cms);
  sessions.set(
    account.email,
    cookies.filter((c) => c.name === 'bluepax_session'),
  );
}
