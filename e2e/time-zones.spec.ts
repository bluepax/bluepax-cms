// End-to-end test of the time zones of the admin (chapter 5; docs/adr/0084), against the same
// instance as the earlier spec files. That the example frontend converts to the visitor's zone is
// in m1.spec.ts, where it runs. Leaves the account on automatic and nothing scheduled.
import { expect, test, type Page } from '@playwright/test';
import { answerConfirm } from './confirm.ts';
import { E2E } from './config.ts';
import { logIn } from './login.ts';
import { expectToast, expectToastWith } from './toast.ts';

/** What the clocks of a zone show for a time of day in UTC, today. */
function clock(time: string, timeZone: string): string {
  const at = new Date(`${new Date().toISOString().slice(0, 10)}T${time}:00Z`);
  return new Intl.DateTimeFormat('en-GB', { timeStyle: 'short', timeZone }).format(at);
}

async function choose(page: Page, timeZone: string) {
  await page.goto('/account');
  await page.locator('select[name=timeZone]').selectOption(timeZone);
  await page.locator('form[action="?/profile"]').getByRole('button', { name: 'Save' }).click();
  await expectToast(page, 'Saved.');
}

test('the admin shows times in the zone of the browser, or in the one the account chose', async ({
  browser,
}) => {
  const contexts = await Promise.all(
    ['Asia/Tokyo', 'America/New_York'].map((timezoneId) => browser.newContext({ timezoneId })),
  );
  const [tokyo, newYork] = (await Promise.all(contexts.map((c) => c.newPage()))) as [Page, Page];
  await logIn(tokyo, E2E.admin);
  await logIn(newYork, E2E.admin);
  const local = (page: Page) => page.getByTestId('backup-time-local');

  // Automatic: each browser has its own clock, next to the same time in UTC.
  await tokyo.goto('/settings/backups');
  const utc = await tokyo.locator('input[name=time]').inputValue();
  expect(utc).toMatch(/^\d\d:\d\d$/);
  await expect(local(tokyo)).toHaveText(`${clock(utc, 'Asia/Tokyo')} in Asia/Tokyo`);
  await newYork.goto('/settings/backups');
  await expect(local(newYork)).toHaveText(`${clock(utc, 'America/New_York')} in America/New_York`);
  // It follows what is typed.
  await tokyo.locator('input[name=time]').fill('19:00');
  await expect(local(tokyo)).toHaveText('04:00 in Asia/Tokyo');

  // The server knows the zone from the second page on: the HTML itself has it.
  const html = await (await tokyo.request.get('/settings/backups')).text();
  expect(html).toContain('Asia/Tokyo');

  // A zone the account chose holds in every browser.
  await tokyo.goto('/account');
  await expect(tokyo.locator('select[name=timeZone] option:checked')).toHaveText(
    'Automatic (follows the browser, now Asia/Tokyo)',
  );
  await choose(tokyo, 'Europe/Berlin');
  for (const page of [tokyo, newYork]) {
    await page.goto('/settings/backups');
    await expect(local(page)).toHaveText(`${clock(utc, 'Europe/Berlin')} in Europe/Berlin`);
  }

  await choose(tokyo, '');
  await newYork.goto('/settings/backups');
  await expect(local(newYork)).toContainText('in America/New_York');
  await Promise.all(contexts.map((c) => c.close()));
});

test('a publication is scheduled on the clock the form shows', async ({ browser }) => {
  const context = await browser.newContext({ timezoneId: 'Asia/Tokyo' });
  const page = await context.newPage();
  await logIn(page, E2E.admin);
  await page.goto('/pages/new');
  await page.locator('input[name=title]').fill('Tokyo morning');
  await page.locator('input[name=slug]').fill('tokyo-morning');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/pages\/[0-9a-f-]{36}/);
  const editor = page.url();

  // Nine in the morning in Tokyo, in three days.
  const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  await page.getByText('Schedule…').click();
  await expect(page.locator('input[name=scheduleZone]')).toHaveValue('Asia/Tokyo');
  await page.locator('input[name=scheduleAt]').fill(`${day}T09:00`);
  await page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await expect(page.getByText(/^Goes live at .*9:00.* \(Asia\/Tokyo\)/)).toBeVisible();

  // The same moment in London is midnight.
  const london = await browser.newContext({ timezoneId: 'UTC' });
  const other = await london.newPage();
  await logIn(other, E2E.admin);
  await other.goto(editor);
  await other.getByText('Reschedule…').click();
  await expect(other.locator('input[name=scheduleAt]')).toHaveValue(`${day}T00:00`);
  await other.getByRole('button', { name: 'Cancel schedule' }).click();
  await answerConfirm(other);
  await expectToastWith(other, 'The scheduled publication was cancelled.');
  await Promise.all([context.close(), london.close()]);
});

test('a scheduled time nobody changed stays in the hour that comes twice', async ({ browser }) => {
  // The night daylight saving ends in New York: the first Sunday of November, at least a month away.
  let year = new Date().getUTCFullYear();
  const sunday = () => {
    const first = new Date(Date.UTC(year, 10, 1)).getUTCDay();
    return new Date(Date.UTC(year, 10, 1 + ((7 - first) % 7)));
  };
  if (sunday().getTime() < Date.now() + 30 * 86_400_000) year += 1;
  const day = sunday().toISOString().slice(0, 10);

  const context = await browser.newContext({ timezoneId: 'UTC' });
  const page = await context.newPage();
  await logIn(page, E2E.admin);
  await page.goto('/pages/new');
  await page.locator('input[name=title]').fill('Twice half past one');
  await page.locator('input[name=slug]').fill('twice-half-past-one');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/pages\/[0-9a-f-]{36}/);
  const editor = page.url();
  await page.getByText('Schedule…').click();
  await page.locator('input[name=scheduleAt]').fill(`${day}T06:30`);
  await page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await expect(page.getByText(/^Goes live at .*6:30.* \(UTC\)/)).toBeVisible();

  // 06:30 in UTC is the second 01:30 in New York; sent again as it is, it stays the second.
  await choose(page, 'America/New_York');
  await page.goto(editor);
  await page.getByText('Reschedule…').click();
  await expect(page.locator('input[name=scheduleAt]')).toHaveValue(`${day}T01:30`);
  await page.getByRole('button', { name: 'Move to this time' }).click();
  await expectToastWith(page, 'Saved and scheduled for');
  await choose(page, 'UTC');
  await page.goto(editor);
  await page.getByText('Reschedule…').click();
  await expect(page.locator('input[name=scheduleAt]')).toHaveValue(`${day}T06:30`);

  await page.getByRole('button', { name: 'Cancel schedule' }).click();
  await answerConfirm(page);
  await expectToastWith(page, 'The scheduled publication was cancelled.');
  await choose(page, '');
  await context.close();
});

test('what is typed into a form stays when the browser reports its zone for the first time', async ({
  browser,
}) => {
  const context = await browser.newContext({ timezoneId: 'Asia/Tokyo' });
  const page = await context.newPage();
  await logIn(page, E2E.admin);
  // Data fetched again after the page is shown would arrive while the form is filled in.
  let fetched = 0;
  await page.route('**/__data.json*', async (route) => {
    fetched += 1;
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
  for (const [path, field] of [
    ['/settings', 'input[name=name]'],
    ['/seo/verification', 'input[name=google]'],
  ] as const) {
    await context.clearCookies({ name: 'bluepax_timezone' });
    await page.goto(path);
    await page.locator(field).fill('typed at once');
    await page.waitForTimeout(1_000);
    await expect(page.locator(field)).toHaveValue('typed at once');
  }
  expect(fetched).toBe(0);

  // The very first page is in the zone of the browser already.
  await context.clearCookies({ name: 'bluepax_timezone' });
  await page.goto('/settings/backups');
  await expect(page.getByTestId('backup-time-local')).toContainText('in Asia/Tokyo');
  expect(fetched).toBe(0);

  // The device moves to another zone while the page is open: the next link opens in it.
  await context.addCookies([
    { name: 'bluepax_timezone', value: encodeURIComponent('Europe/Berlin'), url: E2E.cms },
  ]);
  const opened = () => page.evaluate(() => performance.timeOrigin);
  const before = await opened();
  await page.locator('a[href="/account"]:visible').first().click();
  await expect(page).toHaveURL(`${E2E.cms}/account`);
  await expect(page.locator('select[name=timeZone] option:checked')).toHaveText(
    'Automatic (follows the browser, now Asia/Tokyo)',
  );
  const after = await opened();
  expect(after).not.toBe(before);
  // Once is enough: from then on links work as usual again.
  await page.locator('a[href="/posts"]:visible').first().click();
  await expect(page).toHaveURL(`${E2E.cms}/posts`);
  expect(await opened()).toBe(after);
  await context.close();
});

test('the answer to a form sent without the script is not asked for again', async ({ browser }) => {
  const context = await browser.newContext({ timezoneId: 'Asia/Tokyo' });
  const page = await context.newPage();
  await logIn(page, E2E.admin);
  const zone = (html: string) => /<html[^>]* data-time-zone="([^"]*)"/.exec(html)?.[1];
  const shown = await page.request.get('/settings');
  expect(zone(await shown.text())).toBe('browser');
  const answered = await page.request.post('/settings?/none', {
    form: {},
    headers: { origin: E2E.cms, accept: 'text/html' },
  });
  expect(zone(await answered.text())).toBe('');
  // Nobody is signed in on the login page: it only says what the zone is.
  const login = await (await browser.newContext()).newPage();
  await login.goto('/login');
  await expect(login.locator('html')).toHaveAttribute('data-time-zone', '');
  expect((await login.context().cookies()).map((c) => c.name)).toContain('bluepax_timezone');
  await Promise.all([context.close(), login.context().close()]);
});
