// The filters and page links below other content change what the list shows, not where the reader
// is: the page stays where it is scrolled to. `data-sveltekit-noscroll` stopped doing that with
// SvelteKit 3 and nothing said so. Leaves the instance as it was.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createPool } from '../packages/db/src/index.ts';
import { E2E } from './config.ts';
import { answerConfirm } from './confirm.ts';
import { logIn } from './login.ts';
import { expectToastWith } from './toast.ts';

async function query(text: string): Promise<void> {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_e2e`;
  const pool = createPool(url.toString(), 1);
  try {
    await pool.query(text);
  } finally {
    await pool.end();
  }
}

const scrollY = (page: Page) => page.evaluate(() => Math.round(window.scrollY));

/** Clicks with the element at the bottom of the window: nothing after it can move the page. */
async function clickInPlace(
  page: Page,
  target: Locator,
  url: string | RegExp,
  asks = false,
): Promise<void> {
  await target.evaluate((element) => element.scrollIntoView({ block: 'end' }));
  const before = await scrollY(page);
  expect(before).toBeGreaterThan(0);
  await target.click();
  if (asks) await answerConfirm(page);
  await expect(page).toHaveURL(url);
  // The router scrolls once the new page is on the screen.
  await page.evaluate(() => new Promise((done) => setTimeout(done, 300)));
  expect(await scrollY(page)).toBe(before);
}

test('filters and page links leave the page where it is', async ({ page }) => {
  const inquiries = page.locator('li[data-module="inquiries"]');
  // Low enough for the filters near the top of a page to need scrolling.
  await page.setViewportSize({ width: 1280, height: 120 });
  await logIn(page, E2E.admin);
  await page.goto('/settings/modules');
  const switchOn = inquiries.getByRole('button', { name: 'Switch on Inquiries' });
  const wasOff = (await switchOn.count()) > 0;
  if (wasOff) {
    await switchOn.click();
    await expect(inquiries.getByText('On', { exact: true })).toBeVisible();
  }
  await query(
    `insert into inquiry_webhook_deliveries (kind, webhook_name, template, status, failed_at)
     select 'test', 'keep-place', 'generic', 'failed', now() from generate_series(1, 120)`,
  );
  await query(
    `insert into notification_log (kind, recipient, locale, status, failed_at)
     select 'test', 'keep-place' || g || '@e2e.example.com', 'en', 'failed', now()
     from generate_series(1, 120) g`,
  );
  try {
    const link = (name: string) => page.locator('main').getByRole('link', { name, exact: true });

    await page.goto('/integration');
    await clickInPlace(page, link('All'), /\/integration\?deliveries=all$/);
    await clickInPlace(page, link('Failed only'), /\/integration\??$/);

    await page.goto('/settings/email');
    await clickInPlace(page, link('Failed only'), /\?mails=failed$/);
    await clickInPlace(page, link('Next'), /\?mails=failed&page=2$/);

    await page.goto('/inquiries/webhooks');
    await clickInPlace(page, link('Failed only'), /\?pushes=failed$/);
    await clickInPlace(page, link('Next'), /\?pushes=failed&page=2$/);
    // Sending again keeps the filter and the page of the list as well.
    await clickInPlace(
      page,
      page.getByRole('button', { name: 'Resend all failed pushes' }),
      /\?pushes=failed&page=2$/,
    );
    await expectToastWith(page, 'Pushes queued to be sent again: ');
    await expect(page).toHaveURL(/\?pushes=failed&page=2$/);

    await page.goto('/inquiries/stats');
    await clickInPlace(page, link('All time'), /\?days=all$/);

    await page.goto('/insights');
    await clickInPlace(page, page.locator('[data-range] a').last(), /\?days=\d+$/);
    await clickInPlace(
      page,
      page.locator('[data-gsc="search"] form').getByRole('button'),
      /\?days=\d+&country=/,
    );
  } finally {
    await query(`delete from inquiry_webhook_deliveries where webhook_name = 'keep-place'`);
    await query(`delete from notification_log where recipient like 'keep-place%'`);
    if (wasOff) {
      await page.goto('/settings/modules');
      await inquiries.getByRole('button', { name: 'Switch off Inquiries' }).click();
      await expect(inquiries.getByText('Off', { exact: true })).toBeVisible();
    }
  }
});

// A form is sent to `?/action`, which has nothing of the address the page was opened with.
test('sending a form keeps the filter and the folder of the page', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 300 });
  await logIn(page, E2E.admin);
  await query(
    `insert into redirects (from_path, status, source, updated_at)
     select '/keep-place/' || g, 410, 'manual', now() - g * interval '1 minute'
     from generate_series(1, 51) g`,
  );
  await query(`insert into media_folders (name) values ('Keep place')`);
  try {
    const rows = page.locator('main tbody tr');
    const filter = '/seo/redirects?q=keep-place&status=410';
    const remove = (from: string) =>
      rows
        .filter({ has: page.getByText(from, { exact: true }) })
        .getByRole('button', { name: 'Delete' });

    // The only entry of the last page: the list shows the page that is the last one now.
    await page.goto(`${filter}&page=2`);
    await expect(rows).toHaveCount(1);
    await remove('/keep-place/51').click();
    await answerConfirm(page);
    await expectToastWith(page, 'Redirect deleted.');
    await expect(rows).toHaveCount(50);
    await expect(page).toHaveURL(`${filter}&page=2`);

    await page.goto(filter);
    await clickInPlace(page, remove('/keep-place/25'), filter, true);
    await expectToastWith(page, 'Redirect deleted.');
    await expect(rows).toHaveCount(49);

    await page.locator('input[type=file]').setInputFiles({
      name: 'redirects.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('from,to,status\n/keep-place/imported,,410\n'),
    });
    await clickInPlace(page, page.getByRole('button', { name: 'Import', exact: true }), filter);
    await expectToastWith(page, 'Imported 1 rows');
    await expect(rows).toHaveCount(50);

    await page.setViewportSize({ width: 1280, height: 120 });
    await page.goto('/media');
    await page.getByRole('link', { name: 'Keep place', exact: true }).click();
    await expect(page).toHaveURL(/\/media\?folder=[0-9a-f-]{36}$/);
    const folder = page.url();
    const create = page.locator('form[action="?/createFolder"]');
    await create.getByLabel('Folder name').fill('Keep place inside');
    await clickInPlace(page, create.getByRole('button'), folder);
    await expect(page.getByRole('link', { name: 'Keep place inside', exact: true })).toBeVisible();
    const rename = page.locator('form[action="?/renameFolder"]');
    await rename.getByLabel('Folder name').fill('Keep place renamed');
    await clickInPlace(page, rename.getByRole('button'), folder);
    await expect(
      page.locator('main nav').getByRole('link', { name: 'Keep place renamed', exact: true }),
    ).toBeVisible();
    // Refused, as there is a folder in it.
    await clickInPlace(page, page.getByRole('button', { name: 'Delete this folder' }), folder);
    await expectToastWith(page, 'Only empty folders can be deleted.');
    await expect(page).toHaveURL(folder);

    // A refused form as well: this one was opened for an address of the 404 log.
    const opened = '/seo/redirects/new?from=%2Fkeep-place%2Flost';
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(opened);
    await page.locator('input[name=to]').fill('no address');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('input[name=to]')).toHaveAttribute('aria-invalid', 'true');
    await expect(page).toHaveURL(opened);
    await expect(page.locator('input[name=from]')).toHaveValue('/keep-place/lost');
  } finally {
    await query(`delete from redirects where from_path like '/keep-place/%'`);
    await query(`delete from media_folders where name = 'Keep place inside'`);
    await query(`delete from media_folders where name like 'Keep place%'`);
  }
});
