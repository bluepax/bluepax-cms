// The floating results of the admin (docs/adr/0067) in a browser: seen wherever the page is
// scrolled to, for how long they stay, and how they are closed. Leaves the instance as it was.
import { expect, test, type Page } from '@playwright/test';
import { answerConfirm } from './confirm.ts';
import { E2E } from './config.ts';
import { logIn } from './login.ts';
import { closeToasts, toast } from './toast.ts';

const toasts = (page: Page) => page.getByTestId('toast');
const country = (page: Page) => page.locator('form[action="?/save"]');
const save = (page: Page) => country(page).getByRole('button', { name: 'Save', exact: true });

/** Submits a form that the browser itself would hold back. */
async function refuse(page: Page) {
  await page.locator('input[name=clientId]').fill('not-a-client-id');
  await page.locator('input[name=clientSecret]').fill('not-a-secret');
  await page.getByRole('button', { name: 'Save client' }).click();
  await expect(toast(page)).toContainText('This is not a client ID');
}

test('a result shows in view at the bottom of a long page, and stays inside a narrow one', async ({
  page,
}) => {
  await logIn(page, E2E.admin);
  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 375, height: 700 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto('/insights/settings');
    const button = page.getByRole('button', { name: 'Save competitor terms' });
    await button.scrollIntoViewIfNeeded();
    await button.click();
    await expect(toast(page)).toContainText('Competitor terms saved');
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
    await expect(toasts(page)).toBeInViewport({ ratio: 1 });
    const box = (await toasts(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      viewport.width,
    );
    await closeToasts(page);
  }
});

test('a success leaves by itself, not while it is pointed at; three stack at most', async ({
  page,
}) => {
  await logIn(page, E2E.admin);
  await page.clock.install();
  await page.goto('/insights/settings');
  await save(page).click();
  await expect(toasts(page)).toHaveCount(1);
  await page.clock.runFor(4000);
  await expect(toasts(page)).toHaveCount(1);
  await toasts(page).hover();
  await page.clock.runFor(20_000);
  await expect(toasts(page)).toHaveCount(1);
  await page.mouse.move(0, 0);
  await page.clock.runFor(6000);
  await expect(toasts(page)).toHaveCount(0);

  // From here the clock stands still, so that none leaves while a slow machine gets to the end.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 60_000));
  // Those that were there are marked: the fourth leaves the number at three, and going on before
  // it shows would close an older one.
  const shown = page.locator('[data-testid="toast"]:not([data-older])');
  for (const count of [1, 2, 3, 3]) {
    await toasts(page).evaluateAll((all) => all.forEach((one) => (one.dataset.older = '')));
    await save(page).click();
    await expect(shown).toHaveCount(1);
    await expect(toasts(page)).toHaveCount(count);
  }
  // The key closes the newest one first.
  await page.keyboard.press('Escape');
  await expect(shown).toHaveCount(0);
  await expect(toasts(page)).toHaveCount(2);
});

test('a failure stays until it is closed, the next result or another page', async ({ page }) => {
  await logIn(page, E2E.admin);
  await page.clock.install();
  await page.goto('/insights/settings');
  test.skip(
    (await page.locator('input[name=clientId]').count()) === 0,
    'a Google client is stored',
  );
  const failures = page.locator('[data-toasts]').getByRole('alert').getByTestId('toast');
  await refuse(page);
  await page.clock.runFor(60_000);
  await expect(failures).toHaveCount(1);
  // The close button, by keyboard.
  await failures.getByRole('button', { name: 'Close message' }).focus();
  await page.keyboard.press('Enter');
  await expect(toasts(page)).toHaveCount(0);

  await refuse(page);
  await save(page).click();
  await expect(toast(page)).toHaveText('Saved.');
  await expect(failures).toHaveCount(0);
  await closeToasts(page);

  await refuse(page);
  await page.getByRole('link', { name: 'About' }).first().click();
  await expect(page).toHaveURL(/\/about$/);
  await expect(toasts(page)).toHaveCount(0);
});

test('the result of a redirect shows once: not again on the way back', async ({ page }) => {
  await logIn(page, E2E.admin);
  await page.goto('/seo/redirects/new');
  await page.locator('input[name=from]').fill('/toast-test');
  await page.locator('input[name=to]').fill('/');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(toast(page)).toHaveText('Redirect saved.');
  await closeToasts(page);
  await page.getByRole('link', { name: 'About' }).first().click();
  await expect(page).toHaveURL(/\/about$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/seo\/redirects\?saved/);
  await expect(page.getByRole('main').getByText('/toast-test')).toBeVisible();
  await expect(toasts(page)).toHaveCount(0);

  await page
    .getByRole('row', { name: /\/toast-test/ })
    .getByRole('button')
    .click();
  await answerConfirm(page);
  await expect(toast(page)).toHaveText('Redirect deleted.');
});

test('without JavaScript the result stands above the page', async ({ browser, page }) => {
  await logIn(page, E2E.admin);
  const context = await browser.newContext({
    javaScriptEnabled: false,
    storageState: await page.context().storageState(),
  });
  const plain = await context.newPage();
  await plain.goto(`${E2E.cms}/insights/settings`);
  await save(plain).click();
  await expect(toast(plain)).toHaveText('Saved.');
  await expect(plain.locator('[data-toasts]')).toHaveCSS('position', 'static');
  await expect(toasts(plain).getByRole('button')).toHaveCount(0);
  const above = (await toasts(plain).boundingBox())!;
  const title = (await plain.getByRole('heading', { level: 1 }).boundingBox())!;
  expect(above.y + above.height).toBeLessThanOrEqual(title.y);
  await context.close();
});
