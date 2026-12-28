// End-to-end test of the admin home (chapter 5, "仪表盘"; docs/adr/0050): the admin and the
// editor see different home pages — reminders go to whoever can fix them — and a number on a
// card equals the list it links to. Runs last, on the blog-preset instance the earlier specs
// filled (published home page and post, inquiries on).
import { expect, test, type Page } from '@playwright/test';
import { createPool } from '../packages/db/src/index.ts';
import { E2E } from './config.ts';
import { logIn } from './login.ts';

/** Statements on the instance's own database. */
async function query<T = Record<string, unknown>>(text: string, values: unknown[] = []) {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_e2e`;
  const pool = createPool(url.toString(), 1);
  try {
    return (await pool.query(text, values)).rows as T[];
  } finally {
    await pool.end();
  }
}

const cards = (page: Page) =>
  page.locator('[data-card]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-card')));

test('the admin and the editor see different home pages, with numbers that match the lists', async ({
  page,
}) => {
  page.setDefaultTimeout(15_000);
  // A push that failed a minute ago, to an address only admins manage.
  const [inquiry] = await query<{ id: string }>(
    `select id from inquiries where status <> 'spam' order by created_at desc limit 1`,
  );
  expect(inquiry, 'the earlier specs leave inquiries').toBeDefined();
  const [hook] = await query<{ id: string }>(
    `insert into inquiry_webhooks (name, template, url, url_hint, enabled)
     values ('e2e dashboard', 'generic', 'sealed', 'https://example.com/…', true) returning id`,
  );
  await query(
    `insert into inquiry_webhook_deliveries (webhook_id, webhook_name, template, inquiry_id, status, failed_at)
     values ($1, 'e2e dashboard', 'generic', $2, 'failed', now())`,
    [hook!.id, inquiry!.id],
  );
  try {
    await logIn(page, E2E.admin);
    await page.goto('/');
    // The blog order; the scheduled card only when something is scheduled.
    const adminCards = await cards(page);
    expect(adminCards.filter((card) => card !== 'scheduled')).toEqual([
      'pending-drafts',
      'recent-published',
      'new-inquiries',
      // The dashboards are on in an instance installed with this version (docs/adr/0061).
      'popular-posts',
      'search-summary',
      'conversion-summary',
    ]);
    const push = page.locator('[data-reminder="push_failed"]');
    await expect(push).toContainText('Inquiry pushes failed in the last 24 hours:');
    await expect(push.getByRole('link')).toHaveAttribute(
      'href',
      '/inquiries/webhooks?pushes=failed',
    );
    // The published home page of the editor's spec is among the recent publications.
    await expect(page.locator('[data-card="recent-published"] li').first()).toBeVisible();

    // The inquiries of the last seven days: the card's number is the list's total.
    const total = page.locator('[data-card="new-inquiries"] [data-total]');
    const shown = Number(/: (\d+)$/.exec(((await total.textContent()) ?? '').trim())![1]);
    expect(shown).toBeGreaterThan(0);
    await total.click();
    await expect(page).toHaveURL(/\/inquiries\?from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}$/);
    await expect(page.getByText(`Total: ${shown}`, { exact: true })).toBeVisible();

    // The editor: the same content cards, but no reminder and no system status.
    await page.context().clearCookies();
    await logIn(page, E2E.editor);
    await page.goto('/');
    expect((await cards(page)).filter((card) => card !== 'scheduled')).toEqual([
      'pending-drafts',
      'recent-published',
      'new-inquiries',
      // The dashboards are on in an instance installed with this version (docs/adr/0061).
      'popular-posts',
      'search-summary',
      'conversion-summary',
    ]);
    await expect(page.locator('[data-card="new-inquiries"]')).toBeVisible();
    await expect(page.locator('[data-reminder]')).toHaveCount(0);
    await expect(page.getByText('Inquiry pushes failed')).toHaveCount(0);
    await expect(page.getByText('system status')).toHaveCount(0);
  } finally {
    await query(`delete from inquiry_webhook_deliveries where webhook_id = $1`, [hook!.id]);
    await query(`delete from inquiry_webhooks where id = $1`, [hook!.id]);
  }
});
