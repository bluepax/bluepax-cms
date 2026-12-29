// End-to-end test of the pages of all posts and of all post categories (chapter 16;
// docs/adr/0069), against the same instance as the earlier spec files, whose posts and
// categories they list: the admin's settings, the menu and the example frontend.
import { spawn } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { acceptConfirms } from './confirm.ts';
import { E2E } from './config.ts';
import { logIn } from './login.ts';
import { expectToast } from './toast.ts';

test('the pages of all posts and all categories: a menu item, a title, on the frontend and off again', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await logIn(page, E2E.admin);
  await acceptConfirms(page);
  await page.goto('/integration');
  // The specs before this one issued the Delivery Tokens an instance allows: theirs are done.
  const done = page.getByRole('row').filter({ hasText: 'e2e crawlers' });
  if ((await done.count()) > 0) {
    await done.getByRole('button', { name: 'Revoke' }).click();
    await expectToast(page, 'Token revoked.');
  }
  const issue = page.locator('main form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e list pages');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  const token = ((await page.getByTestId('issued-token').textContent()) ?? '').trim();
  expect(token).toMatch(/^bpxd_/);

  // Two menu items that need no content of their own.
  await page.goto('/settings/navigation');
  const create = page.locator('form[action="?/create"]').first();
  for (const [label, option] of [
    ['Every post', 'All posts'],
    ['Every topic', 'All post categories'],
  ] as const) {
    await page.locator('summary', { hasText: 'Add menu item' }).first().click();
    await create.locator('#label-new-header-en').fill(label);
    await create.locator('select[name=link]').selectOption({ label: option });
    await create.getByRole('button', { name: 'Add menu item' }).click();
    await expect(page.locator('summary', { hasText: label })).toContainText(
      `→ list page: ${option}`,
    );
    await expectToast(page, 'Menu item added.');
  }

  // The built-in title shows until one is entered.
  await page.goto('/seo/defaults');
  const title = page.locator('#postList-title-en');
  await expect(title).toHaveAttribute('placeholder', 'All posts');
  await title.fill('The journal');
  await page.locator('#postList-description-en').fill('Everything written here.');
  const lists = page.locator('form[action="?/lists"]');
  await lists.getByRole('button', { name: 'Save', exact: true }).click();
  await expectToast(page, 'Saved.');
  await page.reload();
  await expect(title).toHaveValue('The journal');
  await expect(page.locator('#postCategoryList-title-en')).toHaveValue('');

  const site = spawn(process.execPath, ['examples/minimal-site/build/index.js'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(E2E.sitePort),
      ORIGIN: E2E.site,
      BLUEPAX_CMS_URL: E2E.cms,
      BLUEPAX_DELIVERY_TOKEN: token,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const status = (path: string) =>
    fetch(`${E2E.site}${path}`, { redirect: 'manual' }).then(
      (r) => r.status,
      () => 0,
    );
  try {
    await expect.poll(() => status('/en'), { timeout: 20_000 }).toBe(200);
    await page.goto(`${E2E.site}/en`);
    await page.getByRole('link', { name: 'Every post' }).first().click();
    await expect(page).toHaveURL(`${E2E.site}/en/blog`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('The journal');
    await expect(page).toHaveTitle('The journal');
    await expect(page.locator('meta[name=description]')).toHaveAttribute(
      'content',
      'Everything written here.',
    );
    await expect(page.locator('link[rel=canonical]')).toHaveAttribute(
      'href',
      `${E2E.site}/en/blog`,
    );
    expect(await page.locator('main a[href^="/en/blog/"]').count()).toBeGreaterThan(0);

    await page.getByRole('link', { name: 'Every topic' }).first().click();
    await expect(page).toHaveURL(`${E2E.site}/en/blog/category`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('All categories');
    await page.locator('main a[href^="/en/blog/category/"]').first().click();
    await expect(page).toHaveURL(/\/en\/blog\/category\/[^/]+$/);
    expect(await status('/en/blog/category')).toBe(200);

    // Without its template the page is gone, from the menu too; the posts stay.
    await page.goto(`${E2E.cms}/settings/frontend`);
    const routes = page.locator('main form[action="?/routes"]');
    await page.locator('#route-postList').fill('');
    await expect(routes.getByText('Switched off: not in the sitemap')).toBeVisible();
    await routes.getByRole('button', { name: 'Save', exact: true }).click();
    await expectToast(page, 'Route templates saved.');
    await expect.poll(() => status('/en/blog')).toBe(404);
    expect(await status('/en/blog/category')).toBe(200);
    await page.goto(`${E2E.site}/en`);
    await expect(page.getByRole('link', { name: 'Every topic' }).first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Every post' })).toHaveCount(0);

    await page.goto(`${E2E.cms}/settings/frontend`);
    await page.locator('#route-postList').fill('/{locale}/blog');
    await routes.getByRole('button', { name: 'Save', exact: true }).click();
    await expectToast(page, 'Route templates saved.');
    await expect.poll(() => status('/en/blog')).toBe(200);
  } finally {
    site.kill();
  }
});
