// End-to-end tests of 1.1 (chapter 28, "看板"; docs/adr/0054 and 0055), against the same
// instance as the earlier spec files: set up by this version from the blog preset, so
// `insights` is on from the start. Each later 1.1 feature adds its tests here.
import { expect, test, type Page } from '@playwright/test';
import { E2E } from './config.ts';
import { logIn } from './login.ts';

test.describe.configure({ mode: 'serial' });

const post = (page: Page, action: string, form: Record<string, string>) =>
  page.request.post(action, {
    headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
    form,
  });

const panels = (page: Page) =>
  page
    .locator('[data-panel]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-panel')));

test('the dashboards show every panel, with the technical health from this instance', async ({
  page,
}) => {
  await logIn(page, E2E.admin);
  // One menu entry, right after SEO.
  const menu = await page
    .locator('aside nav a')
    .evaluateAll((links) => links.map((link) => link.getAttribute('href')));
  expect(menu.indexOf('/insights')).toBe(menu.indexOf('/seo') + 1);

  await page.locator('aside nav a[href="/insights"]').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Insights' })).toBeVisible();
  expect(await panels(page)).toEqual([
    'search-performance',
    'opportunities',
    'indexing',
    'traffic',
    'content-audit',
    'technical-health',
  ]);
  // 28 days unless asked otherwise.
  await expect(page.locator('[data-range] [aria-current="true"]')).toHaveText('Last 28 days');

  // The technical health is real: the earlier specs published content and reported 404s.
  const health = page.locator('[data-panel="technical-health"]');
  await expect(health.locator('[data-pending]')).toHaveCount(1); // the redirect hits, later
  const publishing = health.locator('[data-health="publishing"]');
  await expect(publishing.getByTestId('publishing-summary')).not.toHaveText(
    'Publications in this period: 0.',
  );
  await expect(publishing.getByRole('img', { name: 'Publications per day' })).toBeVisible();
  await expect(publishing.locator('li').first()).toBeVisible();
  const notFound = health.locator('[data-health="not-found"]');
  await expect(notFound.getByRole('link', { name: 'Open the 404 log' })).toHaveAttribute(
    'href',
    '/seo/not-found?days=28',
  );

  // The chart can be read without a pointer: the arrow keys, and the table under it.
  const chart = publishing.getByRole('group', { name: /^Chart: Publications per day/ });
  await chart.focus();
  await page.keyboard.press('End');
  const today = new Date().toISOString().slice(0, 4);
  await expect(chart.locator('[aria-live]')).toContainText(today);
  await page.keyboard.press('Escape');
  await expect(chart.locator('[aria-live]')).toHaveText('');
  await publishing.getByText('Data table').click();
  await expect(publishing.locator('details table tbody tr')).toHaveCount(28);

  // Another range: in the address, in every number and chart.
  await page.locator('[data-range]').getByRole('link', { name: 'Last 7 days' }).click();
  await expect(page).toHaveURL(/\/insights\?days=7$/);
  await expect(publishing.locator('details table tbody tr')).toHaveCount(7);
  await expect(notFound.getByRole('link', { name: 'Open the 404 log' })).toHaveAttribute(
    'href',
    '/seo/not-found?days=7',
  );

  // The GEO tab keeps the range and shows its four panels; three are still to come.
  await page.getByRole('link', { name: 'GEO', exact: true }).click();
  await expect(page).toHaveURL(/\/insights\/geo\?days=7$/);
  expect(await panels(page)).toEqual([
    'ai-crawlers',
    'ai-referrals',
    'citations',
    'content-readiness',
  ]);
  await expect(page.locator('[data-panel] [data-pending]')).toHaveCount(3);
});

// docs/acceptance/1.1.md, K4: what the scan lists is what the content is like, and a problem
// is gone at the next scan after the fix is live (docs/adr/0056).
test('the content panels list a problem and drop it at the next scan after the fix', async ({
  page,
}) => {
  test.setTimeout(120_000);
  page.on('dialog', (dialog) => void dialog.accept());
  // An editor may view the dashboards, so an editor may scan.
  await logIn(page, E2E.editor);
  await page.goto('/pages/new');
  await page.locator('input[name=title]').fill('Audit me');
  await page.locator('input[name=slug]').fill('audit-me');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/pages\/[0-9a-f-]{36}/);
  const editor = new URL(page.url()).pathname;
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();

  await page.goto('/insights?days=7');
  const audit = page.locator('[data-panel="content-audit"]');
  const listed = (panel: typeof audit, category: string) =>
    panel.locator(`[data-category="${category}"] a`, { hasText: 'Audit me' });
  const scanAgain = async (panel: typeof audit) => {
    const before = await panel.getByTestId('scan-summary').textContent();
    await panel.getByRole('button', { name: /^Scan/ }).click();
    // The page updates by itself when the worker is done.
    await expect(panel.getByTestId('scan-summary')).not.toHaveText(before ?? '', {
      timeout: 60_000,
    });
    await expect(panel.locator('[data-scan="running"]')).toHaveCount(0);
    await expect(panel.getByTestId('scan-summary')).toContainText('Last scan:');
  };
  await scanAgain(audit);
  await expect(page).toHaveURL(/\/insights\?days=7$/);
  // The new page has no description, no Chinese version and links to nothing.
  for (const category of ['missing-meta', 'missing-translation', 'no-internal-links']) {
    await expect(listed(audit, category), category).toHaveCount(1);
  }
  await expect(listed(audit, 'broken-links')).toHaveCount(0);
  await expect(
    audit.getByRole('img', { name: 'Problems found by the content audit' }),
  ).toBeVisible();
  // Every category of the panel is there, with its number.
  await expect(audit.locator('[data-category]')).toHaveCount(9);
  const count = async (category: string) =>
    Number(await audit.locator(`[data-category="${category}"]`).getAttribute('data-count'));
  const metaBefore = await count('missing-meta');
  expect(metaBefore).toBeGreaterThan(0);

  // From the entry to the editor of that language version; the fix is published.
  const meta = audit.locator('[data-category="missing-meta"]');
  await meta.locator('summary').click();
  await meta.getByRole('link', { name: 'Audit me' }).click();
  await expect(page).toHaveURL(new RegExp(`${editor}\\?locale=en$`));
  await page.locator('textarea[name="seo.metaDescription"]').fill('A page the audit looked at.');
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();

  // Still listed until the next scan; then gone, and only that.
  await page.goto('/insights?days=7');
  await expect(listed(audit, 'missing-meta')).toHaveCount(1);
  await scanAgain(audit);
  await expect(listed(audit, 'missing-meta')).toHaveCount(0);
  expect(await count('missing-meta')).toBe(metaBefore - 1);
  await expect(listed(audit, 'missing-translation')).toHaveCount(1);

  // The readiness panel on the GEO tab reads the same scan.
  await page.getByRole('link', { name: 'GEO', exact: true }).click();
  const readiness = page.locator('[data-panel="content-readiness"]');
  await expect(readiness.getByTestId('scan-summary')).toContainText('Last scan:');
  // Four categories: the earlier specs switched the catalog on, so its specs are checked.
  await expect(readiness.locator('[data-category]')).toHaveCount(4);
  await expect(listed(readiness, 'no-summary')).toHaveCount(1);
  await expect(listed(readiness, 'stale')).toHaveCount(0);

  // Each scan someone asked for is in the audit log.
  await page.context().clearCookies();
  await logIn(page, E2E.admin);
  await page.goto('/users/audit');
  await expect(page.getByText('insights.content_scan').first()).toBeVisible();
});

test('the settings of the dashboards are for admins; editors see the panels only', async ({
  page,
}) => {
  await logIn(page, E2E.admin);
  await page.goto('/insights/settings');
  await page.locator('select[name=defaultCountry]').selectOption('DE');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('status')).toBeVisible();
  await page.reload();
  await expect(page.locator('select[name=defaultCountry]')).toHaveValue('DE');
  // Not a country: refused, the stored one stays.
  expect((await post(page, '/insights/settings?/save', { defaultCountry: 'XX' })).status()).toBe(
    400,
  );
  // The brand terms are the site's, shown here with the way to them.
  await expect(
    page.getByTestId('insights-brand-terms').getByRole('link', { name: /Settings → Site/ }),
  ).toHaveAttribute('href', '/settings');
  // The system status lists the data sources while the module is on: none set up is fine.
  await page.goto('/about');
  const sources = page.getByTestId('system-status').locator('li', { hasText: 'Data source sync' });
  await expect(sources).toContainText('No data source is configured yet');
  // The configuration export carries the section.
  const exported = await page.request.get('/settings/config/download');
  expect(exported.status()).toBe(200);
  expect(await exported.text()).toContain('insights:\n  defaultCountry: DE\n');

  await page.context().clearCookies();
  await logIn(page, E2E.editor);
  await expect(page.locator('aside nav a[href="/insights"]')).toBeVisible();
  await page.goto('/insights');
  expect((await panels(page)).length).toBe(6);
  await expect(page.getByRole('link', { name: 'Settings', exact: true })).toHaveCount(0);
  expect((await page.goto('/insights/settings'))?.status()).toBe(403);
  expect((await post(page, '/insights/settings?/save', { defaultCountry: 'FR' })).status()).toBe(
    403,
  );

  await page.context().clearCookies();
  await logIn(page, E2E.admin);
  await page.goto('/insights/settings');
  await expect(page.locator('select[name=defaultCountry]')).toHaveValue('DE');
  await page.locator('select[name=defaultCountry]').selectOption('');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('status')).toBeVisible();
});

test('switching insights off removes the dashboards for everyone, and on brings them back', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await logIn(page, E2E.admin);
  await page.goto('/settings/modules');
  const row = page.locator('li[data-module="insights"]');
  await expect(row.getByText('On', { exact: true })).toBeVisible();
  await row.getByRole('button', { name: 'Switch off Insights' }).click();
  await expect(page.getByRole('status')).toHaveText('The module is off. Its data is kept.');
  try {
    await expect(page.locator('aside nav a[href="/insights"]')).toHaveCount(0);
    for (const address of ['/insights', '/insights/geo', '/insights/settings']) {
      expect((await page.goto(address))?.status(), address).toBe(404);
    }
    expect((await post(page, '/insights/settings?/save', { defaultCountry: 'DE' })).status()).toBe(
      404,
    );
    expect((await post(page, '/insights?/scan', {})).status()).toBe(404);
    expect((await post(page, '/insights/geo?/scan', {})).status()).toBe(404);
    await page.goto('/users/roles');
    await expect(page.locator('input[name=permission][value="pages.edit"]').first()).toBeVisible();
    await expect(page.locator('input[name=permission][value="insights.view"]')).toHaveCount(0);
    // The system status no longer lists the data sources.
    await page.goto('/about');
    await expect(page.getByTestId('system-status')).toBeVisible();
    await expect(page.getByTestId('system-status').getByText('Data source sync')).toHaveCount(0);
  } finally {
    await page.goto('/settings/modules');
    await row.getByRole('button', { name: 'Switch on Insights' }).click();
    await expect(page.getByRole('status')).toHaveText('The module is on.');
  }
  await page.goto('/insights');
  expect((await panels(page)).length).toBe(6);
  await page.goto('/users/roles');
  await expect(page.locator('input[name=permission][value="insights.view"]').first()).toBeVisible();
});
