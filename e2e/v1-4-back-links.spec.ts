// The link at the top of editors and detail pages leads back to where the page was opened from
// (chapter 5, docs/adr/0087): one history of one tab, so each test opens a page of its own.
// Leaves the instance as it was.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createPool } from '../packages/db/src/index.ts';
import { E2E } from './config.ts';
import { answerConfirm } from './confirm.ts';
import { logIn } from './login.ts';
import { expectToastWith } from './toast.ts';

async function query(text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_e2e`;
  const pool = createPool(url.toString(), 1);
  try {
    return (await pool.query(text, values)).rows as Record<string, unknown>[];
  } finally {
    await pool.end();
  }
}

const back = (page: Page): Locator => page.getByTestId('back-link');
const scrollY = (page: Page) => page.evaluate(() => Math.round(window.scrollY));
const EDITOR = /\/posts\/[0-9a-f-]{36}\?locale=en$/;

/** From the list of posts; ends on the editor of the new post and gives its path. */
async function createPost(page: Page, title: string, slug: string): Promise<string> {
  await page.locator('main').getByRole('link', { name: 'New post' }).click();
  await expect(page).toHaveURL(/\/posts\/new/);
  await page.locator('input[name=title]').fill(title);
  await page.locator('input[name=slug]').fill(slug);
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(EDITOR);
  return new URL(page.url()).pathname;
}

/** Switches the dashboards on or off, and says what they were. */
async function switchInsights(page: Page, on: boolean): Promise<boolean> {
  await page.goto('/settings/modules');
  const module = page.locator('li[data-module="insights"]');
  await expect(module.getByText(/^(On|Off)$/)).toBeVisible();
  const wasOn = await module.getByText('On', { exact: true }).isVisible();
  if (wasOn !== on) {
    await module.getByRole('button', { name: `Switch ${on ? 'on' : 'off'} Insights` }).click();
    await expect(module.getByText(on ? 'On' : 'Off', { exact: true })).toBeVisible();
  }
  return wasOn;
}

test.afterAll(async () => {
  await query(
    `delete from posts where id in (select entity_id from posts_translations where slug like 'back-link-%')`,
  );
});

test('after creating and saving, the link leads to the list and not to the form', async ({
  page,
}) => {
  await logIn(page, E2E.admin);
  await page.goto('/posts?status=draft');
  const editor = await createPost(page, 'Back link one', 'back-link-one');
  await expect(back(page)).toHaveText(/Posts$/);
  await expect(back(page)).toHaveAttribute('href', '/posts?status=draft');

  await page.locator('input[name=title]').fill('Back link renamed');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expectToastWith(page, 'Saved.');
  await expect(back(page)).toHaveAttribute('href', '/posts?status=draft');

  // Unsaved changes: staying keeps everything as it was, leaving goes back.
  await page.locator('input[name=title]').fill('Not saved');
  await back(page).click();
  expect(await answerConfirm(page, false)).toBe('You have unsaved changes. Leave anyway?');
  await expect(page).toHaveURL(new RegExp(`${editor}\\?locale=en$`));
  await expect(page.locator('input[name=title]')).toHaveValue('Not saved');
  await expect(back(page)).toHaveAttribute('href', '/posts?status=draft');
  await back(page).click();
  await answerConfirm(page);
  await expect(page).toHaveURL(`${E2E.cms}/posts?status=draft`);
  // The list is read again: it has the new title.
  await expect(page.locator('main').getByRole('link', { name: 'Back link renamed' })).toBeVisible();

  // It went back instead of forward: what was open since is ahead.
  await page.goForward();
  await expect(page).toHaveURL(/\/posts\/new/);
});

test('opened directly or in a new tab, a page leads to its list', async ({ page, context }) => {
  await logIn(page, E2E.admin);
  const [post] = await query(
    `select entity_id from posts_translations where slug = 'back-link-one' limit 1`,
  );
  const editor = `/posts/${String(post!.entity_id)}?locale=en`;
  const direct = await context.newPage();
  await direct.goto(editor);
  await expect(back(direct)).toHaveText(/Posts$/);
  await expect(back(direct)).toHaveAttribute('href', '/posts?locale=en');
  await back(direct).click();
  await expect(direct).toHaveURL(`${E2E.cms}/posts?locale=en`);
  await direct.close();

  // The link itself opens in a new tab like any other, and this tab stays.
  await page.goto('/posts/authors');
  await page.goto(editor);
  await expect(back(page)).toHaveAttribute('href', '/posts/authors');
  const opened = context.waitForEvent('page');
  await back(page).click({ modifiers: ['ControlOrMeta'] });
  const tab = await opened;
  await expect(tab).toHaveURL(`${E2E.cms}/posts/authors`);
  await tab.close();
  expect(page.url()).toBe(`${E2E.cms}${editor}`);
  // From the keyboard, after a reload.
  await page.reload();
  await expect(back(page)).toHaveAttribute('href', '/posts/authors');
  await back(page).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${E2E.cms}/posts/authors`);
});

test('back from a problem of the content audit to the same place of the dashboard', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1280, height: 400 });
  await logIn(page, E2E.admin);
  const other = await context.newPage();
  const wasOn = await switchInsights(other, true);
  const [post] = await query(
    `select entity_id from posts_translations where slug = 'back-link-one' limit 1`,
  );
  const [scan] = await query(
    `insert into content_scans (status, source, scanned, counts, started_at, finished_at)
     values ('done', 'manual', 40, '{"thin-content": 40}', now(), now() + interval '1 second')
     returning id`,
  );
  try {
    await query(
      `insert into content_issues (scan_id, category, entity_type, entity_id, locale, title, detail, position)
       select $1, 'thin-content', 'post', $2, 'en', 'Thin ' || g, '{"words": 3, "characters": 9}', g
       from generate_series(1, 40) g`,
      [scan!.id, post!.entity_id],
    );
    await page.goto('/');
    await page.locator('aside nav a[href="/insights"]').click();
    await page.locator('[data-range]').getByRole('link', { name: 'Last 7 days' }).click();
    await expect(page).toHaveURL(/\/insights\?days=7$/);
    const thin = page.locator('[data-category="thin-content"]');
    await thin.locator('summary').click();
    const entry = thin.getByRole('link', { name: 'Thin 30', exact: true });
    await entry.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    const before = await scrollY(page);
    expect(before).toBeGreaterThan(1000);
    await entry.click();
    await expect(page).toHaveURL(EDITOR);
    await expect(back(page)).toHaveText(/SEO · Insights$/);
    // Another language tab is the same page.
    await page.locator('nav.tabs').first().getByRole('link').last().click();
    await expect(page).not.toHaveURL(EDITOR);
    await expect(back(page)).toHaveText(/SEO · Insights$/);

    await back(page).click();
    await expect(page).toHaveURL(/\/insights\?days=7$/);
    await expect(entry).toBeInViewport();
    await expect.poll(() => scrollY(page)).toBe(before);

    // The page one came from is gone meanwhile: the list instead of an error.
    await entry.click();
    await expect(back(page)).toHaveText(/SEO · Insights$/);
    await switchInsights(other, false);
    await back(page).click();
    await expect(page).toHaveURL(/\/posts\?locale=en$/);
  } finally {
    await query(`delete from content_scans where id = $1`, [scan!.id]);
    await switchInsights(other, wasOn);
    await other.close();
  }
});

test('the versions of a page lead to the editor, and the editor to where it was opened', async ({
  page,
}) => {
  await logIn(page, E2E.admin);
  await page.goto('/');
  await page.locator('aside nav a[href="/posts"]').click();
  await createPost(page, 'Back link versions', 'back-link-versions');
  await page.locator('.ProseMirror').first().click();
  await page.keyboard.type('First version.');
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expectToastWith(page, 'Saved and published.');
  await page.locator('a[href*="/revisions/"]').first().click();
  await expect(page).toHaveURL(/\/revisions\//);
  await expect(back(page)).toHaveText(/Back link versions$/);
  await back(page).click();
  await expect(page).toHaveURL(EDITOR);
  await expect(back(page)).toHaveText(/Posts$/);

  // Deleting leads to the list; nothing leads to the deleted post any more.
  await page.getByRole('button', { name: 'Delete post' }).click();
  await answerConfirm(page);
  await expect(page).toHaveURL(/\/posts\?deleted/);
  await page.locator('main').getByRole('link', { name: 'Back link renamed' }).click();
  await expect(page).toHaveURL(/\/posts\/[0-9a-f-]{36}/);
  await back(page).click();
  await expect(page).toHaveURL(/\/posts\?deleted/);
});

test('signed out meanwhile, the link leads through the login page to where it was going', async ({
  page,
}) => {
  await logIn(page, E2E.editor);
  await page.goto('/posts?status=draft');
  await page.locator('main').getByRole('link', { name: 'Back link renamed' }).click();
  await expect(back(page)).toHaveAttribute('href', '/posts?status=draft');
  await page.context().clearCookies();
  await back(page).click();
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.locator('input[name=email]').fill(E2E.editor.email);
  await page.locator('input[name=password]').fill(E2E.editor.password);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page).toHaveURL(`${E2E.cms}/posts?status=draft`);
});
